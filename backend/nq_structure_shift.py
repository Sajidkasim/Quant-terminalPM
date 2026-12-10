"""Replay the CME NQ / MNQ opening reversal with a 5s–60s structure-shift trigger on 1-second outright bars."""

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
    BacktestCreate, BacktestSession, CONTRACT_MULTIPLIERS, ClosedTrade, ExitKind,
    HistoricalRunRequest, HistoricalRunSnapshot, OpeningSettings, ReplayBar,
    StrategySnapshot, TradeReplay, minute_of_day, month_range,
)
from .datasets import read_dbn_metadata
from .db import DeskStore
from .equity_calendar import session_close
from .execution_model import (
    CENT_SCALE, ExitConfig, NQ_TICK_SCALE, TradePlan, apply_stop_buffer_ticks,
    compute_range_target, round_tick_away, simulate_bracket_exit, validate_bracket,
)
from .historical_bars import Bar, NY, PRICE_SCALE, epoch, read_bars

SUPPORTED_PARENTS = ("NQ.FUT", "MNQ.FUT")
SUPPORTED_CONTINUOUS = ("NQ.v.0", "MNQ.v.0", "NQ.c.0", "MNQ.c.0")
QUARTERLY_CODES = ((3, "H"), (6, "M"), (9, "U"), (12, "Z"))
OPEN_MINUTE = 9 * 60 + 30
SIGNAL_START = 10 * 60  # Seconds after 09:30 New York time.
CUTOFF = 15 * 60
CUTOFF_FALLBACK_SECONDS = 60
INTERVAL: Literal[5] = 5
DEFAULT_SETTINGS = OpeningSettings()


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
    if len(available) == 1 and allow_proxy:
        return available[0]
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


@dataclass(frozen=True)
class Exit:
    second: int
    price: int
    kind: ExitKind
    reason: str


@dataclass(frozen=True)
class PlannedTrade:
    entry: Entry
    contracts: int
    sizing_note: str
    candles: dict[int, Bar]
    contract_symbol: str = "NQ"
    cutoff_second: int = CUTOFF


def aggregate(seconds: dict[int, Bar], interval: int) -> dict[int, Bar]:
    candles: dict[int, Bar] = {}
    for second, source in sorted(seconds.items()):
        bucket = second - second % interval
        first = candles.get(bucket)
        candles[bucket] = source if first is None else Bar(
            first.open, max(first.high, source.high), min(first.low, source.low), source.close,
        )
    return candles


@dataclass(frozen=True)
class StructureSignal:
    offset: int
    reference: int
    morning_extreme: Optional[int]
    opposite_swing: Optional[int]
    target_swing: Optional[int]


def structure_signals(candles: dict[int, Bar], side: int, settings: OpeningSettings) -> Iterator[StructureSignal]:
    def swing_price(bar: Bar) -> int:
        return bar.high if side > 0 else bar.low

    def opp_price(bar: Bar) -> int:
        return bar.low if side > 0 else bar.high

    interval = settings.triggerSeconds
    swings: list[int] = []
    opp_swings: list[int] = []
    morning_extreme: Optional[int] = None
    first_signal = opening_offset(settings.entryStart)
    last_entry = opening_offset(settings.entryEnd)
    for offset in range(0, last_entry - interval, interval):
        current = candles.get(offset)
        if current is not None:
            ext = opp_price(current)
            if morning_extreme is None or (ext - morning_extreme) * side < 0:
                morning_extreme = ext
        if offset < 2 * interval:
            continue
        left = candles.get(offset - 2 * interval)
        previous = candles.get(offset - interval)
        if previous is None or current is None:
            continue
        if left is not None:
            level = swing_price(previous)
            if (level - swing_price(left)) * side > 0 and (level - swing_price(current)) * side > 0:
                swings.append(level)
            opp_level = opp_price(previous)
            if (opp_level - opp_price(left)) * side < 0 and (opp_level - opp_price(current)) * side < 0:
                opp_swings.append(opp_level)
        if offset < first_signal or not swings:
            continue
        reference = swings[-1]
        if (previous.close - reference) * side > 0 or (current.close - reference) * side <= 0:
            continue
        target_swing = min(
            (level for level in swings if (level - current.close) * side > 0),
            key=lambda level: (level - current.close) * side,
            default=None,
        )
        yield StructureSignal(offset, reference, morning_extreme,
                              opp_swings[-1] if opp_swings else None, target_swing)


def find_entry(seconds: dict[int, Bar], candles: dict[int, Bar], side: int, stop: int,
               settings: OpeningSettings = DEFAULT_SETTINGS,
               opening_open: Optional[int] = None,
               or_midpoint: Optional[int] = None,
               or_range: Optional[int] = None) -> tuple[Optional[Entry], str]:
    interval = settings.triggerSeconds
    skip = f"No {interval}-second close broke the last confirmed swing in the reversal direction."
    for signal in structure_signals(candles, side, settings):
        offset = signal.offset
        fill = next((second for second in range(offset + interval, offset + 2 * interval) if second in seconds), None)
        if fill is None:
            skip = f"A reversal close broke structure, but the next {interval}-second candle had no trades for entry."
            continue
        price = seconds[fill].open
        if settings.stopMode == "morning_extreme":
            raw_stop = signal.morning_extreme if signal.morning_extreme is not None else stop
            stop_label = "morning extreme"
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
                skip = f"Price had already crossed the {settings.targetRangePercent:g}% opening range target before entry."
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
                skip = "The 09:30 open was already passed before entry."
                continue
        else:
            target = signal.target_swing
            if target is None:
                skip = "A reversal close broke structure, but there was no confirmed swing beyond it to target."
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
            skip = f"Stop distance exceeded {pct:g}% of the 10-minute opening range."
            continue
        reward = (target - price) * side
        if settings.minTargetPoints is not None and Decimal(reward) < Decimal(str(settings.minTargetPoints)) * PRICE_SCALE:
            skip = f"Target distance was below the {settings.minTargetPoints:g}-point minimum."
            continue
        if settings.minRewardRisk > 0 and Decimal(reward) < Decimal(risk) * Decimal(str(settings.minRewardRisk)):
            skip = f"Setup skipped: reward-to-risk was below {settings.minRewardRisk:g}R."
            continue
        return Entry(fill, offset, price, signal.reference, active_stop, target, side), ""
    return None, skip


def find_exit(seconds: dict[int, Bar], entry: Entry, settings: OpeningSettings = DEFAULT_SETTINGS,
              cutoff_second: Optional[int] = None) -> Exit:
    scheduled_cutoff = opening_offset(settings.timedExit)
    cutoff = scheduled_cutoff if cutoff_second is None else cutoff_second
    cutoff_label = settings.timedExit
    if cutoff > scheduled_cutoff:
        extra = cutoff - scheduled_cutoff
        cutoff_label = f"{settings.timedExit}:{extra:02d}"
    stop_name = {
        "morning_extreme": "morning extreme",
        "structure_swing": "structure swing",
        "reference_candle": settings.stopReference,
    }[settings.stopMode]
    target_name = {
        "or_midpoint": f"{settings.targetRangePercent:g}% opening range target",
        "fixed_rr": f"{settings.minRewardRisk:g}R target",
        "opening_open": "09:30 open target",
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
    return Exit(outcome.second, outcome.price, outcome.kind, outcome.reason)


def plan_session(day: date, seconds: dict[int, Bar],
                 settings: OpeningSettings,
                 contract_symbol: str = "NQ") -> Union[PlannedTrade, BacktestSession]:
    minutes = aggregate(seconds, 60)
    scheduled_cutoff = opening_offset(settings.timedExit)
    actual_cutoff = resolve_cutoff_second(seconds, scheduled_cutoff)
    if any(offset not in minutes for offset in range(0, scheduled_cutoff, 60)) or actual_cutoff is None:
        return BacktestSession(date=day.isoformat(), outcome="unavailable",
                               reason=f"Missing a required minute candle or any trade during the {settings.timedExit} cutoff minute.")
    plan = plan_entry(day, seconds, minutes, settings, contract_symbol=contract_symbol)
    # Locate signals using completed candles independently from the full-session decision.
    # Re-evaluate through the opening print of each candidate entry candle, in order.
    interval = settings.triggerSeconds
    candles = aggregate(seconds, interval)
    move = minutes[SIGNAL_START - 60].close - minutes[0].open
    side = -1 if move > 0 else 1
    observed = None
    for signal in structure_signals(candles, side, settings):
        next_bar = signal.offset + interval
        through_signal = {offset: bar for offset, bar in candles.items() if offset < next_bar}
        if signal not in structure_signals(through_signal, side, settings):
            raise ValueError(f"Signal lookahead check failed on {day}: later candles changed the structure shift.")
        fill = next((second for second in range(next_bar, next_bar + interval) if second in seconds), None)
        if fill is None:
            continue
        opening_price = seconds[fill].open
        prefix = {offset: bar for offset, bar in seconds.items() if offset < fill}
        prefix[fill] = Bar(opening_price, opening_price, opening_price, opening_price)
        candidate = plan_entry(day, prefix, aggregate(prefix, 60), settings, contract_symbol=contract_symbol)
        if isinstance(candidate, PlannedTrade):
            observed = (candidate.entry, candidate.contracts)
            break
    full_decision = (plan.entry, plan.contracts) if isinstance(plan, PlannedTrade) else None
    if observed != full_decision:
        raise ValueError(f"Entry lookahead check failed on {day}: chronological signal replay changed the plan.")
    if full_decision is None:
        entry_end = opening_offset(settings.entryEnd)
        prefix = {offset: bar for offset, bar in seconds.items() if offset < entry_end}
        if plan_entry(day, prefix, aggregate(prefix, 60), settings, contract_symbol=contract_symbol) != plan:
            raise ValueError(f"Entry lookahead check failed on {day}: later bars changed a skipped session.")
        return plan
    assert isinstance(plan, PlannedTrade)
    return replace(plan, cutoff_second=actual_cutoff)


def plan_entry(day: date, seconds: dict[int, Bar], minutes: dict[int, Bar],
               settings: OpeningSettings,
               contract_symbol: str = "NQ") -> Union[PlannedTrade, BacktestSession]:
    stop_offset = opening_offset(settings.stopReference)
    move = minutes[SIGNAL_START - 60].close - minutes[0].open
    if not move:
        return BacktestSession(date=day.isoformat(), outcome="skipped", reason="Opening move was flat.")
    or_high = max(minutes[m].high for m in range(0, SIGNAL_START, 60))
    or_low = min(minutes[m].low for m in range(0, SIGNAL_START, 60))
    or_range = or_high - or_low

    if settings.maxMoveToRange is not None and or_range > 0:
        ratio = Decimal(abs(move)) / Decimal(or_range)
        if ratio > Decimal(str(settings.maxMoveToRange)):
            max_pct = round(settings.maxMoveToRange * 1000) / 10
            return BacktestSession(
                date=day.isoformat(), outcome="skipped",
                reason=f"Trend-drive open skipped (10-min move was {float(ratio) * 100:.0f}% of range, max {max_pct:g}%).",
            )

    side = -1 if move > 0 else 1
    or_target = compute_range_target(or_low, or_high, side, settings.targetRangePercent, tick_scale=NQ_TICK_SCALE)
    if settings.direction == "long_only" and side < 0:
        return BacktestSession(date=day.isoformat(), outcome="skipped", reason="Short fade skipped (direction is long only).")
    if settings.direction == "short_only" and side > 0:
        return BacktestSession(date=day.isoformat(), outcome="skipped", reason="Long fade skipped (direction is short only).")

    interval = settings.triggerSeconds
    candles = aggregate(seconds, interval)
    stop = minutes[stop_offset].low if side > 0 else minutes[stop_offset].high
    entry, skip = find_entry(
        seconds, candles, side, stop, settings,
        opening_open=minutes[0].open, or_midpoint=or_target, or_range=or_range,
    )
    if entry is None:
        return BacktestSession(date=day.isoformat(), outcome="skipped", reason=skip)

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

    return PlannedTrade(entry, trade_contracts, sizing_note, candles, contract_symbol=contract_symbol)


def evaluate(day: date, seconds: dict[int, Bar],
             settings: OpeningSettings = DEFAULT_SETTINGS,
             contract_symbol: str = "NQ") -> tuple[Optional[ClosedTrade], BacktestSession]:
    planned = plan_session(day, seconds, settings, contract_symbol=contract_symbol)
    if isinstance(planned, BacktestSession):
        return None, planned
    close = find_exit(seconds, planned.entry, settings, cutoff_second=planned.cutoff_second)
    return record_trade(day, planned, close, settings)


def record_trade(day: date, planned: PlannedTrade,
                 close: Exit, settings: OpeningSettings, *, native_entry_at: Optional[float] = None,
                 native_exit_at: Optional[float] = None) -> tuple[ClosedTrade, BacktestSession]:
    entry = planned.entry
    trade_contracts = planned.contracts
    multiplier = CONTRACT_MULTIPLIERS[settings.contract]
    side = entry.side
    interval = settings.triggerSeconds
    opened_at = epoch(day, OPEN_MINUTE)
    entry_bucket = entry.second - entry.second % interval
    exit_bucket = close.second - close.second % interval
    replay_end_bucket = exit_bucket + settings.postExitMinutes * 60
    direction = "Long" if side > 0 else "Short"
    relation = "above" if side > 0 else "below"
    reason = (f"{direction} {trade_contracts} {settings.contract} ({planned.contract_symbol}): "
              f"{interval}-second candle closed {relation} the confirmed swing at "
              f"{entry.reference / PRICE_SCALE:,.2f}. {close.reason}{planned.sizing_note}")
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
            modeledEntryAt=opened_at + entry.second, modeledExitAt=opened_at + close.second,
            nativeEntryAt=native_entry_at, nativeExitAt=native_exit_at,
            entryPrice=entry.price / PRICE_SCALE, stopPrice=entry.stop / PRICE_SCALE,
            targetPrice=entry.target / PRICE_SCALE, exitPrice=close.price / PRICE_SCALE, exitKind=close.kind,
            shares=trade_contracts, pointMultiplier=multiplier,
            bars=[ReplayBar(time=opened_at + offset, open=bar.open / PRICE_SCALE, high=bar.high / PRICE_SCALE,
                            low=bar.low / PRICE_SCALE, close=bar.close / PRICE_SCALE)
                  for offset, bar in planned.candles.items() if offset <= replay_end_bucket],
        ),
    )
    return trade, BacktestSession(date=day.isoformat(), outcome="traded", reason=reason)


def archive_header(path: Path) -> Metadata:
    header = read_dbn_metadata(path, ".dbn.zst")
    stype = str(header.stype_in)
    valid_parent = stype == "parent" and any(sym in header.symbols for sym in SUPPORTED_PARENTS)
    valid_cont = stype == "continuous" and any(sym in header.symbols for sym in SUPPORTED_CONTINUOUS)
    if (header.dataset != "GLBX.MDP3" or str(header.schema) != "ohlcv-1s"
            or str(header.stype_out) != "instrument_id"
            or not (valid_parent or valid_cont)
            or not header.mappings):
        raise ValueError("Use a Databento GLBX.MDP3 NQ/MNQ archive with 1-second OHLCV and instrument mappings.")
    return header


def scheduled_days(month: str) -> list[date]:
    first, end = month_range(month)
    days = (first + timedelta(days=offset) for offset in range((end - first).days))
    return [day for day in days if session_close(day)]


def read_sessions(path: Path, days: list[date], settings: OpeningSettings,
                  header: Metadata) -> Iterator[tuple[date, dict[int, Bar], str, str]]:
    """Yield (day, second_bars, unavailable_reason, contract_symbol) for each scheduled session."""
    cutoff = opening_offset(settings.timedExit)
    degraded_dates = load_degraded_dates(path)
    data_contract = choose_data_contract(archive_contracts(header), settings.contract, settings.allowProxy)
    with closing(read_bars(path)) as records:
        pending = next(records, None)
        for day in days:
            if day.isoformat() in degraded_dates:
                yield day, {}, "Databento marked this session degraded or missing in condition.json.", ""
                continue
            opening = epoch(day, OPEN_MINUTE)
            close_minute = session_close(day)
            if close_minute is None or minute_of_day(settings.timedExit) > close_minute:
                yield day, {}, "The scheduled early close precedes the configured cutoff.", ""
                continue
            contract_symbol, inst_id, err = resolve_contract_for_day(header, day, data_contract)
            if err or inst_id is None:
                yield day, {}, err or "The archive has no front-month NQ instrument mapping for this session.", contract_symbol or ""
                continue
            session_end = epoch(day, close_minute) + settings.triggerSeconds
            stop_reading = min(
                session_end,
                opening + cutoff + max(CUTOFF_FALLBACK_SECONDS, settings.postExitMinutes * 60) + settings.triggerSeconds,
            )
            bars: dict[int, Bar] = {}
            while pending is not None and pending.ts_event < stop_reading * PRICE_SCALE:
                second = pending.ts_event // PRICE_SCALE
                if second >= opening and pending.instrument_id == inst_id:
                    offset = second - opening
                    if offset in bars:
                        raise ValueError(f"Duplicate {contract_symbol} bar at {datetime.fromtimestamp(second, NY).isoformat()}.")
                    bars[offset] = Bar(pending.open, pending.high, pending.low, pending.close)
                pending = next(records, None)
            yield day, bars, "", contract_symbol or "NQ"


def build_run(path: Path, months: list[str], settings: OpeningSettings, trades: list[ClosedTrade],
              coverage: list[BacktestSession], snapshot: Optional[HistoricalRunSnapshot]) -> BacktestCreate:
    ordered_months = sorted(months)
    start = month_range(ordered_months[0])[0]
    end = month_range(ordered_months[-1])[1]
    interval = settings.triggerSeconds
    multiplier = CONTRACT_MULTIPLIERS[settings.contract]
    tick_usd = 0.25 * multiplier
    stop_rule = {
        "morning_extreme": "Use the completed morning low (for longs) or high (for shorts) through the signal candle as the stop.",
        "structure_swing": f"Use the latest confirmed opposite {interval}-second swing (falling back to the morning extreme) as the stop.",
        "reference_candle": f"Use the {settings.stopReference} minute high for a short stop and the low for a long stop.",
    }[settings.stopMode]
    target_rule = {
        "or_midpoint": f"Target {settings.targetRangePercent:g}% across the 09:30–09:40 opening range (snapped to 0.25-pt ticks).",
        "fixed_rr": f"Target a fixed {settings.minRewardRisk:g}R multiple of the stop distance (rounded away to 0.25-pt ticks).",
        "opening_open": "Target the 09:30 opening price.",
        "nearest_swing": "Target the closest already-confirmed morning swing in the trade direction beyond the signal close.",
    }[settings.targetMode]
    filters = []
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
        filters.append(f"Skip trend-drive opens with 10-min move above {max_pct:g}% of range.")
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
            name=f"{settings.contract} Opening Reversal · {interval}s Structure Shift",
            version="nq-opening-structure-shift-v1",
            parameters={"timezone": "America/New_York", "openingWindow": "09:30–09:40",
                        "contextSeconds": 60, "executionSeconds": 1,
                        "tickSize": 0.25, "pointMultiplier": multiplier,
                        "rollRule": "CME quarterly Monday before 3rd Friday (H/M/U/Z)",
                        "swingBarsPerSide": 1, "maxTradesPerDay": 1,
                        "entryLookaheadChecks": sum(session.outcome != "unavailable" for session in coverage),
                        **settings.model_dump(exclude_none=True)},
            rules=("Compare the 09:39 one-minute close with the 09:30 open on the active CME front-month NQ outright contract "
                   "and fade that move. "
                   f"Starting with the {settings.entryStart} {interval}-second candle, look for a close through "
                   "the last confirmed swing: below the swing low for a short or above the swing high for a long. "
                   "A swing must be strictly above or below its two adjacent consecutive candles and is known "
                   f"when the right candle closes. {target_rule} {stop_rule}{filter_text} "
                   f"Enter on the next {interval}-second candle if it opens between "
                   f"stop and target and entry occurs before {settings.entryEnd}. Take at most one trade per day. "
                   f"Exit at stop, target, or {settings.timedExit}, whichever comes first."),
        ),
        dataset=f"Databento GLBX.MDP3 NQ 1-second outrights · {path.name}"[:200],
        periodStart=start.isoformat(), periodEnd=(end - timedelta(days=1)).isoformat(),
        trades=trades, sessions=coverage, pnlBasis="net" if snapshot else "gross", historical=snapshot,
        executionNotes=(f"{sizing_note} Each side deducts ${settings.feeCentsPerContractPerSide / 100:.2f}/contract "
                        f"plus {settings.slippageTicksPerSide} tick(s) (${settings.slippageTicksPerSide * tick_usd:.2f}/contract) "
                        "slippage from gross P&L. "
                        "Chart prices show modeled NQ outright fills before cost deductions. One active front-month outright "
                        "contract is traded per session (rolling Monday before CME 3rd-Friday expiry; spreads excluded). "
                        f"Entry uses the first trade open of the next {interval}-second candle. One-second OHLC evaluates stops and targets. "
                        "Stop gaps fill at the worse open. Target touches fill at the limit price. When both levels "
                        "are touched within a second and the open is between them, the stop wins. The time exit "
                        f"uses the first traded second at or after {settings.timedExit}:00 (within that minute). Replay markers sit on their {interval}-second candles."
                        f"{post_note} Degraded/missing dates in condition.json are marked unavailable; empty intervals are never synthesized."),
    )


def build_month(path: Path, month: str, settings: OpeningSettings, trades: list[ClosedTrade],
                coverage: list[BacktestSession], snapshot: Optional[HistoricalRunSnapshot]) -> BacktestCreate:
    return build_run(path, [month], settings, trades, coverage, snapshot)


def execute_months(path: Path, months: list[str], settings: OpeningSettings,
                   progress: Callable[[int, int], None],
                   snapshots: dict[str, HistoricalRunSnapshot]) -> list[BacktestCreate]:
    header = archive_header(path)
    ordered_months = sorted(months)
    days = [day for month in ordered_months for day in scheduled_days(month)]
    all_trades: list[ClosedTrade] = []
    all_coverage: list[BacktestSession] = []
    progress(0, len(days))
    for done, (day, bars, unavailable, contract_symbol) in enumerate(read_sessions(path, days, settings, header), 1):
        if unavailable:
            trade = None
            session = BacktestSession(date=day.isoformat(), outcome="unavailable", reason=unavailable)
        else:
            trade, session = evaluate(day, bars, settings, contract_symbol=contract_symbol)
        all_coverage.append(session)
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
                progress: Callable[[int, int], None]) -> list[BacktestCreate]:
    before = path.stat()
    snapshots = {
        month: HistoricalRunSnapshot(batchId=batch_id, month=month, request=request,
                                     archiveSizeBytes=before.st_size, archiveModifiedAt=str(before.st_mtime_ns))
        for month in request.months
    }
    results = execute_months(path, request.months, request.settings, progress, snapshots)
    if archive_fingerprint(before) != archive_fingerprint(path.stat()):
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
