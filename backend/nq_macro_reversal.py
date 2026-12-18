"""Research the New York macro reversal on the local Primus NQ one-second export."""

import argparse
import csv
import gzip
import json
from bisect import bisect_left
from collections import defaultdict
from dataclasses import asdict, dataclass
from datetime import date, datetime, time, timedelta
from pathlib import Path
from typing import Callable, Optional
from zoneinfo import ZoneInfo

from .backtests import (
    CONTRACT_MULTIPLIERS, MACRO_ID, SMT_ID, BacktestCreate, BacktestSession, ClosedTrade, HistoricalRunRequest,
    HistoricalRunSnapshot, MacroSettings, MacroSweepMarket, MacroSweepTrace, MacroSwingTrace,
    OpeningSettings, ReplayBar, StrategySnapshot, asia_offsets, month_range,
)
from .equity_calendar import session_close
from .eth_sessions import Candle
from .htf_signals import Level, imbalance
from .execution_model import (
    ExitConfig, ExitOutcome, NQ_TICK_SCALE, TradePlan, apply_stop_buffer_ticks,
    scan_bracket, validate_bracket,
)
from .historical_bars import Bar, NY, PRICE_SCALE, epoch
from .market_regime import session_regime_gate
from .replay_data import MINUTE_EXECUTION_NOTE, archive_version, replay_source_label
from .nq_es_smt import SMT_WINDOW, paired_header, paired_sessions, paired_sweeps
from .nq_macro_sweeps import EXTENDED_MACRO_WINDOWS, MACRO_WINDOWS, MacroSweep, detect_sweeps
from .nq_structure_shift import (
    Entry, Exit, PlannedTrade, aggregate, archive_contracts,
    archive_header, choose_data_contract, entry_signals, replay_sessions, record_trade,
    scheduled_days,
)

DAY_OPEN = 9 * 3600 + 30 * 60
FUTURES_OPEN = -6 * 3600
MACRO_DAY_OPEN = -4 * 3600
FVG_VERSION = "nq-ny-macro-reversal-v2"
PULLBACK_VERSION = "nq-ny-macro-reversal-v3"
SMT_WINDOWS_VERSION = "nq-es-ny-smt-reversal-v3"
SMT_DISPLACEMENT_VERSION = "nq-es-ny-smt-reversal-v4"
SMT_MIDNIGHT_VERSION = "nq-es-ny-smt-reversal-v5"
CASH_CLOSE = 16 * 3600
INTERVALS = (15, 30, 60)


def clock(second: int) -> str:
    return f"{second // 3600:02d}:{second // 60 % 60:02d}:{second % 60:02d}"


def seconds_at(value: str) -> int:
    parsed = time.fromisoformat(value)
    return parsed.hour * 3600 + parsed.minute * 60 + parsed.second


@dataclass(frozen=True)
class Result:
    interval: int
    macro: str
    sweep_at: str
    swept_high_or_low: str
    levels: str
    running_day_level: Optional[float]
    london_level: Optional[float]
    asia_level: Optional[float]
    sweep_extreme: float
    extreme_is_final_cash_high_or_low: bool
    mss_at: str
    mss_level: float
    entry_at: str
    entry: float
    stop: float
    target_r: int
    target: float
    exit_at: str
    exit: float
    exit_kind: str
    gross_points: float
    net_cents: int
    contracts: int = 1
    gap_low: Optional[float] = None
    gap_high: Optional[float] = None
    gap_confirmed_at: Optional[str] = None
    swing_at: Optional[str] = None
    sweep_source: Optional[str] = None
    competing_levels: Optional[bool] = None


@dataclass(frozen=True)
class MacroEntry:
    filled: int
    side: int
    confirmed: int
    reference: int
    swept: tuple[MacroSweep, ...]
    price: int
    stop: int
    extreme: int
    contracts: int
    gap: Optional[Level]
    swing_at: Optional[int]


def pullback_breaks(bars: dict[int, Bar], setup: list[MacroSweep], start: int, end: int,
                    interval: int, side: int):
    """Find body breaks of a wick-defined pivot formed after the latest sweep."""
    swept_side = "low" if side == 1 else "high"
    sweeps = iter(event.second for event in setup if event.side == swept_side)
    pending = next(sweeps, None)
    swept_at = None
    swing = None
    for second in range(start, end - interval, interval):
        while pending is not None and pending < second + interval:
            swept_at = pending
            swing = None
            pending = next(sweeps, None)
        current = bars.get(second - DAY_OPEN)
        if swept_at is None or current is None:
            continue
        if swing and (current.close - swing[1]) * side >= NQ_TICK_SCALE:
            origin, price = swing
            swing = None
            if (current.open - price) * side <= 0:
                yield second, side, price, origin
        origin = second - interval
        left = bars.get(origin - interval - DAY_OPEN)
        pivot = bars.get(origin - DAY_OPEN)
        if origin <= swept_at or left is None or pivot is None:
            continue
        price, left_price, right_price = ((pivot.high, left.high, current.high) if side == 1
                                          else (pivot.low, left.low, current.low))
        if (price - left_price) * side > 0 and (price - right_price) * side > 0:
            swing = (origin, price)


def fvg_candidates(bars: dict[int, Bar], offset: int, interval: int, side: int,
                   *, displacement: bool = False) -> list[Level]:
    # Displacement is the middle candle. Older profiles also accept a third-candle MSS.
    gaps = []
    for right in ((offset + interval,) if displacement else (offset, offset + interval)):
        left = right - 2 * interval
        if not all(index - DAY_OPEN in bars for index in (left, right - interval, right)):
            continue
        first = Candle(left, left + interval, bars[left - DAY_OPEN], left)
        third = Candle(right, right + interval, bars[right - DAY_OPEN], right)
        gap = imbalance(first, third)
        if gap is not None and gap.side == side:
            gaps.append(gap)
    return gaps


def first_retest(seconds: dict[int, Bar], prints: list[int], gap: Level, end: int) -> Optional[int]:
    lo = bisect_left(prints, gap.known)
    hi = bisect_left(prints, end)
    for second in prints[lo:hi]:
        bar = seconds[second]
        # A print that opens beyond the far edge has jumped through the zone.
        if (bar.open - gap.far) * gap.side < 0:
            return None
        if gap.overlaps(bar):
            return second
    return None


def replay(
    seconds: dict[int, Bar],
    london: Optional[tuple[int, int]] = None,
    *,
    asia: Optional[tuple[int, int]] = None,
    day_start: int = DAY_OPEN,
    point_value: int = 2,
    fee_cents: int = 62,
    slip_ticks: int = 1,
    fvg_retest: bool = False,
    require_pullback: bool = False,
    require_displacement: bool = False,
    account_size_usd: int = 50_000,
    breakeven_at_r: Optional[float] = None,
    intervals: tuple[int, ...] = INTERVALS,
    windows: tuple[tuple[int, int], ...] = MACRO_WINDOWS,
    es: Optional[dict[int, Bar]] = None,
    require_smt: bool = False,
) -> list[Result]:
    """Use the first fillable reversal per timeframe and macro, with two matched exits."""
    if es is None:
        events = list(detect_sweeps(seconds, day_start, None if fvg_retest else london,
                                    None if fvg_retest else asia, windows=windows))
        sweep_sources = {}
    else:
        events, sweep_sources = paired_sweeps(seconds, es, day_start, windows=windows)
    if not events:
        return []
    prints = sorted(second for second in seconds if DAY_OPEN <= second < CASH_CLOSE)
    closing_second = prints[-1]
    day_bars = [bar for second, bar in seconds.items() if day_start <= second < CASH_CLOSE]
    extrema = {1: min(bar.low for bar in day_bars), -1: max(bar.high for bar in day_bars)}
    output = []
    for interval in intervals:
        bars = aggregate({second - DAY_OPEN: seconds[second] for second in prints}, interval)
        for macro_start, macro_end in windows:
            setup = [event for event in events if event.macro_start == macro_start]
            if not setup:
                continue
            if require_pullback:
                signals = sorted(event for side in (1, -1)
                                 for event in pullback_breaks(bars, setup, macro_start, macro_end, interval, side))
            else:
                settings = OpeningSettings(entryStart=max("09:40", clock(macro_start)[:5]),
                                           entryEnd=clock(macro_end)[:5], timedExit="16:00",
                                           triggerSeconds=interval, entryConfirmation="mss_only")
                signals = sorted((signal.offset + DAY_OPEN, side, signal.reference,
                                  None if signal.swing_offset is None else signal.swing_offset + DAY_OPEN)
                                 for side in (1, -1) for signal in entry_signals(
                                     bars, side, settings, signal_start=macro_start - DAY_OPEN))
            opportunities = []
            round_trip_cents = 2 * (fee_cents + slip_ticks * point_value * 25)
            for offset, side, reference, swing_at in signals:
                confirmed = offset + interval
                swept_side = "low" if side == 1 else "high"
                relevant = [event for event in setup if event.side == swept_side and event.second < confirmed]
                if not relevant:
                    continue
                if any(other_offset == offset and other_side != side for other_offset, other_side, _, _ in signals):
                    continue
                swept = tuple(event for event in relevant if event.second // 60 == relevant[-1].second // 60)
                sweep_at = swept[0].second
                if require_smt and sweep_sources.get((sweep_at, swept_side)) not in ("ES", "NQ"):
                    continue
                if require_displacement and (
                    sweep_at + interval > offset
                    or (bars[offset - DAY_OPEN].open - reference) * side > 0
                ):
                    continue
                gaps = fvg_candidates(bars, offset, interval, side, displacement=require_displacement) if fvg_retest else [None]
                for gap in gaps:
                    if require_pullback and (gap is None or not gap.low <= reference <= gap.high):
                        continue
                    if gap is None:
                        next_print = bisect_left(prints, confirmed)
                        if next_print == len(prints) or prints[next_print] >= min(confirmed + interval, macro_end):
                            continue
                        filled = prints[next_print]
                        price = seconds[filled].open
                        stop_known = filled
                    else:
                        touched = first_retest(seconds, prints, gap, macro_end)
                        if touched is None:
                            continue
                        filled = touched
                        if (require_pullback or es is not None) and any(
                            event.side == swept_side and confirmed <= event.second <= filled for event in setup
                        ):
                            continue
                        price = gap.near
                        stop_known = gap.known
                    if es is not None:
                        # ES can lead the sweep, but the stop belongs to the traded NQ
                        # candle from that same completed minute.
                        sweep_bar = seconds[sweep_at]
                        extreme = sweep_bar.low if side == 1 else sweep_bar.high
                    else:
                        leg = [seconds[second] for second in prints[bisect_left(prints, sweep_at):bisect_left(prints, stop_known)]]
                        extreme = min(bar.low for bar in leg) if side == 1 else max(bar.high for bar in leg)
                    stop = apply_stop_buffer_ticks(extreme, side, 1, NQ_TICK_SCALE)
                    if es is not None and any(
                        seconds[second].low <= stop if side == 1 else seconds[second].high >= stop
                        for second in prints[bisect_left(prints, sweep_at + interval):bisect_left(prints, filled)]
                    ):
                        continue
                    risk = (price - stop) * side
                    if any(validate_bracket(side, price, stop, price + reward * risk * side) for reward in (2, 3)):
                        continue
                    # A 1% budget in cents has the same integer value as account size in dollars.
                    risk_cents = (risk // NQ_TICK_SCALE) * point_value * 25 + round_trip_cents
                    contracts = account_size_usd // risk_cents if fvg_retest else 1
                    if contracts:
                        opportunities.append(MacroEntry(filled, side, confirmed, reference, swept,
                                                        price, stop, extreme, contracts, gap, swing_at))
                if opportunities and not fvg_retest:
                    break
            if not opportunities:
                continue
            entry = min(opportunities, key=lambda item: (item.filled, item.confirmed))
            side = entry.side
            swept_side = "low" if side == 1 else "high"
            level_prices = {event.reference: event.level / PRICE_SCALE for event in entry.swept}
            source = sweep_sources.get((entry.swept[0].second, swept_side))
            for reward in (2, 3):
                target = entry.price + reward * (entry.price - entry.stop)
                plan = TradePlan(side, entry.confirmed, entry.filled, entry.price, entry.stop, target,
                                 stop_label="sweep extreme + one tick", target_label=f"{reward}R")
                config = ExitConfig(CASH_CLOSE, "16:00 New York", breakeven_at_r=breakeven_at_r, tick_scale=NQ_TICK_SCALE,
                                    resting_limit=entry.gap is not None)
                exit = scan_bracket(seconds, plan, config, prints[bisect_left(prints, entry.filled):])
                if exit is None:
                    exit = ExitOutcome(closing_second, seconds[closing_second].close, "timed",
                                       "Last observed regular-session close.")
                ticks = (exit.price - entry.price) * side // NQ_TICK_SCALE
                net = (ticks * point_value * 25 - round_trip_cents) * entry.contracts
                gap = entry.gap
                output.append(Result(
                    interval, clock(macro_start)[:5], clock(entry.swept[0].second), swept_side,
                    "ES" if source == "ES" else "+".join(sorted(level_prices)),
                    None if source == "ES" else level_prices.get("day"), level_prices.get("london"), level_prices.get("asia"),
                    entry.extreme / PRICE_SCALE, entry.extreme == extrema[side],
                    clock(entry.confirmed), entry.reference / PRICE_SCALE, clock(entry.filled), entry.price / PRICE_SCALE,
                    entry.stop / PRICE_SCALE, reward, target / PRICE_SCALE, clock(exit.second),
                    exit.price / PRICE_SCALE, exit.kind, ticks / 4, net, entry.contracts,
                    gap.low / PRICE_SCALE if gap else None, gap.high / PRICE_SCALE if gap else None,
                    clock(gap.known) if gap else None,
                    clock(entry.swing_at) if entry.swing_at is not None else None,
                    source, exit.competingLevels,
                ))
    return output


def load_seconds(path: Path, day: date) -> tuple[str, dict[int, Bar]]:
    with gzip.open(path, "rb") as stream:
        data = json.load(stream)
    seconds = {}
    for ts, open_, high, low, close, volume in data["bars"]:
        dt = datetime.fromtimestamp(ts / 1000, NY)
        if dt.date() == day:
            second = dt.hour * 3600 + dt.minute * 60 + dt.second
            if second in seconds:
                raise ValueError(f"Duplicate NQ print at {day} {clock(second)}.")
            seconds[second] = Bar(*(round(price * PRICE_SCALE) for price in (open_, high, low, close)), volume)
    return data["contract"], seconds


def local_london(day: date, zone: ZoneInfo, start: time, end: time) -> tuple[int, int]:
    converted = [datetime.combine(day, value, zone).astimezone(NY) for value in (start, end)]
    offsets = tuple((value.date() - day).days * 86400 + value.hour * 3600 + value.minute * 60
                    for value in converted)
    if not 0 <= offsets[0] < offsets[1] <= MACRO_WINDOWS[0][0]:
        raise ValueError(f"London hours on {day} must fall inside the available same-date New York bars before 09:50.")
    return offsets


def full_cash_session(seconds: dict[int, Bar]) -> bool:
    cash_blocks = {(s - DAY_OPEN) // 300 for s in seconds if DAY_OPEN <= s < CASH_CLOSE}
    has_open = any(s in seconds for s in range(DAY_OPEN, DAY_OPEN + 60))
    has_close = any(s in seconds for s in range(CASH_CLOSE - 60, CASH_CLOSE))
    return len(cash_blocks) == 78 and has_open and has_close


def range_is_covered(seconds: dict[int, Bar], window: tuple[int, int]) -> bool:
    start, end = window
    expected = set(range(start // 300, (end - 1) // 300 + 1))
    return {s // 300 for s in seconds if start <= s < end} == expected


def run_request(path: Path, request: HistoricalRunRequest, batch_id: str,
                progress: Callable[[int, int], None], *, fallback: Optional[Path] = None) -> list[BacktestCreate]:
    settings = request.settings
    if not isinstance(settings, MacroSettings):
        raise ValueError("Select the macro reversal settings.")
    size, version_stamp = archive_version(path, fallback)
    paired = request.strategy == SMT_ID
    meta = paired_header(path) if paired else archive_header(path, allow_minutes=request.permits_minute_bars)
    root = choose_data_contract(["NQ"] if paired else archive_contracts(meta), settings.contract, settings.allowProxy)
    days = [day for month in request.months for day in scheduled_days(month)]
    calendar = EXTENDED_MACRO_WINDOWS if settings.macroSchedule == "extended" else MACRO_WINDOWS
    windows = (SMT_WINDOW,) if settings.macroStart == "09:30" else tuple(
        window for window in calendar if settings.macroStart == "both" or clock(window[0])[:5] == settings.macroStart)
    window_label = " + ".join(f"{clock(start)[:5]}–{clock(end)[:5]}" for start, end in windows)
    shared = OpeningSettings(contract=settings.contract, allowProxy=settings.allowProxy,
                             entryStart="09:40" if paired else clock(windows[0][0])[:5], entryEnd=clock(windows[-1][1])[:5],
                             triggerSeconds=settings.triggerSeconds, timedExit="16:00", sizingMode="fixed_contracts",
                             contracts=1, accountSizeUsd=settings.accountSizeUsd,
                             breakevenAtR=settings.breakevenAtR,
                             feeCentsPerContractPerSide=settings.feeCentsPerContractPerSide,
                             slippageTicksPerSide=settings.slippageTicksPerSide, postExitMinutes=0)
    london = {day: local_london(day, ZoneInfo(settings.londonTimezone),
                               time.fromisoformat(settings.londonStart), time.fromisoformat(settings.londonEnd))
              for day in days} if settings.londonStart and settings.londonEnd else {}
    asia = asia_offsets(settings.asiaStart, settings.asiaEnd) if settings.asiaStart and settings.asiaEnd else None
    from_midnight = settings.dayAnchor == "00:00"
    day_start = {"00:00": 0, "20:00": MACRO_DAY_OPEN, "futures": FUTURES_OPEN, "cash": DAY_OPEN}[settings.dayAnchor]
    retest = settings.entryModel != "next_open"
    pullback = settings.entryModel == "pullback_fvg_retest"
    displacement = settings.entryModel == "displacement_fvg_retest"
    earliest = min(day_start, asia[0]) if asia else day_start
    coverage = []
    trades = []
    progress(0, len(days))
    if paired:
        sessions = ((day, {second - DAY_OPEN: bar for second, bar in nq.items()}, issue, nq_symbol, es, 60)
                    for day, nq, es, nq_symbol, _, issue in paired_sessions(path, days, meta, from_midnight=from_midnight))
    else:
        sessions = ((row[0], row[1], row[2], row[3], None, bar_seconds) for row, bar_seconds in replay_sessions(
            path, days, shared, meta, fallback=fallback if request.permits_minute_bars else None,
            replay_start_offset=lambda day: min(earliest, london.get(day, (DAY_OPEN,))[0]) - DAY_OPEN,
        ))
    for done, (day, bars, issue, symbol, es, bar_seconds) in enumerate(sessions, 1):
        blocked = None if issue else session_regime_gate(settings.allowedRegimes, day.isoformat())
        if blocked is not None:
            day_trades, session = [], BacktestSession(date=day.isoformat(), outcome="skipped", reason=blocked)
        else:
            day_trades, session = evaluate_session(day, bars, issue, symbol, shared, settings.targetR,
                                                   london.get(day), windows=windows, asia=asia, day_start=day_start,
                                                   fvg_retest=retest, require_pullback=pullback,
                                                   require_displacement=displacement, es=es,
                                                   require_smt=settings.smtMode == "required")
        coverage.append(session.model_copy(update={"sourceBarSeconds": bar_seconds}) if bars else session)
        trades.extend(day_trades)
        progress(done, len(days))
    if (size, version_stamp) != archive_version(path, fallback):
        raise ValueError("The dataset changed during replay. Rerun after the archive is stable.")
    snapshot = HistoricalRunSnapshot(batchId=batch_id, month=request.months[0], request=request,
                                     archiveSizeBytes=size, archiveModifiedAt=version_stamp,
                                     dataContract=root)
    paired_period = "Both macros" if settings.macroStart == "both" else window_label
    mss_label = "Displacement MSS" if displacement else "Pullback MSS" if pullback else "Classic MSS"
    version = (SMT_DISPLACEMENT_VERSION if displacement else SMT_WINDOWS_VERSION) if paired else (
        PULLBACK_VERSION if pullback else FVG_VERSION if retest else MACRO_ID)
    if from_midnight or settings.macroSchedule == "extended":
        version = SMT_MIDNIGHT_VERSION
    range_start = "00:00 New York" if from_midnight else "20:00 New York on the prior evening"
    name = (f"{settings.contract} {paired_period} · 1m {mss_label} · SMT {settings.smtMode} · {settings.targetR}R" if paired else
            f"{settings.contract} NY Macro {'Both' if settings.macroStart == 'both' else settings.macroStart} · {settings.triggerSeconds}s {'MSS + FVG' if retest else 'MSS'} · {settings.targetR}R")
    resolution = replay_source_label(coverage)
    return [BacktestCreate(
        strategy=StrategySnapshot(
            name=name, version=version,
            parameters={**settings.model_dump(exclude_none=True), "pointMultiplier": CONTRACT_MULTIPLIERS[settings.contract],
                        **({"executionSeconds": 60 if paired or resolution == "1-minute" else 1}
                           if not resolution.endswith("fallback") else {})},
            rules=(f"Track the running trading-day high and low from {range_start}. "
                   "After a new high or low sweep, wait for an opposite MSS and a same-direction three-candle FVG. "
                   "Enter on the first subsequent tap of the near edge inside the selected window. "
                   if retest else
                   ("Track the trading-day high and low from 18:00 New York on the prior evening. "
                    if settings.dayAnchor == "futures" else "Track the cash high and low from 09:30 New York. ")
                   + "Track any separately enabled London and Asia ranges. Enter on the next candle after an opposite MSS. "
                   "Set the stop one tick beyond the sweep-to-entry extreme. ")
                  + ("After the sweep minute closes, the MSS candle body crosses the last confirmed swing wick and forms the middle candle of the FVG. "
                     if displacement else
                     "Require a post-sweep pullback swing and a candle body through its wick. The FVG must span the broken swing price. "
                     if pullback else "Require a close past the last confirmed swing after a sweep. " if retest else "")
                  + ("Compare NQ and ES against their own running extremes on the same completed one-minute bar. "
                     f"Enter NQ only during {window_label} New York. "
                     "Set the stop one tick beyond the NQ wick of the sweep minute, including when ES leads. "
                     "Cancel the setup if the stop is breached before entry. "
                     + ("Require exactly one market to sweep the corresponding side. "
                        if settings.smtMode == "required" else "Allow a sweep by either or both markets. ")
                     if paired else "")
                  + ("Set the stop one tick beyond the sweep leg extreme known when the gap confirms. "
                     if retest and not paired else "")
                  + (f"Move the stop to the entry price on the second after reaching {settings.breakevenAtR:g}R. "
                     if settings.breakevenAtR is not None else "")
                  + "Exit at the selected R multiple, the stop, or the modeled cash close.",
        ),
        dataset=f"Databento GLBX.MDP3 {'NQ and ES 1-minute' if paired else root + ' ' + resolution} outrights · {path.name}"[:200],
        periodStart=month_range(request.months[0])[0].isoformat(),
        periodEnd=(month_range(request.months[-1])[1] - timedelta(days=1)).isoformat(),
        trades=trades, sessions=coverage, pnlBasis="net", historical=snapshot,
        executionNotes=("Size whole contracts to 1% of the configured account using stop distance, fees and modeled slippage. "
                        "Skip entries that cannot fit one contract. Stop gaps can exceed planned risk. "
                        if retest else "One fixed contract per trade. ")
                       + "When both macros are selected, each can take one independent trade per session and positions can overlap. "
                       "Net P&L deducts the selected fee and slippage per side. "
                       + (f"{MINUTE_EXECUTION_NOTE} " if paired or "minute" in resolution else "")
                       + "When the stop and target touch in the same bar, Primus applies its conservative bracket ordering. "
                       "The timed exit uses the last available 15:59 print's close. Early closures are unavailable.",
    )]


def evaluate_session(day: date, bars: dict[int, Bar], issue: str, symbol: str, shared: OpeningSettings,
                     reward: int, london: Optional[tuple[int, int]], *,
                     windows: tuple[tuple[int, int], ...],
                     asia: Optional[tuple[int, int]] = None,
                     day_start: int = DAY_OPEN, fvg_retest: bool = False,
                     require_pullback: bool = False, require_displacement: bool = False,
                     es: Optional[dict[int, Bar]] = None,
                     require_smt: bool = False) -> tuple[list[ClosedTrade], BacktestSession]:
    seconds = {offset + DAY_OPEN: bar for offset, bar in bars.items()}
    if not issue and not full_cash_session(seconds):
        issue = "Incomplete cash session."
    if not issue and day_start < DAY_OPEN and not range_is_covered(seconds, (day_start, DAY_OPEN)):
        issue = "Incomplete overnight coverage for the trading-day high and low."
    if not issue and es is not None:
        expected = (minute for start, end in windows for minute in range(start, end, 60))
        if not range_is_covered(es, (day_start, windows[-1][1])) or any(
            minute not in seconds or minute not in es for minute in expected
        ):
            issue = "Incomplete paired NQ/ES coverage for the aligned one-minute study."
    for name, window in (("London", london), ("Asia", asia)):
        if not issue and window and not range_is_covered(seconds, window):
            issue = f"Incomplete {name} range."
    if issue:
        return [], BacktestSession(date=day.isoformat(), outcome="unavailable", reason=issue)
    results = replay(seconds, london, asia=asia, day_start=day_start, fvg_retest=fvg_retest,
                     require_pullback=require_pullback, require_displacement=require_displacement,
                     account_size_usd=shared.accountSizeUsd, point_value=CONTRACT_MULTIPLIERS[shared.contract],
                     fee_cents=shared.feeCentsPerContractPerSide, slip_ticks=shared.slippageTicksPerSide,
                     breakeven_at_r=shared.breakevenAtR,
                     intervals=(shared.triggerSeconds,), windows=windows, es=es, require_smt=require_smt)
    selected = [row for row in results if row.target_r == reward]
    if not selected:
        reason = ("No fillable swept level, MSS and FVG retest within the selected macros and risk budget."
                  if fvg_retest else "No fillable sweep and opposite MSS in the selected macros.")
        return [], BacktestSession(date=day.isoformat(), outcome="skipped", reason=reason)
    replay_start = day_start - DAY_OPEN if es is not None else 0
    candles = aggregate({offset: bar for offset, bar in bars.items()
                         if offset >= replay_start}, shared.triggerSeconds)
    trades = []
    for row in selected:
        trade = record_macro_trade(day, row, candles, symbol, shared,
                                   full_day=es is not None)
        if es is not None and trade.replay:
            trace, es_bars = paired_sweep_replay(day, row, seconds, es, day_start)
            trade = trade.model_copy(update={"replay": trade.replay.model_copy(
                update={"macroSweep": trace, "macroEsBars": es_bars})})
        trades.append(trade)
    reason = "Filled macro windows (New York): " + ", ".join(row.macro for row in selected) + "."
    return trades, BacktestSession(date=day.isoformat(), outcome="traded", reason=reason)


def paired_sweep_replay(day: date, selected: Result, nq: dict[int, Bar], es: dict[int, Bar],
                        day_start: int) -> tuple[MacroSweepTrace, list[ReplayBar]]:
    midnight = epoch(day, 0)
    sweep = seconds_at(selected.sweep_at)
    high = selected.swept_high_or_low == "high"

    def market_trace(bars: dict[int, Bar], market: str) -> MacroSweepMarket:
        def extreme(bar: Bar) -> int:
            return bar.high if high else bar.low

        _, origin = max(((extreme(bar) if high else -extreme(bar)), second)
                        for second, bar in bars.items() if day_start <= second < sweep)
        return MacroSweepMarket(levelAt=midnight + origin, level=extreme(bars[origin]) / PRICE_SCALE,
                                wick=extreme(bars[sweep]) / PRICE_SCALE,
                                swept=selected.sweep_source in (market, "both"))

    trace = MacroSweepTrace(rangeStart=midnight + day_start, rangeEnd=midnight + CASH_CLOSE,
                            sweepAt=midnight + sweep, side="high" if high else "low",
                            nq=market_trace(nq, "NQ"), es=market_trace(es, "ES"))
    es_bars = [ReplayBar(time=midnight + second, open=bar.open / PRICE_SCALE, high=bar.high / PRICE_SCALE,
                        low=bar.low / PRICE_SCALE, close=bar.close / PRICE_SCALE)
               for second, bar in sorted(es.items()) if day_start <= second < CASH_CLOSE]
    return trace, es_bars


def record_macro_trade(day: date, selected: Result, candles: dict[int, Bar], symbol: str,
                       shared: OpeningSettings, *, full_day: bool = False) -> ClosedTrade:
    interval = selected.interval
    side = 1 if selected.swept_high_or_low == "low" else -1
    signal = seconds_at(selected.mss_at) - DAY_OPEN - interval
    entry = Entry(seconds_at(selected.entry_at) - DAY_OPEN, signal,
                  round(selected.entry * PRICE_SCALE), round(selected.mss_level * PRICE_SCALE),
                  round(selected.stop * PRICE_SCALE), round(selected.target * PRICE_SCALE), side)
    close = Exit(seconds_at(selected.exit_at) - DAY_OPEN, round(selected.exit * PRICE_SCALE), selected.exit_kind,
                 f"{selected.target_r}R bracket exited by {selected.exit_kind}.", selected.competing_levels)
    plan = PlannedTrade(entry, selected.contracts, "", candles, contract_symbol=symbol)
    trade, _ = record_trade(day, plan, close, shared,
                           replay_end_offset=CASH_CLOSE - DAY_OPEN - interval if full_day else None)
    reason = f"{selected.macro} macro. {selected.levels.title()} {selected.swept_high_or_low} swept at {selected.sweep_at} NY. {trade.reason}"
    if selected.sweep_source:
        markets = ("NQ and ES swept" if selected.sweep_source == "both"
                   else f"{selected.sweep_source} swept and {'NQ' if selected.sweep_source == 'ES' else 'ES'} held")
        reason = (f"{selected.macro} window. {markets} the corresponding {selected.swept_high_or_low} "
                  f"in the {selected.sweep_at[:5]} NY minute. {trade.reason}")
        reason += f" NQ sweep-minute wick {selected.sweep_extreme:,.2f}. Stop {selected.stop:,.2f} with a one-tick buffer."
    if selected.swing_at and trade.replay:
        swing_at = int(datetime.combine(day, time.fromisoformat(selected.swing_at), NY).timestamp())
        trace = MacroSwingTrace(swingAt=swing_at, confirmedAt=swing_at + 2 * interval, price=selected.mss_level)
        trade = trade.model_copy(update={"replay": trade.replay.model_copy(update={"macroSwing": trace})})
    if selected.gap_confirmed_at:
        if trade.replay:
            trade = trade.model_copy(update={"replay": trade.replay.model_copy(update={
                "eligibleEntryAt": epoch(day, 0) + seconds_at(selected.gap_confirmed_at), "entryOrder": "resting_limit",
            })})
        reason += (f" FVG {selected.gap_low:,.2f}–{selected.gap_high:,.2f} confirmed at "
                   f"{selected.gap_confirmed_at} NY and tapped at {selected.entry_at} NY.")
    if selected.extreme_is_final_cash_high_or_low:
        reason += " The sweep extreme held through the cash close."
    return trade.model_copy(update={"reason": reason})


def bucket(rows: list[dict]) -> list[dict]:
    groups = defaultdict(list)
    for row in rows:
        key = tuple(row[field] for field in ("macro", "interval", "swept_high_or_low", "levels", "target_r"))
        groups[key].append(row)
    def metrics(trades: list[dict]) -> dict:
        wins = sum(row["net_cents"] > 0 for row in trades)
        return dict(trades=len(trades), profitable=wins,
                    win_rate_pct=round(100 * wins / len(trades), 2) if trades else None,
                    target_hits=sum(row["exit_kind"] == "target" for row in trades),
                    stops=sum(row["exit_kind"] in ("stop", "gap_stop") for row in trades),
                    timed_exits=sum(row["exit_kind"] == "timed" for row in trades),
                    net_pnl_cents=sum(row["net_cents"] for row in trades))

    results = []
    for key, trades in sorted(groups.items()):
        labels = dict(zip(("macro", "interval", "swept_high_or_low", "levels", "target_r"), key))
        final = [row for row in trades if row["extreme_is_final_cash_high_or_low"]]
        others = [row for row in trades if not row["extreme_is_final_cash_high_or_low"]]
        results.append(dict(**labels, **metrics(trades), final_day_extreme=metrics(final),
                            other_sweeps=metrics(others)))
    return results


def write_csv(path: Path, rows: list[dict], columns=()) -> None:
    with path.open("x", newline="") as stream:
        writer = csv.DictWriter(stream, fieldnames=list(rows[0]) if rows else columns)
        writer.writeheader()
        writer.writerows(rows)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("archive", type=Path, help="Local nq-1s directory containing the replay manifest")
    parser.add_argument("--start", type=date.fromisoformat, required=True)
    parser.add_argument("--end", type=date.fromisoformat, required=True)
    parser.add_argument("--output", type=Path, required=True, help="New directory for trade, coverage and summary exports")
    parser.add_argument("--london-start", type=time.fromisoformat)
    parser.add_argument("--london-end", type=time.fromisoformat)
    parser.add_argument("--london-timezone", type=ZoneInfo)
    parser.add_argument("--contract", choices=("MNQ", "NQ"), required=True)
    parser.add_argument("--fee-cents", type=int, required=True, help="Per contract, per side")
    parser.add_argument("--slip-ticks", type=int, required=True, help="Per contract, per side")
    args = parser.parse_args()
    london_args = (args.london_start, args.london_end, args.london_timezone)
    if any(item is not None for item in london_args) and not all(item is not None for item in london_args):
        parser.error("Supply all three London arguments to enable London sweeps.")
    if args.start > args.end or min(args.fee_cents, args.slip_ticks) < 0:
        parser.error("Use an ordered date range and non-negative costs.")
    indexed = set(json.loads((args.archive / "manifest.json").read_text())["dates"])
    trades, coverage = [], []
    for ordinal in range(args.start.toordinal(), args.end.toordinal() + 1):
        day = date.fromordinal(ordinal)
        day_key = day.isoformat()
        close = session_close(day)
        if not close:
            continue
        if close * 60 != CASH_CLOSE:
            coverage.append({"date": day_key, "status": "early close", "london": "not tested"})
            continue
        path = args.archive / f"{day_key}.json.gz"
        if day_key not in indexed or not path.is_file():
            coverage.append({"date": day_key, "status": "unavailable", "london": "not tested"})
            continue
        contract, seconds = load_seconds(path, day)
        if not full_cash_session(seconds):
            coverage.append({"date": day_key, "status": "incomplete cash coverage", "london": "not tested"})
            continue
        london = local_london(day, args.london_timezone, args.london_start, args.london_end) if all(london_args) else None
        london_status = "off"
        if london is not None:
            london_status = "covered" if range_is_covered(seconds, london) else "incomplete"
            if london_status == "incomplete":
                london = None
        results = replay(seconds, london, point_value=2 if args.contract == "MNQ" else 20,
                         fee_cents=args.fee_cents, slip_ticks=args.slip_ticks)
        trades.extend(dict(date=day_key, price_contract=contract, cost_contract=args.contract, **asdict(r))
                      for r in results)
        coverage.append({"date": day_key, "status": "covered", "london": london_status})
    args.output.mkdir()
    summary = bucket(trades)
    write_csv(args.output / "trades.csv", trades, ("date", "price_contract", "cost_contract", *Result.__annotations__))
    write_csv(args.output / "coverage.csv", coverage, ("date", "status", "london"))
    (args.output / "summary.json").write_text(json.dumps(dict(
        strategy=MACRO_ID, start=str(args.start), end=str(args.end), analyzed_sessions=len(coverage),
        first_entry_per_macro_and_timeframe=True, intervals=INTERVALS,
        targets_r=[2, 3], stop_ticks_beyond_sweep=1,
        price_source="NQ one-second bars", contracts_per_trade=1, cost_contract=args.contract,
        fee_cents_per_side=args.fee_cents, slip_ticks_per_side=args.slip_ticks,
        london=dict(start=str(args.london_start), end=str(args.london_end), timezone=str(args.london_timezone))
        if all(london_args) else None, results=summary,
    ), indent=2) + "\n")
    print(f"{len(trades) // 2} matched entry pairs across {sum(r['status']=='covered' for r in coverage)} covered sessions.")


if __name__ == "__main__":
    main()
