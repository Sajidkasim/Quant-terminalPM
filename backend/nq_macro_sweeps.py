"""Detect known session-level sweeps for the New York macro setup."""

from dataclasses import dataclass
from typing import Iterator, Literal, Optional

from .execution_model import NQ_TICK_SCALE
from .historical_bars import Bar

Reference = Literal["day", "london", "asia"]

# Seconds on the local New York clock, relative to the trading date's midnight.
MACRO_WINDOWS = ((9 * 3600 + 50 * 60, 10 * 3600 + 10 * 60),
                 (10 * 3600 + 50 * 60, 11 * 3600 + 10 * 60))
EXTENDED_MACRO_WINDOWS = ((9 * 3600 + 45 * 60, 10 * 3600 + 15 * 60),
                          (10 * 3600 + 45 * 60, 11 * 3600 + 15 * 60))


@dataclass(frozen=True)
class MacroSweep:
    macro_start: int
    second: int
    reference: Reference
    side: Literal["high", "low"]
    level: int
    print_extreme: int


def detect_sweeps(
    seconds: dict[int, Bar],
    day_start: int,
    london_window: Optional[tuple[int, int]] = None,
    asia_window: Optional[tuple[int, int]] = None,
    *,
    windows: tuple[tuple[int, int], ...] = MACRO_WINDOWS,
) -> Iterator[MacroSweep]:
    """Compare each print with day levels from completed one-minute candles.

    Track the first breach of each session level once its configured window closes.
    Report only breaches inside a macro. A bar can breach multiple references.
    """
    day_levels: dict[str, int] = {}
    minute_levels: dict[str, int] = {}
    references: dict[Reference, tuple[int, int]] = {}
    if london_window is not None:
        references["london"] = london_window
    if asia_window is not None:
        references["asia"] = asia_window
    range_levels: dict[tuple[Reference, str], int] = {}
    range_taken: set[tuple[Reference, str]] = set()
    reported_this_minute: set[str] = set()
    active_minute = None

    for second, bar in sorted(seconds.items()):
        if second >= windows[-1][1]:
            break
        macro_start = next((start for start, end in windows if start <= second < end), None)
        minute = second // 60
        if minute != active_minute:
            day_levels.update(minute_levels)
            minute_levels.clear()
            reported_this_minute.clear()
            active_minute = minute

        for side, price, direction in (("high", bar.high, 1), ("low", bar.low, -1)):
            for reference, (start, end) in references.items():
                key = (reference, side)
                level = range_levels.get(key)
                if start <= second < end:
                    if level is None or (price - level) * direction > 0:
                        range_levels[key] = price
                elif second >= end and level is not None and key not in range_taken:
                    if (price - level) * direction >= NQ_TICK_SCALE:
                        range_taken.add(key)
                        if macro_start is not None:
                            yield MacroSweep(macro_start, second, reference, side, level, price)

            if second < day_start:
                continue
            prior_day = day_levels.get(side)
            if (macro_start is not None and prior_day is not None and side not in reported_this_minute
                    and (price - prior_day) * direction >= NQ_TICK_SCALE):
                reported_this_minute.add(side)
                yield MacroSweep(macro_start, second, "day", side, prior_day, price)
            current = minute_levels.get(side, prior_day)
            if current is None or (price - current) * direction > 0:
                minute_levels[side] = price
