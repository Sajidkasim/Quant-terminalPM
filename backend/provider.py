from dataclasses import dataclass
from datetime import datetime
from typing import Iterator, Protocol, Union


@dataclass(frozen=True)
class SessionBoundary:
    timestamp: datetime
    opening: bool


@dataclass(frozen=True)
class LondonRange:
    timestamp: datetime
    nq_high: float
    nq_low: float
    es_high: float
    es_low: float


@dataclass(frozen=True)
class SetupWindow:
    timestamp: datetime
    nq_low: float
    nq_close: float
    es_low: float


@dataclass(frozen=True)
class MarketMark:
    timestamp: datetime
    nq_price: float


ReplayInput = Union[SessionBoundary, LondonRange, SetupWindow, MarketMark]


class EventProvider(Protocol):
    def events(self) -> Iterator[ReplayInput]:
        """Open a fresh, chronological stream of UTC observations on every replay."""
        ...


class DemoEventProvider:
    def events(self) -> Iterator[ReplayInput]:
        yield SessionBoundary(utc("08:00:00"), opening=True)
        yield LondonRange(utc("08:30:00"), nq_high=21_465, nq_low=21_446, es_high=6_127, es_low=6_110)
        yield SetupWindow(utc("08:45:00"), nq_low=21_445.50, nq_close=21_448.50, es_low=6_109.75)
        yield SetupWindow(utc("09:18:00"), nq_low=21_444.75, nq_close=21_449.75, es_low=6_111)
        yield MarketMark(utc("09:18:02"), nq_price=21_450.25)
        yield MarketMark(utc("09:19:00"), nq_price=21_453.25)
        yield MarketMark(utc("09:20:00"), nq_price=21_456.25)
        yield SetupWindow(utc("09:22:00"), nq_low=21_445.25, nq_close=21_450.50, es_low=6_111.50)
        yield MarketMark(utc("09:23:00"), nq_price=21_458.25)
        yield SessionBoundary(utc("09:25:00"), opening=False)


def utc(clock: str) -> datetime:
    return datetime.fromisoformat(f"2025-02-12T{clock}+00:00")
