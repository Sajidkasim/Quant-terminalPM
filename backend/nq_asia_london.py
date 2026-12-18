"""ICT Asia Range Sweep -> London Killzone Reversal strategy (1-minute execution).

Zero-lookahead, clean state-machine implementation on local Databento NQ/MNQ archives:
  1. Tracks Asia session absolute High and Low (default 20:00-02:00 America/New_York).
  2. During London Killzone (default 02:00-05:00), locks directional bias on the FIRST
     sweep of Asia High (bearish) or Asia Low (bullish) and continuously updates the
     sweep extreme wick until entry.
  3. Enters on the next 1-minute candle open after a confirmed 1-minute candle close for
     the selected confirmation model:
       - MSS: close beyond the most recent confirmed swing pivot (pivotLength bars each side)
       - IFVG: close through the far boundary of an opposing FVG formed within ifvgLookback bars
       - CISD: close back through the open of the expansion candle series creating the sweep
  4. Supports 1:2 RR, 1:3 RR, or Both (50/50 Split: 50% at 1:2, 50% at 1:3), configurable
     tick buffer beyond the sweep extreme, optional 1-trade-per-session limit, and the
     shared prior-day 4-box Market Regime Gate.
"""

from contextlib import closing
from dataclasses import dataclass, field
from datetime import date, datetime, time, timedelta, timezone
from decimal import Decimal, ROUND_FLOOR, ROUND_HALF_UP
from pathlib import Path
from typing import Callable, Iterator, Optional
from zoneinfo import ZoneInfo

from .backtests import (
    ASIA_LONDON_ID,
    AsiaLondonSettings,
    AsiaLondonTrace,
    BacktestCreate,
    BacktestSession,
    CONTRACT_MULTIPLIERS,
    CONTRACT_PRICE_DECIMALS,
    CONTRACT_TICK_SCALES,
    CONTRACT_TICK_VALUES_CENTS,
    ClosedTrade,
    HistoricalRunRequest,
    HistoricalRunSnapshot,
    OpeningSettings,
    ReplayBar,
    SPOT_CONTRACTS,
    StrategySnapshot,
    TradeReplay,
    month_range,
)
from .datasets import discover_downloads
from .eth_sessions import spot_sessions
from .execution_model import (
    CENT_SCALE,
    ExitConfig,
    ExitKind,
    ExitOutcome,
    NQ_TICK_SCALE,
    TradePlan,
    apply_stop_buffer_ticks,
    round_tick_away,
    scan_bracket,
    validate_bracket,
)
from .historical_bars import Bar, NY, PRICE_SCALE, epoch, read_bars
from .market_regime import session_regime_gate
from .nq_structure_shift import (
    OPEN_MINUTE,
    archive_contracts,
    archive_header,
    choose_data_contract,
    load_degraded_dates,
    replay_sessions,
    resolve_contract_for_day,
    scheduled_days,
)
from .replay_data import MINUTE_EXECUTION_NOTE, archive_version, replay_source_label


DEFAULT_ASIA_LONDON_SETTINGS = AsiaLondonSettings()


@dataclass(frozen=True)
class Candle1m:
    time: int  # UTC epoch seconds (minute start)
    open: int
    high: int
    low: int
    close: int


@dataclass(frozen=True)
class ConfirmedPivot:
    index: int
    time: int
    confirmed_index: int
    price: int


@dataclass
class TrackedFvg:
    index: int
    time: int
    side: int  # +1 bullish FVG (opposing for shorts), -1 bearish FVG (opposing for longs)
    low: int
    high: int
    inverted: bool = False


@dataclass
class LondonSessionState:
    bias: int = 0  # 0 = unlocked, -1 = bearish (swept_high), +1 = bullish (swept_low)
    swept_high: bool = False
    swept_low: bool = False
    sweep_at: Optional[int] = None
    sweep_extreme: Optional[int] = None
    sweep_extreme_idx: Optional[int] = None
    trades_taken: int = 0
    busy_until_ts: Optional[int] = None
    consumed_keys: set = field(default_factory=set)


@dataclass(frozen=True)
class SessionWindows:
    asia_start: int
    asia_end: int
    london_start: int
    london_end: int
    timed_exit: int


def compute_session_windows(day: date, settings: AsiaLondonSettings) -> SessionWindows:
    """Resolve Asia, London, and timed-exit boundaries in UTC epoch seconds (DST-safe)."""
    tz = ZoneInfo(settings.sessionTimezone)
    asia_start_t = time.fromisoformat(settings.asiaStart)
    asia_end_t = time.fromisoformat(settings.asiaEnd)
    london_start_t = time.fromisoformat(settings.londonStart)
    london_end_t = time.fromisoformat(settings.londonEnd)
    exit_t = time.fromisoformat(settings.timedExit)

    asia_start_day = day - timedelta(days=1) if asia_start_t > asia_end_t else day
    asia_start_dt = datetime.combine(asia_start_day, asia_start_t, tz)
    asia_end_dt = datetime.combine(day, asia_end_t, tz)
    london_start_dt = datetime.combine(day, london_start_t, tz)
    london_end_dt = datetime.combine(day, london_end_t, tz)
    timed_exit_dt = datetime.combine(day, exit_t, tz)

    return SessionWindows(
        asia_start=int(asia_start_dt.timestamp()),
        asia_end=int(asia_end_dt.timestamp()),
        london_start=int(london_start_dt.timestamp()),
        london_end=int(london_end_dt.timestamp()),
        timed_exit=int(timed_exit_dt.timestamp()),
    )


def aggregate_utc_minutes(utc_bars: dict[int, Bar]) -> tuple[list[Candle1m], dict[int, int]]:
    """Aggregate real UTC-keyed bars into chronological 1-minute candles plus first-print timestamps."""
    grouped: dict[int, list[tuple[int, Bar]]] = {}
    for ts, bar in sorted(utc_bars.items()):
        bucket = ts - (ts % 60)
        grouped.setdefault(bucket, []).append((ts, bar))

    candles: list[Candle1m] = []
    first_ts_by_minute: dict[int, int] = {}
    for bucket in sorted(grouped):
        items = grouped[bucket]
        first_ts_by_minute[bucket] = items[0][0]
        candles.append(Candle1m(
            time=bucket,
            open=items[0][1].open,
            high=max(b.high for _, b in items),
            low=min(b.low for _, b in items),
            close=items[-1][1].close,
        ))
    return candles, first_ts_by_minute


def _first_sweep_side_in_minute(
    utc_bars: dict[int, Bar],
    minute_ts: int,
    asia_high: int,
    asia_low: int,
) -> Optional[int]:
    """Disambiguate when a single 1m candle breaches both Asia High and Asia Low using 1s prints.

    Returns -1 if Asia High broke first (bearish bias), +1 if Asia Low broke first (bullish bias),
    or None if strictly ambiguous (e.g. 1m-only source or single 1s bar hit both simultaneously).
    """
    sub = [(ts, bar) for ts, bar in sorted(utc_bars.items()) if minute_ts <= ts < minute_ts + 60]
    if len(sub) <= 1:
        return None
    for _, bar in sub:
        h = bar.high > asia_high
        l = bar.low < asia_low
        if h and not l:
            return -1
        if l and not h:
            return 1
        if h and l:
            return None
    return None


def _is_confirmed_pivot_high(candles: list[Candle1m], pivot_idx: int, length: int) -> bool:
    high = candles[pivot_idx].high
    if any(candles[j].high >= high for j in range(pivot_idx - length, pivot_idx)):
        return False
    right_highs = [candles[j].high for j in range(pivot_idx + 1, pivot_idx + length + 1)]
    return all(h <= high for h in right_highs) and any(h < high for h in right_highs)


def _is_confirmed_pivot_low(candles: list[Candle1m], pivot_idx: int, length: int) -> bool:
    low = candles[pivot_idx].low
    if any(candles[j].low <= low for j in range(pivot_idx - length, pivot_idx)):
        return False
    right_lows = [candles[j].low for j in range(pivot_idx + 1, pivot_idx + length + 1)]
    return all(l >= low for l in right_lows) and any(l > low for l in right_lows)


def _cisd_expansion_open(candles: list[Candle1m], extreme_idx: int, bias: int) -> tuple[int, int]:
    """Return (series_start_idx, open_price) of the expansion series that created the sweep extreme.

    For bearish bias (-1, swept high): contiguous up-close candles (close > open) into extreme_idx.
    For bullish bias (+1, swept low): contiguous down-close candles (close < open) into extreme_idx.
    """
    is_expansion = (lambda c: c.close > c.open) if bias == -1 else (lambda c: c.close < c.open)
    j = extreme_idx
    if not is_expansion(candles[j]) and j > 0 and (candles[j].time - candles[j - 1].time) <= 300 and is_expansion(candles[j - 1]):
        j -= 1
    if not is_expansion(candles[j]):
        return extreme_idx, candles[extreme_idx].open
    while j > 0 and (candles[j].time - candles[j - 1].time) <= 300 and is_expansion(candles[j - 1]):
        j -= 1
    return j, candles[j].open


def _leg_pnl_cents(
    entry_price: int,
    exit_price: int,
    side: int,
    qty: int,
    multiplier: int,
    fee_cents_per_side: int,
    slippage_ticks_per_side: int,
    tick_scale: int = NQ_TICK_SCALE,
) -> tuple[int, int]:
    """Compute exact integer (gross_cents, net_cents) for one leg."""
    gross_nano = Decimal((exit_price - entry_price) * side * qty * multiplier)
    gross_cents = int((gross_nano / Decimal(CENT_SCALE)).to_integral_value(rounding=ROUND_HALF_UP))
    fee_total = 2 * qty * fee_cents_per_side
    slip_per_contract_cents = int((Decimal(2 * slippage_ticks_per_side * tick_scale * multiplier) / Decimal(CENT_SCALE)).to_integral_value(rounding=ROUND_HALF_UP))
    slip_total = qty * slip_per_contract_cents
    return gross_cents, gross_cents - fee_total - slip_total


def _simulate_exit_safe(utc_bars: dict[int, Bar], plan: TradePlan, config: ExitConfig) -> ExitOutcome:
    """Scan ordered bars from entry_second up to cutoff_second, falling back cleanly to the last real print <= cutoff."""
    ordered_ts = [ts for ts in sorted(utc_bars) if plan.entry_second <= ts < config.cutoff_second]
    outcome = scan_bracket(utc_bars, plan, config, ordered_ts)
    if outcome is not None:
        return outcome
    if config.cutoff_second in utc_bars:
        return ExitOutcome(
            config.cutoff_second,
            utc_bars[config.cutoff_second].open,
            "timed",
            f"Position closed at the {config.cutoff_label} time cutoff.",
        )
    fallback_ts = ordered_ts[-1] if ordered_ts else plan.entry_second
    return ExitOutcome(
        fallback_ts,
        utc_bars[fallback_ts].close,
        "timed",
        f"Position closed at the last available print before {config.cutoff_label}.",
    )


def _fmt_local(ts: int, tz: ZoneInfo) -> str:
    return datetime.fromtimestamp(ts, tz).strftime("%H:%M")


def _fmt_utc_iso(ts: int) -> str:
    return datetime.fromtimestamp(ts, timezone.utc).isoformat(timespec="microseconds").replace("+00:00", "Z")


def _find_es_minute_archive(primary_path: Path, fallback: Optional[Path]) -> Optional[Path]:
    """Locate a local Databento ohlcv-1m archive containing ES.FUT for optional ES SMT confirmation."""
    candidates: list[Path] = []
    for candidate in (primary_path, fallback):
        if candidate is not None and candidate.is_file():
            candidates.append(candidate)
    roots = [primary_path.parent, primary_path.parent.parent, Path.home() / "Documents" / "Primus-data"]
    seen_roots: list[Path] = []
    for r in roots:
        if r.is_dir() and r not in seen_roots:
            seen_roots.append(r)
    for item in discover_downloads(tuple(seen_roots)):
        if item.get("schemaType") == "ohlcv-1m" and "ES.FUT" in (item.get("symbols") or []):
            p = Path(item["path"])
            if p.is_dir():
                candidates.extend(sorted(p.glob("*.dbn.zst")))
            elif p.is_file():
                candidates.append(p)
    seen: set[Path] = set()
    for p in candidates:
        rp = p.resolve()
        if rp in seen:
            continue
        seen.add(rp)
        try:
            hdr = archive_header(p, allow_minutes=True)
            if str(hdr.schema) == "ohlcv-1m" and "ES.FUT" in set(hdr.symbols):
                return p
        except Exception:
            continue
    return None


def _stream_es_sessions(
    es_path: Path,
    days: list[date],
    settings: AsiaLondonSettings,
) -> Iterator[tuple[date, dict[int, Bar], str]]:
    """Stream ES front-month 1-minute UTC bars for each day's [asia_start, london_end) window."""
    header = archive_header(es_path, allow_minutes=True)
    degraded = load_degraded_dates(es_path)
    with closing(read_bars(es_path)) as records:
        pending = next(records, None)
        for day in days:
            w = compute_session_windows(day, settings)
            _, es_id, es_issue = resolve_contract_for_day(header, day, "ES")
            utc_start_day = datetime.fromtimestamp(w.asia_start, timezone.utc).date().isoformat()
            utc_end_day = datetime.fromtimestamp(max(w.asia_start, w.london_end - 1), timezone.utc).date().isoformat()
            issue = es_issue
            if not issue and (utc_start_day in degraded or utc_end_day in degraded):
                issue = "Databento marked part of the ES one-minute session degraded or missing."
            if not issue and not (header.start <= w.asia_start * PRICE_SCALE and w.london_end * PRICE_SCALE <= header.end):
                issue = "ES one-minute archive does not cover this Asia/London session."
            if issue or es_id is None:
                yield day, {}, issue or "ES front-month contract unavailable for ES SMT check."
                continue
            es_bars: dict[int, Bar] = {}
            while pending is not None and pending.ts_event < w.london_end * PRICE_SCALE:
                ts = pending.ts_event // PRICE_SCALE
                if pending.instrument_id == es_id and ts >= w.asia_start:
                    es_bars[ts] = Bar(pending.open, pending.high, pending.low, pending.close, pending.volume)
                pending = next(records, None)
            yield day, es_bars, ""


def evaluate_session(
    day: date,
    bars_by_offset: dict[int, Bar],
    settings: AsiaLondonSettings,
    contract_symbol: str = "NQ",
    issue: str = "",
    es_utc_bars: Optional[dict[int, Bar]] = None,
    es_issue: str = "",
) -> tuple[list[ClosedTrade], BacktestSession]:
    """Run the zero-lookahead Asia Sweep -> London Killzone state machine on one session."""
    if issue:
        return [], BacktestSession(date=day.isoformat(), outcome="unavailable", reason=issue)
    if settings.esSmtConfirm and es_issue:
        return [], BacktestSession(date=day.isoformat(), outcome="unavailable", reason=es_issue)

    windows = compute_session_windows(day, settings)
    tz = ZoneInfo(settings.sessionTimezone)
    opening_utc = epoch(day, OPEN_MINUTE)
    utc_bars = {opening_utc + offset: bar for offset, bar in bars_by_offset.items()}

    candles, first_ts_by_minute = aggregate_utc_minutes(utc_bars)
    asia_candles = [c for c in candles if windows.asia_start <= c.time < windows.asia_end]
    london_candles = [c for c in candles if windows.london_start <= c.time < windows.london_end]

    if len(asia_candles) < 5:
        return [], BacktestSession(
            date=day.isoformat(),
            outcome="unavailable",
            reason=f"Incomplete Asia range ({settings.asiaStart}–{settings.asiaEnd} {settings.sessionTimezone}).",
        )
    if len(london_candles) < 5:
        return [], BacktestSession(
            date=day.isoformat(),
            outcome="unavailable",
            reason=f"Incomplete London Killzone ({settings.londonStart}–{settings.londonEnd} {settings.sessionTimezone}).",
        )

    # Prepare ES causal 1-minute candle stream when ES SMT is enabled
    es_candles: list[Candle1m] = []
    if settings.esSmtConfirm:
        if not es_utc_bars:
            return [], BacktestSession(
                date=day.isoformat(),
                outcome="unavailable",
                reason="ES one-minute data unavailable for ES SMT check.",
            )
        es_all, _ = aggregate_utc_minutes(es_utc_bars)
        es_candles = [c for c in es_all if windows.asia_start <= c.time < windows.london_end]
        es_london = [c for c in es_candles if windows.london_start <= c.time < windows.london_end]
        if len(es_london) < 5:
            return [], BacktestSession(
                date=day.isoformat(),
                outcome="unavailable",
                reason="Incomplete ES London Killzone data for ES SMT check.",
            )

    asia_high = max(c.high for c in asia_candles)
    asia_low = min(c.low for c in asia_candles)

    # Filter candles to session start through timed exit + post-exit context
    replay_end_limit = windows.timed_exit + settings.postExitMinutes * 60
    session_candles = [c for c in candles if windows.asia_start <= c.time <= replay_end_limit]
    minute_to_idx = {c.time: idx for idx, c in enumerate(session_candles)}

    state = LondonSessionState()
    last_swing_high: Optional[ConfirmedPivot] = None
    last_swing_low: Optional[ConfirmedPivot] = None
    tracked_fvgs: list[TrackedFvg] = []

    es_ptr = 0
    es_last_swing_high: Optional[ConfirmedPivot] = None
    es_last_swing_low: Optional[ConfirmedPivot] = None
    es_current_bar: Optional[Candle1m] = None

    pivot_len = settings.pivotLength
    multiplier = CONTRACT_MULTIPLIERS[settings.contract]
    use_mss = bool(settings.useMss)
    use_ifvg = bool(settings.useIfvg)
    use_cisd = bool(settings.useCisd)
    enabled_count = int(use_mss) + int(use_ifvg) + int(use_cisd)
    trades: list[ClosedTrade] = []
    skip_reasons: list[str] = []

    for i, c in enumerate(session_candles):
        # Stop scanning for new entries once London Killzone ends
        if c.time >= windows.london_end:
            break

        # 1. Causal indicator updates as bar `i` closes (ZERO lookahead: only uses 0..i)
        if i >= 2 * pivot_len:
            p = i - pivot_len
            if _is_confirmed_pivot_high(session_candles, p, pivot_len):
                last_swing_high = ConfirmedPivot(index=p, time=session_candles[p].time, confirmed_index=i, price=session_candles[p].high)
            if _is_confirmed_pivot_low(session_candles, p, pivot_len):
                last_swing_low = ConfirmedPivot(index=p, time=session_candles[p].time, confirmed_index=i, price=session_candles[p].low)

        if i >= 2:
            if c.low > session_candles[i - 2].high:
                tracked_fvgs.append(TrackedFvg(index=i, time=c.time, side=1, low=session_candles[i - 2].high, high=c.low))
            elif c.high < session_candles[i - 2].low:
                tracked_fvgs.append(TrackedFvg(index=i, time=c.time, side=-1, low=c.high, high=session_candles[i - 2].low))

        # Advance ES causal 1m pivots strictly up through c.time (zero lookahead!)
        if settings.esSmtConfirm:
            es_current_bar = None
            while es_ptr < len(es_candles) and es_candles[es_ptr].time <= c.time:
                if es_ptr >= 2 * pivot_len:
                    ep = es_ptr - pivot_len
                    if _is_confirmed_pivot_high(es_candles, ep, pivot_len):
                        es_last_swing_high = ConfirmedPivot(index=ep, time=es_candles[ep].time, confirmed_index=es_ptr, price=es_candles[ep].high)
                    if _is_confirmed_pivot_low(es_candles, ep, pivot_len):
                        es_last_swing_low = ConfirmedPivot(index=ep, time=es_candles[ep].time, confirmed_index=es_ptr, price=es_candles[ep].low)
                if es_candles[es_ptr].time == c.time:
                    es_current_bar = es_candles[es_ptr]
                es_ptr += 1

        # Wait until London Killzone opens before checking sweeps or entries
        if c.time < windows.london_start:
            # Mark any pre-London FVGs that were already closed through before London opened
            for gap in tracked_fvgs:
                if not gap.inverted and gap.index < i:
                    if (gap.side == 1 and c.close < gap.low) or (gap.side == -1 and c.close > gap.high):
                        gap.inverted = True
            continue

        # 2. First-touch sweep bias lock & continuous extreme tracking
        if state.bias == 0:
            hit_high = c.high > asia_high
            hit_low = c.low < asia_low
            if hit_high and hit_low:
                resolved = _first_sweep_side_in_minute(utc_bars, c.time, asia_high, asia_low)
                if resolved is None:
                    return [], BacktestSession(
                        date=day.isoformat(),
                        outcome="skipped",
                        reason=f"Ambiguous London candle at {_fmt_local(c.time, tz)} breached both Asia High and Asia Low.",
                    )
                if resolved == -1:
                    state.bias = -1
                    state.swept_high = True
                    state.sweep_at = c.time
                    state.sweep_extreme = c.high
                    state.sweep_extreme_idx = i
                else:
                    state.bias = 1
                    state.swept_low = True
                    state.sweep_at = c.time
                    state.sweep_extreme = c.low
                    state.sweep_extreme_idx = i
            elif hit_high:
                state.bias = -1
                state.swept_high = True
                state.sweep_at = c.time
                state.sweep_extreme = c.high
                state.sweep_extreme_idx = i
            elif hit_low:
                state.bias = 1
                state.swept_low = True
                state.sweep_at = c.time
                state.sweep_extreme = c.low
                state.sweep_extreme_idx = i
        else:
            # Continuously track the sweep invalidation extreme on every London candle
            if state.bias == -1 and state.sweep_extreme is not None and c.high > state.sweep_extreme:
                state.sweep_extreme = c.high
                state.sweep_extreme_idx = i
            elif state.bias == 1 and state.sweep_extreme is not None and c.low < state.sweep_extreme:
                state.sweep_extreme = c.low
                state.sweep_extreme_idx = i

        # Mark newly inverted opposing FVGs for this bar (capture fresh inversions before consuming)
        newly_inverted_opposing: list[TrackedFvg] = []
        for gap in tracked_fvgs:
            if gap.inverted or gap.index >= i:
                continue
            inverted_now = (gap.side == 1 and c.close < gap.low) or (gap.side == -1 and c.close > gap.high)
            if inverted_now:
                gap.inverted = True
                if state.bias != 0 and gap.side == -state.bias and (i - gap.index) <= settings.ifvgLookback:
                    newly_inverted_opposing.append(gap)

        if state.bias == 0 or state.sweep_extreme is None or state.sweep_extreme_idx is None:
            continue

        # Enforce direction filter
        if (settings.direction == "long_only" and state.bias < 0) or (settings.direction == "short_only" and state.bias > 0):
            continue

        # Respect 1-trade-per-session limit and non-overlapping execution
        if settings.oneTradePerSession and state.trades_taken >= 1:
            break
        if state.busy_until_ts is not None and c.time + 60 <= state.busy_until_ts:
            continue

        # 3. Check enabled 1-minute candle-close Entry Confirmations (supports 1, 2, or all 3!)
        fired: list[tuple[str, int, tuple]] = []

        if use_mss:
            if state.bias == -1 and last_swing_low is not None and c.close < last_swing_low.price:
                key = ("mss", -1, last_swing_low.index)
                if key not in state.consumed_keys:
                    fired.append(("MSS", last_swing_low.price, key))
            elif state.bias == 1 and last_swing_high is not None and c.close > last_swing_high.price:
                key = ("mss", 1, last_swing_high.index)
                if key not in state.consumed_keys:
                    fired.append(("MSS", last_swing_high.price, key))

        if use_ifvg and newly_inverted_opposing:
            chosen = newly_inverted_opposing[-1]  # most recent opposing FVG in lookback
            key = ("ifvg", chosen.index)
            if key not in state.consumed_keys:
                fired.append(("IFVG", chosen.low if state.bias == -1 else chosen.high, key))

        if use_cisd and i >= state.sweep_extreme_idx:
            series_start, open_lvl = _cisd_expansion_open(session_candles, state.sweep_extreme_idx, state.bias)
            crossed = (c.close < open_lvl) if state.bias == -1 else (c.close > open_lvl)
            if crossed:
                key = ("cisd", series_start, state.sweep_extreme_idx)
                if key not in state.consumed_keys:
                    fired.append(("CISD", open_lvl, key))

        required_hits = 1 if settings.confirmationMode == "any" else (2 if settings.confirmationMode == "two" else enabled_count)
        if len(fired) < required_hits:
            continue

        # 3b. Optional ES SMT check: ES must ALSO close beyond its confirmed 1m swing pivot on the exact same candle
        es_mss_level: Optional[int] = None
        if settings.esSmtConfirm:
            if es_current_bar is None:
                continue
            if state.bias == -1:
                if es_last_swing_low is None or es_current_bar.close >= es_last_swing_low.price:
                    continue
                es_mss_level = es_last_swing_low.price
            else:
                if es_last_swing_high is None or es_current_bar.close <= es_last_swing_high.price:
                    continue
                es_mss_level = es_last_swing_high.price

        confirm_kind = " + ".join(kind for kind, _, _ in fired)
        confirm_level = fired[0][1]
        confirm_keys = [k for _, _, k in fired]

        # 4. Enter on the open of the next 1-minute candle inside London Killzone
        next_idx = i + 1
        if next_idx >= len(session_candles):
            skip_reasons.append("Confirmation closed at the end of available bars.")
            continue
        next_candle = session_candles[next_idx]
        if next_candle.time >= windows.london_end:
            skip_reasons.append(f"{confirm_kind} confirmed at {_fmt_local(c.time + 60, tz)} with no remaining London candle to fill.")
            continue

        for k in confirm_keys:
            state.consumed_keys.add(k)
        entry_minute = next_candle.time
        entry_ts = first_ts_by_minute[entry_minute]
        entry_price = next_candle.open
        tick_scale = CONTRACT_TICK_SCALES[settings.contract]
        decimals = CONTRACT_PRICE_DECIMALS[settings.contract]
        stop_price = apply_stop_buffer_ticks(state.sweep_extreme, state.bias, settings.stopBufferTicks, tick_scale)

        risk = (entry_price - stop_price) * state.bias
        if risk <= 0:
            skip_reasons.append("Next 1-minute candle opened at or beyond the sweep stop.")
            continue

        tp2 = round_tick_away(Decimal(entry_price) + Decimal(state.bias) * Decimal(2) * Decimal(risk), state.bias, tick_scale)
        tp3 = round_tick_away(Decimal(entry_price) + Decimal(state.bias) * Decimal(3) * Decimal(risk), state.bias, tick_scale)

        primary_target = tp2 if settings.tpMode == "1:2" else tp3
        invalid_bracket = validate_bracket(state.bias, entry_price, stop_price, primary_target, stop_label="sweep extreme")
        if invalid_bracket:
            skip_reasons.append(invalid_bracket)
            continue

        # Position sizing
        risk_per_contract_nano = risk * multiplier
        if settings.sizingMode == "risk_percent":
            risk_budget_cents = Decimal(settings.accountSizeUsd) * Decimal(100) * Decimal(str(settings.riskPercent)) / Decimal(100)
            total_qty = int((risk_budget_cents * CENT_SCALE / Decimal(risk_per_contract_nano)).to_integral_value(rounding=ROUND_FLOOR))
            if total_qty < 1:
                skip_reasons.append(
                    f"1 {settings.contract} stop risk (${risk_per_contract_nano / PRICE_SCALE:,.2f} / {risk / PRICE_SCALE:g} pts) "
                    f"exceeded the ${float(risk_budget_cents) / 100:,.2f} risk budget."
                )
                continue
        else:
            total_qty = settings.contracts

        if settings.maxContracts is not None and total_qty > settings.maxContracts:
            total_qty = settings.maxContracts

        # 5. Simulate exit(s) conservatively on 1-second (or 1-minute) source bars
        exit_cfg = ExitConfig(
            cutoff_second=windows.timed_exit,
            cutoff_label=f"{settings.timedExit} {settings.sessionTimezone}",
            breakeven_at_r=settings.breakevenAtR,
            tick_scale=tick_scale,
        )

        tp1_exit_at: Optional[int] = None
        tp1_qty: Optional[int] = None
        tp2_qty: Optional[int] = None
        competing = False

        if settings.tpMode == "both_50_50" and total_qty >= 2:
            tp1_qty = (total_qty + 1) // 2
            tp2_qty = total_qty - tp1_qty

            plan1 = TradePlan(state.bias, c.time, entry_ts, entry_price, stop_price, tp2, confirm_level, "sweep extreme", "1:2 RR")
            plan2 = TradePlan(state.bias, c.time, entry_ts, entry_price, stop_price, tp3, confirm_level, "sweep extreme", "1:3 RR")
            # For Leg 1 (1:2 TP), breakeven only applies if breakevenAtR < 2 (at 2R Leg 1 already closes at TP1!)
            leg1_cfg = ExitConfig(
                cutoff_second=windows.timed_exit,
                cutoff_label=exit_cfg.cutoff_label,
                breakeven_at_r=settings.breakevenAtR if (settings.breakevenAtR is not None and settings.breakevenAtR < 2.0) else None,
                tick_scale=tick_scale,
            )
            out1 = _simulate_exit_safe(utc_bars, plan1, leg1_cfg)
            out2 = _simulate_exit_safe(utc_bars, plan2, exit_cfg)

            g1, n1 = _leg_pnl_cents(entry_price, out1.price, state.bias, tp1_qty, multiplier, settings.feeCentsPerContractPerSide, settings.slippageTicksPerSide, tick_scale)
            g2, n2 = _leg_pnl_cents(entry_price, out2.price, state.bias, tp2_qty, multiplier, settings.feeCentsPerContractPerSide, settings.slippageTicksPerSide, tick_scale)
            gross_cents = g1 + g2
            net_cents = n1 + n2

            final_out = out2 if out2.second >= out1.second else out1
            tp1_exit_at = out1.second
            competing = out1.competingLevels or out2.competingLevels
            weighted_exit_price = (tp1_qty * out1.price + tp2_qty * out2.price) / (total_qty * PRICE_SCALE)
            if out1.kind == "target" and out2.kind == "target":
                exit_kind: ExitKind = "target"
            elif out1.kind == "target":
                exit_kind = "target" if net_cents > 0 else out2.kind
            else:
                exit_kind = out2.kind
            split_note = (
                f"50/50 split: {tp1_qty} exited {out1.kind} at {out1.price / PRICE_SCALE:,.{decimals}f} ({_fmt_local(out1.second, tz)}); "
                f"{tp2_qty} exited {out2.kind} at {out2.price / PRICE_SCALE:,.{decimals}f} ({_fmt_local(out2.second, tz)})."
            )
            final_exit_ts = final_out.second
            chart_target = tp3
        else:
            single_target = tp2 if settings.tpMode in ("1:2", "both_50_50") else tp3
            target_lbl = "1:2 RR" if single_target == tp2 else "1:3 RR"
            plan = TradePlan(state.bias, c.time, entry_ts, entry_price, stop_price, single_target, confirm_level, "sweep extreme", target_lbl)
            single_be = settings.breakevenAtR if (settings.breakevenAtR is not None and (single_target == tp3 or settings.breakevenAtR < 2.0)) else None
            single_cfg = ExitConfig(
                cutoff_second=windows.timed_exit,
                cutoff_label=exit_cfg.cutoff_label,
                breakeven_at_r=single_be,
                tick_scale=tick_scale,
            )
            out = _simulate_exit_safe(utc_bars, plan, single_cfg)
            gross_cents, net_cents = _leg_pnl_cents(
                entry_price, out.price, state.bias, total_qty, multiplier,
                settings.feeCentsPerContractPerSide, settings.slippageTicksPerSide, tick_scale,
            )
            final_exit_ts = out.second
            weighted_exit_price = out.price / PRICE_SCALE
            exit_kind = out.kind
            competing = out.competingLevels
            chart_target = single_target
            if settings.tpMode == "both_50_50" and total_qty == 1:
                tp1_qty = 1
                tp2_qty = 0
                split_note = f"1 unit could not split 50/50; closed 100% ({out.kind}) at {out.price / PRICE_SCALE:,.{decimals}f} (1:2 target)."
            else:
                split_note = f"{target_lbl} exited {out.kind} at {out.price / PRICE_SCALE:,.{decimals}f} ({_fmt_local(out.second, tz)})."

        # 6. Build 1-minute TradeReplay (Asia open through final exit + postExitMinutes)
        exit_bucket = final_exit_ts - (final_exit_ts % 60)
        if exit_bucket not in minute_to_idx:
            # Snap to latest real 1m candle <= exit_bucket
            prior_buckets = [b.time for b in session_candles if b.time <= exit_bucket]
            exit_bucket = prior_buckets[-1] if prior_buckets else entry_minute
        post_end_bucket = exit_bucket + settings.postExitMinutes * 60
        replay_bars = [
            ReplayBar(
                time=bar.time,
                open=bar.open / PRICE_SCALE,
                high=bar.high / PRICE_SCALE,
                low=bar.low / PRICE_SCALE,
                close=bar.close / PRICE_SCALE,
            )
            for bar in session_candles
            if bar.time <= post_end_bucket
        ]

        closed_ny = datetime.fromtimestamp(final_exit_ts, NY)
        eth_day = (closed_ny.date() + timedelta(days=int(closed_ny.hour >= 18))).isoformat()
        swept_side_lbl = "high" if state.bias == -1 else "low"
        side_str = "short" if state.bias == -1 else "long"

        trace = AsiaLondonTrace(
            asiaStart=windows.asia_start,
            asiaEnd=windows.asia_end,
            asiaHigh=asia_high / PRICE_SCALE,
            asiaLow=asia_low / PRICE_SCALE,
            londonStart=windows.london_start,
            londonEnd=windows.london_end,
            sweptSide=swept_side_lbl,  # type: ignore[arg-type]
            sweepAt=state.sweep_at or c.time,
            sweepExtreme=state.sweep_extreme / PRICE_SCALE,
            confirmationKind=confirm_kind,
            confirmationLevel=confirm_level / PRICE_SCALE,
            esSmtConfirmed=True if settings.esSmtConfirm else None,
            esMssLevel=es_mss_level / PRICE_SCALE if es_mss_level is not None else None,
            tpMode=settings.tpMode,
            tp1Price=tp2 / PRICE_SCALE,
            tp2Price=tp3 / PRICE_SCALE if settings.tpMode in ("1:3", "both_50_50") else None,
            tp1ExitAt=tp1_exit_at,
            tp1Qty=tp1_qty,
            tp2Qty=tp2_qty,
        )

        replay = TradeReplay(
            asiaLondon=trace,
            side=side_str,  # type: ignore[arg-type]
            barIntervalSeconds=60,
            signalTime=c.time,
            signalConfirmedAt=c.time + 60,
            signalKind=confirm_kind if confirm_kind in ("CISD", "IFVG", "CISD + IFVG") else None,  # type: ignore[arg-type]
            modeledEntryAt=entry_ts,
            modeledExitAt=final_exit_ts,
            entryOrder="next_open",
            competingLevels=competing or None,
            entryTime=entry_minute,
            exitTime=exit_bucket,
            entryPrice=entry_price / PRICE_SCALE,
            stopPrice=stop_price / PRICE_SCALE,
            targetPrice=chart_target / PRICE_SCALE,
            exitPrice=round(weighted_exit_price, max(4, decimals)),
            exitKind=exit_kind,
            shares=total_qty,
            pointMultiplier=multiplier,
            bars=replay_bars,
        )

        es_note = (
            f" ES SMT confirmed (ES 1m MSS through {es_mss_level / PRICE_SCALE:,.2f})."
            if settings.esSmtConfirm and es_mss_level is not None
            else ""
        )
        reason = (
            f"{'Short' if state.bias == -1 else 'Long'} {total_qty} {settings.contract} ({contract_symbol}): "
            f"Asia {swept_side_lbl} ({(asia_high if state.bias == -1 else asia_low) / PRICE_SCALE:,.{decimals}f}) swept at "
            f"{_fmt_local(state.sweep_at or c.time, tz)}; 1m {confirm_kind} closed through {confirm_level / PRICE_SCALE:,.{decimals}f} "
            f"at {_fmt_local(c.time + 60, tz)}.{es_note} Stop {stop_price / PRICE_SCALE:,.{decimals}f} "
            f"(+{settings.stopBufferTicks}t beyond {state.sweep_extreme / PRICE_SCALE:,.{decimals}f}). {split_note}"
        )

        trades.append(ClosedTrade(
            sessionDate=eth_day,
            closedAt=_fmt_utc_iso(final_exit_ts),
            netPnlCents=net_cents,
            grossPnlCents=gross_cents,
            symbol=f"{settings.contract} ({contract_symbol})",
            reason=reason,
            replay=replay,
        ))

        state.trades_taken += 1
        state.busy_until_ts = final_exit_ts
        if settings.oneTradePerSession:
            break

    if not trades:
        if state.bias == 0:
            skip_msg = f"London ({settings.londonStart}–{settings.londonEnd}) did not sweep Asia High ({asia_high / PRICE_SCALE:,.2f}) or Low ({asia_low / PRICE_SCALE:,.2f})."
        elif skip_reasons:
            skip_msg = skip_reasons[-1]
        else:
            side_txt = "high" if state.bias == -1 else "low"
            enabled_txt = "/".join(lbl for flag, lbl in ((use_mss, "MSS"), (use_ifvg, "IFVG"), (use_cisd, "CISD")) if flag)
            smt_txt = " + simultaneous ES 1m MSS" if settings.esSmtConfirm else ""
            skip_msg = f"Asia {side_txt} swept in London, but no valid 1m {enabled_txt}{smt_txt} confirmation triggered before {settings.londonEnd}."
        return [], BacktestSession(date=day.isoformat(), outcome="skipped", reason=skip_msg)

    return trades, BacktestSession(
        date=day.isoformat(),
        outcome="traded",
        reason=f"Filled {len(trades)} London Killzone {'trade' if len(trades) == 1 else 'trades'} ({', '.join(t.replay.asiaLondon.confirmationKind for t in trades if t.replay and t.replay.asiaLondon)}).",
    )


def run_request(
    path: Path,
    request: HistoricalRunRequest,
    batch_id: str,
    progress: Callable[[int, int], None],
    *,
    fallback: Optional[Path] = None,
) -> list[BacktestCreate]:
    assert isinstance(request.settings, AsiaLondonSettings)
    settings = request.settings
    is_spot = path.suffix == ".db" or settings.contract in SPOT_CONTRACTS
    size, version_stamp = archive_version(path, None if is_spot else fallback)
    ordered_months = sorted(request.months)
    days = [day for month in ordered_months for day in scheduled_days(month)]

    coverage: list[BacktestSession] = []
    trades: list[ClosedTrade] = []
    progress(0, len(days))

    if is_spot:
        if settings.contract not in SPOT_CONTRACTS:
            raise ValueError(f"Spot SQLite replay requires a Spot symbol ({', '.join(SPOT_CONTRACTS)}).")
        if settings.esSmtConfirm:
            raise ValueError("ES SMT confirmation requires CME NQ/MNQ futures. Turn off ES SMT for Spot FX/Gold.")
        root = settings.contract
        for done, sess in enumerate(spot_sessions(path, root, [(d, True) for d in days]), 1):
            day = sess.day
            bars = {ts - epoch(day, OPEN_MINUTE): bar for ts, bar in sess.seconds.items()} if not sess.issue else {}
            blocked = None if sess.issue else session_regime_gate(settings.allowedRegimes, day.isoformat())
            if blocked is not None:
                day_trades, session = [], BacktestSession(date=day.isoformat(), outcome="skipped", reason=blocked)
            else:
                day_trades, session = evaluate_session(day, bars, settings, contract_symbol=root, issue=sess.issue)
            coverage.append(session.model_copy(update={"sourceBarSeconds": 60}) if bars else session)
            trades.extend(day_trades)
            progress(done, len(days))
    else:
        header = archive_header(path, allow_minutes=True)
        root = choose_data_contract(archive_contracts(header), settings.contract, settings.allowProxy)

        # Build lightweight OpeningSettings carrier solely to drive replay_sessions window bounds
        carrier_timed_exit = settings.timedExit if settings.timedExit >= "09:55" else "09:55"
        carrier = OpeningSettings(
            entryStart="09:40",
            entryEnd="09:45",
            timedExit=carrier_timed_exit,
            triggerSeconds=60,
            contract=settings.contract,
            allowProxy=settings.allowProxy,
            postExitMinutes=settings.postExitMinutes,
            accountSizeUsd=settings.accountSizeUsd,
            feeCentsPerContractPerSide=settings.feeCentsPerContractPerSide,
            slippageTicksPerSide=settings.slippageTicksPerSide,
        )

        def _start_offset(day: date) -> int:
            w = compute_session_windows(day, settings)
            return w.asia_start - epoch(day, OPEN_MINUTE)

        es_path: Optional[Path] = None
        if settings.esSmtConfirm:
            es_path = _find_es_minute_archive(path, fallback)
            if es_path is None:
                raise ValueError(
                    "ES SMT requires a local Databento one-minute archive containing ES.FUT in Primus-data."
                )

        nq_stream = replay_sessions(
            path,
            days,
            carrier,
            header,
            fallback=fallback if request.permits_minute_bars else None,
            replay_start_offset=_start_offset,
        )
        es_stream = _stream_es_sessions(es_path, days, settings) if es_path is not None else None

        for done, (row, bar_seconds) in enumerate(nq_stream, 1):
            day, bars, issue, symbol, _, _ = row
            es_bars: Optional[dict[int, Bar]] = None
            es_issue = ""
            if es_stream is not None:
                _, es_bars, es_issue = next(es_stream)
            blocked = None if issue else session_regime_gate(settings.allowedRegimes, day.isoformat())
            if blocked is not None:
                day_trades, session = [], BacktestSession(date=day.isoformat(), outcome="skipped", reason=blocked)
            else:
                day_trades, session = evaluate_session(
                    day, bars, settings, contract_symbol=symbol, issue=issue,
                    es_utc_bars=es_bars, es_issue=es_issue,
                )
            coverage.append(session.model_copy(update={"sourceBarSeconds": bar_seconds}) if bars else session)
            trades.extend(day_trades)
            progress(done, len(days))

    if (size, version_stamp) != archive_version(path, None if is_spot else fallback):
        raise ValueError("The dataset changed during replay. Rerun after the archive is stable.")

    snapshot = HistoricalRunSnapshot(
        batchId=batch_id,
        month=ordered_months[0],
        request=request,
        archiveSizeBytes=size,
        archiveModifiedAt=version_stamp,
        dataContract=root,  # type: ignore[arg-type]
    )

    multiplier = CONTRACT_MULTIPLIERS[settings.contract]
    tick_usd = CONTRACT_TICK_VALUES_CENTS[settings.contract] / 100.0
    tick_size_flt = CONTRACT_TICK_SCALES[settings.contract] / PRICE_SCALE
    resolution = replay_source_label(coverage)
    enabled_names = [lbl for flag, lbl in ((settings.useMss, "MSS"), (settings.useIfvg, "IFVG"), (settings.useCisd, "CISD")) if flag]
    conf_upper = "+".join(enabled_names) if enabled_names else settings.entryConfirmation.upper()
    tp_short = "50/50 (2R+3R)" if settings.tpMode == "both_50_50" else settings.tpMode
    smt_tag = " · ES SMT" if settings.esSmtConfirm else ""
    name = f"{settings.contract} Asia Sweep · London {conf_upper}{smt_tag} · {tp_short}"

    rule_parts = []
    if settings.useMss:
        rule_parts.append(f"MSS (1m close beyond confirmed swing pivot, L={settings.pivotLength})")
    if settings.useIfvg:
        rule_parts.append(f"IFVG (1m close through opposing FVG within {settings.ifvgLookback} bars)")
    if settings.useCisd:
        rule_parts.append("CISD (1m close through expansion series open)")
    match_txt = (
        ""
        if len(rule_parts) <= 1
        else f" [{settings.confirmationMode} required]"
    )
    conf_rule = "; ".join(rule_parts) + match_txt + "."
    if settings.esSmtConfirm:
        conf_rule += f" ES SMT enabled: ES must also close beyond its own confirmed 1m swing pivot (L={settings.pivotLength}) on the exact same candle."

    tp_rule = {
        "1:2": "Close 100% of contracts at 1:2 RR.",
        "1:3": "Close 100% of contracts at 1:3 RR.",
        "both_50_50": "Split 50/50 across 1:2 RR (TP1) and 1:3 RR (TP2); single-contract positions close 100% at 1:2 RR.",
    }[settings.tpMode]

    return [BacktestCreate(
        strategy=StrategySnapshot(
            name=name,
            version=ASIA_LONDON_ID,
            parameters={
                **settings.model_dump(exclude_none=True),
                "pointMultiplier": multiplier,
                "tickSize": tick_size_flt,
                **({"executionSeconds": 60 if resolution == "1-minute" else 1} if not resolution.endswith("fallback") else {}),
            },
            rules=(
                f"Track Asia session High and Low from {settings.asiaStart} to {settings.asiaEnd} ({settings.sessionTimezone}). "
                f"During the London Killzone ({settings.londonStart}–{settings.londonEnd}), lock bearish bias if Asia High sweeps first "
                "or bullish bias if Asia Low sweeps first, and continuously track the sweep wick extreme until entry. "
                f"Entry confirmation (1m only): {conf_rule} "
                "Enter at the open of the next 1-minute candle inside London Killzone. "
                f"Place stop {settings.stopBufferTicks} tick(s) beyond the sweep extreme. {tp_rule} "
                + (f"Move stop to break-even on the next bar after reaching {settings.breakevenAtR:g}R. " if settings.breakevenAtR is not None else "")
                + f"{'Limit to 1 trade per London session. ' if settings.oneTradePerSession else 'Allow multiple non-overlapping setups per London session. '}"
                f"Time exit at {settings.timedExit} ({settings.sessionTimezone})."
            ),
        ),
        dataset=(f"Dukascopy Spot {root} 1-minute · {path.name}" if is_spot else f"Databento GLBX.MDP3 {root} {resolution} outrights · {path.name}")[:200],
        periodStart=month_range(ordered_months[0])[0].isoformat(),
        periodEnd=(month_range(ordered_months[-1])[1] - timedelta(days=1)).isoformat(),
        trades=trades,
        sessions=coverage,
        pnlBasis="net",
        historical=snapshot,
        executionNotes=(
            f"{settings.riskPercent:g}% of ${settings.accountSizeUsd:,} account on {settings.contract} (${multiplier}/pt · ${tick_usd:.2f}/tick)"
            if settings.sizingMode == "risk_percent"
            else f"{settings.contracts} fixed {settings.contract} contract(s)"
        )
        + (f" (max {settings.maxContracts} ct)." if settings.maxContracts is not None else ".")
        + f" Deducts ${settings.feeCentsPerContractPerSide / 100:.2f}/side + {settings.slippageTicksPerSide} tick(s)/side slippage per leg. "
        + f"Replay source: {resolution}. "
        + (f"{MINUTE_EXECUTION_NOTE} " if "minute" in resolution else "")
        + "Conservative bracket ordering: stop gaps fill at bar open, adverse stops take precedence over targets in the same bar.",
    )]
