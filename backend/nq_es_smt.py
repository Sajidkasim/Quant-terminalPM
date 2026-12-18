"""Read paired Databento one-minute bars and classify same-side sweeps."""
from contextlib import closing
from datetime import date, datetime, time, timedelta, timezone
from pathlib import Path
from typing import Iterator, Optional

from databento_dbn import Metadata

from .datasets import read_dbn_metadata
from .equity_calendar import session_close
from .historical_bars import Bar, NY, PRICE_SCALE, epoch, read_bars
from .nq_macro_sweeps import MacroSweep, detect_sweeps
from .nq_structure_shift import load_degraded_dates, resolve_contract_for_day

SMT_WINDOW = (9 * 3600 + 30 * 60, 14 * 3600)


def paired_header(path: Path, header: Optional[Metadata] = None) -> Metadata:
    if header is None:
        header = read_dbn_metadata(path, ".dbn.zst")
    if (header.dataset != "GLBX.MDP3" or str(header.schema) != "ohlcv-1m"
            or str(header.stype_in) != "parent" or str(header.stype_out) != "instrument_id"
            or not {"NQ.FUT", "ES.FUT"} <= set(header.symbols) or not header.mappings):
        raise ValueError("Select a Databento one-minute archive containing both NQ and ES outrights.")
    return header


def paired_sessions(path: Path, days: list[date], header: Metadata, *, from_midnight: bool = False) -> Iterator[
    tuple[date, dict[int, Bar], dict[int, Bar], str, str, str]
]:
    """Use a single selected quarterly outright per market and trading date."""
    degraded = load_degraded_dates(path)
    with closing(read_bars(path)) as records:
        pending = next(records, None)
        for day in days:
            nq_symbol, nq_id, nq_issue = resolve_contract_for_day(header, day, "NQ")
            es_symbol, es_id, es_issue = resolve_contract_for_day(header, day, "ES")
            midnight = epoch(day, 0)
            start = midnight if from_midnight else int(datetime.combine(day - timedelta(days=1), time(20), NY).timestamp())
            end = epoch(day, 16 * 60)
            utc_start = datetime.fromtimestamp(start, timezone.utc).date().isoformat()
            utc_end = datetime.fromtimestamp(end - 1, timezone.utc).date().isoformat()
            issue = nq_issue or es_issue
            if not issue and (utc_start in degraded or utc_end in degraded):
                issue = "Databento marked part of the paired trading day degraded or missing."
            if not issue and session_close(day) != 16 * 60:
                issue = "The scheduled early close precedes the 16:00 time exit."
            if issue:
                yield day, {}, {}, nq_symbol or "", es_symbol or "", issue
                continue
            nq: dict[int, Bar] = {}
            es: dict[int, Bar] = {}
            markets = {nq_id: nq, es_id: es}
            while pending is not None and pending.ts_event < end * PRICE_SCALE:
                tick = pending.ts_event // PRICE_SCALE
                market = markets.get(pending.instrument_id)
                if tick >= start and market is not None:
                    offset = tick - midnight
                    if offset in market or offset % 60:
                        raise ValueError(f"Duplicate or misaligned one-minute candle on {day}.")
                    market[offset] = Bar(pending.open, pending.high, pending.low, pending.close, pending.volume)
                pending = next(records, None)
            yield day, nq, es, nq_symbol, es_symbol, ""


def paired_sweeps(nq: dict[int, Bar], es: dict[int, Bar], day_start: int,
                  *, windows: tuple[tuple[int, int], ...] = (SMT_WINDOW,)) -> tuple[
    list[MacroSweep], dict[tuple[int, str], str]
]:
    """One aligned minute is the comparison unit. Both markets use their own day extremes."""
    nq_sweeps = {(row.second, row.side): row for row in detect_sweeps(nq, day_start, windows=windows)}
    es_sweeps = {(row.second, row.side): row for row in detect_sweeps(es, day_start, windows=windows)}
    events, sources = [], {}
    for key in sorted(nq_sweeps.keys() | es_sweeps.keys()):
        second, side = key
        if second not in nq or second not in es:
            continue
        nq_sweep = nq_sweeps.get(key)
        es_sweep = es_sweeps.get(key)
        sources[key] = "both" if nq_sweep and es_sweep else "NQ" if nq_sweep else "ES"
        # The lead market supplies the sweep time. The bracket always uses NQ prices.
        events.append(nq_sweep or es_sweep)
    return events, sources
