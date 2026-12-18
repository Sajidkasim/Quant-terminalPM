"""Data provenance for local futures replay and the website's spot archive."""

import sqlite3
from contextlib import closing
from hashlib import sha256
from importlib.metadata import version
from pathlib import Path
from typing import Optional


def _engine_version() -> str:
    root = Path(__file__).parent
    modules = (
        "backtests.py", "entry_confirmation.py", "equity_calendar.py", "eth_sessions.py", "execution_model.py",
        "historical_bars.py", "market_indicators.py", "market_regime.py", "htf_precision.py", "htf_signals.py",
        "lean_runner.py", "lean/PrimusReplay.cs", "nq_1120_reversal.py", "nq_asia_london.py", "nq_es_smt.py",
        "nq_htf_pivot_m15.py", "nq_macro_reversal.py", "nq_macro_sweeps.py", "nq_quadrant.py",
        "nq_structure_shift.py", "strategy_registry.py",
    )
    digest = sha256()
    for module in modules:
        digest.update(module.encode())
        digest.update((root / module).read_bytes())
    digest.update(version("databento-dbn").encode())
    return digest.hexdigest()


ENGINE_VERSION = _engine_version()


MINUTE_EXECUTION_NOTE = (
    "Minute sessions use one-minute OHLC for fills and exits. "
    "Stops take priority when both bracket levels touch and the open does not resolve the order."
)


def archive_version(path: Path, fallback: Optional[Path] = None) -> tuple[int, str]:
    primary = path.stat()
    if fallback is None:
        return primary.st_size, str(primary.st_mtime_ns)
    minute = fallback.stat()
    fingerprints = []
    for file in (path, fallback, path.with_name("condition.json"), fallback.with_name("condition.json")):
        try:
            info = file.stat()
        except FileNotFoundError:
            fingerprints.append(None)
        else:
            fingerprints.append((info.st_size, info.st_mtime_ns))
    return primary.st_size + minute.st_size, sha256(repr(fingerprints).encode()).hexdigest()


def replay_source_label(coverage) -> str:
    intervals = {session.sourceBarSeconds for session in coverage if session.sourceBarSeconds}
    if intervals == {60}:
        return "1-minute"
    if 60 in intervals:
        return "1-second + 1-minute fallback"
    return "1-second"


def regime_version(enabled: bool) -> Optional[str]:
    if not enabled:
        return None
    from .market_regime import CACHE_PATH
    try:
        return sha256(CACHE_PATH.read_bytes()).hexdigest()
    except FileNotFoundError:
        return "unavailable"


def spot_coverage(roots: tuple[Path, ...]) -> list[dict]:
    for root in roots:
        path = root / "spot-dukascopy" / "dukascopy-replay.db"
        if path.resolve() != path or not path.is_file():
            continue
        try:
            with closing(sqlite3.connect(path.as_uri() + "?mode=ro", uri=True)) as db:
                rows = db.execute(
                    "SELECT symbol, min(day), max(day), sum(count) FROM spot_days "
                    "WHERE count > 0 AND symbol IN ('XAUUSD','EURUSD','GBPUSD') GROUP BY symbol ORDER BY symbol"
                ).fetchall()
            return [dict(symbol=symbol, firstDay=first, lastDay=last, candles=count)
                    for symbol, first, last, count in rows]
        except sqlite3.Error:
            continue
    return []
