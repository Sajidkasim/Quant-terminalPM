"""Replay the QQQ opening reversal with a five-second trigger."""

import argparse
from os import stat_result
from contextlib import closing
from dataclasses import dataclass
from datetime import date, datetime, timedelta
from decimal import Decimal, ROUND_FLOOR
from pathlib import Path

from databento_dbn import Metadata
from typing import Callable, Iterator, Literal, Optional, Union

from .backtests import (
    BacktestCreate, BacktestSession, ClosedTrade, ExitKind, HistoricalRunRequest, HistoricalRunSnapshot,
    OpeningSettings, ReplayBar, StrategySnapshot, TradeReplay, minute_of_day, month_range,
)
from .datasets import read_dbn_metadata
from .db import DeskStore
from .equity_calendar import session_close
from .execution_model import (
    CENT_SCALE, ExitConfig, TradePlan, apply_stop_buffer, compute_range_target,
    round_cent_away, simulate_bracket_exit, validate_bracket,
)
from .historical_bars import Bar, NY, PRICE_SCALE, epoch, read_bars

SYMBOL = "QQQ"
OPEN_MINUTE = 9 * 60 + 30
SIGNAL_START = 10 * 60  # Seconds after 09:30 New York time.
CUTOFF = 15 * 60
INTERVAL: Literal[5] = 5
DEFAULT_SETTINGS = OpeningSettings()


def opening_offset(clock: str) -> int:
    return (minute_of_day(clock) - OPEN_MINUTE) * 60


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
    shares: int
    sizing_note: str
    candles: dict[int, Bar]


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
        active_stop = apply_stop_buffer(raw_stop, side, settings.stopBufferCents)

        stop_err = validate_bracket(side, price, active_stop, None, stop_label)
        if stop_err:
            skip = stop_err
            continue
        risk = (price - active_stop) * side

        if settings.targetMode == "or_midpoint":
            target: Optional[int] = or_midpoint
            if target is None or (target - price) * side <= 0:
                skip = f"Price had already crossed the {settings.targetRangePercent:g}% opening range target before entry."
                continue
        elif settings.targetMode == "fixed_rr":
            rr = Decimal(str(settings.minRewardRisk))
            exact = Decimal(price) + side * Decimal(risk) * rr
            target = round_cent_away(exact, side)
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
        if settings.maxStopCents is not None and risk > settings.maxStopCents * CENT_SCALE:
            skip = f"Stop distance exceeded the ${settings.maxStopCents / 100:.2f} volatility cap."
            continue
        if (settings.maxStopRangeMultiple is not None and or_range is not None
                and Decimal(risk) > Decimal(or_range) * Decimal(str(settings.maxStopRangeMultiple))):
            pct = round(settings.maxStopRangeMultiple * 1000) / 10
            skip = f"Stop distance exceeded {pct:g}% of the 10-minute opening range."
            continue
        reward = (target - price) * side
        if settings.minTargetCents is not None and reward < settings.minTargetCents * CENT_SCALE:
            skip = f"Target distance was below the ${settings.minTargetCents / 100:.2f} minimum."
            continue
        if settings.minRewardRisk > 0 and Decimal(reward) < Decimal(risk) * Decimal(str(settings.minRewardRisk)):
            skip = f"Setup skipped: reward-to-risk was below {settings.minRewardRisk:g}R."
            continue
        return Entry(fill, offset, price, signal.reference, active_stop, target, side), ""
    return None, skip


def find_exit(seconds: dict[int, Bar], entry: Entry, settings: OpeningSettings = DEFAULT_SETTINGS) -> Exit:
    cutoff = opening_offset(settings.timedExit)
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
        ExitConfig(cutoff_second=cutoff, cutoff_label=settings.timedExit, breakeven_at_r=settings.breakevenAtR),
    )
    return Exit(outcome.second, outcome.price, outcome.kind, outcome.reason)


def plan_session(day: date, seconds: dict[int, Bar],
                 settings: OpeningSettings) -> Union[PlannedTrade, BacktestSession]:
    minutes = aggregate(seconds, 60)
    cutoff = opening_offset(settings.timedExit)
    if any(offset not in minutes for offset in range(0, cutoff, 60)) or cutoff not in seconds:
        return BacktestSession(date=day.isoformat(), outcome="unavailable",
                               reason=f"Missing a required minute candle or the {settings.timedExit}:00 exit bar.")
    plan = plan_entry(day, seconds, minutes, settings)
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
        candidate = plan_entry(day, prefix, aggregate(prefix, 60), settings)
        if isinstance(candidate, PlannedTrade):
            observed = (candidate.entry, candidate.shares)
            break
    full_decision = (plan.entry, plan.shares) if isinstance(plan, PlannedTrade) else None
    if observed != full_decision:
        raise ValueError(f"Entry lookahead check failed on {day}: chronological signal replay changed the plan.")
    if full_decision is None:
        entry_end = opening_offset(settings.entryEnd)
        prefix = {offset: bar for offset, bar in seconds.items() if offset < entry_end}
        if plan_entry(day, prefix, aggregate(prefix, 60), settings) != plan:
            raise ValueError(f"Entry lookahead check failed on {day}: later bars changed a skipped session.")
    return plan


def plan_entry(day: date, seconds: dict[int, Bar], minutes: dict[int, Bar],
               settings: OpeningSettings) -> Union[PlannedTrade, BacktestSession]:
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
    or_target = compute_range_target(or_low, or_high, side, settings.targetRangePercent)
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

    risk_per_share = (entry.price - entry.stop) * side
    if settings.sizingMode == "risk_percent":
        risk_budget_cents = (
            Decimal(settings.accountSizeUsd) * Decimal(100) * Decimal(str(settings.riskPercent)) / Decimal(100)
        )
        trade_shares = int((risk_budget_cents * CENT_SCALE / Decimal(risk_per_share)).to_integral_value(rounding=ROUND_FLOOR))
        if trade_shares < 1:
            return BacktestSession(
                date=day.isoformat(),
                outcome="skipped",
                reason=f"Stop risk (${risk_per_share / PRICE_SCALE:.2f}/sh) exceeded the ${float(risk_budget_cents) / 100:,.2f} risk budget.",
            )
    else:
        trade_shares = settings.shares

    sizing_note = ""
    if settings.buyingPowerUsd is not None:
        affordable_shares = settings.buyingPowerUsd * PRICE_SCALE // entry.price
        if affordable_shares == 0:
            return BacktestSession(
                date=day.isoformat(), outcome="skipped",
                reason=f"Buying power (${settings.buyingPowerUsd:,}) could not cover one QQQ share.",
            )
        if affordable_shares < trade_shares:
            sizing_note = f" Buying power capped the position from {trade_shares:,} to {affordable_shares:,} shares."
            trade_shares = affordable_shares

    return PlannedTrade(entry, trade_shares, sizing_note, candles)


def evaluate(day: date, seconds: dict[int, Bar],
             settings: OpeningSettings = DEFAULT_SETTINGS) -> tuple[Optional[ClosedTrade], BacktestSession]:
    planned = plan_session(day, seconds, settings)
    if isinstance(planned, BacktestSession):
        return None, planned
    close = find_exit(seconds, planned.entry, settings)
    return record_trade(day, planned, close, settings)


def record_trade(day: date, planned: PlannedTrade,
                 close: Exit, settings: OpeningSettings, *, native_entry_at: Optional[float] = None,
                 native_exit_at: Optional[float] = None) -> tuple[ClosedTrade, BacktestSession]:
    entry = planned.entry
    trade_shares = planned.shares
    side = entry.side
    interval = settings.triggerSeconds
    opened_at = epoch(day, OPEN_MINUTE)
    entry_bucket = entry.second - entry.second % interval
    exit_bucket = close.second - close.second % interval
    replay_end_bucket = exit_bucket + settings.postExitMinutes * 60
    direction = "Long" if side > 0 else "Short"
    relation = "above" if side > 0 else "below"
    reason = (f"{direction}: {interval}-second candle closed {relation} the confirmed swing at "
              f"${entry.reference / PRICE_SCALE:.2f}. {close.reason}{planned.sizing_note}")
    gross = round(Decimal((close.price - entry.price) * side * trade_shares) / CENT_SCALE)
    cost = 2 * (settings.feeCentsPerOrder + settings.slippageCentsPerSharePerSide * trade_shares)
    trade = ClosedTrade(
        symbol=SYMBOL, reason=reason,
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
            shares=trade_shares,
            bars=[ReplayBar(time=opened_at + offset, open=bar.open / PRICE_SCALE, high=bar.high / PRICE_SCALE,
                            low=bar.low / PRICE_SCALE, close=bar.close / PRICE_SCALE)
                  for offset, bar in planned.candles.items() if offset <= replay_end_bucket],
        ),
    )
    return trade, BacktestSession(date=day.isoformat(), outcome="traded", reason=reason)


def archive_header(path: Path) -> Metadata:
    header = read_dbn_metadata(path, ".dbn.zst")
    if (header.dataset != "XNAS.ITCH" or str(header.schema) != "ohlcv-1s"
            or str(header.stype_in) != "raw_symbol" or str(header.stype_out) != "instrument_id"
            or not header.mappings.get(SYMBOL)):
        raise ValueError("Use a Databento XNAS.ITCH QQQ archive with 1-second OHLCV and instrument mappings.")
    return header


def scheduled_days(month: str) -> list[date]:
    first, end = month_range(month)
    days = (first + timedelta(days=offset) for offset in range((end - first).days))
    return [day for day in days if session_close(day)]


def read_sessions(path: Path, days: list[date], settings: OpeningSettings,
                  header: Metadata) -> Iterator[tuple[date, dict[int, Bar], str]]:
    mappings = header.mappings[SYMBOL]
    cutoff = opening_offset(settings.timedExit)
    with closing(read_bars(path)) as records:
        pending = next(records, None)
        for day in days:
            opening = epoch(day, OPEN_MINUTE)
            close_minute = session_close(day)
            if close_minute is None or minute_of_day(settings.timedExit) > close_minute:
                yield day, {}, "The scheduled early close precedes the configured cutoff."
                continue
            session_end = epoch(day, close_minute) + settings.triggerSeconds
            stop_reading = min(
                session_end,
                opening + cutoff + settings.postExitMinutes * 60 + settings.triggerSeconds,
            )
            ids = {int(mapping["symbol"]) for mapping in mappings
                   if mapping["start_date"] <= day < mapping["end_date"]}
            if len(ids) > 1:
                raise ValueError(f"Conflicting QQQ instrument IDs for {day}.")
            if not ids:
                yield day, {}, "The archive has no QQQ instrument mapping for this session."
                continue
            bars: dict[int, Bar] = {}
            while pending is not None and pending.ts_event < stop_reading * PRICE_SCALE:
                second = pending.ts_event // PRICE_SCALE
                if second >= opening and pending.instrument_id in ids:
                    offset = second - opening
                    if offset in bars:
                        raise ValueError(f"Duplicate QQQ bar at {datetime.fromtimestamp(second, NY).isoformat()}.")
                    bars[offset] = Bar(pending.open, pending.high, pending.low, pending.close)
                pending = next(records, None)
            yield day, bars, ""


def build_month(path: Path, month: str, settings: OpeningSettings, trades: list[ClosedTrade],
                coverage: list[BacktestSession], snapshot: Optional[HistoricalRunSnapshot]) -> BacktestCreate:
    start, end = month_range(month)
    interval = settings.triggerSeconds
    stop_rule = {
        "morning_extreme": "Use the completed morning low (for longs) or high (for shorts) through the signal candle as the stop.",
        "structure_swing": f"Use the latest confirmed opposite {interval}-second swing (falling back to the morning extreme) as the stop.",
        "reference_candle": f"Use the {settings.stopReference} minute high for a short stop and the low for a long stop.",
    }[settings.stopMode]
    target_rule = {
        "or_midpoint": f"Target {settings.targetRangePercent:g}% across the 09:30–09:40 opening range.",
        "fixed_rr": f"Target a fixed {settings.minRewardRisk:g}R multiple of the stop distance.",
        "opening_open": "Target the 09:30 opening price.",
        "nearest_swing": "Target the closest already-confirmed morning swing in the trade direction beyond the signal close.",
    }[settings.targetMode]
    filters = []
    if settings.stopBufferCents > 0:
        filters.append(f"Add a {settings.stopBufferCents}¢ buffer beyond the stop level.")
    if settings.breakevenAtR is not None:
        filters.append(f"Move stop to breakeven after +{settings.breakevenAtR:g}R (effective on subsequent seconds).")
    if settings.direction == "long_only":
        filters.append("Take long fades only.")
    elif settings.direction == "short_only":
        filters.append("Take short fades only.")
    if settings.maxMoveToRange is not None:
        max_pct = round(settings.maxMoveToRange * 1000) / 10
        filters.append(f"Skip trend-drive opens with 10-min move above {max_pct:g}% of range.")
    if settings.minTargetCents is not None:
        filters.append(f"Require target distance of at least ${settings.minTargetCents / 100:.2f}.")
    if settings.minRewardRisk > 0 and settings.targetMode != "fixed_rr":
        filters.append(f"Require at least {settings.minRewardRisk:g}R reward-to-risk.")
    if settings.maxStopRangeMultiple is not None:
        cap_pct = round(settings.maxStopRangeMultiple * 1000) / 10
        filters.append(f"Skip entries if stop distance exceeds {cap_pct:g}% of the 10-minute range.")
    if settings.maxStopCents is not None:
        filters.append(f"Skip entries if stop distance exceeds ${settings.maxStopCents / 100:.2f}.")
    filter_text = (" " + " ".join(filters)) if filters else ""
    sizing_note = (
        f"${settings.accountSizeUsd:,} reference account risking {settings.riskPercent:g}% "
        f"(${settings.accountSizeUsd * settings.riskPercent / 100:,.2f} max planned stop loss) per trade; "
        "whole shares = floor(risk budget / stop distance per share)."
        if settings.sizingMode == "risk_percent"
        else f"{settings.shares} fixed QQQ share(s) per trade."
    )
    if settings.buyingPowerUsd is not None:
        sizing_note += (
            f" Maximum opening position value: ${settings.buyingPowerUsd:,} on either side. "
            "Share count is capped at buying power divided by the modeled entry price, rounded down. "
            "Costs and gaps are modeled separately."
        )
    post_note = (
        f" Replay retains up to {settings.postExitMinutes} extra minute(s) of real post-exit candles for context."
        if settings.postExitMinutes > 0
        else ""
    )
    return BacktestCreate(
        strategy=StrategySnapshot(
            name=f"QQQ Opening Reversal · {interval}s Structure Shift", version="qqq-opening-structure-shift-v1",
            parameters={"timezone": "America/New_York", "openingWindow": "09:30–09:40",
                        "contextSeconds": 60, "executionSeconds": 1,
                        "swingBarsPerSide": 1, "maxTradesPerDay": 1,
                        "entryLookaheadChecks": sum(session.outcome != "unavailable" for session in coverage),
                        **settings.model_dump(exclude_none=True)},
            rules=("Compare the 09:39 one-minute close with the 09:30 open and fade that move. "
                   f"Starting with the {settings.entryStart} {interval}-second candle, look for a close through "
                   "the last confirmed swing: below the swing low for a short or above the swing high for a long. "
                   "A swing must be strictly above or below its two adjacent consecutive candles and is known "
                   f"when the right candle closes. {target_rule} {stop_rule}{filter_text} "
                   f"Enter on the next {interval}-second candle if it opens between "
                   f"stop and target and entry occurs before {settings.entryEnd}. Take at most one trade per day. "
                   f"Exit at stop, target, or {settings.timedExit}, whichever comes first."),
        ),
        dataset=f"Databento XNAS.ITCH QQQ 1-second OHLCV · {path.name}"[:200],
        periodStart=start.isoformat(), periodEnd=(end - timedelta(days=1)).isoformat(),
        trades=trades, sessions=coverage, pnlBasis="net" if snapshot else "gross", historical=snapshot,
        executionNotes=(f"{sizing_note} Each side deducts {settings.feeCentsPerOrder}¢ per order "
                        f"plus {settings.slippageCentsPerSharePerSide}¢ slippage per share from gross P&L. "
                        "Chart prices show the modeled fills before cost deductions. Entry uses the first "
                        f"trade open of the next {interval}-second candle. One-second OHLC evaluates stops and targets. "
                        "Stop gaps fill at the worse open. Target touches fill at the limit price. When both levels "
                        "are touched within a second and the open is between them, the stop wins. The time exit "
                        f"uses the {settings.timedExit}:00 open. Replay markers sit on their {interval}-second candles."
                        f"{post_note} Empty intervals have no candles and are not filled with synthetic prices."),
    )


def execute_months(path: Path, months: list[str], settings: OpeningSettings,
                   progress: Callable[[int, int], None],
                   snapshots: dict[str, HistoricalRunSnapshot]) -> list[BacktestCreate]:
    header = archive_header(path)
    days = [day for month in months for day in scheduled_days(month)]
    trades: dict[str, list[ClosedTrade]] = {month: [] for month in months}
    coverage: dict[str, list[BacktestSession]] = {month: [] for month in months}
    progress(0, len(days))
    for done, (day, bars, unavailable) in enumerate(read_sessions(path, days, settings, header), 1):
        month = day.isoformat()[:7]
        if unavailable:
            trade = None
            session = BacktestSession(date=day.isoformat(), outcome="unavailable", reason=unavailable)
        else:
            trade, session = evaluate(day, bars, settings)
        coverage[month].append(session)
        if trade is not None:
            trades[month].append(trade)
        progress(done, len(days))
    return [build_month(path, month, settings, trades[month], coverage[month], snapshots.get(month))
            for month in months]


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
    return execute_months(path, ["2025-01"], DEFAULT_SETTINGS, lambda done, total: None, {})[0]


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("bars", type=Path, help="Databento QQQ .dbn.zst archive of 1-second OHLCV bars")
    args = parser.parse_args()
    run = DeskStore().save_backtest(replay(args.bars))
    print(run.summary.model_dump_json())
    print(run.metrics.model_dump_json())


if __name__ == "__main__":
    main()
