"""Session-aligned outright and spot data for full-session HTF strategies (New York clock)."""

import sqlite3
from contextlib import closing
from dataclasses import dataclass, field
from datetime import date, timedelta
from pathlib import Path
from typing import Iterator, Optional

from databento_dbn import Metadata

from .backtests import month_range
from .equity_calendar import closures, good_friday, observed, weekday_in_month
from .historical_bars import Bar, PRICE_SCALE, epoch, read_bars
from .nq_structure_shift import archive_header, load_degraded_dates, resolve_contract_for_day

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
    bar_seconds: int = 1

    def candles(self, interval: int) -> list[Candle]:
        if interval == 1:
            return self.minutes
        return self.candles_seconds(interval * 60)

    def candles_seconds(self, width: int) -> list[Candle]:
        if width < self.bar_seconds:
            raise ValueError("A candle cannot be shorter than the source data resolution.")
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

    def prepare(self, open_grace_seconds: int = 900) -> None:
        # Empty seconds are normal in OHLCV. Never carry a price into an empty bucket.
        if self.issue:
            return
        if not self.seconds or next(iter(self.seconds)) >= self.start + open_grace_seconds or next(reversed(self.seconds)) < self.end - 60:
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


def sessions(path: Path, header: Metadata, root: str, days: list[tuple[date, bool]], *,
             fallback: Optional[Path] = None) -> Iterator[Session]:
    with closing(archive_sessions(path, header, root, days)) as primary:
        if fallback is None:
            yield from primary
            return
        minute_header = archive_header(fallback, allow_minutes=True)
        with closing(archive_sessions(fallback, minute_header, root, days)) as minutes:
            for a, b in zip(primary, minutes):
                if (not b.issue and (a.instrument is None or a.symbol == b.symbol)
                        and (a.issue or {c.start for c in b.minutes} - {c.start for c in a.minutes})):
                    yield b
                else:
                    yield a


def archive_sessions(path: Path, header: Metadata, root: str, days: list[tuple[date, bool]]) -> Iterator[Session]:
    degraded = load_degraded_dates(path)
    minute_bars = str(header.schema) == "ohlcv-1m"
    with closing(read_bars(path)) as records:
        record = next(records, None)
        for day, selected in days:
            start, end = epoch(day - DAY, 18 * 60), epoch(day, eth_close(day))
            symbol, instrument, issue = resolve_contract_for_day(header, day, root)
            if day.isoformat() in degraded or (day - DAY).isoformat() in degraded:
                issue = "Databento flagged a UTC date in this ETH session."
            if start * PRICE_SCALE < header.start or end * PRICE_SCALE > header.end:
                issue = "The full ETH session is outside the archive."
            session = Session(day, start, end, selected, symbol or root, instrument, issue,
                              bar_seconds=60 if minute_bars else 1)
            if not issue and instrument is not None:
                last = start - 1
                start_ns, end_ns = start * PRICE_SCALE, end * PRICE_SCALE
                while record is not None and record.ts_event < start_ns:
                    record = next(records, None)
                while record is not None and record.ts_event < end_ns:
                    if record.instrument_id == instrument:
                        ts = record.ts_event // PRICE_SCALE
                        if minute_bars and ts % 60:
                            raise ValueError(f"Misaligned one-minute bar on {day}.")
                        if ts <= last:
                            raise ValueError(f"Duplicate or out-of-order {symbol} print on {day}.")
                        last = ts
                        session.seconds[ts] = Bar(record.open, record.high, record.low, record.close)
                    record = next(records, None)
            session.prepare()
            yield session


def spot_sessions(db_path: Path, symbol: str, days: list[tuple[date, bool]]) -> Iterator[Session]:
    """Stream NY ETH-aligned 1-minute sessions from a local Dukascopy SQLite spot archive."""
    if not days:
        return
    open_grace = 4500 if symbol == "XAUUSD" else 900
    with closing(sqlite3.connect(db_path.as_uri() + "?mode=ro", uri=True)) as db:
        bounds = db.execute(
            "SELECT min(time), max(time) FROM spot_bars WHERE symbol = ?",
            (symbol,),
        ).fetchone()
        if not bounds or bounds[0] is None or bounds[1] is None:
            for day, selected in days:
                start, end = epoch(day - DAY, 18 * 60), epoch(day, eth_close(day))
                yield Session(day, start, end, selected, symbol, None, "No spot bars available for this symbol.", bar_seconds=60)
            return
        min_sec, max_sec = int(bounds[0]) // 1000, int(bounds[1]) // 1000
        # Stream in 60-day SQL chunks so multi-year runs stay fast and low-memory.
        chunk_size = 60
        for offset in range(0, len(days), chunk_size):
            batch = days[offset:offset + chunk_size]
            batch_start = epoch(batch[0][0] - DAY, 18 * 60)
            batch_end = epoch(batch[-1][0], eth_close(batch[-1][0]))
            rows = db.execute(
                "SELECT time, open, high, low, close FROM spot_bars "
                "WHERE symbol = ? AND time >= ? AND time < ? ORDER BY time",
                (symbol, batch_start * 1000, batch_end * 1000),
            ).fetchall()
            idx = 0
            total_rows = len(rows)
            for day, selected in batch:
                start, end = epoch(day - DAY, 18 * 60), epoch(day, eth_close(day))
                issue = ""
                if start < min_sec - open_grace or end - 60 > max_sec:
                    issue = "The full ETH session is outside the spot archive."
                session = Session(day, start, end, selected, symbol, None, issue, bar_seconds=60)
                if not issue:
                    start_ms, end_ms = start * 1000, end * 1000
                    while idx < total_rows and rows[idx][0] < start_ms:
                        idx += 1
                    last = start - 1
                    while idx < total_rows and rows[idx][0] < end_ms:
                        ms, raw_o, raw_h, raw_l, raw_c = rows[idx]
                        idx += 1
                        ts = int(ms) // 1000
                        if ts <= last or ts % 60:
                            continue
                        o = int(round(float(raw_o) * PRICE_SCALE))
                        h = int(round(float(raw_h) * PRICE_SCALE))
                        low = int(round(float(raw_l) * PRICE_SCALE))
                        c = int(round(float(raw_c) * PRICE_SCALE))
                        if o <= 0 or h <= 0 or low <= 0 or c <= 0:
                            continue
                        if h < o or h < c:
                            h = max(h, o, c)
                        if low > o or low > c:
                            low = min(low, o, c)
                        last = ts
                        session.seconds[ts] = Bar(o, h, low, c)
                session.prepare(open_grace_seconds=open_grace)
                yield session
