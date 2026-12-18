"""Replay the CME NQ / MNQ reversal strategies on 1-second outright bars."""

import argparse
import json
from contextlib import closing
from dataclasses import dataclass, replace
from datetime import date, datetime, timedelta
from decimal import Decimal, ROUND_FLOOR
from os import stat_result
from pathlib import Path
from typing import Callable, Iterator, Literal, Optional, Union

from databento_dbn import Metadata

from .backtests import (
    BacktestCreate, BacktestSession, CONFIRMATION_LABELS, CONTRACT_MULTIPLIERS, ClosedTrade, ExitKind,
    HistoricalRunRequest, HistoricalRunSnapshot, OPENING_REVERSAL, OpeningSettings, ReferenceContext, ReplayBar, ReplayConfirmation,
    ReplayIndicators, ReplayPriorSession, ReplayVwapPoint, ReversalWindow,
    NO_MSS_TRIGGERS, StrategySnapshot, TradeReplay, minute_of_day, month_range,
)
from .backtest_diagnostics import measure_reference
from .datasets import read_dbn_metadata
from .db import DeskStore
from .equity_calendar import session_close
from .entry_confirmation import Confirmation, EntryConfirmations, qualifying_confirmations
from .execution_model import (
    CENT_SCALE, ExitConfig, NQ_TICK_SCALE, TradePlan, apply_stop_buffer_ticks,
    compute_range_target, round_tick_away, simulate_bracket_exit, validate_bracket,
)
from .historical_bars import Bar, NY, PRICE_SCALE, epoch, read_bars
from .replay_data import MINUTE_EXECUTION_NOTE, archive_version, replay_source_label
from .market_indicators import PriorSession, closed_vwap, previous_regular_session, prior_session
from .market_regime import session_regime_gate

SUPPORTED_PARENTS = ("NQ.FUT", "MNQ.FUT", "ES.FUT")
SUPPORTED_CONTINUOUS = ("NQ.v.0", "MNQ.v.0", "NQ.c.0", "MNQ.c.0", "ES.v.0", "ES.c.0")
QUARTERLY_CODES = ((3, "H"), (6, "M"), (9, "U"), (12, "Z"))
OPEN_MINUTE = 9 * 60 + 30
CUTOFF = 15 * 60
CUTOFF_FALLBACK_SECONDS = 60
INTERVAL: Literal[5] = 5
DEFAULT_SETTINGS = OpeningSettings()
DEFAULT_NQ_SETTINGS = OpeningSettings(
    contract="MNQ",
    entryStart="09:40",
    entryEnd="09:45",
    triggerSeconds=5,
    direction="both",
    stopMode="morning_extreme",
    stopBufferTicks=0,
    targetMode="or_midpoint",
    targetRangePercent=50.0,
    breakevenAtR=None,
    minRewardRisk=0.0,
    minTargetPoints=None,
    minStopPoints=15.0,
    maxStopPoints=None,
    maxStopRangeMultiple=None,
    maxMoveToRange=0.65,
    timedExit="09:55",
    postExitMinutes=10,
    sizingMode="risk_percent",
    accountSizeUsd=50_000,
    maxContracts=None,
    riskPercent=1.0,
    contracts=1,
    feeCentsPerContractPerSide=62,
    slippageTicksPerSide=1,
)


def opening_offset(clock: str) -> int:
    return (minute_of_day(clock) - OPEN_MINUTE) * 60


def resolve_cutoff_second(seconds: dict[int, Bar], scheduled_cutoff: int) -> Optional[int]:
    """Return the first real traded second at or after scheduled_cutoff within the cutoff minute."""
    for offset in range(scheduled_cutoff, scheduled_cutoff + CUTOFF_FALLBACK_SECONDS):
        if offset in seconds:
            return offset
    return None


def third_friday(year: int, month: int) -> date:
    first = date(year, month, 1)
    first_friday = 1 + (4 - first.weekday()) % 7
    return date(year, month, first_friday + 14)


def roll_monday(year: int, month: int) -> date:
    """CME equity-index front-month rollover: Monday of expiration week (4 days before 3rd Friday)."""
    return third_friday(year, month) - timedelta(days=4)


def active_front_month_symbol(day: date, root: str = "NQ") -> str:
    """Return the deterministic front-month quarterly outright symbol valid on day (zero lookahead)."""
    for year in (day.year, day.year + 1):
        for month, code in QUARTERLY_CODES:
            if day < roll_monday(year, month):
                return f"{root}{code}{year % 10}"
    raise ValueError(f"Could not resolve CME quarterly contract for {day}.")


def archive_contracts(header: Metadata) -> list[str]:
    supported = SUPPORTED_CONTINUOUS if str(header.stype_in) == "continuous" else SUPPORTED_PARENTS
    return sorted({symbol.split(".")[0] for symbol in header.symbols if symbol in supported})


def choose_data_contract(available: list[str], requested: str, allow_proxy: bool) -> str:
    if requested in available:
        return requested
    proxy = {"MNQ": "NQ", "NQ": "MNQ"}.get(requested)
    if allow_proxy and proxy is not None and proxy in available:
        return proxy
    raise ValueError(f"Native {requested} replay needs a matching archive. Select a matching archive or explicitly enable proxy sizing.")


def resolve_contract_for_day(header: Metadata, day: date, data_contract: Optional[str] = None) -> tuple[Optional[str], Optional[int], str]:
    """Resolve the single outright contract symbol and Databento instrument_id valid on day."""
    stype = str(header.stype_in)
    if stype == "continuous":
        continuous = next((sym for sym in SUPPORTED_CONTINUOUS if header.mappings.get(sym)
                           and (data_contract is None or sym.split(".")[0] == data_contract)), None)
        if continuous is None:
            return None, None, "The archive has no supported NQ/MNQ continuous mapping."
        ids = {
            int(mapping["symbol"])
            for mapping in header.mappings[continuous]
            if mapping["start_date"] <= day < mapping["end_date"]
        }
        if len(ids) > 1:
            raise ValueError(f"Conflicting {continuous} instrument IDs for {day}.")
        if not ids:
            return None, None, f"The archive has no {continuous} instrument mapping for this session."
        return continuous, next(iter(ids)), ""

    root = data_contract or ("MNQ" if "MNQ.FUT" in header.symbols and "NQ.FUT" not in header.symbols else "NQ")
    raw_symbol = active_front_month_symbol(day, root=root)
    mappings = header.mappings.get(raw_symbol, [])
    ids = {
        int(mapping["symbol"])
        for mapping in mappings
        if mapping["start_date"] <= day < mapping["end_date"]
    }
    if len(ids) > 1:
        raise ValueError(f"Conflicting {raw_symbol} instrument IDs for {day}.")
    if not ids:
        return raw_symbol, None, f"The archive has no {raw_symbol} outright mapping for this session."
    return raw_symbol, next(iter(ids)), ""


def load_degraded_dates(path: Path) -> set[str]:
    """Read sibling Databento condition.json (if present) and return non-available UTC date strings."""
    cond_path = path.with_name("condition.json")
    if not cond_path.is_file():
        return set()
    try:
        entries = json.loads(cond_path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return set()
    if not isinstance(entries, list):
        return set()
    return {
        str(item["date"])
        for item in entries
        if isinstance(item, dict) and item.get("date") and item.get("condition") != "available"
    }


@dataclass(frozen=True)
class Entry:
    second: int
    signal: int
    price: int
    reference: int
    stop: int
    target: int
    side: int
    confirmations: tuple[Confirmation, ...] = ()
    signal_close: Optional[int] = None
    signal_vwap: Optional[int] = None


@dataclass(frozen=True)
class Exit:
    second: int
    price: int
    kind: ExitKind
    reason: str
    competingLevels: Optional[bool] = None


@dataclass(frozen=True)
class PlannedTrade:
    entry: Entry
    contracts: int
    sizing_note: str
    candles: dict[int, Bar]
    contract_symbol: str = "NQ"
    cutoff_second: int = CUTOFF
    reference_context: Optional[ReferenceContext] = None
    vwap: Optional[dict[int, int]] = None
    prior: Optional[PriorSession] = None
    prior_issue: str = ""


def aggregate(seconds: dict[int, Bar], interval: int) -> dict[int, Bar]:
    candles: dict[int, Bar] = {}
    for second, source in sorted(seconds.items()):
        bucket = second - second % interval
        first = candles.get(bucket)
        candles[bucket] = source if first is None else Bar(
            first.open, max(first.high, source.high), min(first.low, source.low), source.close,
            first.volume + source.volume if first.volume is not None and source.volume is not None else None,
        )
    return candles


@dataclass(frozen=True)
class EntrySignal:
    offset: int
    reference: int
    morning_extreme: Optional[int]
    opposite_swing: Optional[int]
    target_swing: Optional[int]
    confirmations: tuple[Confirmation, ...] = ()
    swing_offset: Optional[int] = None


def entry_signals(candles: dict[int, Bar], side: int, settings: OpeningSettings,
                  *, window: ReversalWindow = OPENING_REVERSAL,
                  signal_start: Optional[int] = None) -> Iterator[EntrySignal]:
    def swing_price(bar: Bar) -> int:
        return bar.high if side > 0 else bar.low

    def opp_price(bar: Bar) -> int:
        return bar.low if side > 0 else bar.high

    interval = settings.triggerSeconds
    swings: list[tuple[int, int]] = []
    opp_swings: list[int] = []
    morning_extreme: Optional[int] = None
    first_signal = opening_offset(settings.entryStart) if signal_start is None else signal_start
    last_entry = opening_offset(settings.entryEnd)
    start = opening_offset(window.start)
    without_mss = settings.entryConfirmation in NO_MSS_TRIGGERS
    tracker = EntryConfirmations(side) if settings.entryConfirmation != "mss_only" else None
    for offset in range(start, last_entry - interval, interval):
        current = candles.get(offset)
        if current is None:
            if tracker is not None:
                tracker = EntryConfirmations(side)
            continue
        ext = opp_price(current)
        if morning_extreme is None or (ext - morning_extreme) * side < 0:
            morning_extreme = ext
        left = candles.get(offset - 2 * interval) if offset >= start + 2 * interval else None
        previous = candles.get(offset - interval) if offset >= start + interval else None
        if tracker is not None:
            tracker.observe(offset, current, previous, left)
        if left is not None and previous is not None:
            level = swing_price(previous)
            if (level - swing_price(left)) * side > 0 and (level - swing_price(current)) * side > 0:
                swings.append((offset - interval, level))
            opp_level = opp_price(previous)
            if (opp_level - opp_price(left)) * side < 0 and (opp_level - opp_price(current)) * side < 0:
                opp_swings.append(opp_level)
        if offset < first_signal or previous is None:
            continue
        confirmations = tracker.active(first_signal) if tracker is not None else ()
        swing_offset = None
        if without_mss:
            # When both are required, the earlier confirmation must still be valid.
            if settings.entryConfirmation != "cisd_ifvg_both":
                confirmations = tuple(event for event in confirmations if event.candle == offset)
            qualified = qualifying_confirmations(settings.entryConfirmation, confirmations)
            if not qualified or not any(event.candle == offset for event in qualified):
                continue
            reference = max(qualified, key=lambda event: event.candle).level
            confirmations = qualified
        else:
            if not swings:
                continue
            swing_offset, reference = swings[-1]
            if (previous.close - reference) * side > 0 or (current.close - reference) * side <= 0:
                continue
        target_swing = min(
            (level for _, level in swings if (level - current.close) * side > 0),
            key=lambda level: (level - current.close) * side,
            default=None,
        )
        yield EntrySignal(offset, reference, morning_extreme,
                          opp_swings[-1] if opp_swings else None, target_swing, confirmations, swing_offset)


def find_entry(seconds: dict[int, Bar], candles: dict[int, Bar], side: int, stop: int,
               settings: OpeningSettings = DEFAULT_SETTINGS,
               opening_open: Optional[int] = None,
               or_midpoint: Optional[int] = None,
               or_range: Optional[int] = None, *,
               vwap: Optional[dict[int, int]] = None, prior: Optional[PriorSession] = None,
               window: ReversalWindow = OPENING_REVERSAL) -> tuple[Optional[Entry], str]:
    interval = settings.triggerSeconds
    trigger = NO_MSS_TRIGGERS.get(settings.entryConfirmation)
    skip = (f"No {interval}-second close met the {trigger} entry rule in the reversal direction."
            if trigger else f"No {interval}-second close broke the last confirmed swing in the reversal direction.")
    for signal in entry_signals(candles, side, settings, window=window):
        confirmations = (signal.confirmations if trigger
                         else qualifying_confirmations(settings.entryConfirmation, signal.confirmations))
        if confirmations is None:
            required = CONFIRMATION_LABELS[settings.entryConfirmation].removeprefix("MSS + ")
            skip = f"Market structure shifted, but the required {required} confirmation was missing at the close."
            continue
        offset = signal.offset
        signal_close = candles[offset].close
        signal_vwap = vwap.get(offset) if vwap is not None else None
        pivot = prior.levels[settings.pivotLevel] if prior is not None else None
        filter_failure = ""
        for label, value, limit in (("VWAP", signal_vwap, settings.vwapMaxDistancePoints),
                                    (settings.pivotLevel, pivot, settings.pivotMaxDistancePoints)):
            if limit is None:
                continue
            if value is None:
                filter_failure = f"{label} unavailable at signal close. Required regular-session history or volume was missing."
                break
            distance = Decimal(abs(signal_close - value)) / PRICE_SCALE
            if distance > Decimal(str(limit)):
                filter_failure = f"Signal close was {distance:.2f} pt from {label} ({value / PRICE_SCALE:,.2f}), exceeding {limit:g} pt."
                break
        if filter_failure:
            skip = filter_failure
            continue
        fill = next((second for second in range(offset + interval, offset + 2 * interval) if second in seconds), None)
        if fill is None:
            skip = f"A reversal signal confirmed, but the next {interval}-second candle had no trades for entry."
            continue
        price = seconds[fill].open
        if settings.stopMode == "morning_extreme":
            raw_stop = signal.morning_extreme if signal.morning_extreme is not None else stop
            stop_label = "window extreme"
        elif settings.stopMode == "structure_swing":
            raw_stop = signal.opposite_swing if signal.opposite_swing is not None else (signal.morning_extreme or stop)
            stop_label = "structure swing"
        else:
            raw_stop = stop
            stop_label = settings.stopReference
        active_stop = apply_stop_buffer_ticks(raw_stop, side, settings.stopBufferTicks, NQ_TICK_SCALE)

        stop_err = validate_bracket(side, price, active_stop, None, stop_label)
        if stop_err:
            skip = stop_err
            continue
        risk = (price - active_stop) * side
        if settings.minStopPoints is not None:
            min_stop_nano = round_tick_away(Decimal(str(settings.minStopPoints)) * PRICE_SCALE, 1, NQ_TICK_SCALE)
            if risk < min_stop_nano:
                if settings.minStopMode == "widen":
                    active_stop = price - side * min_stop_nano
                    stop_label = f"{settings.minStopPoints:g}-pt minimum"
                    stop_err = validate_bracket(side, price, active_stop, None, stop_label)
                    if stop_err:
                        skip = stop_err
                        continue
                    risk = (price - active_stop) * side
                else:
                    skip = f"Stop distance was below the {settings.minStopPoints:g}-point minimum."
                    continue

        if settings.targetMode == "or_midpoint":
            target: Optional[int] = or_midpoint
            if target is None or (target - price) * side <= 0:
                skip = f"Price had already crossed the {settings.targetRangePercent:g}% range target before entry."
                continue
        elif settings.targetMode == "fixed_rr":
            rr = Decimal(str(settings.minRewardRisk))
            exact = Decimal(price) + side * Decimal(risk) * rr
            target = round_tick_away(exact, side, NQ_TICK_SCALE)
            if target <= 0:
                skip = "Computed short target was not positive."
                continue
        elif settings.targetMode == "opening_open":
            target = opening_open
            if target is None or (target - price) * side <= 0:
                skip = f"The {window.start} open was already passed before entry."
                continue
        else:
            target = signal.target_swing
            if target is None:
                skip = "A reversal signal confirmed, but there was no confirmed swing beyond it to target."
                continue

        bracket_err = validate_bracket(side, price, active_stop, target, stop_label)
        if bracket_err:
            skip = bracket_err
            continue
        if settings.maxStopPoints is not None and Decimal(risk) > Decimal(str(settings.maxStopPoints)) * PRICE_SCALE:
            skip = f"Stop distance exceeded the {settings.maxStopPoints:g}-point volatility cap."
            continue
        if (settings.maxStopRangeMultiple is not None and or_range is not None
                and Decimal(risk) > Decimal(or_range) * Decimal(str(settings.maxStopRangeMultiple))):
            pct = round(settings.maxStopRangeMultiple * 1000) / 10
            skip = f"Stop distance exceeded {pct:g}% of the 10-minute {window.range_name}."
            continue
        reward = (target - price) * side
        if settings.minTargetPoints is not None and Decimal(reward) < Decimal(str(settings.minTargetPoints)) * PRICE_SCALE:
            skip = f"Target distance was below the {settings.minTargetPoints:g}-point minimum."
            continue
        if settings.minRewardRisk > 0 and Decimal(reward) < Decimal(risk) * Decimal(str(settings.minRewardRisk)):
            skip = f"Setup skipped: reward-to-risk was below {settings.minRewardRisk:g}R."
            continue
        return Entry(fill, offset, price, signal.reference, active_stop, target, side, confirmations,
                     signal_close if settings.uses_vwap or settings.uses_pivots else None, signal_vwap), ""
    return None, skip


def find_exit(seconds: dict[int, Bar], entry: Entry, settings: OpeningSettings = DEFAULT_SETTINGS,
              cutoff_second: Optional[int] = None, *, window: ReversalWindow = OPENING_REVERSAL) -> Exit:
    scheduled_cutoff = opening_offset(settings.timedExit)
    cutoff = scheduled_cutoff if cutoff_second is None else cutoff_second
    cutoff_label = settings.timedExit
    if cutoff > scheduled_cutoff:
        extra = cutoff - scheduled_cutoff
        cutoff_label = f"{settings.timedExit}:{extra:02d}"
    stop_name = {
        "morning_extreme": "window extreme",
        "structure_swing": "structure swing",
        "reference_candle": settings.stopReference,
    }[settings.stopMode]
    target_name = {
        "or_midpoint": f"{settings.targetRangePercent:g}% range target",
        "fixed_rr": f"{settings.minRewardRisk:g}R target",
        "opening_open": f"{window.start} open target",
        "nearest_swing": "swing target",
    }[settings.targetMode]
    plan = TradePlan(
        side=entry.side,
        signal_second=entry.signal,
        entry_second=entry.second,
        entry_price=entry.price,
        stop_price=entry.stop,
        target_price=entry.target,
        reference_price=entry.reference,
        stop_label=stop_name,
        target_label=target_name,
    )
    outcome = simulate_bracket_exit(
        seconds,
        plan,
        ExitConfig(
            cutoff_second=cutoff,
            cutoff_label=cutoff_label,
            breakeven_at_r=settings.breakevenAtR,
            tick_scale=NQ_TICK_SCALE,
        ),
    )
    return Exit(outcome.second, outcome.price, outcome.kind, outcome.reason, outcome.competingLevels)


def plan_session(day: date, seconds: dict[int, Bar],
                 settings: OpeningSettings,
                 contract_symbol: str = "NQ", *,
                 prior: Optional[PriorSession] = None, prior_issue: str = "",
                 window: ReversalWindow = OPENING_REVERSAL) -> Union[PlannedTrade, BacktestSession]:
    minutes = aggregate(seconds, 60)
    scheduled_cutoff = opening_offset(settings.timedExit)
    actual_cutoff = resolve_cutoff_second(seconds, scheduled_cutoff)
    start = opening_offset(window.start)
    if any(offset not in minutes for offset in range(start, scheduled_cutoff, 60)) or actual_cutoff is None:
        return BacktestSession(date=day.isoformat(), outcome="unavailable",
                               reason=f"Missing a required minute candle or any trade during the {settings.timedExit} cutoff minute.")
    bias_end = opening_offset(window.bias_end)
    reference = [minutes[offset] for offset in range(start, bias_end, 60)]
    context = measure_reference(
        reference[0].open / PRICE_SCALE, reference[-1].close / PRICE_SCALE,
        max(bar.high for bar in reference) / PRICE_SCALE, min(bar.low for bar in reference) / PRICE_SCALE,
    )
    if settings.pivotMaxDistancePoints is not None and prior is None:
        return BacktestSession(date=day.isoformat(), outcome="unavailable",
                               reason=prior_issue or "The prior regular session is unavailable.", referenceContext=context)
    plan = plan_entry(day, seconds, minutes, settings, contract_symbol=contract_symbol, prior=prior, window=window)
    # Locate signals using completed candles independently from the full-session decision.
    # Re-evaluate through the opening print of each candidate entry candle, in order.
    interval = settings.triggerSeconds
    candles = aggregate(seconds, interval)
    move = minutes[opening_offset(window.bias_end) - 60].close - minutes[start].open
    side = -1 if move > 0 else 1
    observed = None
    for signal in entry_signals(candles, side, settings, window=window):
        next_bar = signal.offset + interval
        through_signal = {offset: bar for offset, bar in candles.items() if offset < next_bar}
        if signal not in entry_signals(through_signal, side, settings, window=window):
            raise ValueError(f"Signal lookahead check failed on {day}: later candles changed the entry signal.")
        fill = next((second for second in range(next_bar, next_bar + interval) if second in seconds), None)
        if fill is None:
            continue
        opening_price = seconds[fill].open
        prefix = {offset: bar for offset, bar in seconds.items() if offset < fill}
        prefix[fill] = Bar(opening_price, opening_price, opening_price, opening_price)
        candidate = plan_entry(day, prefix, aggregate(prefix, 60), settings, contract_symbol=contract_symbol, prior=prior, window=window)
        if isinstance(candidate, PlannedTrade):
            observed = (candidate.entry, candidate.contracts)
            break
    full_decision = (plan.entry, plan.contracts) if isinstance(plan, PlannedTrade) else None
    if observed != full_decision:
        raise ValueError(f"Entry lookahead check failed on {day}: chronological signal replay changed the plan.")
    if full_decision is None:
        entry_end = opening_offset(settings.entryEnd)
        prefix = {offset: bar for offset, bar in seconds.items() if offset < entry_end}
        if plan_entry(day, prefix, aggregate(prefix, 60), settings, contract_symbol=contract_symbol, prior=prior, window=window) != plan:
            raise ValueError(f"Entry lookahead check failed on {day}: later bars changed a skipped session.")
        return plan.model_copy(update={"referenceContext": context})
    assert isinstance(plan, PlannedTrade)
    return replace(plan, cutoff_second=actual_cutoff, reference_context=context, prior_issue=prior_issue)


def plan_entry(day: date, seconds: dict[int, Bar], minutes: dict[int, Bar],
               settings: OpeningSettings,
               contract_symbol: str = "NQ", *,
               prior: Optional[PriorSession] = None,
               window: ReversalWindow = OPENING_REVERSAL) -> Union[PlannedTrade, BacktestSession]:
    stop_offset = opening_offset(settings.stopReference)
    start = opening_offset(window.start)
    bias_end = opening_offset(window.bias_end)
    move = minutes[bias_end - 60].close - minutes[start].open
    if not move:
        return BacktestSession(date=day.isoformat(), outcome="skipped", reason=f"The {window.label} move was flat.")
    or_high = max(minutes[m].high for m in range(start, bias_end, 60))
    or_low = min(minutes[m].low for m in range(start, bias_end, 60))
    or_range = or_high - or_low

    if settings.maxMoveToRange is not None and or_range > 0:
        ratio = Decimal(abs(move)) / Decimal(or_range)
        if ratio > Decimal(str(settings.maxMoveToRange)):
            max_pct = round(settings.maxMoveToRange * 1000) / 10
            return BacktestSession(
                date=day.isoformat(), outcome="skipped",
                reason=f"Trend-drive open skipped ({window.label} move was {float(ratio) * 100:.0f}% of range, max {max_pct:g}%).",
            )

    side = -1 if move > 0 else 1
    or_target = compute_range_target(or_low, or_high, side, settings.targetRangePercent, tick_scale=NQ_TICK_SCALE)
    if settings.direction == "long_only" and side < 0:
        return BacktestSession(date=day.isoformat(), outcome="skipped", reason="Short fade skipped (direction is long only).")
    if settings.direction == "short_only" and side > 0:
        return BacktestSession(date=day.isoformat(), outcome="skipped", reason="Long fade skipped (direction is short only).")

    interval = settings.triggerSeconds
    candles = aggregate(seconds, interval)
    regular_end = (session_close(day) - OPEN_MINUTE) * 60
    vwap = closed_vwap({offset: bar for offset, bar in seconds.items() if offset < regular_end}, interval) if settings.uses_vwap else None
    stop = minutes[stop_offset].low if side > 0 else minutes[stop_offset].high
    entry, skip = find_entry(
        seconds, candles, side, stop, settings,
        opening_open=minutes[start].open, or_midpoint=or_target, or_range=or_range, vwap=vwap, prior=prior, window=window,
    )
    if entry is None:
        return BacktestSession(date=day.isoformat(), outcome="unavailable" if skip.startswith("VWAP unavailable") else "skipped", reason=skip)

    multiplier = CONTRACT_MULTIPLIERS[settings.contract]
    risk_points = (entry.price - entry.stop) * side
    risk_per_contract_nano = risk_points * multiplier
    if settings.sizingMode == "risk_percent":
        risk_budget_cents = (
            Decimal(settings.accountSizeUsd) * Decimal(100) * Decimal(str(settings.riskPercent)) / Decimal(100)
        )
        trade_contracts = int(
            (risk_budget_cents * CENT_SCALE / Decimal(risk_per_contract_nano)).to_integral_value(rounding=ROUND_FLOOR)
        )
        if trade_contracts < 1:
            return BacktestSession(
                date=day.isoformat(),
                outcome="skipped",
                reason=(
                    f"1 {settings.contract} stop risk (${risk_per_contract_nano / PRICE_SCALE:,.2f} / "
                    f"{risk_points / PRICE_SCALE:g} pts) exceeded the ${float(risk_budget_cents) / 100:,.2f} risk budget."
                ),
            )
    else:
        trade_contracts = settings.contracts

    sizing_note = ""
    if settings.maxContracts is not None and trade_contracts > settings.maxContracts:
        sizing_note = f" Max-contract cap limited the position from {trade_contracts:,} to {settings.maxContracts:,} {settings.contract}."
        trade_contracts = settings.maxContracts

    return PlannedTrade(entry, trade_contracts, sizing_note, candles, contract_symbol=contract_symbol, vwap=vwap, prior=prior)


def evaluate(day: date, seconds: dict[int, Bar],
             settings: OpeningSettings = DEFAULT_SETTINGS,
             contract_symbol: str = "NQ", *,
             prior: Optional[PriorSession] = None, prior_issue: str = "",
             window: ReversalWindow = OPENING_REVERSAL) -> tuple[Optional[ClosedTrade], BacktestSession]:
    planned = plan_session(day, seconds, settings, contract_symbol=contract_symbol, prior=prior, prior_issue=prior_issue, window=window)
    if isinstance(planned, BacktestSession):
        return None, planned
    close = find_exit(seconds, planned.entry, settings, cutoff_second=planned.cutoff_second, window=window)
    return record_trade(day, planned, close, settings)


def replay_indicators(planned: PlannedTrade, settings: OpeningSettings, opened_at: int,
                      replay_end_bucket: int) -> Optional[ReplayIndicators]:
    entry = planned.entry
    if entry.signal_close is None:
        return None
    prior = planned.prior
    return ReplayIndicators(
        showVwap=settings.showSessionVwap, showPivots=settings.showPriorPivots,
        signalClose=entry.signal_close / PRICE_SCALE,
        vwapAtSignal=entry.signal_vwap / PRICE_SCALE if entry.signal_vwap is not None else None,
        vwapMaxDistancePoints=settings.vwapMaxDistancePoints,
        pivotLevel=settings.pivotLevel if settings.uses_pivots else None,
        pivotMaxDistancePoints=settings.pivotMaxDistancePoints,
        priorSession=ReplayPriorSession(
            date=prior.day.isoformat(), closeTime=prior.close_time, closePrice=prior.close / PRICE_SCALE,
            levels={key: value / PRICE_SCALE for key, value in prior.levels.items()},
        ) if prior else None,
        priorSessionIssue=planned.prior_issue or None,
        vwap=[ReplayVwapPoint(confirmedAt=opened_at + offset + settings.triggerSeconds, value=value / PRICE_SCALE)
              for offset, value in (planned.vwap or {}).items() if offset <= replay_end_bucket],
    )


def record_trade(day: date, planned: PlannedTrade,
                 close: Exit, settings: OpeningSettings, *, native_entry_at: Optional[float] = None,
                 native_exit_at: Optional[float] = None,
                 replay_end_offset: Optional[int] = None) -> tuple[ClosedTrade, BacktestSession]:
    entry = planned.entry
    trade_contracts = planned.contracts
    multiplier = CONTRACT_MULTIPLIERS[settings.contract]
    side = entry.side
    interval = settings.triggerSeconds
    opened_at = epoch(day, OPEN_MINUTE)
    entry_bucket = entry.second - entry.second % interval
    exit_bucket = close.second - close.second % interval
    replay_end_bucket = exit_bucket + settings.postExitMinutes * 60 if replay_end_offset is None else replay_end_offset
    direction = "Long" if side > 0 else "Short"
    relation = "above" if side > 0 else "below"
    signal_kind = None
    if settings.entryConfirmation in NO_MSS_TRIGGERS:
        signal_kind = "CISD + IFVG" if len(entry.confirmations) == 2 else entry.confirmations[0].kind
    level_label = {
        "CISD": "opposing sequence open for CISD",
        "IFVG": "far edge of the opposing gap for IFVG",
    }.get(signal_kind or "", "confirmed swing")
    trigger_reason = (f"Both CISD and IFVG were valid on the {interval}-second signal close."
                      if signal_kind == "CISD + IFVG"
                      else f"{interval}-second candle closed {relation} the {level_label} at {entry.reference / PRICE_SCALE:,.2f}.")
    reason = (f"{direction} {trade_contracts} {settings.contract} ({planned.contract_symbol}): "
              f"{trigger_reason} {close.reason}{planned.sizing_note}")
    if entry.confirmations and signal_kind is None:
        names = " + ".join(event.kind for event in entry.confirmations)
        reason = f"{names} confirmed. {reason}"
    gross = round(Decimal((close.price - entry.price) * side * trade_contracts * multiplier) / CENT_SCALE)
    tick_cents = 25 * multiplier  # 0.25 pt * multiplier ($0.50 for MNQ, $5.00 for NQ)
    cost = 2 * (settings.feeCentsPerContractPerSide + settings.slippageTicksPerSide * tick_cents) * trade_contracts
    symbol_label = (
        f"{settings.contract} ({planned.contract_symbol})"
        if planned.contract_symbol and planned.contract_symbol != settings.contract
        else settings.contract
    )
    trade = ClosedTrade(
        symbol=symbol_label[:40], reason=reason,
        closedAt=datetime.fromtimestamp(opened_at + close.second, NY).isoformat(),
        grossPnlCents=gross, netPnlCents=gross - cost,
        replay=TradeReplay(
            side="long" if side > 0 else "short", barIntervalSeconds=interval,
            signalTime=opened_at + entry.signal, entryTime=opened_at + entry_bucket, exitTime=opened_at + exit_bucket,
            signalConfirmedAt=opened_at + entry.signal + interval,
            signalKind=signal_kind,
            modeledEntryAt=opened_at + entry.second, modeledExitAt=opened_at + close.second,
            eligibleEntryAt=opened_at + entry.signal + interval, entryOrder="next_open",
            competingLevels=close.competingLevels,
            nativeEntryAt=native_entry_at, nativeExitAt=native_exit_at,
            entryPrice=entry.price / PRICE_SCALE, stopPrice=entry.stop / PRICE_SCALE,
            targetPrice=entry.target / PRICE_SCALE, exitPrice=close.price / PRICE_SCALE, exitKind=close.kind,
            shares=trade_contracts, pointMultiplier=multiplier,
            indicators=replay_indicators(planned, settings, opened_at, replay_end_bucket),
            entryConfirmations=[
                ReplayConfirmation(kind=event.kind, confirmedAt=opened_at + event.candle + interval,
                                   level=event.level / PRICE_SCALE)
                for event in sorted(entry.confirmations, key=lambda event: event.candle)
            ],
            bars=[ReplayBar(time=opened_at + offset, open=bar.open / PRICE_SCALE, high=bar.high / PRICE_SCALE,
                            low=bar.low / PRICE_SCALE, close=bar.close / PRICE_SCALE)
                  for offset, bar in planned.candles.items() if offset <= replay_end_bucket],
        ),
    )
    return trade, BacktestSession(date=day.isoformat(), outcome="traded", reason=reason,
                                  referenceContext=planned.reference_context)


def archive_header(path: Path, *, allow_minutes: bool = False) -> Metadata:
    header = read_dbn_metadata(path, ".dbn.zst")
    stype = str(header.stype_in)
    valid_parent = stype == "parent" and any(sym in header.symbols for sym in SUPPORTED_PARENTS)
    valid_cont = stype == "continuous" and any(sym in header.symbols for sym in SUPPORTED_CONTINUOUS)
    schemas = {"ohlcv-1s", "ohlcv-1m"} if allow_minutes else {"ohlcv-1s"}
    if (header.dataset != "GLBX.MDP3" or str(header.schema) not in schemas
            or str(header.stype_out) != "instrument_id"
            or not (valid_parent or valid_cont)
            or not header.mappings):
        raise ValueError("Use a supported Databento equity-index OHLCV archive with instrument mappings.")
    return header


def scheduled_days(month: str) -> list[date]:
    first, end = month_range(month)
    days = (first + timedelta(days=offset) for offset in range((end - first).days))
    return [day for day in days if session_close(day)]


def read_sessions(path: Path, days: list[date], settings: OpeningSettings,
                  header: Metadata, *, window: ReversalWindow = OPENING_REVERSAL,
                  replay_start_offset: Optional[Callable[[date], int]] = None,
                  ) -> Iterator[tuple[date, dict[int, Bar], str, str, Optional[PriorSession], str]]:
    """Read selected sessions and, when needed, their preceding regular sessions in one pass."""
    cutoff = opening_offset(settings.timedExit)
    minute_bars = str(header.schema) == "ohlcv-1m"
    degraded_dates = load_degraded_dates(path)
    data_contract = choose_data_contract(archive_contracts(header), settings.contract, settings.allowProxy)
    selected_days = set(days)
    prior_days = {day: previous_regular_session(day) for day in days} if settings.uses_pivots else {}
    reference_days = set(prior_days.values())
    references: dict[date, tuple[int, PriorSession]] = {}
    with closing(read_bars(path)) as records:
        pending = next(records, None)
        for day in sorted(selected_days | reference_days):
            selected = day in selected_days
            collect_prior = day in reference_days
            if day.isoformat() in degraded_dates:
                if selected:
                    yield day, {}, "Databento marked this session degraded or missing in condition.json.", "", None, ""
                continue
            opening = epoch(day, OPEN_MINUTE)
            window_start = opening if settings.uses_vwap else opening + opening_offset(window.start)
            if replay_start_offset is not None:
                window_start = opening + replay_start_offset(day)
            close_minute = session_close(day)
            replay_available = selected and minute_of_day(settings.timedExit) <= close_minute
            if selected and not replay_available:
                yield day, {}, "The scheduled early close precedes the configured cutoff.", "", None, ""
            if not replay_available and not collect_prior:
                continue
            contract_symbol, inst_id, err = resolve_contract_for_day(header, day, data_contract)
            if err or inst_id is None:
                if replay_available:
                    yield day, {}, err or "The archive has no front-month instrument mapping for this session.", contract_symbol or "", None, ""
                continue
            regular_close = epoch(day, close_minute)
            replay_end = min(
                regular_close + settings.triggerSeconds,
                opening + cutoff + max(CUTOFF_FALLBACK_SECONDS, settings.postExitMinutes * 60) + settings.triggerSeconds,
            ) if replay_available else 0
            if minute_bars and replay_available:
                replay_end = epoch(day, minute_of_day(settings.timedExit)) + max(60, (settings.postExitMinutes + 1) * 60)
                replay_end = min(replay_end, regular_close + 60)
            stop_reading = max(replay_end, regular_close if collect_prior else 0)
            bars: dict[int, Bar] = {}
            previous_offset = min(0, window_start - opening) - 1
            seen_minutes: set[int] = set()
            high = low = last_close = None
            while pending is not None and pending.ts_event < stop_reading * PRICE_SCALE:
                second = pending.ts_event // PRICE_SCALE
                if pending.instrument_id == inst_id and second >= min(opening, window_start):
                    offset = second - opening
                    if minute_bars and offset % 60:
                        raise ValueError(f"Misaligned one-minute bar on {day}.")
                    if offset <= previous_offset:
                        problem = "Duplicate" if offset == previous_offset else "Out-of-order"
                        raise ValueError(f"{problem} {contract_symbol} bar at {datetime.fromtimestamp(second, NY).isoformat()}.")
                    previous_offset = offset
                    if collect_prior and opening <= second < regular_close:
                        seen_minutes.add(offset // 60)
                        high = pending.high if high is None else max(high, pending.high)
                        low = pending.low if low is None else min(low, pending.low)
                        last_close = pending.close
                    if window_start <= second < replay_end:
                        bars[offset] = Bar(pending.open, pending.high, pending.low, pending.close, pending.volume)
                pending = next(records, None)
            if len(seen_minutes) == close_minute - OPEN_MINUTE and high is not None and low is not None and last_close is not None:
                references[day] = (inst_id, prior_session(day, regular_close, high, low, last_close))
            if replay_available:
                prior = None
                issue = ""
                reference_day = prior_days.get(day)
                if reference_day is not None:
                    reference = references.pop(reference_day, None)
                    if reference is None:
                        issue = f"Previous regular session {reference_day} is missing or incomplete."
                    elif reference[0] != inst_id:
                        issue = f"Previous regular session {reference_day} used a different outright at rollover."
                    else:
                        prior = reference[1]
                yield day, bars, "", contract_symbol or "NQ", prior, issue


def replay_sessions(path: Path, days: list[date], settings: OpeningSettings, header: Metadata, *,
                    fallback: Optional[Path] = None, window: ReversalWindow = OPENING_REVERSAL,
                    replay_start_offset: Optional[Callable[[date], int]] = None):
    primary_minutes = str(header.schema) == "ohlcv-1m"
    primary = read_sessions(path, days, settings, header, window=window, replay_start_offset=replay_start_offset)
    if fallback is None:
        for row in primary:
            yield row, 60 if primary_minutes else 1
        return
    with closing(primary):
        minute_header = archive_header(fallback, allow_minutes=True)
        with closing(read_sessions(fallback, days, settings, minute_header, window=window,
                                   replay_start_offset=replay_start_offset)) as minutes:
            for a, b in zip(primary, minutes):
                _, bars, issue, symbol, prior, _ = a
                _, minute_bars, minute_issue, minute_symbol, minute_prior, _ = b
                # Choose one resolution for the whole execution session, and only
                # compare identical outrights across the two archives.
                if (not minute_issue and minute_bars and (not symbol or symbol == minute_symbol)
                        and (issue or minute_bars.keys() - {t - t % 60 for t in bars})):
                    yield b, 60
                elif prior is None and minute_prior is not None and symbol == minute_symbol:
                    yield (*a[:4], minute_prior, ""), 1
                else:
                    yield a, 1


def build_run(path: Path, months: list[str], settings: OpeningSettings, trades: list[ClosedTrade],
              coverage: list[BacktestSession], snapshot: Optional[HistoricalRunSnapshot]) -> BacktestCreate:
    window = snapshot.request.reversal_window if snapshot else OPENING_REVERSAL
    ordered_months = sorted(months)
    start = month_range(ordered_months[0])[0]
    end = month_range(ordered_months[-1])[1]
    interval = settings.triggerSeconds
    multiplier = CONTRACT_MULTIPLIERS[settings.contract]
    tick_usd = 0.25 * multiplier
    resolution = replay_source_label(coverage)
    root = snapshot.dataContract if snapshot and snapshot.dataContract else settings.contract
    stop_rule = {
        "morning_extreme": "Use the low (for longs) or high (for shorts) from the reference window start through the signal candle as the stop.",
        "structure_swing": f"Use the latest confirmed opposite {interval}-second swing (falling back to the window extreme) as the stop.",
        "reference_candle": f"Use the {settings.stopReference} minute high for a short stop and the low for a long stop.",
    }[settings.stopMode]
    target_rule = {
        "or_midpoint": f"Target {settings.targetRangePercent:g}% across the {window.label} range (snapped to 0.25-pt ticks).",
        "fixed_rr": f"Target a fixed {settings.minRewardRisk:g}R multiple of the stop distance (rounded away to 0.25-pt ticks).",
        "opening_open": f"Target the {window.start} opening price.",
        "nearest_swing": "Target the closest already-confirmed swing in the window in the trade direction beyond the signal close.",
    }[settings.targetMode]
    trigger = NO_MSS_TRIGGERS.get(settings.entryConfirmation)
    cisd_rule = "CISD closes through the first open of an opposing candle sequence."
    ifvg_rule = "IFVG closes beyond the far edge of an opposing three-candle gap."
    entry_rule = {
        "CISD": cisd_rule,
        "IFVG": ifvg_rule,
        "CISD + IFVG": f"Enter after both confirm and remain valid. {cisd_rule} {ifvg_rule}",
        "CISD or IFVG": f"Enter after either confirms. {cisd_rule} {ifvg_rule}",
    }[trigger] if trigger else (
        "Look for a close through the last confirmed swing: below the swing low for a short or above the swing high for a long. "
        "A swing must be strictly above or below its two adjacent consecutive candles and is known when the right candle closes."
    )
    filters = []
    if settings.vwapMaxDistancePoints is not None:
        filters.append(f"Require signal close within {settings.vwapMaxDistancePoints:g} points of the 09:30 NY bar-based session VWAP (source-bar HLC3 × volume).")
    if settings.pivotMaxDistancePoints is not None:
        filters.append(f"Require signal close within {settings.pivotMaxDistancePoints:g} points of prior regular-session {settings.pivotLevel} on the same outright.")
    if trigger is None and settings.entryConfirmation != "mss_only":
        filters.append(
            f"Require {CONFIRMATION_LABELS[settings.entryConfirmation]} using the same trigger candles. "
            "CISD closes through the first open of an opposing candle sequence. IFVG closes beyond "
            "the far edge of an opposing three-candle gap. Confirmation must occur inside the entry window "
            "by the structure-shift close and remain valid through that close."
        )
    if settings.stopBufferTicks > 0:
        filters.append(f"Add a {settings.stopBufferTicks}-tick ({settings.stopBufferTicks * 0.25:g} pt) buffer beyond the stop level.")
    if settings.breakevenAtR is not None:
        filters.append(f"Move stop to breakeven after +{settings.breakevenAtR:g}R (effective on subsequent seconds).")
    if settings.direction == "long_only":
        filters.append("Take long fades only.")
    elif settings.direction == "short_only":
        filters.append("Take short fades only.")
    if settings.maxMoveToRange is not None:
        max_pct = round(settings.maxMoveToRange * 1000) / 10
        filters.append(f"Skip when the 10-minute move is above {max_pct:g}% of range.")
    if settings.minTargetPoints is not None:
        filters.append(f"Require target distance of at least {settings.minTargetPoints:g} pts.")
    if settings.minRewardRisk > 0 and settings.targetMode != "fixed_rr":
        filters.append(f"Require at least {settings.minRewardRisk:g}R reward-to-risk.")
    if settings.maxStopRangeMultiple is not None:
        cap_pct = round(settings.maxStopRangeMultiple * 1000) / 10
        filters.append(f"Skip entries if stop distance exceeds {cap_pct:g}% of the 10-minute range.")
    if settings.minStopPoints is not None:
        if settings.minStopMode == "widen":
            filters.append(f"Widen stops tighter than {settings.minStopPoints:g} pts out to {settings.minStopPoints:g} pts.")
        else:
            filters.append(f"Skip entries if stop distance is below {settings.minStopPoints:g} pts.")
    if settings.maxStopPoints is not None:
        filters.append(f"Skip entries if stop distance exceeds {settings.maxStopPoints:g} pts.")
    filter_text = (" " + " ".join(filters)) if filters else ""
    sizing_note = (
        f"${settings.accountSizeUsd:,} reference account risking {settings.riskPercent:g}% "
        f"(${settings.accountSizeUsd * settings.riskPercent / 100:,.2f} max planned stop loss) per trade on "
        f"{settings.contract} (${multiplier}/pt · ${tick_usd:.2f}/tick); "
        "whole contracts = floor(risk budget / (stop pts × point multiplier))."
        if settings.sizingMode == "risk_percent"
        else f"{settings.contracts} fixed {settings.contract} contract(s) (${multiplier}/pt · ${tick_usd:.2f}/tick) per trade."
    )
    if settings.maxContracts is not None:
        sizing_note += f" Hard max-contract cap: {settings.maxContracts:,} {settings.contract}."
    post_note = (
        f" Replay retains up to {settings.postExitMinutes} extra minute(s) of real post-exit candles for context."
        if settings.postExitMinutes > 0
        else ""
    )
    return BacktestCreate(
        strategy=StrategySnapshot(
            name=f"{settings.contract} {window.name} · {interval}s {trigger or 'Structure Shift'}",
            version=window.strategy_id,
            parameters={"timezone": "America/New_York", "openingWindow": window.label,
                        "contextSeconds": 60,
                        **({"executionSeconds": 60 if resolution == "1-minute" else 1} if not resolution.endswith("fallback") else {}),
                        "tickSize": 0.25, "pointMultiplier": multiplier,
                        "rollRule": "CME quarterly Monday before 3rd Friday (H/M/U/Z)",
                        "swingBarsPerSide": 1, "maxTradesPerDay": 1,
                        "entryLookaheadChecks": sum(session.outcome != "unavailable" for session in coverage),
                        **settings.model_dump(exclude_none=True)},
            rules=(f"Compare the final one-minute close of the {window.label} New York window with its first open on the active CME front-month outright "
                   "and fade that move. "
                   f"Use {interval}-second trigger candles inside the entry window starting at {settings.entryStart}. "
                   f"{entry_rule} {target_rule} {stop_rule}{filter_text} "
                   f"Enter on the next {interval}-second candle if it opens between "
                   f"stop and target and entry occurs before {settings.entryEnd}. Take at most one trade per day. "
                   f"Exit at stop, target, or {settings.timedExit}, whichever comes first."),
        ),
        dataset=f"Databento GLBX.MDP3 {root} {resolution} outrights · {path.name}"[:200],
        periodStart=start.isoformat(), periodEnd=(end - timedelta(days=1)).isoformat(),
        trades=trades, sessions=coverage, pnlBasis="net" if snapshot else "gross", historical=snapshot,
        executionNotes=(f"{sizing_note} Each side deducts ${settings.feeCentsPerContractPerSide / 100:.2f}/contract "
                        f"plus {settings.slippageTicksPerSide} tick(s) (${settings.slippageTicksPerSide * tick_usd:.2f}/contract) "
                        "slippage from gross P&L. "
                        f"Chart prices show modeled {root} outright fills before cost deductions. One active front-month outright "
                        "contract is traded per session (rolling Monday before CME 3rd-Friday expiry; spreads excluded). "
                        f"Entry uses the first available open of the next {interval}-second candle. Replay source: {resolution}. "
                        "Stop gaps fill at the worse open. Target touches fill at the limit price. When both levels "
                        "are touched in a source bar and the open is between them, the stop wins. The time exit "
                        f"uses the first available open at or after {settings.timedExit}:00 (within that minute). Replay markers sit on their {interval}-second candles."
                        + (f" {MINUTE_EXECUTION_NOTE}" if "minute" in resolution else "")
                        + f"{post_note} Degraded/missing dates in condition.json are marked unavailable; empty intervals are never synthesized."),
    )


def build_month(path: Path, month: str, settings: OpeningSettings, trades: list[ClosedTrade],
                coverage: list[BacktestSession], snapshot: Optional[HistoricalRunSnapshot]) -> BacktestCreate:
    return build_run(path, [month], settings, trades, coverage, snapshot)


def execute_months(path: Path, months: list[str], settings: OpeningSettings,
                   progress: Callable[[int, int], None],
                   snapshots: dict[str, HistoricalRunSnapshot], *,
                   window: ReversalWindow = OPENING_REVERSAL, fallback: Optional[Path] = None) -> list[BacktestCreate]:
    header = archive_header(path, allow_minutes=settings.triggerSeconds >= 60)
    ordered_months = sorted(months)
    days = [day for month in ordered_months for day in scheduled_days(month)]
    all_trades: list[ClosedTrade] = []
    all_coverage: list[BacktestSession] = []
    progress(0, len(days))
    for done, (row, bar_seconds) in enumerate(replay_sessions(
        path, days, settings, header, window=window, fallback=fallback if settings.triggerSeconds >= 60 else None,
    ), 1):
        day, bars, unavailable, contract_symbol, prior, prior_issue = row
        if unavailable:
            trade = None
            session = BacktestSession(date=day.isoformat(), outcome="unavailable", reason=unavailable)
        else:
            blocked = session_regime_gate(settings.allowedRegimes, day.isoformat())
            if blocked is not None:
                trade = None
                session = BacktestSession(date=day.isoformat(), outcome="skipped", reason=blocked)
            else:
                trade, session = evaluate(day, bars, settings, contract_symbol=contract_symbol, prior=prior, prior_issue=prior_issue, window=window)
        all_coverage.append(session.model_copy(update={"sourceBarSeconds": bar_seconds}) if bars else session)
        if trade is not None:
            all_trades.append(trade)
        progress(done, len(days))
    snapshot = snapshots.get(ordered_months[0]) if snapshots else None
    if snapshot is not None:
        snapshot = snapshot.model_copy(update={
            "dataContract": choose_data_contract(archive_contracts(header), settings.contract, settings.allowProxy),
        })
    return [build_run(path, ordered_months, settings, all_trades, all_coverage, snapshot)]


def archive_fingerprint(info: stat_result) -> tuple[int, int, int, int]:
    return info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns


def run_request(path: Path, request: HistoricalRunRequest, batch_id: str,
                progress: Callable[[int, int], None], *, fallback: Optional[Path] = None) -> list[BacktestCreate]:
    size, version = archive_version(path, fallback)
    snapshots = {
        month: HistoricalRunSnapshot(batchId=batch_id, month=month, request=request,
                                     archiveSizeBytes=size, archiveModifiedAt=version)
        for month in request.months
    }
    results = execute_months(path, request.months, request.settings, progress, snapshots, window=request.reversal_window, fallback=fallback)
    if (size, version) != archive_version(path, fallback):
        raise ValueError("The dataset changed during replay. Run it again after the archive is stable.")
    return results


def replay(path: Path) -> BacktestCreate:
    meta = archive_header(path)
    roots = archive_contracts(meta)
    contract = DEFAULT_SETTINGS.contract if DEFAULT_SETTINGS.contract in roots else roots[0]
    settings = DEFAULT_SETTINGS.model_copy(update={"contract": contract})
    return execute_months(path, ["2022-06"], settings, lambda done, total: None, {})[0]


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("bars", type=Path, help="Databento GLBX.MDP3 NQ .dbn.zst archive of 1-second OHLCV bars")
    args = parser.parse_args()
    run = DeskStore().save_backtest(replay(args.bars))
    print(run.summary.model_dump_json())
    print(run.metrics.model_dump_json())


if __name__ == "__main__":
    main()
