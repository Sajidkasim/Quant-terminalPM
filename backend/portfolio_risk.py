"""Replay recorded entries, reservations, completed marks, and exits on one clock."""

from collections import Counter
from datetime import datetime, timedelta
from typing import Optional

from pydantic import ConfigDict
from .backtests import BacktestModel
from .historical_bars import NY


class OpenRiskSummary(BacktestModel):
    model_config = ConfigDict(frozen=False)
    peakOpenPositions: int = 0
    peakPendingOrders: int = 0
    peakReservedRiskCents: int = 0
    markedDrawdownCents: int = 0
    blockedByRiskCap: int = 0
    blockedWithoutRiskData: int = 0
    modeledTrades: int = 0
    tradesWithMarks: int = 0
    closeOnlyTrades: int = 0
    overlappingEntrySignals: int = 0


def session_date(stamp: float) -> str:
    moment = datetime.fromtimestamp(stamp, NY)
    return (moment.date() + timedelta(days=int(moment.hour >= 18))).isoformat()


def replay_positions(trades: list[dict], daily_limit: Optional[int], risk_cap: Optional[int]) -> tuple[
    list[dict], int, OpenRiskSummary
]:
    """A cap admits recorded setups by initial stop risk, including estimated round-trip costs."""
    events: list[tuple[float, int, int, int]] = []
    summary = OpenRiskSummary()
    entries: Counter = Counter()
    overlap_keys = set()
    for index, trade in enumerate(trades):
        stamp = datetime.fromisoformat(trade["closedAt"].replace("Z", "+00:00")).timestamp()
        position = trade.get("position")
        if position is None:
            events.append((stamp, 4, index, 0))
            summary.closeOnlyTrades += 1
            continue
        summary.modeledTrades += 1
        if position["marks"]:
            summary.tradesWithMarks += 1
        key = position["entryKey"]
        entries[key] += 1
        if entries[key] > 1:
            overlap_keys.add(key)
        for ts, mark in position["marks"]:
            events.append((ts, 0, index, mark))
        if position["reserveAt"] is not None:
            events.append((position["reserveAt"], 1, index, 0))
        events.append((position["entryAt"], 2, index, 0))
        events.append((position["settleAt"], 3, index, 0))
    summary.overlappingEntrySignals = len(overlap_keys)

    pending: dict[int, int] = {}
    opened: dict[int, int] = {}
    rejected: set[int] = set()
    executed: list[dict] = []
    blocked_daily = realized = marked = high = reserve = start_equity = 0
    day = ""
    daily_locked = False
    ordered = sorted(events)
    for i, (stamp, kind, index, value) in enumerate(ordered):
        trade = trades[index]
        position = trade.get("position")
        # Legacy close-only imports retain their recorded accounting session.
        current_day = trade["day"] if kind == 4 else session_date(stamp)
        if current_day != day:
            day, start_equity, daily_locked = current_day, realized + marked, False
        if index in rejected and kind in (1, 2):
            continue
        if kind == 0:
            if index in opened:
                marked += value - opened[index]
                opened[index] = value
        elif kind in (1, 2):
            assert position is not None
            added = 0 if index in pending else position["risk"]
            if daily_locked:
                rejected.add(index)
                reserve -= pending.pop(index, 0)
                blocked_daily += 1
            elif risk_cap is not None and reserve + added > risk_cap:
                rejected.add(index)
                summary.blockedByRiskCap += 1
            elif kind == 1:
                pending[index] = added
                reserve += added
            else:
                pending.pop(index, None)
                reserve += added
                opened[index] = -position["cost"]
                marked -= position["cost"]
        elif kind == 3 and index in opened:
            assert position is not None
            marked -= opened.pop(index)
            reserve -= position["risk"]
            realized += trade["net"]
            executed.append(trade)
        elif kind == 4:
            if risk_cap is not None:
                summary.blockedWithoutRiskData += 1
            elif daily_locked:
                blocked_daily += 1
            else:
                realized += trade["net"]
                executed.append(trade)

        if kind in (0, 3) and i + 1 < len(ordered) and ordered[i + 1][:2] == (stamp, kind):
            continue
        equity = realized + marked
        if daily_limit is not None and not daily_locked and equity - start_equity <= -daily_limit:
            daily_locked = True
            rejected.update(pending)
            blocked_daily += len(pending)
            reserve -= sum(pending.values())
            pending.clear()
        high = max(high, equity)
        summary.markedDrawdownCents = max(summary.markedDrawdownCents, high - equity)
        summary.peakOpenPositions = max(summary.peakOpenPositions, len(opened))
        summary.peakPendingOrders = max(summary.peakPendingOrders, len(pending))
        summary.peakReservedRiskCents = max(summary.peakReservedRiskCents, reserve)
    return executed, blocked_daily, summary


def recorded_position(replay: dict, ticker: str, bar_seconds: int) -> Optional[dict]:
    entry, exit_at = replay.get("modeledEntryAt"), replay.get("modeledExitAt")
    entry_price, stop_price = replay.get("entryPrice"), replay.get("stopPrice")
    shares, multiplier = replay.get("shares"), replay.get("pointMultiplier")
    if any(value is None for value in (entry, exit_at, entry_price, stop_price, shares, multiplier)) or exit_at < entry:
        return None
    side = 1 if replay.get("side") == "long" else -1
    if (entry_price - stop_price) * side <= 0:
        return None
    interval = replay.get("barIntervalSeconds", 60)
    order = replay.get("entryOrder")
    eligible = replay.get("eligibleEntryAt")
    if not order and (replay.get("htf") or {}).get("fillMode") == "limit":
        order, eligible = "resting_limit", replay["htf"].get("readyAt")
    reserve_at = eligible if order == "resting_limit" and isinstance(eligible, int) and eligible < entry else None
    marks = [(bar["time"] + interval, round((bar["close"] - entry_price) * side * shares * multiplier * 100))
             for bar in replay.get("bars", ()) if entry < bar["time"] + interval <= exit_at]
    exit_at_open = replay.get("exitKind") == "gap_stop"
    contract = ticker.split("(", 1)[-1].rstrip(")").strip()
    return {"entryAt": entry, "settleAt": exit_at if exit_at_open else exit_at + bar_seconds,
            "reserveAt": reserve_at, "initialRisk": round(abs(entry_price - stop_price) * shares * multiplier * 100),
            "marks": marks, "entryKey": (contract, entry, side, entry_price),
            "entrySequence": (entry, contract, side, entry_price, stop_price, replay.get("targetPrice") or 0)}
