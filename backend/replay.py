from datetime import datetime, timezone
from typing import Iterator, Optional

from .models import Desk, Event, EventKind, Position, fresh_desk
from .provider import EventProvider, LondonRange, MarketMark, ReplayInput, SessionBoundary, SetupWindow


class ReplayEngine:
    def __init__(self, provider: EventProvider):
        self.provider = provider
        self.desk = fresh_desk()
        self._inputs: Iterator[ReplayInput] = iter(())
        self._next: Optional[ReplayInput] = None
        self._range: Optional[LondonRange] = None
        self._entry_pending = False

    def snapshot(self) -> Desk:
        return self.desk.model_copy(deep=True)

    def begin(self) -> None:
        self.desk = fresh_desk()
        self.desk.bot.status = "RUNNING"
        self._range = None
        self._entry_pending = False
        self._inputs = iter(self.provider.events())
        self._next = next(self._inputs, None)
        self.desk.replay.status = "PLAYING" if self._next else "COMPLETE"
        if self._next:
            self.desk.replay.clock = self._next.timestamp

    def step(self) -> None:
        observation = self._next
        if observation is None:
            return
        self.desk.replay.clock = observation.timestamp
        if isinstance(observation, SessionBoundary):
            if observation.opening:
                self._record("SYSTEM", "Demo session started", "Waiting for the London liquidity range.")
            else:
                self._entry_pending = False
                self._record("SYSTEM", "Demo session complete", "All scheduled observations have been processed.")
        elif isinstance(observation, LondonRange):
            self._range = observation
            self._record(
                "SYSTEM", "London high and low detected",
                f"NQ high {observation.nq_high:,.2f}, low {observation.nq_low:,.2f}. "
                f"ES high {observation.es_high:,.2f}, low {observation.es_low:,.2f}.",
            )
        elif isinstance(observation, SetupWindow):
            self._evaluate_setup(observation)
        else:
            self._apply_mark(observation)
        self._next = next(self._inputs, None)
        if self._next is None:
            self._entry_pending = False
            self.desk.replay.status = "COMPLETE"

    def start(self) -> None:
        if self.desk.bot.status != "RUNNING":
            self.desk.bot.status = "RUNNING"
            self._record("SYSTEM", "Entries enabled", "The bot can open new simulated positions.")

    def pause(self) -> None:
        if self.desk.bot.status == "PAUSED":
            return
        self._pause_entries()
        reason = "New entries are blocked."
        if self.desk.account.position is not None:
            reason += " The simulated position remains open."
        self._record("SYSTEM", "Entries paused", reason)

    def flatten(self) -> None:
        position = self.desk.account.position
        if position is None:
            self.pause()
            return
        self._pause_entries()
        self._close_position(position, "Manual flatten. New entries are paused.")

    def fail(self) -> None:
        self._next = None
        self._pause_entries()
        self.desk.replay.status = "ERROR"
        self._record("SYSTEM", "Replay interrupted", "The simulated data provider stopped. Replay demo to try again.")

    def _pause_entries(self) -> None:
        self.desk.bot.status = "PAUSED"
        self._entry_pending = False

    def _evaluate_setup(self, setup: SetupWindow) -> None:
        levels = self._range
        if levels is None or not (setup.nq_low < levels.nq_low < setup.nq_close):
            self._record("SKIPPED", "LONG setup incomplete", "NQ must sweep and close back above the London low.")
            return
        if setup.es_low < levels.es_low:
            self._record("SKIPPED", "ES confirmation failed",
                         "Skipped LONG setup: NQ reclaimed the London low, but ES had already swept its own low.")
            return
        if self.desk.bot.status == "PAUSED":
            reason = "Signal ignored: Bot is paused for new entries."
            if self.desk.account.position is not None:
                reason = "Signal ignored: Bot is paused for new entries (existing position remains open)."
            self._record("SKIPPED", "Signal ignored", reason)
            return
        if self.desk.bot.status != "RUNNING":
            self._record("SKIPPED", "Bot idle", "Start the bot to allow new entries.")
            return
        if self.desk.account.position is not None or self._entry_pending:
            self._record("SKIPPED", "Entry already active", "This bot allows one open position or pending entry.")
            return
        self._entry_pending = True
        self._record("SIGNAL", "Long entry confirmed",
                     "NQ swept and reclaimed the London low while ES held its low in the setup window.")

    def _apply_mark(self, mark: MarketMark) -> None:
        account = self.desk.account
        params = self.desk.strategy.parameters
        position = account.position
        if self._entry_pending:
            self._entry_pending = False
            account.position = Position(
                symbol=params.instrument, contracts=self.desk.bot.riskSettings.maxContracts,
                entryPrice=mark.nq_price, markPrice=mark.nq_price, pointValue=params.pointValue,
            )
            self._record("FILL", "Simulated long entry",
                         f"Bought {account.position.contracts} {params.instrument} at {mark.nq_price:,.2f}.")
        elif position is None:
            self._record("SYSTEM", "Demo price update", f"NQ marked at {mark.nq_price:,.2f}. The paper account is flat.")
        else:
            position.markPrice = mark.nq_price
            move = position.markPrice - position.entryPrice
            if move >= params.targetPoints:
                self._close_position(position, "The demo profit target was reached.")
            elif move <= -params.stopPoints:
                self._close_position(position, "The demo stop was reached.")
            else:
                self._record("SYSTEM", "Unrealized P&L updated",
                             f"NQ marked at {position.markPrice:,.2f}. Open P&L is USD {position.unrealizedPnl:+,.2f}.")

    def _close_position(self, position: Position, reason: str) -> None:
        account = self.desk.account
        pnl = position.unrealizedPnl
        account.realizedPnl = round(account.realizedPnl + pnl, 2)
        account.balance = round(account.balance + pnl, 2)
        account.position = None
        self._record(
            "FILL", "Simulated exit",
            f"Sold {position.contracts} {position.symbol} at {position.markPrice:,.2f}. "
            f"Realized P&L: USD {pnl:+,.2f}. {reason}",
        )

    def _record(self, kind: EventKind, title: str, reason: str) -> None:
        timestamp = self.desk.replay.clock or datetime.now(timezone.utc)
        self.desk.events.append(Event(
            id=len(self.desk.events) + 1, timestamp=timestamp, kind=kind, title=title, reason=reason,
        ))
        self.desk.bot.lastActivity = timestamp
