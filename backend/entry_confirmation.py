"""CISD and IFVG on closed trigger candles, in the direction of a candidate entry."""

from dataclasses import dataclass
from heapq import heappop, heappush
from typing import Optional

from .backtests import ConfirmationKind, ConfirmationMode
from .historical_bars import Bar


@dataclass(frozen=True)
class Confirmation:
    kind: ConfirmationKind
    candle: int
    level: int


class EntryConfirmations:
    def __init__(self, side: int) -> None:
        self.side = side
        self.gaps: list[tuple[int, int]] = []
        self.delivery_open: Optional[int] = None
        self.cisd: Optional[Confirmation] = None
        self.ifvg: Optional[Confirmation] = None

    def observe(self, offset: int, bar: Bar, previous: Optional[Bar], left: Optional[Bar]) -> None:
        """Use signed prices so bullish and bearish confirmation use the same comparisons."""
        close = self.side * bar.close
        if self.cisd is not None and close <= self.side * self.cisd.level:
            self.cisd = None
        if self.ifvg is not None and close <= self.side * self.ifvg.level:
            self.ifvg = None

        if self.delivery_open is not None and close > self.delivery_open:
            self.cisd = Confirmation("CISD", offset, self.side * self.delivery_open)
            self.delivery_open = None
        if self.side * (bar.close - bar.open) < 0:
            if self.delivery_open is None or previous is None or self.side * (previous.close - previous.open) >= 0:
                self.delivery_open = self.side * bar.open

        newest = None
        while self.gaps and self.gaps[0][0] < close:
            level, formed_at = heappop(self.gaps)
            if newest is None or formed_at > newest[1]:
                newest = (level, formed_at)
        if newest is not None:
            self.ifvg = Confirmation("IFVG", offset, self.side * newest[0])

        # The gap becomes known at the third candle's close, after checking
        # inversions of previously formed gaps.
        if left is not None and previous is not None:
            far_edge = left.low if self.side > 0 else left.high
            near_edge = bar.high if self.side > 0 else bar.low
            if self.side * near_edge < self.side * far_edge:
                heappush(self.gaps, (self.side * far_edge, offset))

    def active(self, since: int) -> tuple[Confirmation, ...]:
        return tuple(event for event in (self.cisd, self.ifvg) if event is not None and event.candle >= since)


def qualifying_confirmations(mode: ConfirmationMode, events: tuple[Confirmation, ...]) -> Optional[tuple[Confirmation, ...]]:
    if mode == "mss_only":
        return ()
    if mode in ("cisd", "cisd_only"):
        selected = tuple(event for event in events if event.kind == "CISD")
    elif mode in ("ifvg", "ifvg_only"):
        selected = tuple(event for event in events if event.kind == "IFVG")
    else:
        selected = events
    return selected if len(selected) >= (2 if mode in ("both", "cisd_ifvg_both") else 1) else None
