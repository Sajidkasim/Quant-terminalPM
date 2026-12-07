"""Replay the QQQ opening reversal with a five-second trigger."""

import argparse
from contextlib import closing
from dataclasses import dataclass
from datetime import date, datetime, timedelta
from decimal import Decimal
from pathlib import Path

from databento_dbn import Metadata
from typing import Callable, Iterator, Literal, Optional

from .backtests import (
    BacktestCreate, BacktestSession, ClosedTrade, ExitKind, HistoricalRunRequest, HistoricalRunSnapshot,
    OpeningSettings, ReplayBar, StrategySnapshot, TradeReplay, minute_of_day, month_range,
)
from .datasets import read_dbn_metadata
from .db import DeskStore
from .equity_calendar import session_close
from .historical_bars import Bar, NY, PRICE_SCALE, epoch, read_bars

SYMBOL = "QQQ"
OPEN_MINUTE = 9 * 60 + 30
SIGNAL_START = 10 * 60  # Seconds after 09:30 New York time.
CUTOFF = 15 * 60
INTERVAL: Literal[5] = 5
DEFAULT_SETTINGS = OpeningSettings()


def opening_offset(clock: str) -> int:
    return (minute_of_day(clock) - OPEN_MINUTE) * 60


@dataclass(frozen=True)
class Entry:
    second: int
    signal: int
    price: int
    reference: int
    stop: int
    target: int
    side: int


@dataclass(frozen=True)
class Exit:
    second: int
    price: int
    kind: ExitKind
    reason: str


def aggregate(seconds: dict[int, Bar], interval: int) -> dict[int, Bar]:
    candles: dict[int, Bar] = {}
    for second, source in sorted(seconds.items()):
        bucket = second - second % interval
        first = candles.get(bucket)
        candles[bucket] = source if first is None else Bar(
            first.open, max(first.high, source.high), min(first.low, source.low), source.close,
        )
    return candles


def find_entry(seconds: dict[int, Bar], candles: dict[int, Bar], side: int, stop: int,
               settings: OpeningSettings = DEFAULT_SETTINGS) -> tuple[Optional[Entry], str]:
    def swing_price(bar: Bar) -> int:
        return bar.high if side > 0 else bar.low

    swings: list[int] = []
    skip = "No 5-second close broke the last confirmed swing in the reversal direction."
    first_signal = opening_offset(settings.entryStart)
    last_entry = opening_offset(settings.entryEnd)
    for offset in range(2 * INTERVAL, last_entry - INTERVAL, INTERVAL):
        left = candles.get(offset - 2 * INTERVAL)
        previous = candles.get(offset - INTERVAL)
        current = candles.get(offset)
        if previous is None or current is None:
            continue
        if left is not None:
            level = swing_price(previous)
            if (level - swing_price(left)) * side > 0 and (level - swing_price(current)) * side > 0:
                swings.append(level)
        if offset < first_signal or not swings:
            continue
        reference = swings[-1]
        if (previous.close - reference) * side > 0 or (current.close - reference) * side <= 0:
            continue
        target = min(
            (level for level in swings if (level - current.close) * side > 0),
            key=lambda level: (level - current.close) * side,
            default=None,
        )
        if target is None:
            skip = "A reversal close broke structure, but there was no confirmed swing beyond it to target."
            continue
        fill = next((second for second in range(offset + INTERVAL, offset + 2 * INTERVAL) if second in seconds), None)
        if fill is None:
            skip = "A reversal close broke structure, but the next 5-second candle had no trades for entry."
            continue
        price = seconds[fill].open
        if (price - stop) * side <= 0:
            skip = f"The next candle opened at or through the {settings.stopReference} stop."
            continue
        if (target - price) * side <= 0:
            skip = "The next candle opened at or through the swing target."
            continue
        return Entry(fill, offset, price, reference, stop, target, side), ""
    return None, skip


def find_exit(seconds: dict[int, Bar], entry: Entry, settings: OpeningSettings = DEFAULT_SETTINGS) -> Exit:
    cutoff = opening_offset(settings.timedExit)
    for second in range(entry.second, cutoff):
        bar = seconds.get(second)
        if bar is None:
            continue
        if (bar.open - entry.stop) * entry.side < 0:
            return Exit(second, bar.open, "gap_stop", f"Price gapped through the {settings.stopReference} stop.")
        if (bar.open - entry.target) * entry.side >= 0:
            return Exit(second, entry.target, "target", "Price reached the swing target.")
        adverse, favorable = (bar.low, bar.high) if entry.side > 0 else (bar.high, bar.low)
        if (adverse - entry.stop) * entry.side <= 0:
            return Exit(second, entry.stop, "stop", f"Price reached the {settings.stopReference} stop.")
        if (favorable - entry.target) * entry.side >= 0:
            return Exit(second, entry.target, "target", "Price reached the swing target.")
    return Exit(cutoff, seconds[cutoff].open, "timed", f"Position closed at the {settings.timedExit} time cutoff.")


def evaluate(day: date, seconds: dict[int, Bar],
             settings: OpeningSettings = DEFAULT_SETTINGS) -> tuple[Optional[ClosedTrade], BacktestSession]:
    minutes = aggregate(seconds, 60)
    stop_offset = opening_offset(settings.stopReference)
    cutoff = opening_offset(settings.timedExit)
    if any(offset not in minutes for offset in range(0, cutoff, 60)) or cutoff not in seconds:
        return None, BacktestSession(date=day.isoformat(), outcome="unavailable",
                                     reason=f"Missing a required minute candle or the {settings.timedExit}:00 exit bar.")
    move = minutes[SIGNAL_START - 60].close - minutes[0].open
    if not move:
        return None, BacktestSession(date=day.isoformat(), outcome="skipped", reason="Opening move was flat.")
    side = -1 if move > 0 else 1
    candles = aggregate(seconds, INTERVAL)
    stop = minutes[stop_offset].low if side > 0 else minutes[stop_offset].high
    entry, skip = find_entry(seconds, candles, side, stop, settings)
    if entry is None:
        return None, BacktestSession(date=day.isoformat(), outcome="skipped", reason=skip)

    close = find_exit(seconds, entry, settings)
    opened_at = epoch(day, OPEN_MINUTE)
    entry_bucket = entry.second - entry.second % INTERVAL
    exit_bucket = close.second - close.second % INTERVAL
    direction = "Long" if side > 0 else "Short"
    relation = "above" if side > 0 else "below"
    reason = (f"{direction}: 5-second candle closed {relation} the confirmed swing at "
              f"${entry.reference / PRICE_SCALE:.2f}. {close.reason}")
    gross = round(Decimal((close.price - entry.price) * side * settings.shares) / (PRICE_SCALE // 100))
    cost = 2 * (settings.feeCentsPerOrder + settings.slippageCentsPerSharePerSide * settings.shares)
    trade = ClosedTrade(
        symbol=SYMBOL, reason=reason,
        closedAt=datetime.fromtimestamp(opened_at + close.second, NY).isoformat(),
        grossPnlCents=gross, netPnlCents=gross - cost,
        replay=TradeReplay(
            side="long" if side > 0 else "short", barIntervalSeconds=INTERVAL,
            signalTime=opened_at + entry.signal, entryTime=opened_at + entry_bucket, exitTime=opened_at + exit_bucket,
            entryPrice=entry.price / PRICE_SCALE, stopPrice=entry.stop / PRICE_SCALE,
            targetPrice=entry.target / PRICE_SCALE, exitPrice=close.price / PRICE_SCALE, exitKind=close.kind,
            bars=[ReplayBar(time=opened_at + offset, open=bar.open / PRICE_SCALE, high=bar.high / PRICE_SCALE,
                            low=bar.low / PRICE_SCALE, close=bar.close / PRICE_SCALE)
                  for offset, bar in candles.items() if offset <= exit_bucket],
        ),
    )
    return trade, BacktestSession(date=day.isoformat(), outcome="traded", reason=reason)


def archive_header(path: Path) -> Metadata:
    header = read_dbn_metadata(path, ".dbn.zst")
    if (header.dataset != "XNAS.ITCH" or str(header.schema) != "ohlcv-1s"
            or str(header.stype_in) != "raw_symbol" or str(header.stype_out) != "instrument_id"
            or not header.mappings.get(SYMBOL)):
        raise ValueError("Use a Databento XNAS.ITCH QQQ archive with 1-second OHLCV and instrument mappings.")
    return header


def scheduled_days(month: str) -> list[date]:
    first, end = month_range(month)
    days = (first + timedelta(days=offset) for offset in range((end - first).days))
    return [day for day in days if session_close(day)]


def read_sessions(path: Path, days: list[date], settings: OpeningSettings,
                  header: Metadata) -> Iterator[tuple[date, dict[int, Bar], str]]:
    mappings = header.mappings[SYMBOL]
    cutoff = opening_offset(settings.timedExit)
    with closing(read_bars(path)) as records:
        pending = next(records, None)
        for day in days:
            opening = epoch(day, OPEN_MINUTE)
            stop_reading = opening + cutoff + INTERVAL
            if minute_of_day(settings.timedExit) > session_close(day):
                yield day, {}, "The scheduled early close precedes the configured cutoff."
                continue
            ids = {int(mapping["symbol"]) for mapping in mappings
                   if mapping["start_date"] <= day < mapping["end_date"]}
            if len(ids) > 1:
                raise ValueError(f"Conflicting QQQ instrument IDs for {day}.")
            if not ids:
                yield day, {}, "The archive has no QQQ instrument mapping for this session."
                continue
            bars: dict[int, Bar] = {}
            while pending is not None and pending.ts_event < stop_reading * PRICE_SCALE:
                second = pending.ts_event // PRICE_SCALE
                if second >= opening and pending.instrument_id in ids:
                    offset = second - opening
                    if offset in bars:
                        raise ValueError(f"Duplicate QQQ bar at {datetime.fromtimestamp(second, NY).isoformat()}.")
                    bars[offset] = Bar(pending.open, pending.high, pending.low, pending.close)
                pending = next(records, None)
            yield day, bars, ""


def build_month(path: Path, month: str, settings: OpeningSettings, trades: list[ClosedTrade],
                coverage: list[BacktestSession], snapshot: Optional[HistoricalRunSnapshot]) -> BacktestCreate:
    start, end = month_range(month)
    return BacktestCreate(
        strategy=StrategySnapshot(
            name="QQQ Opening Reversal · 5s Structure Shift", version="qqq-opening-structure-shift-v1",
            parameters={"timezone": "America/New_York", "openingWindow": "09:30–09:40",
                        "contextSeconds": 60, "triggerSeconds": INTERVAL, "executionSeconds": 1,
                        "swingBarsPerSide": 1, "maxTradesPerDay": 1, **settings.model_dump()},
            rules=("Compare the 09:39 one-minute close with the 09:30 open and fade that move. "
                   f"Starting with the {settings.entryStart} five-second candle, look for a close through "
                   "the last confirmed swing: below the swing low for a short or above the swing high for a long. "
                   "A swing must be strictly above or below its two adjacent consecutive candles and is known "
                   "when the right candle closes. Target the closest already-confirmed morning swing in the trade "
                   f"direction beyond the signal close. Use the {settings.stopReference} minute high for a short "
                   "stop and the low for a long stop. Enter on the next five-second candle if it opens between "
                   f"stop and target and entry occurs before {settings.entryEnd}. Take at most one trade per day. "
                   f"Exit at stop, target, or {settings.timedExit}, whichever comes first."),
        ),
        dataset=f"Databento XNAS.ITCH QQQ 1-second OHLCV · {path.name}"[:200],
        periodStart=start.isoformat(), periodEnd=(end - timedelta(days=1)).isoformat(),
        trades=trades, sessions=coverage, pnlBasis="net" if snapshot else "gross", historical=snapshot,
        executionNotes=(f"{settings.shares} QQQ share(s). Each side deducts {settings.feeCentsPerOrder}¢ per order "
                        f"plus {settings.slippageCentsPerSharePerSide}¢ slippage per share from gross P&L. "
                        "Chart prices show the modeled fills before cost deductions. Entry uses the first "
                        "trade open of the next five-second candle. One-second OHLC evaluates stops and targets. "
                        "Stop gaps fill at the worse open. Target touches fill at the limit price. When both levels "
                        "are touched within a second and the open is between them, the stop wins. The time exit "
                        f"uses the {settings.timedExit}:00 open. Replay markers sit on their five-second candles. "
                        "Empty intervals have no candles and are not filled with synthetic prices."),
    )


def execute_months(path: Path, months: list[str], settings: OpeningSettings,
                   progress: Callable[[int, int], None],
                   snapshots: dict[str, HistoricalRunSnapshot]) -> list[BacktestCreate]:
    header = archive_header(path)
    days = [day for month in months for day in scheduled_days(month)]
    trades: dict[str, list[ClosedTrade]] = {month: [] for month in months}
    coverage: dict[str, list[BacktestSession]] = {month: [] for month in months}
    progress(0, len(days))
    for done, (day, bars, unavailable) in enumerate(read_sessions(path, days, settings, header), 1):
        month = day.isoformat()[:7]
        if unavailable:
            trade = None
            session = BacktestSession(date=day.isoformat(), outcome="unavailable", reason=unavailable)
        else:
            trade, session = evaluate(day, bars, settings)
        coverage[month].append(session)
        if trade is not None:
            trades[month].append(trade)
        progress(done, len(days))
    return [build_month(path, month, settings, trades[month], coverage[month], snapshots.get(month))
            for month in months]


def run_request(path: Path, request: HistoricalRunRequest, batch_id: str,
                progress: Callable[[int, int], None]) -> list[BacktestCreate]:
    before = path.stat()
    snapshots = {
        month: HistoricalRunSnapshot(batchId=batch_id, month=month, request=request,
                                     archiveSizeBytes=before.st_size, archiveModifiedAt=str(before.st_mtime_ns))
        for month in request.months
    }
    results = execute_months(path, request.months, request.settings, progress, snapshots)
    after = path.stat()
    if (before.st_dev, before.st_ino, before.st_size, before.st_mtime_ns) != (
        after.st_dev, after.st_ino, after.st_size, after.st_mtime_ns
    ):
        raise ValueError("The dataset changed during replay. Run it again after the archive is stable.")
    return results


def replay(path: Path) -> BacktestCreate:
    return execute_months(path, ["2025-01"], DEFAULT_SETTINGS, lambda done, total: None, {})[0]


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("bars", type=Path, help="Databento QQQ .dbn.zst archive of 1-second OHLCV bars")
    args = parser.parse_args()
    run = DeskStore().save_backtest(replay(args.bars))
    print(run.summary.model_dump_json())
    print(run.metrics.model_dump_json())


if __name__ == "__main__":
    main()
