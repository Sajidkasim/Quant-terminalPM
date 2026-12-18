"""Higher-Timeframe Structure · Weekly Pivots · Fibonacci 62–79% · Mandatory M15 MSS.

Implements the complete Trading Strategy Guide workflow across ALL local Primus datasets
(CME Futures MNQ / NQ / ES via Databento AND Spot XAUUSD / EURUSD / GBPUSD via Dukascopy SQLite)
with zero lookahead bias and clean multi-session state management:

  1. Establish HTF directional bias (H4 or Daily) from confirmed swings & Break of Structure (BOS)
     and track the active impulse leg [leg_low, leg_high].
  2. Compute classic Weekly Floor Pivots (P, S1-S3, R1-R3), Prior Day H/L (PDH/PDL),
     and Prior Week H/L (PWH/PWL) strictly from completed prior sessions/weeks.
  3. Monitor retracement into the active HTF leg's Fibonacci zone (default 62%-79%, configurable
     from 50% onwards).
  4. Assess Weekly Pivot reaction on completed M15 bars:
       - Rejection: wick/test within adaptive 0.25x M15 ATR tolerance + M15 close away on bias side
       - Acceptance: 2 consecutive completed M15 closes holding beyond a broken weekly pivot
  5. Mandatory entry confirmation: fresh M15 Market Structure Shift (candle close beyond the
     latest confirmed M15 swing pivot) while both Fib touch & pivot reaction are recent.
     Enter on the opening print of the very next M15 candle.
  6. Stop-Loss placement: base SL on the M15 swing that formed the MSS. If a weekly pivot sits
     at or beyond that M15 swing within `pivotSnapPct`% of the raw stop distance (default 25%),
     snap SL to the exact weekly pivot with ZERO extra buffer beyond the pivot; otherwise use
     M15 swing + `stopBufferTicks`.
  7. Take-Profit targets: nearest qualifying higher-timeframe drawn liquidity (PDH/PDL, PWH/PWL,
     fresh H4/1D swing) or next weekly pivot in trade direction meeting >= `minRewardRisk` (default 1.5R).
  8. Multi-session overnight holds (flattening before Friday weekend close / futures roll) OR
     intraday NY 16:00 close, optional break-even stop at R, and optional 4-box Market Regime gate.
"""

from collections import ChainMap, deque
from dataclasses import dataclass, field
from datetime import date, datetime, timedelta, timezone
from decimal import Decimal, ROUND_FLOOR, ROUND_HALF_UP
from itertools import chain
from pathlib import Path
from typing import Callable, Iterator, Optional

from .backtests import (
    CONTRACT_MULTIPLIERS,
    CONTRACT_PRICE_DECIMALS,
    CONTRACT_TICK_SCALES,
    CONTRACT_TICK_VALUES_CENTS,
    HTF_PIVOT_ID,
    SPOT_CONTRACTS,
    BacktestCreate,
    BacktestSession,
    ClosedTrade,
    HistoricalRunRequest,
    HistoricalRunSnapshot,
    HtfPivotSettings,
    HtfPivotTrace,
    ReplayBar,
    StrategySnapshot,
    TradeReplay,
    month_range,
)
from .eth_sessions import DAY, Candle, Session, calendar, eth_close, sessions, spot_sessions
from .execution_model import (
    CENT_SCALE,
    ExitConfig,
    ExitOutcome,
    TradePlan,
    apply_stop_buffer_ticks,
    round_tick_nearest,
    scan_bracket,
    timed_exit,
    validate_bracket,
)
from .historical_bars import Bar, PRICE_SCALE, epoch
from .market_regime import session_regime_gate
from .nq_structure_shift import archive_contracts, archive_header, choose_data_contract
from .replay_data import MINUTE_EXECUTION_NOTE, archive_version, replay_source_label


DEFAULT_HTF_PIVOT_SETTINGS = HtfPivotSettings()


@dataclass(frozen=True)
class SwingPoint:
    index: int
    time: int
    confirmed_at: int
    price: int
    side: int  # +1 swing high, -1 swing low


@dataclass(frozen=True)
class WeeklyLevels:
    week_key: tuple[int, int]
    pwh: int
    pwl: int
    pwc: int
    pivots: dict[str, int]  # keys: P, R1, R2, R3, S1, S2, S3


@dataclass(frozen=True)
class FibTouch:
    m15_idx: int
    time: int
    leg_id: int
    leg_low: int
    leg_high: int
    fib_low: int
    fib_high: int


@dataclass(frozen=True)
class PivotReaction:
    pivot_name: str
    pivot_price: int
    kind: str  # "Rejection" or "Acceptance"
    time: int
    m15_idx: int
    side: int  # +1 bullish, -1 bearish


@dataclass(frozen=True)
class PivotCandidate:
    plan: TradePlan
    quantity: int
    signal_candle: Candle
    htf_bias: int
    leg_low: int
    leg_high: int
    fib_low: int
    fib_high: int
    reaction: PivotReaction
    m15_swing: int
    mss_level: int
    stop_source: str
    target_name: str
    weekly_pivots: dict[str, int]


@dataclass
class PendingRetraceOrder:
    template: PivotCandidate
    bars_left: int


def compute_weekly_pivots(high: int, low: int, close: int, tick_scale: int) -> dict[str, int]:
    """Compute classic floor weekly pivots (P, R1-R3, S1-S3) strictly from completed prior week."""
    h, l_val, c = Decimal(high), Decimal(low), Decimal(close)
    p = (h + l_val + c) / Decimal(3)
    span = h - l_val
    r1 = Decimal(2) * p - l_val
    s1 = Decimal(2) * p - h
    r2 = p + span
    s2 = p - span
    r3 = h + Decimal(2) * (p - l_val)
    s3 = l_val - Decimal(2) * (h - p)
    # Preserve full tick precision (pipette/sub-tick resolution uses min(tick_scale, PRICE_SCALE // 100000) for FX)
    snap = min(tick_scale, PRICE_SCALE // 100_000) if tick_scale < PRICE_SCALE // 100 else tick_scale
    snap = max(1, snap)
    return {
        "P": round_tick_nearest(p, snap),
        "R1": round_tick_nearest(r1, snap),
        "R2": round_tick_nearest(r2, snap),
        "R3": round_tick_nearest(r3, snap),
        "S1": round_tick_nearest(s1, snap),
        "S2": round_tick_nearest(s2, snap),
        "S3": round_tick_nearest(s3, snap),
    }


def compute_fib_zone(
    leg_low: int,
    leg_high: int,
    bias: int,
    fib_min_pct: float,
    fib_max_pct: float,
) -> tuple[int, int]:
    """Return (fib_zone_low, fib_zone_high) for pullback into [fib_min_pct%, fib_max_pct%]."""
    span = Decimal(leg_high - leg_low)
    min_frac = Decimal(str(fib_min_pct)) / Decimal(100)
    max_frac = Decimal(str(fib_max_pct)) / Decimal(100)
    if bias > 0:
        # Bullish impulse leg_low -> leg_high; pullback retraces down from leg_high
        zone_high = int((Decimal(leg_high) - span * min_frac).to_integral_value(rounding=ROUND_HALF_UP))
        zone_low = int((Decimal(leg_high) - span * max_frac).to_integral_value(rounding=ROUND_HALF_UP))
    else:
        # Bearish impulse leg_high -> leg_low; pullback retraces up from leg_low
        zone_low = int((Decimal(leg_low) + span * min_frac).to_integral_value(rounding=ROUND_HALF_UP))
        zone_high = int((Decimal(leg_low) + span * max_frac).to_integral_value(rounding=ROUND_HALF_UP))
    return min(zone_low, zone_high), max(zone_low, zone_high)


def resolve_stop_loss(
    side: int,
    entry_price: int,
    m15_swing: int,
    weekly_pivots: dict[str, int],
    pivot_snap_pct: int,
    stop_buffer_ticks: int,
    tick_scale: int,
) -> tuple[int, str]:
    """Apply PDF Stop-Loss Rule:

    If a weekly pivot sits at or beyond the M15 swing (away from entry) within
    `pivot_snap_pct`% of the raw M15 swing stop distance, use the exact pivot
    level with ZERO extra buffer. Otherwise use M15 swing + `stop_buffer_ticks`.
    """
    raw_dist = (entry_price - m15_swing) * side
    if raw_dist <= 0:
        raise ValueError("Entry opened at or beyond the M15 swing stop.")
    if pivot_snap_pct > 0 and weekly_pivots:
        max_snap = (raw_dist * pivot_snap_pct) // 100
        best_name: Optional[str] = None
        best_price: Optional[int] = None
        best_gap: Optional[int] = None
        for name, p_price in weekly_pivots.items():
            # Pivot must be at or beyond the M15 swing away from entry (never tighter than the swing)
            offset_beyond = (m15_swing - p_price) * side
            if 0 <= offset_beyond <= max_snap:
                if best_gap is None or offset_beyond < best_gap:
                    best_gap = offset_beyond
                    best_name = name
                    best_price = p_price
        if best_name is not None and best_price is not None:
            return best_price, f"Weekly {best_name} pivot"
    buffered = apply_stop_buffer_ticks(m15_swing, side, stop_buffer_ticks, tick_scale)
    return buffered, "M15 swing"


def select_target(
    side: int,
    entry_price: int,
    risk: int,
    target_mode: str,
    min_rr: float,
    *,
    pdh: Optional[int],
    pdl: Optional[int],
    pwh: Optional[int],
    pwl: Optional[int],
    htf_swings: list[SwingPoint],
    htf_label: str,
    weekly_pivots: dict[str, int],
) -> Optional[tuple[int, str]]:
    """Select the nearest qualifying liquidity or weekly pivot target meeting >= min_rr."""
    min_reward = Decimal(risk) * Decimal(str(min_rr))
    pool: list[tuple[int, str]] = []

    if target_mode in ("nearest", "prior_day"):
        lvl = pdh if side > 0 else pdl
        if lvl is not None:
            pool.append((lvl, "PDH" if side > 0 else "PDL"))

    if target_mode in ("nearest", "prior_week"):
        lvl = pwh if side > 0 else pwl
        if lvl is not None:
            pool.append((lvl, "PWH" if side > 0 else "PWL"))

    if target_mode in ("nearest", "htf_swing"):
        label = f"{htf_label} Swing High" if side > 0 else f"{htf_label} Swing Low"
        for sw in htf_swings:
            if sw.side == side:
                pool.append((sw.price, label))

    if target_mode in ("nearest", "next_pivot"):
        for name, price in weekly_pivots.items():
            pool.append((price, f"Weekly {name}"))

    qualifying: list[tuple[int, int, str]] = []
    for price, name in pool:
        reward = (price - entry_price) * side
        if reward > 0 and Decimal(reward) >= min_reward:
            qualifying.append((reward, price, name))
    if not qualifying:
        return None
    qualifying.sort(key=lambda item: item[0])
    _, chosen_price, chosen_name = qualifying[0]
    return chosen_price, chosen_name


class HtfPivotEngine:
    """Zero-lookahead incremental state machine for HTF Structure + Weekly Pivots + M15 MSS."""

    def __init__(self, settings: HtfPivotSettings) -> None:
        self.s = settings
        self.tick_scale = CONTRACT_TICK_SCALES[settings.contract]
        self.htf_label = "H4" if settings.htfMinutes == 240 else "1D"
        self.reset_structure()
        # Completed calendar-level trackers (persist across sessions; reset on futures roll)
        self.prev_day_high: Optional[int] = None
        self.prev_day_low: Optional[int] = None
        self.current_week_key: Optional[tuple[int, int]] = None
        self.current_week_high: Optional[int] = None
        self.current_week_low: Optional[int] = None
        self.current_week_close: Optional[int] = None
        self.weekly: Optional[WeeklyLevels] = None
        self.stats: dict[str, int] = {}

    def reset_structure(self) -> None:
        """Reset HTF and M15 swing structure (called on startup, missing session, or futures roll)."""
        self.htf_bars: list[Candle] = []
        self.htf_history: deque[Candle] = deque(maxlen=240)
        self.htf_swing_highs: list[SwingPoint] = []
        self.htf_swing_lows: list[SwingPoint] = []
        self.last_htf_high: Optional[SwingPoint] = None
        self.last_htf_low: Optional[SwingPoint] = None
        self.htf_bias: int = 0
        self.leg_low: Optional[int] = None
        self.leg_high: Optional[int] = None
        self.leg_id: int = 0

        self.m15_bars: list[Candle] = []
        self.m15_history: deque[Candle] = deque(maxlen=600)
        self.m15_trs: deque[int] = deque(maxlen=14)
        self.last_m15_high: Optional[SwingPoint] = None
        self.last_m15_low: Optional[SwingPoint] = None
        self.consumed_m15_swings: set[tuple[int, int]] = set()
        self.last_fib_touch: Optional[FibTouch] = None
        self.last_reaction: Optional[PivotReaction] = None
        self.pending: Optional[PendingRetraceOrder] = None

    def reset_all(self) -> None:
        self.reset_structure()
        self.prev_day_high = None
        self.prev_day_low = None
        self.current_week_key = None
        self.current_week_high = None
        self.current_week_low = None
        self.current_week_close = None
        self.weekly = None

    def start_session_calendar(self, day: date) -> None:
        """Roll the weekly pivot book strictly when entering a new ISO week (zero lookahead)."""
        wk = day.isocalendar()[:2]
        if self.current_week_key is not None and wk != self.current_week_key:
            if (
                self.current_week_high is not None
                and self.current_week_low is not None
                and self.current_week_close is not None
            ):
                pivots = compute_weekly_pivots(
                    self.current_week_high,
                    self.current_week_low,
                    self.current_week_close,
                    self.tick_scale,
                )
                self.weekly = WeeklyLevels(
                    week_key=self.current_week_key,
                    pwh=self.current_week_high,
                    pwl=self.current_week_low,
                    pwc=self.current_week_close,
                    pivots=pivots,
                )
            self.current_week_high = None
            self.current_week_low = None
            self.current_week_close = None
        self.current_week_key = wk

    def finish_session_calendar(self, session: Session) -> None:
        """Feed completed session OHLC into PDH/PDL, running week, and (if 1D mode) Daily HTF tracker."""
        if not session.minutes:
            return
        d_open = session.minutes[0].bar.open
        d_high = max(c.bar.high for c in session.minutes)
        d_low = min(c.bar.low for c in session.minutes)
        d_close = session.minutes[-1].bar.close
        self.prev_day_high = d_high
        self.prev_day_low = d_low
        if self.current_week_high is None or d_high > self.current_week_high:
            self.current_week_high = d_high
        if self.current_week_low is None or d_low < self.current_week_low:
            self.current_week_low = d_low
        self.current_week_close = d_close

        if self.s.htfMinutes == 1440:
            daily_candle = Candle(
                start=session.minutes[0].start,
                end=session.end,
                bar=Bar(d_open, d_high, d_low, d_close),
                first=session.minutes[0].first,
            )
            self.ingest_htf_bar(daily_candle)

    def ingest_htf_bar(self, candle: Candle) -> None:
        """Process one strictly COMPLETED H4 or 1D candle: confirm swings, prune swept swings, detect BOS."""
        self.htf_bars.append(candle)
        self.htf_history.append(candle)
        n = len(self.htf_bars)
        strength = self.s.htfSwingStrength

        # Prune swept fresh HTF liquidity targets
        self.htf_swing_highs = [sw for sw in self.htf_swing_highs if candle.bar.high < sw.price]
        self.htf_swing_lows = [sw for sw in self.htf_swing_lows if candle.bar.low > sw.price]

        # Confirm new HTF swing strictly at k = n - 1 - strength (requires strength bars on both sides)
        if n >= 2 * strength + 1:
            k = n - 1 - strength
            mid = self.htf_bars[k]
            left = self.htf_bars[k - strength : k]
            right = self.htf_bars[k + 1 : k + 1 + strength]
            if all(mid.bar.high > nb.bar.high for nb in left) and all(mid.bar.high > nb.bar.high for nb in right):
                sw = SwingPoint(k, mid.start, candle.end, mid.bar.high, 1)
                self.last_htf_high = sw
                # Only keep as fresh target if right-side bars did not already sweep it (guaranteed by strict >)
                self.htf_swing_highs.append(sw)
                if len(self.htf_swing_highs) > 30:
                    self.htf_swing_highs = self.htf_swing_highs[-30:]
            if all(mid.bar.low < nb.bar.low for nb in left) and all(mid.bar.low < nb.bar.low for nb in right):
                sw = SwingPoint(k, mid.start, candle.end, mid.bar.low, -1)
                self.last_htf_low = sw
                self.htf_swing_lows.append(sw)
                if len(self.htf_swing_lows) > 30:
                    self.htf_swing_lows = self.htf_swing_lows[-30:]

        # Detect HTF Break of Structure (BOS) on candle close
        bull_bos = self.last_htf_high is not None and candle.bar.close > self.last_htf_high.price
        bear_bos = self.last_htf_low is not None and candle.bar.close < self.last_htf_low.price

        if bull_bos and not bear_bos:
            assert self.last_htf_high is not None
            origin_idx = self.last_htf_low.index if self.last_htf_low is not None else self.last_htf_high.index
            origin_idx = max(0, min(origin_idx, n - 1))
            new_low = min(b.bar.low for b in self.htf_bars[origin_idx:])
            new_high = candle.bar.high
            if new_high > new_low:
                self.htf_bias = 1
                self.leg_low = new_low
                self.leg_high = new_high
                self.leg_id += 1
                self.last_fib_touch = None
        elif bear_bos and not bull_bos:
            assert self.last_htf_low is not None
            origin_idx = self.last_htf_high.index if self.last_htf_high is not None else self.last_htf_low.index
            origin_idx = max(0, min(origin_idx, n - 1))
            new_high = max(b.bar.high for b in self.htf_bars[origin_idx:])
            new_low = candle.bar.low
            if new_high > new_low:
                self.htf_bias = -1
                self.leg_low = new_low
                self.leg_high = new_high
                self.leg_id += 1
                self.last_fib_touch = None
        elif self.htf_bias == 1 and self.leg_low is not None and self.leg_high is not None:
            if candle.bar.close < self.leg_low:
                self.leg_low = None
                self.leg_high = None
                self.last_fib_touch = None
            elif candle.bar.high > self.leg_high:
                self.leg_high = candle.bar.high
        elif self.htf_bias == -1 and self.leg_low is not None and self.leg_high is not None:
            if candle.bar.close > self.leg_high:
                self.leg_low = None
                self.leg_high = None
                self.last_fib_touch = None
            elif candle.bar.low < self.leg_low:
                self.leg_low = candle.bar.low

        # Cap memory on 16-year runs while preserving swing index arithmetic cleanly
        if len(self.htf_bars) > 1200:
            drop = 600
            self.htf_bars = self.htf_bars[drop:]
            if self.last_htf_high is not None:
                self.last_htf_high = SwingPoint(
                    max(0, self.last_htf_high.index - drop),
                    self.last_htf_high.time,
                    self.last_htf_high.confirmed_at,
                    self.last_htf_high.price,
                    1,
                )
            if self.last_htf_low is not None:
                self.last_htf_low = SwingPoint(
                    max(0, self.last_htf_low.index - drop),
                    self.last_htf_low.time,
                    self.last_htf_low.confirmed_at,
                    self.last_htf_low.price,
                    -1,
                )

    def _m15_atr(self) -> int:
        if not self.m15_trs:
            return self.tick_scale * 4
        return sum(self.m15_trs) // len(self.m15_trs)

    def _detect_pivot_reaction(self, c: Candle, prev_c: Optional[Candle], m15_idx: int, side: int) -> Optional[PivotReaction]:
        if self.weekly is None or side == 0:
            return None
        tol = max(2 * self.tick_scale, self._m15_atr() // 4)
        bar = c.bar
        prev_bar = prev_c.bar if prev_c is not None else None
        mode = self.s.pivotReaction
        candidates: list[tuple[int, PivotReaction]] = []

        for name, piv in self.weekly.pivots.items():
            # 1. Rejection: tests pivot within tolerance, fails to sustain beyond, closes away in bias direction
            if mode in ("both", "rejection"):
                if side > 0:
                    approached_above = bar.open >= piv - tol or (prev_bar is not None and prev_bar.close >= piv - tol)
                    tested = bar.low <= piv + tol
                    closed_away = bar.close > piv and (
                        bar.close > bar.open or bar.close >= bar.low + (bar.high - bar.low) // 2
                    )
                    if approached_above and tested and closed_away:
                        dist = abs(bar.low - piv)
                        candidates.append((dist, PivotReaction(name, piv, "Rejection", c.start, m15_idx, 1)))
                else:
                    approached_below = bar.open <= piv + tol or (prev_bar is not None and prev_bar.close <= piv + tol)
                    tested = bar.high >= piv - tol
                    closed_away = bar.close < piv and (
                        bar.close < bar.open or bar.close <= bar.high - (bar.high - bar.low) // 2
                    )
                    if approached_below and tested and closed_away:
                        dist = abs(bar.high - piv)
                        candidates.append((dist, PivotReaction(name, piv, "Rejection", c.start, m15_idx, -1)))

            # 2. Acceptance: 2 consecutive M15 closes holding beyond a recently broken pivot
            if mode in ("both", "acceptance") and prev_bar is not None:
                lookback_start = max(0, len(self.m15_bars) - 8)
                prior_bars = self.m15_bars[lookback_start : len(self.m15_bars) - 2]
                if side > 0:
                    if prev_bar.close > piv and bar.close > piv and any(b.bar.close <= piv for b in prior_bars):
                        dist = abs(bar.close - piv)
                        candidates.append((dist, PivotReaction(name, piv, "Acceptance", c.start, m15_idx, 1)))
                else:
                    if prev_bar.close < piv and bar.close < piv and any(b.bar.close >= piv for b in prior_bars):
                        dist = abs(bar.close - piv)
                        candidates.append((dist, PivotReaction(name, piv, "Acceptance", c.start, m15_idx, -1)))

        if not candidates:
            return None
        candidates.sort(key=lambda item: item[0])
        return candidates[0][1]

    def advance_m15(
        self,
        candle: Candle,
        following: Optional[Candle],
        enabled: bool,
    ) -> tuple[Optional[PivotCandidate], str]:
        """Process one strictly COMPLETED M15 bar. Returns (candidate, reason) if all 4 rules align."""
        prev_c = self.m15_bars[-1] if self.m15_bars else None
        self.m15_bars.append(candle)
        self.m15_history.append(candle)
        m15_idx = len(self.m15_bars) - 1

        # Update rolling M15 True Range for adaptive pivot reaction tolerance
        if prev_c is None:
            tr = candle.bar.high - candle.bar.low
        else:
            tr = max(
                candle.bar.high - candle.bar.low,
                abs(candle.bar.high - prev_c.bar.close),
                abs(candle.bar.low - prev_c.bar.close),
            )
        self.m15_trs.append(tr)

        # Confirm M15 swings strictly at k = m15_idx - m15PivotLength (zero lookahead!)
        L = self.s.m15PivotLength
        if len(self.m15_bars) >= 2 * L + 1:
            k = m15_idx - L
            mid = self.m15_bars[k]
            left = self.m15_bars[k - L : k]
            right = self.m15_bars[k + 1 : k + 1 + L]
            if all(mid.bar.high > nb.bar.high for nb in left) and all(mid.bar.high > nb.bar.high for nb in right):
                self.last_m15_high = SwingPoint(k, mid.start, candle.end, mid.bar.high, 1)
            if all(mid.bar.low < nb.bar.low for nb in left) and all(mid.bar.low < nb.bar.low for nb in right):
                self.last_m15_low = SwingPoint(k, mid.start, candle.end, mid.bar.low, -1)

        # Trim M15 buffer periodically while keeping swing indices coherent
        if len(self.m15_bars) > 1000:
            drop = 500
            self.m15_bars = self.m15_bars[drop:]
            m15_idx = len(self.m15_bars) - 1
            if self.last_m15_high is not None:
                if self.last_m15_high.index < drop:
                    self.last_m15_high = None
                else:
                    self.last_m15_high = SwingPoint(
                        self.last_m15_high.index - drop,
                        self.last_m15_high.time,
                        self.last_m15_high.confirmed_at,
                        self.last_m15_high.price,
                        1,
                    )
            if self.last_m15_low is not None:
                if self.last_m15_low.index < drop:
                    self.last_m15_low = None
                else:
                    self.last_m15_low = SwingPoint(
                        self.last_m15_low.index - drop,
                        self.last_m15_low.time,
                        self.last_m15_low.confirmed_at,
                        self.last_m15_low.price,
                        -1,
                    )
            if self.last_fib_touch is not None:
                if self.last_fib_touch.m15_idx < drop:
                    self.last_fib_touch = None
                else:
                    self.last_fib_touch = FibTouch(
                        self.last_fib_touch.m15_idx - drop,
                        self.last_fib_touch.time,
                        self.last_fib_touch.leg_id,
                        self.last_fib_touch.leg_low,
                        self.last_fib_touch.leg_high,
                        self.last_fib_touch.fib_low,
                        self.last_fib_touch.fib_high,
                    )
            if self.last_reaction is not None:
                if self.last_reaction.m15_idx < drop:
                    self.last_reaction = None
                else:
                    self.last_reaction = PivotReaction(
                        self.last_reaction.pivot_name,
                        self.last_reaction.pivot_price,
                        self.last_reaction.kind,
                        self.last_reaction.time,
                        self.last_reaction.m15_idx - drop,
                        self.last_reaction.side,
                    )
            self.consumed_m15_swings = {(s_dir, idx - drop) for s_dir, idx in self.consumed_m15_swings if idx >= drop}

        side = self.htf_bias
        if side == 0 or self.weekly is None:
            return None, ""

        # Step 3: Check HTF Fib Retracement Zone touch (and leg invalidation)
        if self.leg_low is not None and self.leg_high is not None and self.leg_high > self.leg_low:
            if (side > 0 and candle.bar.close < self.leg_low) or (side < 0 and candle.bar.close > self.leg_high):
                self.leg_low = None
                self.leg_high = None
                self.last_fib_touch = None
            else:
                fib_low, fib_high = compute_fib_zone(
                    self.leg_low, self.leg_high, side, self.s.fibMinPct, self.s.fibMaxPct
                )
                if candle.bar.low <= fib_high and candle.bar.high >= fib_low:
                    self.last_fib_touch = FibTouch(
                        m15_idx=m15_idx,
                        time=candle.start,
                        leg_id=self.leg_id,
                        leg_low=self.leg_low,
                        leg_high=self.leg_high,
                        fib_low=fib_low,
                        fib_high=fib_high,
                    )

        # Step 4: Check Weekly Pivot Rejection / Acceptance
        reaction = self._detect_pivot_reaction(candle, prev_c, m15_idx, side)
        if reaction is not None:
            self.last_reaction = reaction

        if not enabled:
            return None, ""

        # Direction filter
        if (self.s.direction == "long_only" and side < 0) or (self.s.direction == "short_only" and side > 0):
            return None, ""

        # Must have matching Weekly Pivot reaction within lookback window (and Fib touch if requireFib is enabled)
        if self.s.requireFib:
            if self.last_fib_touch is None or self.last_fib_touch.leg_id != self.leg_id:
                return None, ""
            if m15_idx - self.last_fib_touch.m15_idx > self.s.pivotLookbackBars:
                return None, ""
        if self.last_reaction is None or self.last_reaction.side != side:
            return None, ""
        if m15_idx - self.last_reaction.m15_idx > self.s.pivotLookbackBars:
            return None, ""

        # Step 5: Mandatory M15 Market Structure Shift:
        #   1) Clean directional body closure (not an adverse rejection pin bar)
        #   2) Candle body closes strictly beyond BOTH the confirmed M15 swing AND any
        #      intervening wick high/low that already swept it (no stale already-swept swings)
        if prev_c is None:
            return None, ""
        rng = candle.bar.high - candle.bar.low
        body = (candle.bar.close - candle.bar.open) * side
        adverse_wick = (candle.bar.high - candle.bar.close) if side > 0 else (candle.bar.close - candle.bar.low)
        if rng <= 0 or body <= 0 or adverse_wick >= body or adverse_wick * 100 > 35 * rng:
            return None, ""

        broken: Optional[SwingPoint] = None
        mss_level: int = 0
        if side > 0 and self.last_m15_high is not None:
            structural_high = max(b.bar.high for b in self.m15_bars[self.last_m15_high.index : m15_idx])
            if candle.bar.close > structural_high and prev_c.bar.close <= structural_high:
                broken = self.last_m15_high
                mss_level = structural_high
        elif side < 0 and self.last_m15_low is not None:
            structural_low = min(b.bar.low for b in self.m15_bars[self.last_m15_low.index : m15_idx])
            if candle.bar.close < structural_low and prev_c.bar.close >= structural_low:
                broken = self.last_m15_low
                mss_level = structural_low

        if broken is None:
            return None, ""

        swing_key = (side, broken.index)
        if swing_key in self.consumed_m15_swings:
            return None, ""
        self.consumed_m15_swings.add(swing_key)

        if following is None or following.start != candle.end:
            return None, "M15 MSS confirmed at end of session with no contiguous next M15 candle."

        # Step 6: M15 swing that formed the MSS (extreme between broken swing and MSS bar)
        seg = self.m15_bars[broken.index : m15_idx + 1]
        m15_swing = min(b.bar.low for b in seg) if side > 0 else max(b.bar.high for b in seg)

        if self.s.entryMode == "retrace_limit":
            mss_extreme = candle.bar.high if side > 0 else candle.bar.low
            span = Decimal(abs(mss_extreme - m15_swing))
            if span <= 0:
                return None, "MSS structure leg had zero range."
            frac = Decimal(str(self.s.retracePct)) / Decimal(100)
            snap = min(self.tick_scale, PRICE_SCALE // 100_000) if self.tick_scale < PRICE_SCALE // 100 else self.tick_scale
            snap = max(1, snap)
            entry_price = round_tick_nearest(Decimal(mss_extreme) - Decimal(side) * span * frac, snap)
        else:
            entry_price = following.bar.open

        try:
            stop_price, stop_source = resolve_stop_loss(
                side,
                entry_price,
                m15_swing,
                self.weekly.pivots,
                self.s.pivotSnapPct,
                self.s.stopBufferTicks,
                self.tick_scale,
            )
        except ValueError as exc:
            self.stats["bracket"] = self.stats.get("bracket", 0) + 1
            return None, str(exc)

        risk = (entry_price - stop_price) * side
        if risk <= 0:
            self.stats["bracket"] = self.stats.get("bracket", 0) + 1
            return None, "Entry opened at or through stop."

        # Step 7: Nearest qualifying liquidity / weekly pivot target >= minRewardRisk
        chosen_target = select_target(
            side,
            entry_price,
            risk,
            self.s.targetMode,
            self.s.minRewardRisk,
            pdh=self.prev_day_high,
            pdl=self.prev_day_low,
            pwh=self.weekly.pwh,
            pwl=self.weekly.pwl,
            htf_swings=self.htf_swing_highs if side > 0 else self.htf_swing_lows,
            htf_label=self.htf_label,
            weekly_pivots=self.weekly.pivots,
        )
        if chosen_target is None:
            self.stats["target"] = self.stats.get("target", 0) + 1
            return None, f"No qualifying liquidity or weekly pivot target met >= {self.s.minRewardRisk:g}R."

        target_price, target_name = chosen_target
        bracket_issue = validate_bracket(side, entry_price, stop_price, target_price, stop_label=stop_source)
        if bracket_issue:
            self.stats["bracket"] = self.stats.get("bracket", 0) + 1
            return None, bracket_issue

        # Position sizing (works identically across MNQ, NQ, ES, XAUUSD oz, EURUSD/GBPUSD micro-lots)
        multiplier = CONTRACT_MULTIPLIERS[self.s.contract]
        if self.s.sizingMode == "risk_percent":
            budget = Decimal(self.s.accountSizeUsd) * Decimal(str(self.s.riskPercent)) * CENT_SCALE
            quantity = int((budget / (Decimal(risk) * Decimal(multiplier))).to_integral_value(rounding=ROUND_FLOOR))
        else:
            quantity = self.s.contracts
        if self.s.maxContracts is not None:
            quantity = min(quantity, self.s.maxContracts)
        if quantity < 1:
            self.stats["sizing"] = self.stats.get("sizing", 0) + 1
            return None, "One unit/contract exceeds the configured stop risk budget."

        plan = TradePlan(
            side=side,
            signal_second=candle.start,
            entry_second=following.first,
            entry_price=entry_price,
            stop_price=stop_price,
            target_price=target_price,
            reference_price=mss_level,
            stop_label=stop_source,
            target_label=target_name,
        )
        if self.last_fib_touch is not None and self.last_fib_touch.leg_id == self.leg_id:
            trace_leg_low, trace_leg_high = self.last_fib_touch.leg_low, self.last_fib_touch.leg_high
            trace_fib_low, trace_fib_high = self.last_fib_touch.fib_low, self.last_fib_touch.fib_high
        elif self.leg_low is not None and self.leg_high is not None and self.leg_high > self.leg_low:
            trace_leg_low, trace_leg_high = self.leg_low, self.leg_high
            trace_fib_low, trace_fib_high = compute_fib_zone(self.leg_low, self.leg_high, side, self.s.fibMinPct, self.s.fibMaxPct)
        else:
            trace_leg_low, trace_leg_high = self.weekly.pwl, self.weekly.pwh
            trace_fib_low, trace_fib_high = compute_fib_zone(self.weekly.pwl, self.weekly.pwh, side, self.s.fibMinPct, self.s.fibMaxPct)

        built = PivotCandidate(
            plan=plan,
            quantity=quantity,
            signal_candle=candle,
            htf_bias=side,
            leg_low=trace_leg_low,
            leg_high=trace_leg_high,
            fib_low=trace_fib_low,
            fib_high=trace_fib_high,
            reaction=self.last_reaction,
            m15_swing=m15_swing,
            mss_level=mss_level,
            stop_source=stop_source,
            target_name=target_name,
            weekly_pivots=dict(self.weekly.pivots),
        )
        if self.s.entryMode == "retrace_limit":
            self.pending = PendingRetraceOrder(template=built, bars_left=self.s.retraceMaxBars)
            return None, f"Armed {self.s.retracePct:g}% MSS retracement limit; waiting for pullback."
        return built, ""

    def check_pending_fill(self, session: Session, c: Candle, entry_cutoff: int) -> tuple[Optional[PivotCandidate], str]:
        """Test a resting MSS retracement limit against real source prints inside M15 bar c (zero lookahead)."""
        pending = self.pending
        if pending is None:
            return None, ""
        if c.first >= entry_cutoff:
            self.pending = None
            return None, "MSS retracement limit expired at session entry cutoff."

        plan = pending.template.plan
        side = plan.side
        limit_price = plan.entry_price
        stop_price = plan.stop_price
        target_price = plan.target_price

        for ts in range(c.first, c.end):
            if ts >= entry_cutoff:
                self.pending = None
                return None, "MSS retracement limit expired at session entry cutoff."
            bar = session.seconds.get(ts)
            if bar is None:
                continue
            # If bar opens straight through stop, setup is invalidated before a clean limit fill
            if (bar.open - stop_price) * side <= 0:
                self.pending = None
                return None, "Price gapped past stop before filling the MSS retracement limit."
            touched_limit = (bar.low <= limit_price) if side > 0 else (bar.high >= limit_price)
            if touched_limit:
                filled_plan = TradePlan(
                    side=plan.side,
                    signal_second=plan.signal_second,
                    entry_second=ts,
                    entry_price=limit_price,
                    stop_price=plan.stop_price,
                    target_price=plan.target_price,
                    reference_price=plan.reference_price,
                    stop_label=plan.stop_label,
                    target_label=plan.target_label,
                )
                tpl = pending.template
                self.pending = None
                return (
                    PivotCandidate(
                        plan=filled_plan,
                        quantity=tpl.quantity,
                        signal_candle=tpl.signal_candle,
                        htf_bias=tpl.htf_bias,
                        leg_low=tpl.leg_low,
                        leg_high=tpl.leg_high,
                        fib_low=tpl.fib_low,
                        fib_high=tpl.fib_high,
                        reaction=tpl.reaction,
                        m15_swing=tpl.m15_swing,
                        mss_level=tpl.mss_level,
                        stop_source=tpl.stop_source,
                        target_name=tpl.target_name,
                        weekly_pivots=tpl.weekly_pivots,
                    ),
                    "",
                )
            # If price reached target without pulling back to the limit, cancel (never chase a completed move)
            if target_price is not None and ((bar.high >= target_price) if side > 0 else (bar.low <= target_price)):
                self.pending = None
                return None, "Target reached before price retraced to the MSS limit level."

        pending.bars_left -= 1
        if pending.bars_left <= 0:
            self.pending = None
            return None, f"Price did not retrace {self.s.retracePct:g}% within {self.s.retraceMaxBars} M15 bars."
        return None, ""


def _weekend_cutoff(day: Session, buffer_minutes: int) -> Optional[int]:
    """Identify pre-weekend close strictly from calendar (never future bars)."""
    if not any(eth_close(day.day + i * DAY) for i in range(1, 5 - day.day.weekday())):
        return day.end - buffer_minutes * 60
    return None


def _intraday_cutoff(day: Session) -> int:
    """NY 16:00 cash close (or earlier holiday ETH close)."""
    close_min = min(16 * 60, eth_close(day.day))
    target_sec = epoch(day.day, close_min)
    return min(target_sec, day.end - 60)


def _plan_session(
    engine: HtfPivotEngine,
    session: Session,
    enabled: bool,
) -> tuple[Optional[PivotCandidate], str]:
    """Advance M15 + completed H4 bars chronologically through one session."""
    engine.stats.clear()
    engine.start_session_calendar(session.day)

    m15_bars = session.candles(15)
    h4_bars = session.candles(240) if engine.s.htfMinutes == 240 else []
    h4_idx = 0

    entry_cutoff = session.end - 60
    if engine.s.holdMode == "intraday_cash":
        entry_cutoff = min(entry_cutoff, _intraday_cutoff(session) - 15 * 60)
    else:
        wk_cut = _weekend_cutoff(session, engine.s.weekendBufferMinutes)
        if wk_cut is not None:
            entry_cutoff = min(entry_cutoff, wk_cut - 15 * 60)

    candidate: Optional[PivotCandidate] = None
    last_reason = (
        f"No aligned HTF bias, Fib {engine.s.fibMinPct:g}-{engine.s.fibMaxPct:g}% pullback, Weekly Pivot reaction, and M15 MSS."
        if engine.s.requireFib
        else "No aligned HTF bias, Weekly Pivot reaction, and clean M15 MSS body closure."
    )

    for i, c in enumerate(m15_bars):
        # 1) Test any resting MSS retracement limit order BEFORE advancing new signals on bar c
        if engine.pending is not None:
            if not enabled or candidate is not None:
                engine.pending = None
            else:
                filled, fill_issue = engine.check_pending_fill(session, c, entry_cutoff)
                if filled is not None:
                    candidate = filled
                elif fill_issue:
                    last_reason = fill_issue

        # 2) Ingest any H4 candles that strictly COMPLETED on or before this M15 candle's close
        while h4_idx < len(h4_bars) and h4_bars[h4_idx].end <= c.end:
            engine.ingest_htf_bar(h4_bars[h4_idx])
            h4_idx += 1

        following = m15_bars[i + 1] if i + 1 < len(m15_bars) else None
        can_enter = enabled and candidate is None and engine.pending is None and following is not None and following.first < entry_cutoff
        found, issue = engine.advance_m15(c, following, can_enter)
        if found is not None:
            candidate = found
        elif issue:
            last_reason = issue

    # Do not carry unfilled pending limit orders across session boundaries
    engine.pending = None

    # Flush any remaining H4 bars and completed session calendar data (PDH/PDL, weekly, 1D HTF)
    while h4_idx < len(h4_bars):
        engine.ingest_htf_bar(h4_bars[h4_idx])
        h4_idx += 1
    engine.finish_session_calendar(session)

    return candidate, last_reason


def _windows(source: Iterator[Session], size: int) -> Iterator[list[Session]]:
    """Buffer only the exit horizon. Signal generation only ever reads window[0]."""
    queue: deque[Session] = deque()
    for session in source:
        queue.append(session)
        if len(queue) == size:
            yield list(queue)
            queue.popleft()
    while queue:
        yield list(queue)
        queue.popleft()


def _resolve_outcome(
    plan: TradePlan,
    window: list[Session],
    s: HtfPivotSettings,
    tick_scale: int,
) -> Optional[tuple[Session, ExitOutcome]]:
    """Scan a single continuous ChainMap across the holding window so breakeven persists across sessions."""
    active_days: list[Session] = []
    ts_streams: list[Iterator[int]] = []
    final_day: Optional[Session] = None
    final_cutoff: int = 0
    final_label: str = "last session minute"

    for i, day in enumerate(window):
        if day.issue:
            return None
        active_days.append(day)

        if s.holdMode == "intraday_cash":
            target_cut = _intraday_cutoff(day)
            cutoff = next((c.first for c in day.minutes if c.start >= target_cut), day.minutes[-1].first)
            ts_streams.append(ts for ts in day.seconds if plan.entry_second <= ts < cutoff)
            final_day = day
            final_cutoff = cutoff
            final_label = "16:00 NY cash close"
            break

        final = (
            i + 1 == len(window)
            or not window[i + 1].selected
            or day.day + 4 * DAY < window[i + 1].day
            or (window[i + 1].instrument is not None and day.instrument != window[i + 1].instrument)
        )
        wk_cut = _weekend_cutoff(day, s.weekendBufferMinutes)
        if wk_cut is not None:
            final = True
            cutoff = next((c.first for c in day.minutes if c.start >= wk_cut), day.minutes[-1].first)
            label = "pre-weekend flat"
        elif final:
            cutoff = day.minutes[-1].first
            label = "max session hold cutoff"
        else:
            cutoff = day.end
            label = "last session minute"

        ts_streams.append(ts for ts in day.seconds if plan.entry_second <= ts < cutoff)
        if final:
            final_day = day
            final_cutoff = cutoff
            final_label = label
            break

    if final_day is None:
        return None

    # ChainMap gives O(1) zero-copy lookup across multi-day windows with persistent breakeven state
    combined_seconds = ChainMap(*(d.seconds for d in active_days))
    config = ExitConfig(
        cutoff_second=final_cutoff,
        cutoff_label=final_label,
        breakeven_at_r=s.breakevenAtR,
        tick_scale=tick_scale,
        resting_limit=(s.entryMode == "retrace_limit"),
    )
    result = scan_bracket(combined_seconds, plan, config, chain.from_iterable(ts_streams))
    if result is not None:
        exit_day = next((d for d in active_days if result.second in d.seconds), final_day)
        return exit_day, result
    return final_day, timed_exit(final_day.seconds, config)


def _round_price(nano: int, decimals: int) -> float:
    return round(nano / PRICE_SCALE, decimals)


def _fmt_price(nano: int, decimals: int) -> str:
    val = nano / PRICE_SCALE
    return f"{val:,.{decimals}f}"


def _build_replay_bars(candles: list[Candle], decimals: int) -> list[ReplayBar]:
    seen: set[int] = set()
    out: list[ReplayBar] = []
    for c in candles:
        if c.start in seen:
            continue
        seen.add(c.start)
        o = _round_price(c.bar.open, decimals)
        h = _round_price(c.bar.high, decimals)
        low = _round_price(c.bar.low, decimals)
        cl = _round_price(c.bar.close, decimals)
        h = max(h, o, cl)
        low = min(low, o, cl)
        out.append(ReplayBar(time=c.start, open=o, high=h, low=low, close=cl))
    out.sort(key=lambda b: b.time)
    return out


def _record_trade(
    s: HtfPivotSettings,
    pick: PivotCandidate,
    window: list[Session],
    m15_history: deque[Candle],
    htf_history: deque[Candle],
) -> Optional[ClosedTrade]:
    tick_scale = CONTRACT_TICK_SCALES[s.contract]
    decimals = CONTRACT_PRICE_DECIMALS[s.contract]
    resolved = _resolve_outcome(pick.plan, window, s, tick_scale)
    if resolved is None:
        return None
    end_day, close = resolved
    plan = pick.plan
    qty = pick.quantity
    mult = CONTRACT_MULTIPLIERS[s.contract]

    gross = int(
        (Decimal((close.price - plan.entry_price) * plan.side * qty * mult) / Decimal(CENT_SCALE)).to_integral_value(
            rounding=ROUND_HALF_UP
        )
    )
    fee_cents = 2 * qty * s.feeCentsPerContractPerSide
    slip_cents = 2 * qty * s.slippageTicksPerSide * CONTRACT_TICK_VALUES_CENTS[s.contract]
    net = gross - fee_cents - slip_cents

    # Build M15 replay bars from pre-signal context through exit + postExitMinutes
    end_idx = next(i for i, d in enumerate(window) if d is end_day)
    post_end = close.second + s.postExitMinutes * 60

    all_m15: dict[int, Candle] = {}
    context_start = min(pick.reaction.time, pick.signal_candle.start) - 30 * 15 * 60
    for c in m15_history:
        if context_start <= c.start <= post_end:
            all_m15[c.start] = c
    for d in window[: end_idx + 1]:
        for c in d.candles(15):
            if context_start <= c.start <= post_end:
                all_m15[c.start] = c
    if end_idx + 1 < len(window) and not window[end_idx + 1].issue:
        for c in window[end_idx + 1].candles(15):
            if c.start <= post_end:
                all_m15[c.start] = c

    ordered_m15 = [all_m15[t] for t in sorted(all_m15)]
    entry_bucket = next((c.start for c in ordered_m15 if c.start <= plan.entry_second < c.end), pick.signal_candle.end)
    exit_bucket = next((c.start for c in ordered_m15 if c.start <= close.second < c.end), ordered_m15[-1].start)
    if exit_bucket < entry_bucket:
        exit_bucket = entry_bucket

    # Keep total replay bars well within 4681 limit
    if len(ordered_m15) > 900:
        ordered_m15 = [c for c in ordered_m15 if c.start >= min(pick.reaction.time, pick.signal_candle.start) - 10 * 900]

    replay_bars = _build_replay_bars(ordered_m15, decimals)
    if not replay_bars or entry_bucket not in {b.time for b in replay_bars} or exit_bucket not in {b.time for b in replay_bars}:
        return None

    # Build HTF key bars (H4 or 1D) for the multi-timeframe replay view
    htf_map: dict[int, Candle] = {c.start: c for c in htf_history if c.start <= post_end}
    if s.htfMinutes == 240:
        for d in window[: end_idx + 1]:
            for c in d.candles(240):
                if c.start <= post_end:
                    htf_map[c.start] = c
    key_candles = [htf_map[t] for t in sorted(htf_map)][-120:]
    key_bars = _build_replay_bars(key_candles, decimals)

    trace = HtfPivotTrace(
        htfMinutes=s.htfMinutes,
        htfBias="bullish" if pick.htf_bias > 0 else "bearish",
        fibUsed=s.requireFib,
        legLow=_round_price(pick.leg_low, decimals),
        legHigh=_round_price(pick.leg_high, decimals),
        fibZoneLow=_round_price(pick.fib_low, decimals),
        fibZoneHigh=_round_price(pick.fib_high, decimals),
        fibMinPct=s.fibMinPct,
        fibMaxPct=s.fibMaxPct,
        pivotName=pick.reaction.pivot_name,
        pivotPrice=_round_price(pick.reaction.pivot_price, decimals),
        reactionKind=pick.reaction.kind,  # type: ignore[arg-type]
        reactionAt=pick.reaction.time,
        m15SwingPrice=_round_price(pick.m15_swing, decimals),
        mssLevel=_round_price(pick.mss_level, decimals),
        stopSource=pick.stop_source,
        targetName=pick.target_name,
        weeklyPivots={k: _round_price(v, decimals) for k, v in pick.weekly_pivots.items()},
    )

    replay = TradeReplay(
        htfPivot=trace,
        side="long" if plan.side > 0 else "short",
        barIntervalSeconds=900,
        signalTime=pick.signal_candle.start,
        signalConfirmedAt=pick.signal_candle.end,
        modeledEntryAt=plan.entry_second,
        modeledExitAt=close.second,
        entryOrder="resting_limit" if s.entryMode == "retrace_limit" else "next_open",
        competingLevels=close.competingLevels or None,
        entryTime=entry_bucket,
        exitTime=exit_bucket,
        entryPrice=_round_price(plan.entry_price, decimals),
        stopPrice=_round_price(plan.stop_price, decimals),
        targetPrice=_round_price(plan.target_price, decimals) if plan.target_price is not None else None,
        exitPrice=_round_price(close.price, decimals),
        exitKind=close.kind,
        shares=qty,
        pointMultiplier=mult,
        bars=replay_bars,
        keyBars=key_bars,
    )

    htf_tag = "H4" if s.htfMinutes == 240 else "1D"
    side_word = "Long" if plan.side > 0 else "Short"
    rr_planned = (
        abs(plan.target_price - plan.entry_price) / plan.risk
        if plan.target_price is not None and plan.risk > 0
        else 0.0
    )
    fib_note = f" Fib {s.fibMinPct:g}-{s.fibMaxPct:g}% ·" if s.requireFib else ""
    entry_note = f" ({s.retracePct:g}% retrace limit)" if s.entryMode == "retrace_limit" else ""
    reason = (
        f"{side_word} {qty} {s.contract} ({window[0].symbol}): "
        f"{htf_tag} {'bullish' if pick.htf_bias > 0 else 'bearish'}{fib_note} "
        f"Weekly {pick.reaction.pivot_name} {pick.reaction.kind} ({_fmt_price(pick.reaction.pivot_price, decimals)}) → "
        f"M15 MSS through {_fmt_price(pick.mss_level, decimals)}{entry_note}. "
        f"Stop {_fmt_price(plan.stop_price, decimals)} ({pick.stop_source}) · "
        f"Target {_fmt_price(plan.target_price or 0, decimals)} ({pick.target_name}, {rr_planned:.2f}R). {close.reason}"
    )

    return ClosedTrade(
        sessionDate=end_day.day.isoformat(),
        closedAt=datetime.fromtimestamp(close.second, timezone.utc).isoformat(),
        netPnlCents=net,
        grossPnlCents=gross,
        symbol=f"{s.contract} ({window[0].symbol})",
        reason=reason,
        replay=replay,
    )


def simulate(
    s: HtfPivotSettings,
    source: Iterator[Session],
    total: int,
    progress: Callable[[int, int], None],
) -> tuple[list[ClosedTrade], list[BacktestSession]]:
    """Run the zero-lookahead HTF Weekly Pivot · M15 MSS state machine over a Session stream."""
    engine = HtfPivotEngine(s)
    trades: list[ClosedTrade] = []
    coverage: list[BacktestSession] = []
    horizon = 1 if s.holdMode == "intraday_cash" else s.maxSessions
    last: Optional[Session] = None
    locked_until = ""

    for window in _windows(source, horizon):
        day = window[0]
        iso = day.day.isoformat()
        if last is not None:
            if day.instrument != last.instrument:
                # Futures quarterly roll: reset both structure & price levels cleanly
                engine.reset_all()
            elif day.day > last.day + 5 * DAY:
                engine.reset_structure()
        last = day

        if day.issue:
            engine.reset_structure()
            if day.selected:
                coverage.append(BacktestSession(date=iso, outcome="unavailable", reason=day.issue))
                progress(len(coverage), total)
            continue

        blocked = session_regime_gate(s.allowedRegimes, iso) if day.selected else None
        can_trade = day.selected and iso > locked_until and blocked is None
        pick, reason = _plan_session(engine, day, can_trade)

        if not day.selected:
            continue

        status = "skipped"
        if iso <= locked_until:
            reason = "Prior position carried over. No overlapping entry."
            if iso == locked_until and trades:
                status, reason = "traded", trades[-1].reason
        elif blocked is not None:
            reason = blocked

        if pick is not None:
            trade = _record_trade(s, pick, window, engine.m15_history, engine.htf_history)
            if trade is None:
                status, reason = "unavailable", "Missing data before the position could be resolved."
            else:
                trades.append(trade)
                locked_until = trade.accounting_day
                if iso == locked_until:
                    status, reason = "traded", trade.reason
                else:
                    reason = f"Position carried into {locked_until}. P&L recorded on exit session."

        coverage.append(
            BacktestSession(
                date=iso,
                outcome=status,  # type: ignore[arg-type]
                reason=reason,
                sourceBarSeconds=day.bar_seconds,
            )
        )
        progress(len(coverage), total)

    return trades, coverage


def run_request(
    path: Path,
    request: HistoricalRunRequest,
    batch_id: str,
    progress: Callable[[int, int], None],
    *,
    fallback: Optional[Path] = None,
) -> list[BacktestCreate]:
    s = request.settings
    if not isinstance(s, HtfPivotSettings) or request.strategy != HTF_PIVOT_ID or request.engine != "primus-python":
        raise ValueError("HTF Structure · Weekly Pivots · M15 MSS requires its matching Primus Python settings.")

    is_spot = path.suffix == ".db" or s.contract in SPOT_CONTRACTS
    size, version = archive_version(path, None if is_spot else fallback)
    days = calendar(request.months)
    total = sum(selected for _, selected in days)
    progress(0, total)

    if is_spot:
        if s.contract not in SPOT_CONTRACTS:
            raise ValueError(f"Spot SQLite replay requires a Spot symbol ({', '.join(SPOT_CONTRACTS)}).")
        root = s.contract
        source = spot_sessions(path, root, days)
    else:
        header = archive_header(path, allow_minutes=request.permits_minute_bars)
        root = choose_data_contract(archive_contracts(header), s.contract, s.allowProxy)
        source = sessions(path, header, root, days, fallback=fallback if request.permits_minute_bars else None)

    trades, coverage = simulate(s, source, total, progress)
    if (size, version) != archive_version(path, None if is_spot else fallback):
        raise ValueError("The archive changed during replay.")

    snapshot = HistoricalRunSnapshot(
        batchId=batch_id,
        month=request.months[0],
        request=request,
        dataContract=root,  # type: ignore[arg-type]
        archiveSizeBytes=size,
        archiveModifiedAt=version,
    )

    resolution = replay_source_label(coverage)
    htf_lbl = "4H" if s.htfMinutes == 240 else "Daily"
    react_lbl = {"both": "Rejection/Acceptance", "rejection": "Rejection only", "acceptance": "Acceptance only"}[s.pivotReaction]
    tgt_lbl = {
        "nearest": "nearest liquidity/pivot",
        "next_pivot": "next weekly pivot",
        "prior_day": "PDH/PDL",
        "prior_week": "PWH/PWL",
        "htf_swing": f"{htf_lbl} swing",
    }[s.targetMode]
    hold_lbl = (
        f"Overnight holds up to {s.maxSessions} sessions (flat {s.weekendBufferMinutes}m before weekend close)."
        if s.holdMode == "overnight_flat_weekend"
        else "Intraday only (flat at 16:00 NY)."
    )

    tick_val_usd = CONTRACT_TICK_VALUES_CENTS[s.contract] / 100.0
    mult = CONTRACT_MULTIPLIERS[s.contract]
    tick_size_flt = CONTRACT_TICK_SCALES[s.contract] / PRICE_SCALE
    unit_lbl = "oz" if s.contract == "XAUUSD" else ("micro-lots (0.01)" if s.contract in ("EURUSD", "GBPUSD") else "contracts")

    fib_rule = (
        f"3) Wait for pullback into the {s.fibMinPct:g}%-{s.fibMaxPct:g}% Fibonacci zone of the active {htf_lbl} leg. "
        if s.requireFib
        else "3) Fibonacci retracement filter is OFF (entries react directly off Weekly Pivots in HTF bias direction). "
    )
    rules = (
        f"1) Establish {htf_lbl} directional bias from confirmed swings (strength {s.htfSwingStrength}) and BOS; track active impulse leg. "
        f"2) Compute classic Weekly Floor Pivots (P, S1-S3, R1-R3), PDH/PDL, and PWH/PWL strictly from completed prior sessions/weeks. "
        f"{fib_rule}"
        f"4) Require Weekly Pivot {react_lbl} within {s.pivotLookbackBars} M15 bars (0.25x M15 ATR tolerance for Rejection; 2 closes for Acceptance). "
        f"5) Mandatory M15 Market Structure Shift (clean directional body closure strictly beyond confirmed M15 swing & any intervening highs/lows, L={s.m15PivotLength}, rejecting adverse pin-bar wicks > 35% of range); "
        + (f"place resting limit at {s.retracePct:g}% retracement of the MSS structure leg (wait up to {s.retraceMaxBars} M15 bars; cancel if stop or target hits first). " if s.entryMode == "retrace_limit" else "enter on next M15 open. ")
        + f"6) Stop-loss: snap directly to a Weekly Pivot (zero extra buffer) if one sits at/beyond the M15 swing within {s.pivotSnapPct}% of swing stop distance; "
        f"otherwise M15 swing + {s.stopBufferTicks} tick(s). "
        f"7) Take-profit: {tgt_lbl} meeting >= {s.minRewardRisk:g}R. "
        + (f"Move stop to break-even after {s.breakevenAtR:g}R. " if s.breakevenAtR is not None else "")
        + hold_lbl
    )

    dataset_str = (
        f"Dukascopy Spot {root} 1-minute · {path.name}"[:200]
        if is_spot
        else f"Databento GLBX.MDP3 {root} {resolution} · {path.name}"[:200]
    )

    return [
        BacktestCreate(
            strategy=StrategySnapshot(
                name=f"{s.contract} {htf_lbl} Weekly Pivot · M15 MSS",
                version=HTF_PIVOT_ID,
                parameters={
                    **s.model_dump(exclude_none=True),
                    "pointMultiplier": mult,
                    "tickSize": tick_size_flt,
                },
                rules=rules,
            ),
            periodStart=month_range(request.months[0])[0].isoformat(),
            periodEnd=(month_range(request.months[-1])[1] - DAY).isoformat(),
            dataset=dataset_str,
            historical=snapshot,
            sessions=coverage,
            trades=trades,
            pnlBasis="net",
            executionNotes=(
                f"{s.riskPercent:g}% of ${s.accountSizeUsd:,} account on {s.contract} "
                f"(${mult}/pt · ${tick_val_usd:.2f}/tick per {unit_lbl[:-1] if unit_lbl.endswith('s') else unit_lbl})"
                if s.sizingMode == "risk_percent"
                else f"{s.contracts} fixed {s.contract} {unit_lbl}"
            )
            + (f" (max {s.maxContracts:,})." if s.maxContracts is not None else ".")
            + f" Deducts ${s.feeCentsPerContractPerSide / 100:.2f}/side + {s.slippageTicksPerSide} tick(s)/side slippage. "
            + f"Replay source: {resolution}. {hold_lbl} "
            + (f"{MINUTE_EXECUTION_NOTE} " if "minute" in resolution else "")
            + "Conservative bracket ordering: stop gaps fill at bar open, stops win intrabar ties.",
        )
    ]
