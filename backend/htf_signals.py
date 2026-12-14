"""Closed-candle level, displacement and retracement state for Primus HTF Precision."""

from collections import Counter, deque
from dataclasses import dataclass, field
from typing import Optional

from .backtests import HtfSettings
from .entry_confirmation import EntryConfirmations
from .eth_sessions import Candle
from .execution_model import NQ_TICK_SCALE, compute_range_target
from .historical_bars import Bar


@dataclass(frozen=True)
class Level:
    kind: str
    side: int  # +1 support, -1 resistance
    low: int
    high: int
    known: int
    origin: Optional[int] = None

    @property
    def near(self) -> int:
        return self.high if self.side == 1 else self.low

    @property
    def far(self) -> int:
        return self.low if self.side == 1 else self.high

    def crossed(self, b: Bar) -> bool:
        return b.low <= self.high if self.side == 1 else b.high >= self.low

    def overlaps(self, b: Bar) -> bool:
        return b.high >= self.low and b.low <= self.high


def imbalance(left: Candle, right: Candle) -> Optional[Level]:
    if left.bar.high < right.bar.low:
        return Level("FVG", 1, left.bar.high, right.bar.low, right.end, left.start)
    if left.bar.low > right.bar.high:
        return Level("FVG", -1, right.bar.high, left.bar.low, right.end, left.start)
    return None


def pivots(candles: list[Candle], strength: int) -> list[tuple[int, Candle]]:
    """A strict pivot only exists after all right-hand candles close."""
    size = 2 * strength + 1
    if len(candles) < size:
        return []
    window = candles[-size:]
    center = window.pop(strength)
    result = []
    if all(center.bar.low < c.bar.low for c in window):
        result.append((1, center))
    if all(center.bar.high > c.bar.high for c in window):
        result.append((-1, center))
    return result


@dataclass
class Block:
    origin: Candle
    broken: bool = False
    imbalance: bool = False
    departed: bool = False


class LevelBook:
    def __init__(self, settings: HtfSettings):
        self.settings = settings
        self.history: list[Candle] = []
        self.fresh: list[Level] = []
        self.blocks: dict[int, Block] = {}
        self.unbroken: dict[int, int] = {}

    def close(self, candle: Candle) -> None:
        self.history.append(candle)
        age = self.settings.levelAge
        self.history = self.history[-max(age + 1, 2 * self.settings.strength + 1):]
        if len(self.history) > age:
            threshold = self.history[-age].end
            self.fresh = [z for z in self.fresh if z.known >= threshold]
            self.blocks = {side: block for side, block in self.blocks.items() if block.origin.end >= threshold}
        gap = None
        if len(self.history) >= 3:
            gap = imbalance(self.history[-3], candle)
            if gap:
                self.fresh.append(gap)
        b = candle.bar
        # Only swings known before this close can prove a structural break.
        broken = {side for side, ref in self.unbroken.items() if side * (b.close - ref) > 0}
        for side in broken:
            del self.unbroken[side]
        for side, block in list(self.blocks.items()):
            origin = block.origin.bar
            # Qualification may take several key bars. A retest before it
            # completes must not resurrect an already touched block.
            if block.departed and (b.low <= origin.high if side > 0 else b.high >= origin.low):
                del self.blocks[side]
                continue
            block.broken |= side in broken
            if gap and gap.side == side and self.history[-3].start >= block.origin.start:
                block.imbalance = True
        if b.close != b.open:
            side = 1 if b.close > b.open else -1
            block = self.blocks.get(side)
            if block:
                edge = block.origin.bar.high if side > 0 else block.origin.bar.low
                block.departed |= side * (b.close - edge) > 0
        for side, block in list(self.blocks.items()):
            mode = self.settings.obMode
            if (block.departed and (mode not in ("break", "both") or block.broken)
                    and (mode not in ("fvg", "both") or block.imbalance)):
                origin = block.origin.bar
                self.fresh.append(Level("OB", side, origin.low, origin.high, candle.end, block.origin.start))
                del self.blocks[side]
        # An opposite-colour third candle can complete a three-bar gap and
        # simultaneously start the next candidate. Evaluate the old one first.
        if b.close != b.open:
            self.blocks[-1 if b.close > b.open else 1] = Block(candle)
        for side, pivot in pivots(self.history, self.settings.strength):
            price = pivot.bar.low if side == 1 else pivot.bar.high
            self.unbroken[-side] = price
            self.fresh.append(Level("Swing", side, price, price, candle.end, pivot.start))

    def consume(self, candle: Candle) -> list[Level]:
        # Always remove crossed levels, even outside entry hours or while in a trade.
        # A gap entirely through the zone consumes it without manufacturing a tap.
        touched = []
        untouched = []
        for level in self.fresh:
            if not level.crossed(candle.bar):
                untouched.append(level)
            elif level.overlaps(candle.bar):
                touched.append(level)
        self.fresh = untouched
        return touched

    def targets(self, side: int, price: int) -> dict[str, int]:
        result = {}
        for kind in ("swing", "fvg"):
            prices = [level.near for level in self.fresh if level.kind.lower() == kind
                      and level.side == -side and (level.near - price) * side > 0]
            if prices:
                result[kind] = min(prices) if side == 1 else max(prices)
        return result


@dataclass(frozen=True)
class Leg:
    start: int
    low: int
    high: int
    confirmed: int
    kind: str


class Structure:
    def __init__(self, settings: HtfSettings):
        self.settings = settings
        self.history: list[Candle] = []
        self.delivery = {side: EntryConfirmations(side) for side in (1, -1)}
        self.origins: dict[int, Candle] = {}
        self.unbroken: dict[int, int] = {}

    def impulse(self, side: int) -> bool:
        """The shift must be the middle candle of a directional three-bar gap."""
        current = self.history[-1].bar
        body = side * (current.close - current.open)
        if body <= 0 or body * 100 < self.settings.displacementBodyPct * (current.high - current.low):
            return False
        prior = self.history[-11:-1]
        multiple = self.settings.displacementMultiple
        return not multiple or (len(prior) == 10 and
            body * 10 >= multiple * sum(abs(c.bar.close - c.bar.open) for c in prior))

    def qualifies(self, shift: Leg) -> bool:
        s = self.settings
        needed = {"any": 1, "two": 2, "all": sum((s.useMss, s.useIfvg, s.useCisd))}
        return len(shift.kind.split(" + ")) >= needed[s.confirmationMode]

    def close(self, c: Candle) -> dict[int, Leg]:
        prev = self.history[-1].bar if self.history else None
        left = self.history[-2].bar if len(self.history) >= 2 else None
        self.history.append(c)
        # Bound a stale pivot's lifetime when no new extreme is confirmed.
        self.history = self.history[-512:]
        s = self.settings
        for side, pivot in pivots(self.history, s.strength):
            self.origins[side] = pivot
            self.unbroken[-side] = pivot.bar.low if side == 1 else pivot.bar.high
        events = {}
        for side, delivery in self.delivery.items():
            delivery.observe(c.end, c.bar, prev, left)
            names = []
            ref = self.unbroken.get(side)
            if ref is not None and side * (c.bar.close - ref) > 0:
                del self.unbroken[side]
                if s.useMss:
                    names.append("MSS")
            for event in delivery.active(c.end):
                if (event.kind == "CISD" and s.useCisd) or (event.kind == "IFVG" and s.useIfvg):
                    names.append(event.kind)
            origin = self.origins.get(side)
            if not names or origin is None or origin.start < self.history[0].start:
                continue
            # Freeze the full wick-to-wick range from the last confirmed opposing
            # pivot through the shift close. Later bars may never resize this leg.
            leg = [item for item in self.history if item.start >= origin.start]
            low, high = min(x.bar.low for x in leg), max(x.bar.high for x in leg)
            if high > low:
                events[side] = Leg(origin.start, low, high, c.end, " + ".join(names))
        return events


@dataclass
class Setup:
    level: Level
    tap: int
    remaining: int
    leg: Optional[Leg] = None
    previous: deque = field(default_factory=lambda: deque(maxlen=2))
    gaps: list[Level] = field(default_factory=list)
    delivery: EntryConfirmations = field(init=False)
    sweep_required: bool = False
    sweep_price: Optional[int] = None
    swept_at: Optional[int] = None
    pending: Optional[Leg] = None
    gap: Optional[Level] = None
    body_pct: Optional[float] = None
    last_close: Optional[int] = None
    reaction_price: Optional[int] = None

    def __post_init__(self) -> None:
        self.delivery = EntryConfirmations(self.level.side)

    @property
    def ready_at(self) -> int:
        assert self.leg
        return self.gap.known if self.gap else self.leg.confirmed

    def prices(self, s: HtfSettings) -> list[int]:
        """Prices known before the next entry bar opens, most recent FVG first."""
        assert self.leg
        if s.entryModel == "quadrant":
            return [compute_range_target(self.leg.low, self.leg.high, 1, s.quadrant, NQ_TICK_SCALE)]
        return [gap.near for gap in reversed(self.gaps)]

    def observe_sweep(self, c: Candle) -> None:
        if self.sweep_price is not None and self.swept_at is None:
            extreme = c.bar.low if self.level.side == 1 else c.bar.high
            if (self.sweep_price - extreme) * self.level.side >= NQ_TICK_SCALE:
                self.swept_at = c.start

    def accepts(self, close: int) -> bool:
        return not self.sweep_required or (
            self.swept_at is not None and (close - self.sweep_price) * self.level.side > 0)

    def entry(self, c: Candle, s: HtfSettings) -> Optional[int]:
        assert self.leg and self.ready_at <= c.start
        self.remaining -= 1
        side = self.level.side
        prev = self.previous[-1] if self.previous else None
        left = self.previous[0] if len(self.previous) == 2 else None
        self.previous.append(c)
        self.last_close = c.bar.close
        price = None
        if s.entryModel == "quadrant":
            # Absolute low-to-high price scale for both directions.
            trigger = self.prices(s)[0]
            approach = prev.bar.close if prev else c.bar.open
            if (approach - trigger) * side >= 0 and c.bar.low <= trigger <= c.bar.high:
                price = trigger
        elif s.entryModel == "cisd":
            self.delivery.observe(c.end, c.bar, prev.bar if prev else None, None)
            if self.delivery.cisd and self.delivery.cisd.candle == c.end:
                return self.delivery.cisd.level
        else:
            for gap in reversed(self.gaps):
                if gap.overlaps(c.bar):
                    price = gap.near
                    break
            self.gaps = [gap for gap in self.gaps if not gap.crossed(c.bar)]
            if left and prev and left.end == prev.start and prev.end == c.start:
                gap = imbalance(left, c)
                if gap and gap.side == side:
                    self.gaps.append(gap)
        if s.fillMode == "limit":
            # Resting orders were evaluated on one-second data before this close.
            return None
        if s.fillMode == "reaction":
            if self.reaction_price is None:
                self.reaction_price = price
            price = self.reaction_price
            if price is None or side * (c.bar.close - c.bar.open) <= 0 or side * (c.bar.close - price) <= 0:
                return None
        return price


class SignalEngine:
    """Process only completed bars. Resting orders use the previous state."""
    def __init__(self, settings: HtfSettings):
        self.s = settings
        self.levels = LevelBook(settings)
        self.structure = Structure(settings)
        self.active: list[Setup] = []
        self.stats: Counter[str] = Counter()
        self.enabled = {kind for kind, on in (
            ("FVG", settings.useFvg), ("OB", settings.useOb), ("Swing", settings.useSwing)) if on}

    def _start(self, z: Level, c: Candle) -> None:
        mode = self.s.sweepMode
        setup = Setup(z, c.start, self.s.confirmationBars)
        setup.sweep_required = mode == "all" or (mode == "swings" and z.kind == "Swing")
        if setup.sweep_required:
            if z.kind == "Swing":
                setup.sweep_price = z.far
            else:
                # Freeze the unbroken same-side structure swing *before* the tap.
                setup.sweep_price = self.structure.unbroken.get(-z.side)
        self.active.append(setup)
        self.stats["taps"] += 1

    def _arm(self, setup: Setup, leg: Leg, close: int, gap: Optional[Level] = None) -> None:
        setup.leg, setup.gap, setup.last_close = leg, gap, close
        setup.remaining = self.s.entryBars
        self.stats["armed"] += 1

    def _confirm(self, setup: Setup, c: Candle, shift: Optional[Leg]) -> None:
        side = setup.level.side
        holds = (c.bar.close - setup.level.far) * side > 0
        if setup.pending:
            pending, setup.pending = setup.pending, None
            left, middle, right = self.structure.history[-3:]
            gap = imbalance(left, right)
            if (holds and setup.accepts(c.bar.close) and gap and gap.side == side
                    and left.end == middle.start and middle.end == right.start):
                self._arm(setup, pending, c.bar.close, gap)
                return
            self.stats["noGap"] += 1
        setup.remaining -= 1
        if shift is None or not holds or setup.remaining < 0:
            return
        if not setup.accepts(c.bar.close):
            self.stats["noSweep"] += 1
        elif not self.structure.qualifies(shift):
            self.stats["tooFew"] += 1
        elif self.s.requireDisplacement and not self.structure.impulse(side):
            self.stats["weakBody"] += 1
        else:
            span = c.bar.high - c.bar.low
            setup.body_pct = round(abs(c.bar.close - c.bar.open) * 100 / span, 2) if span else 0
            if self.s.requireDisplacement:
                # Freeze at the shift. Only the next complete structure bar
                # can verify the FVG. It may never be used to fill the order.
                setup.pending = shift
            else:
                self._arm(setup, shift, c.bar.close)

    def advance(self, c: Candle, structure: Optional[Candle], key: Optional[Candle]) -> list[tuple[Setup, int]]:
        s = self.s
        for z in self.levels.consume(c):
            if z.kind in self.enabled and s.direction in ("both", "long_only" if z.side > 0 else "short_only"):
                self._start(z, c)
        check = key if s.invalidation == "key" else structure
        if check:
            keep = [a for a in self.active if (check.bar.close - a.level.far) * a.level.side >= 0]
            self.stats["invalidated"] += len(self.active) - len(keep)
            self.active = keep
        if key:
            self.levels.close(key)
        shifts = self.structure.close(structure) if structure else {}
        signals = []
        for setup in self.active:
            side = setup.level.side
            holds = (c.bar.close - setup.level.far) * side > 0
            if setup.leg is not None:
                trigger = setup.entry(c, s)
                if trigger is not None:
                    setup.remaining = 0
                    if holds:
                        signals.append((setup, trigger))
            else:
                setup.observe_sweep(c)
                if structure:
                    self._confirm(setup, structure, shifts.get(side))
        self.active = [a for a in self.active if a.remaining > 0 or a.pending]
        return sorted(signals, key=lambda item: (item[0].tap, item[0].level.known), reverse=True)
