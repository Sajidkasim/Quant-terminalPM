"""Primus HTF Precision. Signals and exits have separate, strictly ordered inputs."""

from collections import deque
from dataclasses import dataclass, replace
from datetime import datetime, timezone
from decimal import Decimal
from pathlib import Path
from typing import Callable, Iterator, Optional

from .backtests import (
    CONTRACT_MULTIPLIERS, HTF_ID, BacktestCreate, BacktestSession, ClosedTrade, HistoricalRunRequest,
    HistoricalRunSnapshot, HtfSettings, HtfTrace, ReplayBar, StrategySnapshot, TargetResult, TradeReplay, month_range,
)
from .eth_sessions import DAY, Candle, Session, calendar, eth_close, sessions
from .execution_model import (
    CENT_SCALE, NQ_TICK_SCALE, ExitConfig, ExitOutcome, TradePlan, apply_stop_buffer_ticks,
    round_tick_away, scan_bracket, timed_exit, validate_bracket,
)
from .historical_bars import PRICE_SCALE
from .htf_signals import LevelBook, Setup, SignalEngine
from .market_regime import session_regime_gate
from .nq_structure_shift import archive_contracts, archive_header, choose_data_contract
from .replay_data import MINUTE_EXECUTION_NOTE, archive_version, replay_source_label


@dataclass(frozen=True)
class Candidate:
    plan: TradePlan
    setup: Setup
    trigger: int
    signal: Candle
    quantity: int
    targets: dict[str, int]
    order_ready: Optional[int] = None


def bracket(s: HtfSettings, levels: LevelBook, setup: Setup, trigger: int, signal: Candle,
            second: int, price: int) -> Candidate:
    level = setup.level
    side = level.side
    if (price - level.far) * side <= 0:
        raise ValueError("Entry price failed the key level.")
    targets = levels.targets(side, price)
    kind = s.targetMode
    if kind == "nearest":
        kind = min(targets, key=lambda name: abs(targets[name] - price), default="nearest")
    if kind != "fixed_rr" and kind not in targets:
        raise ValueError("No fresh opposing target in the selected direction.")
    ratio = Decimal(str(s.rewardRisk))
    if s.stopMode == "ratio":
        # Round the risk down, never the reward up, for an anchored target.
        risk_ticks = int(Decimal(abs(targets[kind] - price)) / ratio / NQ_TICK_SCALE)
        if not risk_ticks:
            raise ValueError("Target too near for a one-tick ratio stop.")
        stop = price - side * risk_ticks * NQ_TICK_SCALE
        stop_label = "ratio"
    elif s.stopMode == "structure":
        assert setup.leg is not None
        anchor = setup.leg.low if side == 1 else setup.leg.high
        stop = apply_stop_buffer_ticks(anchor, side, s.stopBufferTicks, NQ_TICK_SCALE)
        stop_label = "structure"
    else:
        stop = apply_stop_buffer_ticks(level.far, side, s.stopBufferTicks, NQ_TICK_SCALE)
        stop_label = "key level"
    risk = (price - stop) * side
    fixed = round_tick_away(Decimal(price) + side * risk * ratio, side, NQ_TICK_SCALE)
    if fixed > 0:
        targets["fixed_rr"] = fixed
    if kind not in targets:
        raise ValueError("Invalid fixed target.")
    target = targets[kind]
    issue = validate_bracket(side, price, stop, target)
    if issue:
        raise ValueError(issue)
    if abs(target - price) < risk * Decimal(str(s.minRewardRisk)):
        raise ValueError("Planned reward below the minimum R filter.")
    multiplier = CONTRACT_MULTIPLIERS[s.contract]
    quantity = s.contracts
    if s.sizingMode == "risk_percent":
        budget = Decimal(s.accountSizeUsd) * Decimal(str(s.riskPercent)) * CENT_SCALE
        quantity = int(budget / (risk * multiplier))
    quantity = min(quantity, s.maxContracts or quantity)
    if not quantity:
        raise ValueError("One contract exceeds the initial stop budget.")
    plan = TradePlan(side, signal.start, second, price, stop, target, trigger, stop_label, kind)
    return Candidate(plan, setup, trigger, signal, quantity, targets)


def weekend_cutoff(day: Session, s: HtfSettings) -> Optional[int]:
    """Use the calendar, never the presence of future data, to identify the week's close."""
    if s.weekendMode == "flat" and not any(
            eth_close(day.day + i * DAY) for i in range(1, 5 - day.day.weekday())):
        return day.end - s.weekendBufferMinutes * 60
    return None


def resting_fill(engine: SignalEngine, session: Session, c: Candle, start: int,
                 end: int, enabled: bool) -> tuple[Optional[Candidate], str]:
    """Test orders armed before this bucket against actual prints in time order.

    An aggregate high/low only prefilters buckets with no possible touch. No
    close, pivot, or target formed during the bucket is passed to the bracket.
    """
    touches = []
    for setup in engine.active:
        if not setup.leg or setup.ready_at > c.start:
            continue
        side = setup.level.side
        extreme = c.bar.low if side == 1 else c.bar.high
        for price in setup.prices(engine.s):
            if setup.last_close is not None and (setup.last_close - price) * side < 0:
                continue
            if (extreme - price) * side > 0:
                continue
            for ts in range(c.first, c.end):
                bar = session.seconds.get(ts)
                if bar and ((bar.low <= price) if side > 0 else (bar.high >= price)):
                    touches.append((ts, setup, price))
                    break
    reason = ""
    consumed = set()
    pick = None
    for ts, setup, price in sorted(touches, key=lambda x: (
            x[0], -x[1].tap, -x[1].level.known, -x[1].level.side * x[2])):
        if id(setup) in consumed:
            continue
        consumed.add(id(setup))
        if not enabled or pick:
            continue
        if not start <= ts < end:
            engine.stats["outside"] += 1
            reason = "Limit touch outside the ETH entry window."
            continue
        try:
            order_ready = next((z.known for z in reversed(setup.gaps) if z.near == price), setup.ready_at)
            pick = replace(bracket(engine.s, engine.levels, setup, price, c, ts, price),
                           order_ready=order_ready)
        except ValueError as exc:
            engine.stats["bracket"] += 1
            reason = str(exc)
    if consumed:
        engine.active = [a for a in engine.active if id(a) not in consumed]
    return pick, reason


def plan_session(engine: SignalEngine, session: Session, enabled: bool) -> tuple[Optional[Candidate], str]:
    """Feed actual bucket closes. At a fill only the opening print is visible."""
    s = engine.s
    engine.stats.clear()
    start = session.start + 60 * s.excludeOpenMinutes
    end = min(session.end - 60, session.end - 60 * s.excludeCloseMinutes)
    end = min(end, weekend_cutoff(session, s) or end)
    entries = session.candles_seconds(s.entry_seconds)
    structure = {bar.end: bar for bar in session.candles(s.structureMinutes)}
    keys = {bar.end: bar for bar in session.candles(s.keyMinutes)}
    reason = "No fresh level, confirmed shift and subsequent entry."
    candidate = None
    # Assign each higher close to its final nonempty sub-bar. Never make the
    # higher close visible to that sub-bar's entry trigger.
    for i, c in enumerate(entries):
        if s.fillMode == "limit" and engine.active:
            fill, issue = resting_fill(engine, session, c, start, end, enabled and candidate is None)
            if fill:
                candidate = fill
            if issue:
                reason = issue
        following = entries[i+1] if i+1 < len(entries) else None
        st_end = min(session.end, session.start + ((c.start - session.start) // (s.structureMinutes*60) + 1) * s.structureMinutes*60)
        key_end = min(session.end, session.start + ((c.start - session.start) // (s.keyMinutes*60) + 1) * s.keyMinutes*60)
        next_start = following.start if following else session.end
        st = structure.get(st_end) if next_start >= st_end else None
        key = keys.get(key_end) if next_start >= key_end else None
        signals = engine.advance(c, st, key)
        if not enabled or candidate or not signals or not following:
            continue
        if following.start != c.end:
            reason = "Missing next entry candle."
            continue
        if not start <= following.first < end:
            engine.stats["outside"] += len(signals)
            reason = "Trigger outside the ETH entry window."
            continue
        for setup, trigger in signals:
            try:
                candidate = bracket(s, engine.levels, setup, trigger, c, following.first, following.bar.open)
                break
            except ValueError as exc:
                engine.stats["bracket"] += 1
                reason = str(exc)
    return candidate, reason


def windows(source: Iterator[Session], size: int) -> Iterator[list[Session]]:
    """Buffer only the exit horizon. No future session is passed to signal generation."""
    queue: deque[Session] = deque()
    for session in source:
        queue.append(session)
        if len(queue) == size:
            yield list(queue)
            queue.popleft()
    while queue:
        yield list(queue)
        queue.popleft()


def outcome(plan: TradePlan, window: list[Session],
            s: Optional[HtfSettings] = None) -> Optional[tuple[Session, ExitOutcome]]:
    for i, day in enumerate(window):
        if day.issue:
            return None
        # Only scheduled boundaries end a position early. Missing data must
        # never cause a profitable early flatten on the previous day.
        final = (i+1 == len(window) or not window[i+1].selected
                 or day.day + 4 * DAY < window[i+1].day
                 or (window[i+1].instrument is not None and day.instrument != window[i+1].instrument))
        weekend = weekend_cutoff(day, s) if s else None
        if weekend is not None:
            final = True
            cutoff = next((c.first for c in day.minutes if c.start >= weekend), day.end)
        else:
            cutoff = day.minutes[-1].first if final else day.end
        config = ExitConfig(cutoff, "pre-weekend" if weekend is not None else "last session minute",
                            tick_scale=NQ_TICK_SCALE, resting_limit=bool(s and s.fillMode == "limit"))
        result = scan_bracket(day.seconds, plan, config, (ts for ts in day.seconds if plan.entry_second <= ts < cutoff))
        if result:
            return day, result
        if final:
            return day, timed_exit(day.seconds, config)
    return None


def excursions(plan: TradePlan, close: ExitOutcome, window: list[Session], limit: bool) -> tuple[float, float]:
    """Conservative favorable/adverse excursion in initial R, before costs.

    Exclude the exit second's unknown path and pre-fill extremes. Include the
    actual exit and the open when already in position. Never use replay tails.
    """
    best = worst = 0
    for day in window:
        for ts, bar in day.seconds.items():
            if ts < plan.entry_second:
                continue
            if ts > close.second:
                break
            touched = limit and ts == plan.entry_second and (bar.open - plan.entry_price) * plan.side > 0
            if ts == close.second:
                prices = (close.price,) if touched else (bar.open, close.price)
            elif touched:
                prices = (bar.close, bar.low if plan.side > 0 else bar.high)
            else:
                prices = (bar.low, bar.high)
            for price in prices:
                move = (price - plan.entry_price) * plan.side
                best, worst = max(move, best), min(move, worst)
        if close.second < day.end:
            break
    return best / plan.risk, -worst / plan.risk


def _to_replay_bars(candles: list[Candle], start_ts: int, end_ts: int, max_len: int) -> list[ReplayBar]:
    seen: dict[int, ReplayBar] = {}
    for c in candles:
        if start_ts <= c.start <= end_ts:
            seen[c.start] = ReplayBar(
                time=c.start, open=c.bar.open / PRICE_SCALE, high=c.bar.high / PRICE_SCALE,
                low=c.bar.low / PRICE_SCALE, close=c.bar.close / PRICE_SCALE,
            )
    ordered = [seen[t] for t in sorted(seen)]
    return ordered[-max_len:] if len(ordered) > max_len else ordered


def record(s: HtfSettings, candidate: Candidate, window: list[Session],
           key_history: Optional[list[Candle]] = None,
           structure_history: Optional[list[Candle]] = None) -> Optional[ClosedTrade]:
    plan, setup, signal = candidate.plan, candidate.setup, candidate.signal
    level, leg = setup.level, setup.leg
    assert leg and plan.target_price is not None
    mult = CONTRACT_MULTIPLIERS[s.contract]
    qty = candidate.quantity
    costs = 2 * qty * (s.feeCentsPerContractPerSide + s.slippageTicksPerSide * 25 * mult)
    comparisons = {}
    actual = None
    for name, price in candidate.targets.items():
        hit = outcome(replace(plan, target_price=price, target_label=name), window, s)
        if hit is None:
            continue
        end_day, close = hit
        gross = (close.price - plan.entry_price) * plan.side * mult * qty // CENT_SCALE
        comparisons[name] = TargetResult(target=price / PRICE_SCALE, exitAt=close.second,
                                         exitKind=close.kind, netPnlCents=gross-costs)
        if name == plan.target_label:
            actual = end_day, close, gross
    if not actual:
        return None
    end_day, close, gross = actual
    limit = s.fillMode == "limit"
    favorable, adverse = excursions(plan, close, window, limit)
    # Include the origin and tap when they fall in the entry session. At most
    # three complete 23-hour sessions fit within the replay bar budget.
    start_bar = min(signal.start - 60 * 60, leg.start, setup.tap)
    last_bar = min(close.second + s.postExitMinutes * 60, end_day.end - 1)
    bar_interval: int = 60
    bars: list[ReplayBar] = []
    if s.entry_seconds == 15:
        raw_15s = [ReplayBar(time=c.start, open=c.bar.open/PRICE_SCALE, high=c.bar.high/PRICE_SCALE,
                             low=c.bar.low/PRICE_SCALE, close=c.bar.close/PRICE_SCALE)
                   for session in window for c in session.candles_seconds(15) if start_bar <= c.start <= last_bar]
        if raw_15s and len(raw_15s) <= 4681:
            bar_interval = 15
            bars = raw_15s
    if not bars:
        bars = [ReplayBar(time=c.start, open=c.bar.open/PRICE_SCALE, high=c.bar.high/PRICE_SCALE,
                          low=c.bar.low/PRICE_SCALE, close=c.bar.close/PRICE_SCALE)
                for session in window for c in session.minutes if start_bar <= c.start <= last_bar]
    key_origin = level.origin if level.origin is not None else level.known - s.keyMinutes * 60
    key_start = key_origin - 6 * s.keyMinutes * 60
    key_source = list(key_history or []) + [c for session in window for c in session.candles(s.keyMinutes)]
    key_bars = _to_replay_bars(key_source, key_start, last_bar, 240)
    st_start = min(setup.tap, leg.start) - 12 * s.structureMinutes * 60
    st_source = list(structure_history or []) + [c for session in window for c in session.candles(s.structureMinutes)]
    structure_bars = _to_replay_bars(st_source, st_start, last_bar, 500)
    entry_model = f"{s.quadrant:g}% leg" if s.entryModel == "quadrant" else s.entryModel.upper()
    trace = HtfTrace(levelKind=level.kind, levelLow=level.low/PRICE_SCALE, levelHigh=level.high/PRICE_SCALE,
                     knownAt=level.known, levelOriginAt=level.origin, tapAt=setup.tap,
                     structureAt=leg.confirmed, confirmation=leg.kind,
                     legStart=leg.start, legLow=leg.low/PRICE_SCALE, legHigh=leg.high/PRICE_SCALE,
                     triggerPrice=candidate.trigger/PRICE_SCALE, entryModel=entry_model,
                     fillMode=s.fillMode, keyMinutes=s.keyMinutes, structureMinutes=s.structureMinutes,
                     entrySeconds=s.entry_seconds,
                     readyAt=candidate.order_ready or setup.ready_at,
                     sweepPrice=setup.sweep_price/PRICE_SCALE if setup.swept_at is not None else None,
                     sweepAt=setup.swept_at, bodyPct=setup.body_pct,
                     gapAt=setup.gap.known if setup.gap else None,
                     gapLow=setup.gap.low/PRICE_SCALE if setup.gap else None,
                     gapHigh=setup.gap.high/PRICE_SCALE if setup.gap else None,
                     weekendExit=close.kind == "timed" and weekend_cutoff(end_day, s) is not None,
                     heldWeekend=window[0].day.isocalendar()[:2] != end_day.day.isocalendar()[:2],
                     favorableR=favorable, adverseR=adverse,
                     targetKind=plan.target_label, comparisons=comparisons)
    replay = TradeReplay(
        side="long" if plan.side > 0 else "short", barIntervalSeconds=bar_interval, htf=trace,
        signalTime=(plan.entry_second if limit else signal.first) // bar_interval * bar_interval,
        signalConfirmedAt=plan.entry_second if limit else signal.end,
        eligibleEntryAt=(candidate.order_ready or setup.ready_at) if limit else signal.end,
        entryOrder="resting_limit" if limit else "next_open",
        competingLevels=close.competingLevels,
        modeledEntryAt=plan.entry_second, modeledExitAt=close.second,
        entryTime=plan.entry_second - plan.entry_second % bar_interval,
        exitTime=close.second - close.second % bar_interval,
        entryPrice=plan.entry_price/PRICE_SCALE, stopPrice=plan.stop_price/PRICE_SCALE,
        targetPrice=plan.target_price/PRICE_SCALE, exitPrice=close.price/PRICE_SCALE,
        exitKind=close.kind, shares=qty, pointMultiplier=mult, bars=bars,
        keyBars=key_bars, structureBars=structure_bars,
    )
    return ClosedTrade(
        sessionDate=end_day.day.isoformat(), closedAt=datetime.fromtimestamp(close.second, timezone.utc).isoformat(),
        netPnlCents=gross-costs, grossPnlCents=gross, replay=replay, symbol=f"{s.contract} ({window[0].symbol})",
        reason=f"{level.kind} → {leg.kind} → {entry_model} ({s.fillMode}) at {trace.triggerPrice:,.2f}. "
               f"{qty} {s.contract} · {s.stopMode} stop · {plan.target_label} target. {close.reason}",
    )


def simulate(s: HtfSettings, source: Iterator[Session], total: int,
             progress: Callable[[int, int], None]) -> tuple[list[ClosedTrade], list[BacktestSession]]:
    engine = SignalEngine(s)
    trades: list[ClosedTrade] = []
    coverage: list[BacktestSession] = []
    last = None
    locked_until = ""
    for window in windows(source, s.maxSessions):
        day = window[0]
        iso = day.day.isoformat()
        if last and (day.day > last.day + 4*DAY or day.instrument != last.instrument):
            engine = SignalEngine(s)
        last = day
        if day.issue:
            engine = SignalEngine(s)
            if day.selected:
                coverage.append(BacktestSession(date=iso, outcome="unavailable", reason=day.issue))
        else:
            blocked = session_regime_gate(s.allowedRegimes, iso) if day.selected else None
            pick, reason = plan_session(engine, day, day.selected and iso > locked_until and blocked is None)
            if not day.selected:
                continue
            status = "skipped"
            if iso <= locked_until:
                reason = "Prior position carried over. No overlapping entry."
                if iso == locked_until:
                    status, reason = "traded", trades[-1].reason
            elif blocked is not None:
                reason = blocked
            if pick:
                trade = record(s, pick, window, engine.levels.history, engine.structure.history)
                if trade is None:
                    status, reason = "unavailable", "Missing data before the position could be resolved."
                else:
                    trades.append(trade)
                    locked_until = trade.accounting_day
                    if iso == locked_until:
                        status, reason = "traded", trade.reason
                    else:
                        reason = f"Position carried into {locked_until}. P&L recorded on exit session."
            coverage.append(BacktestSession(date=iso, outcome=status, reason=reason, sourceBarSeconds=day.bar_seconds,
                                            htfStats=dict(engine.stats)))
        if day.selected:
            progress(len(coverage), total)
    return trades, coverage


def run_request(path: Path, request: HistoricalRunRequest, batch_id: str,
                progress: Callable[[int, int], None], *, fallback: Optional[Path] = None) -> list[BacktestCreate]:
    s = request.settings
    if not isinstance(s, HtfSettings) or request.strategy != HTF_ID or request.engine != "primus-python":
        raise ValueError("HTF Precision needs its own Primus Python settings.")
    size, version = archive_version(path, fallback)
    header = archive_header(path, allow_minutes=request.permits_minute_bars)
    root = choose_data_contract(archive_contracts(header), s.contract, s.allowProxy)
    days = calendar(request.months)
    total = sum(selected for _, selected in days)
    progress(0, total)
    source = sessions(path, header, root, days, fallback=fallback if request.permits_minute_bars else None)
    trades, coverage = simulate(s, source, total, progress)
    if (size, version) != archive_version(path, fallback):
        raise ValueError("The archive changed during replay.")
    snapshot = HistoricalRunSnapshot(
        batchId=batch_id, month=request.months[0], request=request, dataContract=root,
        archiveSizeBytes=size, archiveModifiedAt=version)
    resolution = replay_source_label(coverage)
    displacement = (f"Shift body ≥ {s.displacementBodyPct}% and ≥ {s.displacementMultiple:g}× the mean body "
                    "of the prior ten bars. Wait one more close to verify the three-bar FVG. "
                    if s.requireDisplacement else "")
    fill = {"limit": "Fill the resting limit at its price on the first source-bar touch, with no price improvement.",
            "next": "Fill at the first print of the next bucket after the trigger closes.",
            "reaction": "Wait for a directional close past the tapped price, then fill on the next open."}
    entry_tf_label = f"{s.entry_seconds}s" if s.entry_seconds < 60 else f"{int(s.entryMinutes)}m"
    rules = (
        f"First touch of a fresh {s.keyMinutes}m level. Last opposing candle OB filter: {s.obMode}. "
        f"Sweep: {s.sweepMode}. Invalidate beyond the far edge on the {s.invalidation} close. "
        f"Confirm {s.confirmationMode} of the selected signals on one closed {s.structureMinutes}m bar. "
        f"{displacement}Freeze the range from the last "
        f"confirmed opposing swing through the shift. Wait for {s.entryModel} on a subsequent {entry_tf_label} bar. "
        f"{fill[s.fillMode]} Use a {s.stopMode} stop and {s.targetMode} target. Compare with {s.rewardRisk:g}R. "
        f"Skip first {s.excludeOpenMinutes} and last {s.excludeCloseMinutes} minutes. One position per session."
    )
    return [BacktestCreate(
        strategy=StrategySnapshot(name=f"{s.contract} HTF Precision · {s.keyMinutes}m / {s.structureMinutes}m / {entry_tf_label}",
                                  version=HTF_ID, parameters=s.model_dump(exclude_none=True), rules=rules),
        periodStart=month_range(request.months[0])[0].isoformat(),
        periodEnd=(month_range(request.months[-1])[1]-DAY).isoformat(), dataset=f"{root} {resolution} · {path.name}"[:200],
        historical=snapshot, sessions=coverage, trades=trades, pnlBasis="net",
        executionNotes=(
            f"New York ETH from 18:00. Scheduled holiday closes estimated. {root} prints, {s.contract} sizing. "
            "Reset levels at roll or missing session. Stop wins source-bar ties. Gaps through stops fill at open. "
            f"Hold up to {s.maxSessions} session(s). "
            + (f"Flatten {s.weekendBufferMinutes} minutes before the weekly close. " if s.weekendMode == "flat"
               else "Weekend holds allowed. ")
            + "Flatten at first print of final minute before limit, roll or "
            "end of selected block. P&L assigned to exit session. Alternative targets hold entry, size and stop fixed."
            + (f" {MINUTE_EXECUTION_NOTE}" if "minute" in resolution else "")
        ))]
