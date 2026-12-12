"""Causal indicator inputs for Primus regular-session reversal replays."""

from dataclasses import dataclass
from datetime import date, timedelta

from .backtests import PivotLevel
from .equity_calendar import session_close
from .historical_bars import Bar


def previous_regular_session(day: date) -> date:
    previous = day - timedelta(days=1)
    while not session_close(previous):
        previous -= timedelta(days=1)
    return previous


@dataclass(frozen=True)
class PriorSession:
    day: date
    close_time: int
    close: int
    levels: dict[PivotLevel, int]


def prior_session(day: date, close_time: int, high: int, low: int, close: int) -> PriorSession:
    # Use unrounded P in each formula, then round at nanodollar precision.
    total = high + low + close
    pivot = (total + 1) // 3
    span = high - low
    return PriorSession(day, close_time, close, {
        "priorHigh": high, "priorLow": low, "pivot": pivot,
        "r1": (2 * total - 3 * low + 1) // 3, "s1": (2 * total - 3 * high + 1) // 3,
        "r2": pivot + span, "s2": pivot - span,
    })


def closed_vwap(seconds: dict[int, Bar], interval: int) -> dict[int, int]:
    """Bucket start → 09:30-anchored HLC3 VWAP known when that bucket closes."""
    values: dict[int, int] = {}
    weighted_sum = total_volume = 0
    minute = -1
    for offset, bar in sorted(seconds.items()):
        if offset < 0:
            continue
        bar_minute = offset // 60
        bucket = offset - offset % interval
        # Empty seconds are expected. A wholly absent minute makes later values uncertain.
        if bar_minute > minute + 1 or bar.volume is None:
            values.pop(bucket, None)
            break
        minute = bar_minute
        weighted_sum += (bar.high + bar.low + bar.close) * bar.volume
        total_volume += bar.volume
        if total_volume:
            divisor = 3 * total_volume
            values[bucket] = (weighted_sum + divisor // 2) // divisor
    return values
