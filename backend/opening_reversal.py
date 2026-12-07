"""Replay the fixed 09:40 New York opening reversal on local DBN bars."""
import argparse
import json
from dataclasses import dataclass
from datetime import date, datetime, timedelta
from pathlib import Path
from typing import Literal, Optional

from databento_dbn import DBNDecoder, InstrumentDefMsg
from zstandard import ZstdDecompressor

from .backtests import BacktestCreate, BacktestSession, ClosedTrade, ReplayBar, StrategySnapshot, TradeReplay
from .db import DeskStore
from .historical_bars import Bar, NY, PRICE_SCALE, epoch, read_bars

START = date(2025, 1, 1)
END = date(2025, 1, 31)
SYMBOL = "NQH5"
FIRST_MINUTE = 9 * 60 + 30
ENTRY_MINUTE = FIRST_MINUTE + 10
EXIT_MINUTE = ENTRY_MINUTE + 5


@dataclass(frozen=True)
class Decision:
    side: int
    entry: int
    stop: int
    exit: int
    minute: int
    kind: Literal["timed", "stop", "gap_stop"]
    reason: str


def evaluate(bars: dict[int, Bar]) -> tuple[Optional[Decision], str]:
    if any(minute not in bars for minute in range(FIRST_MINUTE, EXIT_MINUTE + 1)):
        return None, "Missing required one-minute bars"
    move = bars[ENTRY_MINUTE - 1].close - bars[FIRST_MINUTE].open
    if not move:
        return None, "Opening move was flat"
    side = -1 if move > 0 else 1
    direction = "Short" if side < 0 else "Long"
    entry = bars[ENTRY_MINUTE].open
    reference = bars[FIRST_MINUTE + 5]
    stop = reference.high if side < 0 else reference.low
    if (entry - stop) * side <= 0:
        return None, f"{direction} stop is on the wrong side of entry or equal to it"
    for minute in range(ENTRY_MINUTE, EXIT_MINUTE):
        bar = bars[minute]
        if (bar.open - stop) * side <= 0:
            return Decision(side, entry, stop, bar.open, minute, "gap_stop", f"{direction}: stop gap filled at bar open"), ""
        extreme = bar.high if side < 0 else bar.low
        if (extreme - stop) * side <= 0:
            return Decision(side, entry, stop, stop, minute, "stop", f"{direction}: 09:35 stop hit during this bar"), ""
    return Decision(side, entry, stop, bars[EXIT_MINUTE].open, EXIT_MINUTE, "timed", f"{direction}: five-minute time exit"), ""


def contract_ids(folder: Path) -> dict[date, int]:
    ids = {}
    day = START
    while day <= END:
        path = folder / f"glbx-mdp3-{day:%Y%m%d}.definition.dbn.zst"
        if day.weekday() < 5 and path.is_file():
            decoder = DBNDecoder()
            with path.open("rb") as file, ZstdDecompressor().stream_reader(file) as stream:
                while chunk := stream.read(256 * 1024):
                    decoder.write(chunk)
                    for record in decoder.decode():
                        if isinstance(record, InstrumentDefMsg) and record.raw_symbol == SYMBOL:
                            if record.unit_of_measure_qty != 20 * PRICE_SCALE:
                                raise ValueError(f"Unexpected contract multiplier for {SYMBOL} on {day}")
                            if day in ids and ids[day] != record.instrument_id:
                                raise ValueError(f"Conflicting definitions for {SYMBOL} on {day}")
                            ids[day] = record.instrument_id
        day += timedelta(days=1)
    if not ids:
        raise ValueError(f"No January 2025 definitions found for {SYMBOL}.")
    return ids


def replay(path: Path, definitions: Path) -> BacktestCreate:
    ids = contract_ids(definitions)
    contract_set = set(ids.values())
    start_ns = int(datetime(2025, 1, 1, tzinfo=NY).timestamp()) * PRICE_SCALE
    end_ns = int(datetime(2025, 2, 1, tzinfo=NY).timestamp()) * PRICE_SCALE
    sessions: dict[date, dict[int, Bar]] = {}
    for record in read_bars(path):
        timestamp = record.ts_event
        if timestamp >= end_ns:
            break
        if timestamp < start_ns or record.instrument_id not in contract_set:
            continue
        local = datetime.fromtimestamp(timestamp // PRICE_SCALE, NY)
        minute = local.hour * 60 + local.minute
        if FIRST_MINUTE <= minute <= EXIT_MINUTE and ids.get(local.date()) == record.instrument_id:
            day_bars = sessions.setdefault(local.date(), {})
            if minute in day_bars:
                raise ValueError(f"Duplicate bar for {SYMBOL} at {local.isoformat()}.")
            day_bars[minute] = Bar(record.open, record.high, record.low, record.close)
    else:
        raise ValueError("Historical archive did not extend beyond January 2025.")
    trades = []
    coverage = []
    day = START
    while day <= END:
        if day.weekday() < 5:
            bars = sessions.get(day, {})
            decision, reason = evaluate(bars)
            if decision is None:
                outcome = "unavailable" if len(bars) < EXIT_MINUTE - FIRST_MINUTE + 1 else "skipped"
                coverage.append(BacktestSession(date=day.isoformat(), outcome=outcome, reason=reason))
            else:
                cents, remainder = divmod((decision.exit - decision.entry) * decision.side * 20 * 100, PRICE_SCALE)
                if remainder:
                    raise ValueError(f"Unexpected sub-cent P&L for {day}.")
                exit_time = epoch(day, decision.minute)
                trades.append(ClosedTrade(
                    closedAt=datetime.fromtimestamp(exit_time, NY).isoformat(),
                    netPnlCents=cents, symbol=SYMBOL, reason=decision.reason,
                    replay=TradeReplay(
                        side="short" if decision.side < 0 else "long",
                        entryTime=epoch(day, ENTRY_MINUTE), exitTime=exit_time, exitKind=decision.kind,
                        entryPrice=decision.entry / PRICE_SCALE, stopPrice=decision.stop / PRICE_SCALE,
                        exitPrice=decision.exit / PRICE_SCALE,
                        bars=[
                            ReplayBar(time=epoch(day, minute), open=bar.open / PRICE_SCALE,
                                      high=bar.high / PRICE_SCALE, low=bar.low / PRICE_SCALE,
                                      close=bar.close / PRICE_SCALE)
                            for minute, bar in sorted(bars.items())
                        ],
                    ),
                ))
                coverage.append(BacktestSession(date=day.isoformat(), outcome="traded", reason=decision.reason))
        day += timedelta(days=1)
    return BacktestCreate(
        strategy=StrategySnapshot(
            name="NQ Opening Reversal", version="opening-reversal-v1",
            parameters={"timezone": "America/New_York", "entry": "09:40", "timedExit": "09:45",
                        "stopReference": "09:35", "contracts": 1, "feesUsd": 0, "slippageTicks": 0},
            rules=("Compare the 09:39 close to the 09:30 open. Fade a positive or negative move at the "
                   "09:40 open and skip a flat move. For shorts use the 09:35 high as the stop. For longs use its low. "
                   "Skip a missing bar or an invalid stop. Exit at the 09:45 open if the stop has not hit."),
        ),
        dataset=f"Databento GLBX.MDP3 one-minute bars and daily definitions, {SYMBOL}",
        periodStart=START.isoformat(), periodEnd=END.isoformat(), trades=trades,
        sessions=coverage, pnlBasis="gross",
        executionNotes=("GROSS baseline, one contract, zero fees and slippage because none were provided. "
                        "Stops fill at the stop or a worse bar open on a gap. Intrabar stop times identify the containing minute."),
    )


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("bars", type=Path)
    parser.add_argument("definitions", type=Path)
    args = parser.parse_args()
    run = DeskStore().save_backtest(replay(args.bars, args.definitions))
    print(run.summary.model_dump_json())
    print(run.executionNotes)
    print(json.dumps({"wins": sum(t.netPnlCents > 0 for t in run.trades),
                      "losses": sum(t.netPnlCents < 0 for t in run.trades)}))


if __name__ == "__main__":
    main()
