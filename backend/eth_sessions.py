"""Session-aligned outright data for the full-session HTF strategy (New York clock)."""

from contextlib import closing
from dataclasses import dataclass, field
from datetime import date, timedelta
from pathlib import Path
from typing import Iterator, Optional

from databento_dbn import Metadata

from .backtests import month_range
from .equity_calendar import closures, good_friday, observed, weekday_in_month
from .historical_bars import Bar, PRICE_SCALE, epoch, read_bars
from .nq_structure_shift import load_degraded_dates, resolve_contract_for_day

DAY = timedelta(days=1)


def eth_close(day: date) -> int:
    """Research calendar, in NY minutes. Reject uncovered sessions separately."""
    year = day.year
    new_year = date(year, 1, 1)
    if (day.weekday() >= 5 or day == new_year + DAY * (new_year.weekday() == 6)
            or day == observed(date(year, 12, 25))):
        return 0
    if day == good_friday(year):
        return 9 * 60 + 15
    # US equity holidays with a shortened Globex session. Do not infer a
    # scheduled close from the last print, which is unknown at entry time.
    if day in closures(year):
        return 13 * 60
    if (day == weekday_in_month(date(year, 11, 1), 3, 4) + DAY
            or (day.month, day.day) in ((7, 3), (12, 24))):
        return 13 * 60 + 15
    return 17 * 60


@dataclass(frozen=True)
class Candle:
    start: int
    end: int
    bar: Bar
    first: int  # actual first print, which need not coincide with the bucket edge


@dataclass
class Session:
    day: date
    start: int
    end: int
    selected: bool
    symbol: str
    instrument: Optional[int]
    issue: str = ""
    seconds: dict[int, Bar] = field(default_factory=dict)
    minutes: list[Candle] = field(default_factory=list)

    def candles(self, interval: int) -> list[Candle]:
        if interval == 1:
            return self.minutes
        return self.candles_seconds(interval * 60)

    def candles_seconds(self, width: int) -> list[Candle]:
        if width == 60:
            return self.minutes
        if width < 60:
            result: list[Candle] = []
            current = -1
            first = o = h = low = close = 0
            for ts, bar in self.seconds.items():
                bucket = ts - (ts - self.start) % width
                if bucket != current:
                    if current >= 0:
                        result.append(Candle(current, min(current + width, self.end), Bar(o, h, low, close), first))
                    current = bucket
                    first, o, h, low, close = ts, bar.open, bar.high, bar.low, bar.close
                else:
                    if bar.high > h:
                        h = bar.high
                    if bar.low < low:
                        low = bar.low
                    close = bar.close
            if current >= 0:
                result.append(Candle(current, min(current + width, self.end), Bar(o, h, low, close), first))
            return result
        result = []
        i = 0
        while i < len(self.minutes):
            source = self.minutes[i]
            start = source.start - (source.start - self.start) % width
            end = min(start + width, self.end)
            j = i + 1
            high, low = source.bar.high, source.bar.low
            while j < len(self.minutes) and self.minutes[j].start < end:
                bar = self.minutes[j].bar
                high = max(high, bar.high)
                low = min(low, bar.low)
                j += 1
            result.append(Candle(start, end, Bar(source.bar.open, high, low, self.minutes[j-1].bar.close), source.first))
            i = j
        return result

    def prepare(self) -> None:
        # Empty seconds are normal in OHLCV. Never carry a price into an empty bucket.
        if self.issue:
            return
        if not self.seconds or next(iter(self.seconds)) >= self.start + 900 or next(reversed(self.seconds)) < self.end - 60:
            self.issue = "Missing the ETH open or the final cutoff minute."
            return
        current = -1
        previous = self.start
        for ts, bar in self.seconds.items():
            if ts - previous > 30 * 60:
                self.issue = "More than 30 minutes without a print inside the session."
                self.minutes.clear()
                return
            previous = ts
            if ts >= current + 60:
                if current >= 0:
                    self.minutes.append(Candle(current, current + 60, Bar(o, h, low, close), first))
                current = ts - ts % 60
                first, o, h, low = ts, bar.open, bar.high, bar.low
            else:
                if bar.high > h:
                    h = bar.high
                if bar.low < low:
                    low = bar.low
            close = bar.close
        self.minutes.append(Candle(current, current + 60, Bar(o, h, low, close), first))


def calendar(months: list[str]) -> list[tuple[date, bool]]:
    # Include the preceding quarter for daily levels. Rolls always reset the book.
    requested = set(months)
    days = set()
    for month in requested:
        start, end = month_range(month)
        if (start - DAY).strftime("%Y-%m") not in requested:
            start -= DAY * 100
        days.update(start + DAY * i for i in range((end - start).days))
    return [(d, d.strftime("%Y-%m") in requested) for d in sorted(days) if eth_close(d)]


def sessions(path: Path, header: Metadata, root: str, days: list[tuple[date, bool]]) -> Iterator[Session]:
    degraded = load_degraded_dates(path)
    with closing(read_bars(path)) as records:
        record = next(records, None)
        for day, selected in days:
            start, end = epoch(day - DAY, 18 * 60), epoch(day, eth_close(day))
            symbol, instrument, issue = resolve_contract_for_day(header, day, root)
            if day.isoformat() in degraded or (day - DAY).isoformat() in degraded:
                issue = "Databento flagged a UTC date in this ETH session."
            if start * PRICE_SCALE < header.start or end * PRICE_SCALE > header.end:
                issue = "The full ETH session is outside the archive."
            session = Session(day, start, end, selected, symbol or root, instrument, issue)
            if not issue and instrument is not None:
                last = start - 1
                start_ns, end_ns = start * PRICE_SCALE, end * PRICE_SCALE
                while record is not None and record.ts_event < start_ns:
                    record = next(records, None)
                while record is not None and record.ts_event < end_ns:
                    if record.instrument_id == instrument:
                        ts = record.ts_event // PRICE_SCALE
                        if ts <= last:
                            raise ValueError(f"Duplicate or out-of-order {symbol} print on {day}.")
                        last = ts
                        session.seconds[ts] = Bar(record.open, record.high, record.low, record.close)
                    record = next(records, None)
            session.prepare()
            yield session
