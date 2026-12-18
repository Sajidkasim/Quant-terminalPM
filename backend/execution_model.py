"""Shared deterministic 1-second bracket execution model for Primus strategies.

All prices use Databento fixed-point nanodollars (PRICE_SCALE = 10**9; 1 cent = 10**7).
Every future strategy module should reuse these helpers so stop/target rounding,
bracket integrity checks, breakeven stops, and conservative intrabar fill ordering
stay consistent across the entire backtesting desk.
"""

from dataclasses import dataclass
from decimal import Decimal, ROUND_CEILING, ROUND_FLOOR, ROUND_HALF_UP
from typing import Iterable, Literal, Optional

from .historical_bars import Bar, PRICE_SCALE

CENT_SCALE = PRICE_SCALE // 100
NQ_TICK_SCALE = PRICE_SCALE // 4
ExitKind = Literal["timed", "stop", "gap_stop", "target", "breakeven"]


def round_tick_away(exact: Decimal, side: int, tick_scale: int = CENT_SCALE) -> int:
    """Round a price strictly away from entry to the nearest valid tick."""
    if side not in (1, -1):
        raise ValueError("Trade side must be 1 (long) or -1 (short).")
    if tick_scale <= 0:
        raise ValueError("tick_scale must be positive.")
    mode = ROUND_CEILING if side > 0 else ROUND_FLOOR
    return int((exact / tick_scale).to_integral_value(rounding=mode)) * tick_scale


def round_tick_nearest(exact: Decimal, tick_scale: int = CENT_SCALE) -> int:
    """Round a level price to the nearest valid tick (half away from zero for positive prices)."""
    if tick_scale <= 0:
        raise ValueError("tick_scale must be positive.")
    return int((exact / tick_scale).to_integral_value(rounding=ROUND_HALF_UP)) * tick_scale


def round_cent_away(exact: Decimal, side: int) -> int:
    """Round a target price strictly away from entry to the nearest penny."""
    return round_tick_away(exact, side, CENT_SCALE)


def round_cent_nearest(exact: Decimal) -> int:
    """Round a level price to the nearest penny (half away from zero for positive prices)."""
    return round_tick_nearest(exact, CENT_SCALE)


def apply_stop_buffer_ticks(raw_stop: int, side: int, buffer_ticks: int, tick_scale: int = CENT_SCALE) -> int:
    """Widen a structural stop away from entry by buffer_ticks (0 = exact level)."""
    if side not in (1, -1):
        raise ValueError("Trade side must be 1 (long) or -1 (short).")
    if buffer_ticks < 0:
        raise ValueError("Stop buffer must be zero or positive.")
    return raw_stop - side * buffer_ticks * tick_scale


def apply_stop_buffer(raw_stop: int, side: int, buffer_cents: int) -> int:
    """Widen a structural stop away from entry by buffer_cents (0 = exact level)."""
    return apply_stop_buffer_ticks(raw_stop, side, buffer_cents, CENT_SCALE)


def compute_range_target(
    range_low: int,
    range_high: int,
    side: int,
    percent: float,
    tick_scale: int = CENT_SCALE,
) -> int:
    """Compute a retracement target inside (or beyond) an opening range.

    For longs (fading a drop), percent=50 is the midpoint and percent=100 is range_high.
    For shorts (fading a rally), percent=50 is the midpoint and percent=100 is range_low.
    """
    if side not in (1, -1):
        raise ValueError("Trade side must be 1 (long) or -1 (short).")
    if range_high < range_low:
        raise ValueError("range_high must be >= range_low.")
    span = Decimal(range_high - range_low)
    fraction = Decimal(str(percent)) / Decimal(100)
    exact = Decimal(range_low) + span * fraction if side > 0 else Decimal(range_high) - span * fraction
    return round_tick_nearest(exact, tick_scale)


@dataclass(frozen=True)
class TradePlan:
    """Canonical bracket order plan produced by any strategy signal evaluator."""

    side: int  # 1 for long, -1 for short
    signal_second: int
    entry_second: int
    entry_price: int
    stop_price: int
    target_price: Optional[int]
    reference_price: Optional[int] = None
    stop_label: str = "stop"
    target_label: str = "target"

    @property
    def risk(self) -> int:
        return (self.entry_price - self.stop_price) * self.side

    @property
    def reward(self) -> Optional[int]:
        if self.target_price is None:
            return None
        return (self.target_price - self.entry_price) * self.side


@dataclass(frozen=True)
class ExitConfig:
    """Deterministic exit rules for simulate_bracket_exit."""

    cutoff_second: int
    cutoff_label: str
    breakeven_at_r: Optional[float] = None
    tick_scale: int = CENT_SCALE
    resting_limit: bool = False


@dataclass(frozen=True)
class ExitOutcome:
    """Result of simulating a single TradePlan on 1-second OHLC bars."""

    second: int
    price: int
    kind: ExitKind
    reason: str
    competingLevels: bool = False


def validate_bracket(
    side: int,
    entry_price: int,
    stop_price: int,
    target_price: Optional[int],
    stop_label: str = "stop",
) -> str:
    """Validate bracket price ordering and positivity. Returns '' if valid, else skip reason."""
    if side not in (1, -1):
        raise ValueError("Trade side must be 1 (long) or -1 (short).")
    if entry_price <= 0:
        return "Entry price was not positive."
    if stop_price <= 0:
        return f"Computed {stop_label} stop price was not positive."
    if (entry_price - stop_price) * side <= 0:
        return f"The next candle opened at or through the {stop_label} stop."
    if target_price is not None:
        if target_price <= 0:
            return "Computed short target was not positive." if side < 0 else "Computed target was not positive."
        if (target_price - entry_price) * side <= 0:
            return "The next candle opened at or through the target."
    return ""


def simulate_bracket_exit(seconds: dict[int, Bar], plan: TradePlan, config: ExitConfig) -> ExitOutcome:
    """Simulate a bracket on 1-second OHLC bars with conservative, lookahead-free fill ordering.

    Ordering inside each second starting at plan.entry_second:
      1. Stop gap at bar open fills at bar.open (kind='gap_stop').
      2. Target touch/gap at bar open fills at plan.target_price (kind='target').
      3. Adverse touch of active stop fills at active_stop (kind='stop' or 'breakeven').
         When both stop and target are touched inside the same second, the stop wins.
      4. Favorable touch of target fills at plan.target_price (kind='target').
      5. Only after the second survives, arm breakeven stop for subsequent seconds.
    """
    result = scan_bracket(seconds, plan, config, range(plan.entry_second, config.cutoff_second))
    if result is not None:
        return result
    return timed_exit(seconds, config)


def scan_bracket(seconds: dict[int, Bar], plan: TradePlan, config: ExitConfig,
                 timestamps: Iterable[int]) -> Optional[ExitOutcome]:
    """Scan ordered prints. A caller carrying across sessions supplies one continuous sequence."""
    error = validate_bracket(plan.side, plan.entry_price, plan.stop_price, plan.target_price, plan.stop_label)
    if error:
        raise ValueError(f"Invalid TradePlan: {error}")

    active_stop = plan.stop_price
    at_breakeven = False
    be_trigger: Optional[int] = None
    if config.breakeven_at_r is not None and config.breakeven_at_r > 0:
        exact_trigger = Decimal(plan.entry_price) + plan.side * Decimal(plan.risk) * Decimal(str(config.breakeven_at_r))
        be_trigger = round_tick_away(exact_trigger, plan.side, config.tick_scale)

    for second in timestamps:
        bar = seconds.get(second)
        if bar is None:
            continue
        waiting_for_touch = (config.resting_limit and second == plan.entry_second
                             and (bar.open - plan.entry_price) * plan.side > 0)
        if (bar.open - active_stop) * plan.side < 0:
            label = "breakeven" if at_breakeven else plan.stop_label
            return ExitOutcome(second, bar.open, "gap_stop", f"Price gapped through the {label} stop.")
        if (not waiting_for_touch and plan.target_price is not None
                and (bar.open - plan.target_price) * plan.side >= 0):
            return ExitOutcome(second, plan.target_price, "target", f"Price reached the {plan.target_label}.")
        adverse, favorable = (bar.low, bar.high) if plan.side > 0 else (bar.high, bar.low)
        if waiting_for_touch:
            # The high/low on the profitable side may precede an intrasecond
            # limit fill. Only the close is known to be after that touch.
            favorable = bar.close
        if (adverse - active_stop) * plan.side <= 0:
            competing = plan.target_price is not None and (favorable - plan.target_price) * plan.side >= 0
            if at_breakeven:
                return ExitOutcome(
                    second, active_stop, "breakeven",
                    f"Stop hit at breakeven (armed after {config.breakeven_at_r:g}R).",
                    competingLevels=competing,
                )
            return ExitOutcome(second, active_stop, "stop", f"Price reached the {plan.stop_label} stop.",
                               competingLevels=competing)
        if plan.target_price is not None and (favorable - plan.target_price) * plan.side >= 0:
            return ExitOutcome(second, plan.target_price, "target", f"Price reached the {plan.target_label}.")
        if not at_breakeven and be_trigger is not None and (favorable - be_trigger) * plan.side >= 0:
            active_stop = plan.entry_price
            at_breakeven = True

    return None


def timed_exit(seconds: dict[int, Bar], config: ExitConfig) -> ExitOutcome:
    if config.cutoff_second not in seconds:
        raise ValueError(f"Missing cutoff bar at offset {config.cutoff_second} ({config.cutoff_label}).")
    return ExitOutcome(
        config.cutoff_second,
        seconds[config.cutoff_second].open,
        "timed",
        f"Position closed at the {config.cutoff_label} time cutoff.",
    )
