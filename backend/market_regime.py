"""Zero-lookahead 4-box daily market regime classifier shared across all Primus strategies.

Classifies each NY session strictly from *prior* completed daily NQ outright bars:
  - Volatility axis: 20-day ATR% (true range / close, roll-safe) vs. rolling 120-day median
  - Trend axis: 20-day roll-adjusted Kaufman Efficiency Ratio (|net return| / path length >= 0.30)
  - Bias: 20-day net roll-adjusted return direction (bull >= 0, bear < 0)

Boxes:
  - low_vol_trend   (Low-Vol Trend · quiet grind)
  - high_vol_trend  (High-Vol Trend · strong expansion)
  - low_vol_chop    (Low-Vol Chop · dead sideways)
  - high_vol_chop   (High-Vol Chop · violent two-way)
"""

import argparse
from bisect import bisect_left
from contextlib import closing
from datetime import date, timedelta
from pathlib import Path
from statistics import median
from tempfile import NamedTemporaryFile
from typing import Iterable, Literal, Optional, Union

from pydantic import Field

from .backtests import BacktestModel

CACHE_PATH = Path(__file__).resolve().parents[1] / "data" / "macro" / "nq-market-regimes.json"
DEFAULT_ARCHIVE_ROOT = Path.home() / "Documents" / "Primus-data" / "futures-nq-es"

RegimeCode = Literal["low_vol_trend", "high_vol_trend", "low_vol_chop", "high_vol_chop"]

ALL_REGIMES: tuple[RegimeCode, ...] = (
    "low_vol_trend",
    "high_vol_trend",
    "low_vol_chop",
    "high_vol_chop",
)

REGIME_LABELS: dict[str, str] = {
    "low_vol_trend": "Low-Vol Trend",
    "high_vol_trend": "High-Vol Trend",
    "low_vol_chop": "Low-Vol Chop",
    "high_vol_chop": "High-Vol Chop",
}

ATR_WINDOW = 20
VOL_BASELINE_WINDOW = 120
EFFICIENCY_WINDOW = 20
TREND_EFFICIENCY_THRESHOLD = 0.30
DEFAULT_VOL_BASELINE_PCT = 1.25


class DailyOhlc(BacktestModel):
    date: str
    symbol: str
    open: float
    high: float
    low: float
    close: float


class SessionRegime(BacktestModel):
    date: str
    asOfDate: str
    regime: RegimeCode
    volatility: Literal["high", "low"]
    trend: Literal["trend", "chop"]
    bias: Literal["bull", "bear"]
    atr20Pct: float
    volBaselinePct: float
    efficiency20: float


class RegimeCache(BacktestModel):
    version: str = "nq-regime-v1"
    instrument: str = "NQ"
    sourceArchive: str = ""
    through: date
    sessions: list[SessionRegime] = Field(default_factory=list, max_length=50_000)


_MEM_CACHE: Optional[tuple[tuple[int, int], RegimeCache]] = None


def classify_daily_bars(bars: list[DailyOhlc]) -> list[SessionRegime]:
    """Classify each completed daily bar's state, stamped for the *next* session (zero lookahead).

    For session index `i`, only bars `0 .. i - 1` are visible.
    Returns one SessionRegime per session `i` starting once at least `ATR_WINDOW` prior days exist.
    """
    ordered = sorted(bars, key=lambda b: b.date)
    n = len(ordered)
    if n <= ATR_WINDOW:
        return []

    range_pcts: list[float] = []
    returns: list[float] = []
    for i, bar in enumerate(ordered):
        prev = ordered[i - 1] if i > 0 else None
        same_contract = prev is not None and prev.symbol == bar.symbol and prev.close > 0
        if same_contract:
            assert prev is not None
            tr = max(bar.high - bar.low, abs(bar.high - prev.close), abs(bar.low - prev.close))
            ret = (bar.close - prev.close) / prev.close
        else:
            tr = bar.high - bar.low
            ret = (bar.close - bar.open) / bar.open if bar.open > 0 else 0.0
        range_pcts.append((tr / bar.close) * 100.0 if bar.close > 0 else 0.0)
        returns.append(ret)

    atr20_history: list[Optional[float]] = [None] * n
    for i in range(ATR_WINDOW - 1, n):
        atr20_history[i] = sum(range_pcts[i - ATR_WINDOW + 1 : i + 1]) / ATR_WINDOW

    out: list[SessionRegime] = []
    # Session at index `i` sees strictly bars `0 .. i - 1` (asOfDate = ordered[i - 1].date).
    for i in range(ATR_WINDOW, n):
        as_of = i - 1
        atr20 = atr20_history[as_of]
        assert atr20 is not None
        base_start = max(ATR_WINDOW - 1, as_of - VOL_BASELINE_WINDOW + 1)
        base_vals = [v for v in atr20_history[base_start : as_of + 1] if v is not None]
        vol_base = median(base_vals) if len(base_vals) >= 20 else DEFAULT_VOL_BASELINE_PCT

        ret_slice = returns[as_of - EFFICIENCY_WINDOW + 1 : as_of + 1]
        net_ret = sum(ret_slice)
        path_ret = sum(abs(r) for r in ret_slice)
        efficiency = abs(net_ret) / path_ret if path_ret > 0 else 0.0

        vol_state: Literal["high", "low"] = "high" if atr20 > vol_base else "low"
        trend_state: Literal["trend", "chop"] = "trend" if efficiency >= TREND_EFFICIENCY_THRESHOLD else "chop"
        bias_state: Literal["bull", "bear"] = "bull" if net_ret >= 0 else "bear"
        regime: RegimeCode = f"{vol_state}_vol_{trend_state}"  # type: ignore[assignment]

        out.append(SessionRegime(
            date=ordered[i].date,
            asOfDate=ordered[as_of].date,
            regime=regime,
            volatility=vol_state,
            trend=trend_state,
            bias=bias_state,
            atr20Pct=round(atr20, 4),
            volBaselinePct=round(vol_base, 4),
            efficiency20=round(efficiency, 4),
        ))
    return out


def extract_daily_ohlc_from_archive(path: Path, root: str = "NQ") -> list[DailyOhlc]:
    """Stream a Databento 1-second outright archive once to build ETH daily OHLC bars."""
    from .eth_sessions import DAY, eth_close
    from .historical_bars import PRICE_SCALE, epoch, read_bars
    from .nq_structure_shift import archive_header, resolve_contract_for_day

    header = archive_header(path)
    start_day = date.fromtimestamp(header.start // PRICE_SCALE)
    end_day = date.fromtimestamp(header.end // PRICE_SCALE)
    trading_days: list[tuple[date, int, int, str, int]] = []
    cur = start_day
    while cur <= end_day:
        close_min = eth_close(cur)
        if close_min:
            s_ts = epoch(cur - DAY, 18 * 60)
            e_ts = epoch(cur, close_min)
            symbol, instrument, issue = resolve_contract_for_day(header, cur, root)
            if not issue and symbol and instrument is not None:
                if s_ts * PRICE_SCALE >= header.start and e_ts * PRICE_SCALE <= header.end:
                    trading_days.append((cur, s_ts * PRICE_SCALE, e_ts * PRICE_SCALE, symbol, instrument))
        cur += DAY

    daily: list[DailyOhlc] = []
    with closing(read_bars(path)) as records:
        record = next(records, None)
        for day, start_ns, end_ns, symbol, instrument in trading_days:
            while record is not None and record.ts_event < start_ns:
                record = next(records, None)
            o = h = low = c = 0
            count = 0
            while record is not None and record.ts_event < end_ns:
                if record.instrument_id == instrument:
                    if count == 0:
                        o, h, low, c = record.open, record.high, record.low, record.close
                    else:
                        if record.high > h:
                            h = record.high
                        if record.low < low:
                            low = record.low
                        c = record.close
                    count += 1
                record = next(records, None)
            if count > 0:
                daily.append(DailyOhlc(
                    date=day.isoformat(),
                    symbol=symbol,
                    open=o / PRICE_SCALE,
                    high=h / PRICE_SCALE,
                    low=low / PRICE_SCALE,
                    close=c / PRICE_SCALE,
                ))
    return daily


def build_regime_cache(archive_path: Path, output_path: Path = CACHE_PATH, root: str = "NQ") -> RegimeCache:
    """Compute and atomically save the local NQ market regime cache."""
    daily = extract_daily_ohlc_from_archive(archive_path, root=root)
    classified = classify_daily_bars(daily)
    through = date.fromisoformat(daily[-1].date) if daily else date.today()
    cache = RegimeCache(
        sourceArchive=archive_path.name,
        through=through,
        sessions=classified,
    )
    output_path.parent.mkdir(parents=True, exist_ok=True)
    with NamedTemporaryFile("w", encoding="utf-8", dir=output_path.parent, delete=False) as tmp:
        tmp.write(cache.model_dump_json())
        tmp_path = Path(tmp.name)
    tmp_path.replace(output_path)
    return cache


def load_regime_cache(path: Path = CACHE_PATH) -> RegimeCache:
    """Load the local regime cache with lightweight mtime memoization."""
    global _MEM_CACHE
    stat = path.stat()
    key = (stat.st_size, stat.st_mtime_ns)
    if _MEM_CACHE is not None and _MEM_CACHE[0] == key:
        return _MEM_CACHE[1]
    cache = RegimeCache.model_validate_json(path.read_bytes())
    _MEM_CACHE = (key, cache)
    return cache


def match_regimes(days: Iterable[str], cache: RegimeCache) -> list[SessionRegime]:
    """Match requested session dates strictly to their prior-day regime entry (never future data)."""
    by_date = {row.date: row for row in cache.sessions}
    ordered_dates = sorted(by_date)
    matches: list[SessionRegime] = []
    for day in sorted(set(days)):
        exact = by_date.get(day)
        if exact is not None:
            matches.append(exact)
            continue
        # If a non-standard / holiday date wasn't directly in the ETH table, only allow a
        # strictly prior regime entry within 7 calendar days (zero lookahead).
        idx = bisect_left(ordered_dates, day)
        if idx > 0:
            prev_row = by_date[ordered_dates[idx - 1]]
            gap = (date.fromisoformat(day) - date.fromisoformat(prev_row.date)).days
            if 0 < gap <= 7:
                matches.append(prev_row.model_copy(update={"date": day}))
    return matches


def session_regime_gate(
    allowed: Optional[Union[str, Iterable[str]]],
    day_iso: str,
    cache: Optional[RegimeCache] = None,
) -> Optional[str]:
    """Return a skip reason if `day_iso`'s strictly prior-day NQ regime is not in `allowed`.

    Returns None when no gate is active (allowed is None or includes all 4 regimes)
    or when the session's prior-day regime is permitted. Never uses same-day or future bars.
    """
    if not allowed:
        return None
    allowed_set = (
        {p.strip() for p in allowed.split(",") if p.strip()}
        if isinstance(allowed, str)
        else {p.strip() for p in allowed if p and p.strip()}
    )
    if not allowed_set or len(allowed_set) >= len(ALL_REGIMES):
        return None
    active_cache = cache if cache is not None else load_regime_cache(CACHE_PATH)
    matched = match_regimes([day_iso], active_cache)
    if not matched:
        return "Skipped by regime gate (no prior-day NQ regime available)."
    reg = matched[0].regime
    if reg not in allowed_set:
        return f"Skipped by regime gate ({REGIME_LABELS.get(reg, reg)} excluded)."
    return None


def find_default_archive() -> Path:
    candidates = sorted(
        DEFAULT_ARCHIVE_ROOT.rglob("*.ohlcv-1s.dbn.zst"),
        key=lambda p: p.stat().st_size,
        reverse=True,
    )
    if not candidates:
        raise FileNotFoundError(f"No .ohlcv-1s.dbn.zst archive found under {DEFAULT_ARCHIVE_ROOT}")
    return candidates[0]


def main() -> None:
    parser = argparse.ArgumentParser(description="Build local zero-lookahead NQ market regime cache.")
    parser.add_argument("--archive", type=Path, default=None, help="Path to Databento 1s NQ archive (.dbn.zst)")
    parser.add_argument("--output", type=Path, default=CACHE_PATH, help="Output JSON cache path")
    args = parser.parse_args()
    archive = args.archive or find_default_archive()
    print(f"Building NQ market regime cache from {archive}...")
    cache = build_regime_cache(archive, output_path=args.output)
    counts: dict[str, int] = {}
    for row in cache.sessions:
        counts[row.regime] = counts.get(row.regime, 0) + 1
    print(f"Saved {len(cache.sessions)} classified sessions (through {cache.through}) -> {args.output}")
    for k, v in sorted(counts.items()):
        print(f"  {k:16s}: {v:4d} sessions ({100.0 * v / len(cache.sessions):.1f}%)")


if __name__ == "__main__":
    main()
