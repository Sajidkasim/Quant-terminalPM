"""Trade reactions to Fibonacci bands drawn on completed higher-timeframe rejection wicks."""

from dataclasses import dataclass
from datetime import date
from decimal import Decimal
from pathlib import Path
from typing import Callable, Optional

from .backtests import (
    CONTRACT_MULTIPLIERS, QUADRANT_ID, BacktestCreate, BacktestSession, ClosedTrade,
    HistoricalRunRequest, HistoricalRunSnapshot, OpeningSettings, QuadrantSettings,
    QuadrantTrace, StrategySnapshot, month_range,
)
from .equity_calendar import session_close
from .eth_sessions import DAY, Candle, Session, calendar, sessions
from .execution_model import (
    ExitConfig, ExitOutcome, NQ_TICK_SCALE, TradePlan, apply_stop_buffer_ticks,
    round_tick_away, scan_bracket, validate_bracket,
)
from .historical_bars import PRICE_SCALE, epoch
from .htf_signals import Structure
from .market_regime import session_regime_gate
from .replay_data import MINUTE_EXECUTION_NOTE, archive_version, replay_source_label
from .nq_structure_shift import (
    Entry, Exit, PlannedTrade, archive_contracts, archive_header,
    choose_data_contract, record_trade,
)


@dataclass(frozen=True)
class Wick:
    source: Candle
    side: int
    base: int
    tip: int

    def band(self, name: str) -> tuple[int, int]:
        a, b = (21, 38) if name == "lower" else (62, 79)
        distance = self.tip - self.base
        prices = (self.base + distance * a // 100, self.base + distance * b // 100)
        return min(prices), max(prices)

    def touch(self, candle: Candle) -> Optional[str]:
        # When the same bar touches both, the deeper band toward the tip controls.
        for name in ("upper", "lower"):
            low, high = self.band(name)
            if candle.bar.low <= high and candle.bar.high >= low:
                return name
        return None


def rejection_wicks(candle: Candle, s: QuadrantSettings) -> list[Wick]:
    b = candle.bar
    choices = ((1, min(b.open, b.close), b.low), (-1, max(b.open, b.close), b.high))
    return [Wick(candle, side, base, tip) for side, base, tip in choices
            if abs(tip - base) >= s.minWickPoints * PRICE_SCALE
            and abs(tip - base) * 100 >= s.minWickPct * (b.high - b.low)]


@dataclass(frozen=True)
class Tap:
    zone: str
    at: int


def direction_allowed(s: QuadrantSettings, side: int) -> bool:
    return s.direction == "both" or s.direction == ("long_only" if side > 0 else "short_only")


def candidate(day: Session, settings: QuadrantSettings, wick: Wick, tap: Tap, swing: Candle,
              signal: Candle, next_bar: Candle, confirmation: str, close_at: int,
              entry_bars: list[Candle]) -> Optional[ClosedTrade]:
    s = settings
    side = wick.side
    price = next_bar.bar.open
    if (price - wick.tip) * side <= 0:
        return None
    swing_price = swing.bar.low if side > 0 else swing.bar.high
    stop = apply_stop_buffer_ticks(swing_price, side, s.stopBufferTicks, NQ_TICK_SCALE)
    risk = side * (price - stop)
    if s.quadrantTarget == "opposite":
        low, high = wick.band("upper" if tap.zone == "lower" else "lower")
        if low <= price <= high:
            return None
        target = round_tick_away(Decimal(low if side > 0 else high), -side, NQ_TICK_SCALE)
    else:
        target = price + side * risk * int(s.quadrantTarget[0])
    if validate_bracket(side, price, stop, target):
        return None
    mult = CONTRACT_MULTIPLIERS[s.contract]
    cost = 2 * (s.feeCentsPerContractPerSide + s.slippageTicksPerSide * 25 * mult)
    risk_per_contract = risk // NQ_TICK_SCALE * 25 * mult + cost
    budget = int(Decimal(s.accountSizeUsd) * Decimal(str(s.riskPercent)))
    quantity = budget // risk_per_contract if s.sizingMode == "risk_percent" else s.contracts
    quantity = min(quantity, s.maxContracts or quantity)
    if not quantity:
        return None
    plan = TradePlan(side, signal.start, next_bar.first, price, stop, target, stop_label="confirmation swing")
    config = ExitConfig(close_at, "cash close", tick_scale=NQ_TICK_SCALE)
    final = scan_bracket(day.seconds, plan, config, (ts for ts in day.seconds if plan.entry_second <= ts < close_at))
    if final is None:
        fallback = next((ts for ts in reversed(day.seconds) if ts < close_at), None)
        after = next((ts for ts in range(close_at, close_at + 60) if ts in day.seconds), None)
        if after is not None:
            final = ExitOutcome(after, day.seconds[after].open, "timed", "Cash close.")
        elif fallback is not None:
            final = ExitOutcome(fallback, day.seconds[fallback].close, "timed", "Last print before the cash close.")
        else:
            return None
    opened = epoch(day.day, 9 * 60 + 30)
    candles = {c.start - opened: c.bar for c in entry_bars if opened - 3600 <= c.start <= final.second + s.postExitMinutes * 60}
    entry = Entry(next_bar.first - opened, signal.start - opened, price, swing_price, stop, target, side)
    exit = Exit(final.second - opened, final.price, final.kind, final.reason, final.competingLevels)
    shared = OpeningSettings(contract=s.contract, triggerSeconds=s.entry_seconds, feeCentsPerContractPerSide=s.feeCentsPerContractPerSide,
                             slippageTicksPerSide=s.slippageTicksPerSide, postExitMinutes=s.postExitMinutes)
    trade, _ = record_trade(day.day, PlannedTrade(entry, quantity, "", candles, contract_symbol=day.symbol), exit, shared)
    assert trade.replay is not None
    trace = QuadrantTrace(
        wickAt=wick.source.start, wickKnownAt=wick.source.end, keyMinutes=s.keyMinutes,
        base=wick.base / PRICE_SCALE, tip=wick.tip / PRICE_SCALE,
        lower=[x / PRICE_SCALE for x in wick.band("lower")],
        upper=[x / PRICE_SCALE for x in wick.band("upper")],
        touchedZone=tap.zone, tapAt=tap.at, swingAt=swing.start, swingPrice=swing_price / PRICE_SCALE,
        confirmation=confirmation,
    )
    return trade.model_copy(update={
        "replay": trade.replay.model_copy(update={"quadrant": trace}),
        "reason": f"{'Daily' if s.keyMinutes == 1440 else '4h'} rejection wick, {tap.zone} quadrant → "
                  f"{confirmation} with displacement. {quantity} {s.contract}; swing stop and {s.quadrantTarget} target. {final.reason}",
    })


def evaluate(day: Session, s: QuadrantSettings, book: list[Wick], *, allow_entries: bool = True) -> Optional[ClosedTrade]:
    """Maintain the wick book through each bar. Trade only subsequent closed signals."""
    keys = [c for c in day.candles(s.keyMinutes)
            if s.keyMinutes == 1440 or c.end - c.start == s.keyMinutes * 60]
    key_index = 0
    structure = Structure(s)
    taps: dict[Wick, Tap] = {}
    entry_start, entry_end = epoch(day.day, 570), epoch(day.day, 690)
    close_minute = session_close(day.day)
    close_at = epoch(day.day, close_minute) if close_minute else entry_end
    trade = None
    prior_close = None
    entry_bars = day.candles_seconds(s.entry_seconds) if (day.selected and allow_entries) else day.minutes
    for i, candle in enumerate(entry_bars):
        while key_index < len(keys) and keys[key_index].end <= candle.start:
            book.extend(rejection_wicks(keys[key_index], s))
            key_index += 1
        if prior_close is not None and prior_close != candle.start:
            structure = Structure(s)
        prior_close = candle.end
        book[:] = [wick for wick in book if wick.source.end >= candle.start - 86400 * 30
                   and (candle.bar.close - wick.tip) * wick.side >= 0]
        if day.selected and allow_entries and trade is None and close_minute and entry_start <= candle.start < entry_end:
            shifts = structure.close(candle)
            for wick in reversed(book):
                if not direction_allowed(s, wick.side):
                    continue
                tap = taps.get(wick)
                zone = wick.touch(candle)
                if zone is not None and (tap is None or tap.zone != zone):
                    taps[wick] = Tap(zone, candle.start)
                    continue
                shift = shifts.get(wick.side)
                if tap is None or shift is None or not structure.qualifies(shift) or not structure.impulse(wick.side):
                    continue
                swing = structure.origins[wick.side]
                if (shift.low if wick.side > 0 else shift.high) != (swing.bar.low if wick.side > 0 else swing.bar.high):
                    continue
                next_bar = entry_bars[i + 1] if i + 1 < len(entry_bars) else None
                if next_bar and next_bar.start == candle.end and next_bar.first < entry_end:
                    trade = candidate(day, s, wick, tap, swing, candle, next_bar, shift.kind, close_at, entry_bars)
                    if trade:
                        break
        elif day.selected and candle.start < entry_start:
            structure.close(candle)
    for c in keys[key_index:]:
        book.extend(rejection_wicks(c, s))
    return trade


def run_request(path: Path, request: HistoricalRunRequest, batch_id: str,
                progress: Callable[[int, int], None], *, fallback: Optional[Path] = None) -> list[BacktestCreate]:
    s = request.settings
    if not isinstance(s, QuadrantSettings) or request.strategy != QUADRANT_ID or request.engine != "primus-python":
        raise ValueError("Select the Quadrant strategy and its Primus Python settings.")
    size, version = archive_version(path, fallback)
    header = archive_header(path, allow_minutes=request.permits_minute_bars)
    root = choose_data_contract(archive_contracts(header), s.contract, s.allowProxy)
    dates = calendar(request.months)
    total = sum(enabled for _, enabled in dates)
    progress(0, total)
    book: list[Wick] = []
    coverage, trades = [], []
    previous_symbol = None
    for day in sessions(path, header, root, dates, fallback=fallback if request.permits_minute_bars else None):
        if day.issue or previous_symbol != day.symbol:
            book.clear()
        previous_symbol = day.symbol
        blocked = session_regime_gate(s.allowedRegimes, day.day.isoformat()) if (day.selected and not day.issue) else None
        trade = evaluate(day, s, book, allow_entries=blocked is None) if not day.issue else None
        if day.selected:
            issue = day.issue or ("" if session_close(day.day) else "No regular cash session.")
            outcome = "unavailable" if issue else "traded" if trade else "skipped"
            coverage.append(BacktestSession(date=day.day.isoformat(), outcome=outcome,
                                            sourceBarSeconds=day.bar_seconds if not day.issue else None,
                                            reason=issue or blocked or (trade.reason if trade else "No fillable quadrant reaction.")))
            if trade:
                trades.append(trade)
            progress(len(coverage), total)
    if (size, version) != archive_version(path, fallback):
        raise ValueError("The archive changed during replay.")
    snapshot = HistoricalRunSnapshot(batchId=batch_id, month=request.months[0], request=request, dataContract=root,
                                     archiveSizeBytes=size, archiveModifiedAt=version)
    tf = "Daily" if s.keyMinutes == 1440 else "4h"
    confirmation_tf = "1m" if s.entry_seconds == 60 else f"{s.entry_seconds}s"
    resolution = replay_source_label(coverage)
    return [BacktestCreate(
        strategy=StrategySnapshot(name=f"{s.contract} Quadrant · {tf} wick · {confirmation_tf} · {s.quadrantTarget}",
                                  version=QUADRANT_ID, parameters=s.model_dump(exclude_none=True),
                                  rules="Use completed ETH rejection wicks. Draw 0 at the body-side wick edge and 1 at the tip. "
                                        "Bands are 0.21–0.38 and 0.62–0.79. Between 09:30 and 11:30 NY, wait for a tap then a "
                                        f"selected {confirmation_tf} confirmation with displacement. Enter on the next candle's first print. "
                                        "Stop beyond the confirmation swing and exit at the selected target or at the cash close."),
        dataset=f"Databento GLBX.MDP3 {root} {resolution} outrights · {path.name}"[:200],
        periodStart=month_range(request.months[0])[0].isoformat(),
        periodEnd=(month_range(request.months[-1])[1] - DAY).isoformat(),
        trades=trades, sessions=coverage, pnlBasis="net", historical=snapshot,
        executionNotes="4h candles are anchored at 18:00 NY. Daily candles follow the ETH trading date. "
                       "Levels expire after 30 calendar days or a close beyond the wick tip. Reset on contract roll or missing data. "
                       "One entry per cash session. Opposite-quadrant targets use the first edge ahead of entry."
                       + (f" {MINUTE_EXECUTION_NOTE}" if "minute" in resolution else ""),
    )]
