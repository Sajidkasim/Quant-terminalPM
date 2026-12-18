import csv
import io
import re
from collections.abc import Iterable
from dataclasses import dataclass
from datetime import date, datetime, timedelta, timezone
from decimal import Decimal
from math import sqrt
from random import Random
from statistics import mean, stdev
from typing import Annotated, Literal, Optional, Union

from pydantic import BaseModel, ConfigDict, Field, StringConstraints, ValidationError, field_validator, model_validator

from .execution_model import ExitKind
from .historical_bars import NY, PRICE_SCALE

MAX_TRADES = 25000
MAX_SESSIONS = 10000
MAX_MONTHS = 300
MAX_CSV_CHARS = 1_000_000
MAX_TRADE_CENTS = 100_000_000_000
Parameter = Union[bool, int, float, Annotated[str, StringConstraints(max_length=500)]]
ParameterName = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=80)]


class BacktestModel(BaseModel):
    model_config = ConfigDict(strict=True, frozen=True, extra="forbid", str_strip_whitespace=True, allow_inf_nan=False)


def month_range(month: str) -> tuple[date, date]:
    start = date.fromisoformat(f"{month}-01")
    end = (start.replace(day=28) + timedelta(days=4)).replace(day=1)
    return start, end


def minute_of_day(clock: str) -> int:
    hour, minute = map(int, clock.split(":"))
    return hour * 60 + minute


Clock = Annotated[str, StringConstraints(pattern=r"^(?:[01]\d|2[0-3]):[0-5]\d$")]
Month = Annotated[str, StringConstraints(pattern=r"^20\d{2}-(?:0[1-9]|1[0-2])$")]
ContractCode = Literal["MNQ", "NQ", "ES", "XAUUSD", "EURUSD", "GBPUSD"]
SPOT_CONTRACTS: tuple[str, ...] = ("XAUUSD", "EURUSD", "GBPUSD")
CONTRACT_MULTIPLIERS: dict[str, int] = {
    "MNQ": 2,
    "NQ": 20,
    "ES": 50,
    "XAUUSD": 1,
    "EURUSD": 1000,
    "GBPUSD": 1000,
}
CONTRACT_TICK_SCALES: dict[str, int] = {
    "MNQ": PRICE_SCALE // 4,
    "NQ": PRICE_SCALE // 4,
    "ES": PRICE_SCALE // 4,
    "XAUUSD": PRICE_SCALE // 10,
    "EURUSD": PRICE_SCALE // 10_000,
    "GBPUSD": PRICE_SCALE // 10_000,
}
CONTRACT_TICK_VALUES_CENTS: dict[str, int] = {
    "MNQ": 50,
    "NQ": 500,
    "ES": 1250,
    "XAUUSD": 10,
    "EURUSD": 10,
    "GBPUSD": 10,
}
CONTRACT_PRICE_DECIMALS: dict[str, int] = {
    "MNQ": 2,
    "NQ": 2,
    "ES": 2,
    "XAUUSD": 3,
    "EURUSD": 5,
    "GBPUSD": 5,
}
CONTRACT_DEFAULT_FEES_CENTS: dict[str, int] = {
    "MNQ": 62,
    "NQ": 225,
    "ES": 225,
    "XAUUSD": 4,
    "EURUSD": 4,
    "GBPUSD": 4,
}


def tick_value_cents_for_multiplier(point_multiplier: int) -> int:
    if point_multiplier == 1:
        return 10
    if point_multiplier == 1000:
        return 10
    return 25 * point_multiplier
StopMode = Literal["reference_candle", "morning_extreme", "structure_swing"]
MinStopMode = Literal["skip", "widen"]
PivotLevel = Literal["pivot", "priorHigh", "priorLow", "r1", "s1", "r2", "s2"]
TargetMode = Literal["nearest_swing", "or_midpoint", "fixed_rr", "opening_open"]
DirectionFilter = Literal["both", "long_only", "short_only"]
TriggerInterval = Literal[5, 15, 30, 60]
SizingMode = Literal["fixed_contracts", "risk_percent"]
ConfirmationMode = Literal[
    "mss_only", "cisd_only", "ifvg_only", "cisd", "ifvg", "either", "both", "cisd_ifvg_both", "cisd_ifvg_either",
]
ConfirmationKind = Literal["CISD", "IFVG"]
NO_MSS_TRIGGERS: dict[ConfirmationMode, str] = {
    "cisd_only": "CISD",
    "ifvg_only": "IFVG",
    "cisd_ifvg_both": "CISD + IFVG",
    "cisd_ifvg_either": "CISD or IFVG",
}
CONFIRMATION_LABELS: dict[ConfirmationMode, str] = {
    "mss_only": "MSS only",
    "cisd_only": "CISD only",
    "ifvg_only": "IFVG only",
    "cisd": "MSS + CISD",
    "ifvg": "MSS + IFVG",
    "either": "MSS + either CISD or IFVG",
    "both": "MSS + both CISD and IFVG",
    "cisd_ifvg_both": "CISD + IFVG",
    "cisd_ifvg_either": "CISD or IFVG",
}


@dataclass(frozen=True)
class ReversalWindow:
    strategy_id: str
    name: str
    start: str
    bias_end: str
    range_name: str

    @property
    def label(self) -> str:
        return f"{self.start}–{self.bias_end}"


OPENING_REVERSAL = ReversalWindow("nq-opening-structure-shift-v1", "Opening Reversal", "09:30", "09:40", "opening range")
LATE_MORNING_REVERSAL = ReversalWindow("nq-1120-structure-shift-v1", "11:20 Reversal", "11:10", "11:20", "reference range")


REGIME_CODES: tuple[str, ...] = ("low_vol_trend", "high_vol_trend", "low_vol_chop", "high_vol_chop")
REGIME_SHORT_LABELS: dict[str, str] = {
    "low_vol_trend": "Low-Vol Trend",
    "high_vol_trend": "High-Vol Trend",
    "low_vol_chop": "Low-Vol Chop",
    "high_vol_chop": "High-Vol Chop",
}


def normalize_allowed_regimes(value: Optional[Union[str, list[str]]]) -> Optional[str]:
    if value is None:
        return None
    if isinstance(value, str):
        parts = [p.strip() for p in value.split(",") if p.strip()]
    elif isinstance(value, list):
        parts = [p.strip() for p in value if isinstance(p, str) and p.strip()]
    else:
        raise ValueError("Allowed regimes must be a comma-separated list of regime codes.")
    if not parts:
        raise ValueError("Select at least one market regime or leave the regime gate off.")
    invalid = [p for p in parts if p not in REGIME_CODES]
    if invalid:
        raise ValueError(f"Unknown market regime(s): {', '.join(invalid)}.")
    ordered = [code for code in REGIME_CODES if code in set(parts)]
    if len(ordered) == len(REGIME_CODES):
        return None
    return ",".join(ordered)


class OpeningSettings(BacktestModel):
    contract: ContractCode = "MNQ"
    allowProxy: bool = False
    entryStart: Clock = "09:40"
    entryEnd: Clock = "09:45"
    triggerSeconds: TriggerInterval = 5
    entryConfirmation: ConfirmationMode = "mss_only"
    direction: DirectionFilter = "both"
    stopMode: StopMode = "morning_extreme"
    stopReference: Clock = "09:35"
    stopBufferTicks: int = Field(default=0, ge=0, le=200)
    targetMode: TargetMode = "or_midpoint"
    targetRangePercent: float = Field(default=50.0, gt=0.0, le=200.0)
    breakevenAtR: Optional[float] = Field(default=None, gt=0.0, le=10.0)
    minRewardRisk: float = Field(default=0.5, ge=0.0, le=10.0)
    minTargetPoints: Optional[float] = Field(default=None, gt=0.0, le=500.0)
    minStopPoints: Optional[float] = Field(default=None, gt=0.0, le=1000.0)
    minStopMode: MinStopMode = "skip"
    maxStopPoints: Optional[float] = Field(default=None, gt=0.0, le=1000.0)
    maxStopRangeMultiple: Optional[float] = Field(default=None, gt=0.0, le=5.0)
    maxMoveToRange: Optional[float] = Field(default=None, ge=0.05, le=1.0)
    timedExit: Clock = "09:55"
    postExitMinutes: int = Field(default=10, ge=0, le=60)
    sizingMode: SizingMode = "risk_percent"
    accountSizeUsd: int = Field(default=50_000, ge=100, le=100_000_000)
    maxContracts: Optional[int] = Field(default=None, ge=1, le=1000)
    riskPercent: float = Field(default=1.0, gt=0.0, le=25.0)
    contracts: int = Field(default=1, ge=1, le=1000)
    feeCentsPerContractPerSide: int = Field(default=62, ge=0, le=10_000)
    slippageTicksPerSide: int = Field(default=1, ge=0, le=40)
    showSessionVwap: bool = False
    vwapMaxDistancePoints: Optional[float] = Field(default=None, ge=0, le=10000)
    showPriorPivots: bool = False
    pivotLevel: PivotLevel = "pivot"
    pivotMaxDistancePoints: Optional[float] = Field(default=None, ge=0, le=10000)
    allowedRegimes: Optional[str] = None

    @field_validator("allowedRegimes", mode="before")
    @classmethod
    def valid_opening_regimes(cls, value: Optional[Union[str, list[str]]]) -> Optional[str]:
        return normalize_allowed_regimes(value)

    @property
    def uses_vwap(self) -> bool:
        return self.showSessionVwap or self.vwapMaxDistancePoints is not None

    @property
    def uses_pivots(self) -> bool:
        return self.showPriorPivots or self.pivotMaxDistancePoints is not None

    @model_validator(mode="after")
    def valid_window(self) -> "OpeningSettings":
        if not "09:40" <= self.entryStart < self.entryEnd <= self.timedExit <= "16:00":
            raise ValueError("Set an entry window starting at or after 09:40 and ending by the cutoff (16:00 latest).")
        if (minute_of_day(self.entryEnd) - minute_of_day(self.entryStart)) * 60 < 2 * self.triggerSeconds:
            raise ValueError("Make the entry window at least two trigger candles wide.")
        if not "09:30" <= self.stopReference < self.entryStart:
            raise ValueError("The stop reference must be a completed candle between 09:30 and entry start.")
        if self.targetMode == "fixed_rr" and self.minRewardRisk <= 0:
            raise ValueError("Set a positive reward-to-risk ratio (e.g. 1.5) when using a fixed R:R target.")
        if self.minStopPoints is not None and self.maxStopPoints is not None and self.minStopPoints > self.maxStopPoints:
            raise ValueError("Minimum stop distance cannot exceed maximum stop distance.")
        return self


BacktestEngineId = Literal["primus-python", "lumibot", "lean"]


HTF_ID = "nq-htf-precision-v1"
QUADRANT_ID = "nq-rejection-quadrant-v1"
MACRO_ID = "nq-ny-macro-reversal-v1"
SMT_ID = "nq-es-ny-smt-reversal-v1"
ASIA_LONDON_ID = "nq-asia-london-reversal-v1"
HTF_PIVOT_ID = "nq-htf-pivot-m15-v1"


HtfPivotReactionMode = Literal["both", "rejection", "acceptance"]
HtfPivotTargetMode = Literal["nearest", "next_pivot", "prior_day", "prior_week", "htf_swing"]
HtfPivotHoldMode = Literal["overnight_flat_weekend", "intraday_cash"]
HtfPivotEntryMode = Literal["next_open", "retrace_limit"]


class HtfPivotSettings(BacktestModel):
    htfMinutes: Literal[240, 1440] = 240
    htfSwingStrength: int = Field(default=2, ge=1, le=5)
    m15PivotLength: int = Field(default=2, ge=1, le=10)
    entryMode: HtfPivotEntryMode = "next_open"
    retracePct: float = Field(default=38.0, ge=10.0, le=75.0)
    retraceMaxBars: int = Field(default=8, ge=1, le=32)
    requireFib: bool = False
    fibMinPct: float = Field(default=62.0, ge=25.0, le=85.0)
    fibMaxPct: float = Field(default=79.0, ge=50.0, le=95.0)
    pivotReaction: HtfPivotReactionMode = "both"
    pivotLookbackBars: int = Field(default=12, ge=2, le=48)
    pivotSnapPct: int = Field(default=25, ge=0, le=100)
    stopBufferTicks: int = Field(default=1, ge=0, le=200)
    targetMode: HtfPivotTargetMode = "nearest"
    minRewardRisk: float = Field(default=1.5, ge=0.5, le=10.0)
    breakevenAtR: Optional[float] = Field(default=None, gt=0.0, le=10.0)
    holdMode: HtfPivotHoldMode = "overnight_flat_weekend"
    maxSessions: int = Field(default=5, ge=1, le=10)
    weekendBufferMinutes: int = Field(default=5, ge=1, le=120)
    direction: DirectionFilter = "both"
    triggerSeconds: Literal[900] = 900
    contract: ContractCode = "MNQ"
    allowProxy: bool = True
    postExitMinutes: int = Field(default=60, ge=0, le=240)
    sizingMode: SizingMode = "risk_percent"
    accountSizeUsd: int = Field(default=50_000, ge=100, le=100_000_000)
    maxContracts: Optional[int] = Field(default=None, ge=1, le=100_000)
    riskPercent: float = Field(default=1.0, gt=0.0, le=25.0)
    contracts: int = Field(default=1, ge=1, le=100_000)
    feeCentsPerContractPerSide: int = Field(default=62, ge=0, le=10_000)
    slippageTicksPerSide: int = Field(default=1, ge=0, le=40)
    allowedRegimes: Optional[str] = None

    @field_validator("allowedRegimes", mode="before")
    @classmethod
    def valid_htf_pivot_regimes(cls, value: Optional[Union[str, list[str]]]) -> Optional[str]:
        return normalize_allowed_regimes(value)

    @model_validator(mode="after")
    def valid_fib_zone(self) -> "HtfPivotSettings":
        if self.fibMinPct >= self.fibMaxPct:
            raise ValueError("Fibonacci minimum retracement % must be below the maximum retracement %.")
        return self


AsiaLondonConfirmation = Literal["mss", "ifvg", "cisd"]
AsiaLondonTpMode = Literal["1:2", "1:3", "both_50_50"]


class AsiaLondonSettings(BacktestModel):
    sessionTimezone: str = Field(default="America/New_York", min_length=1, max_length=64)
    asiaStart: Clock = "20:00"
    asiaEnd: Clock = "02:00"
    londonStart: Clock = "02:00"
    londonEnd: Clock = "05:00"
    timedExit: Clock = "16:00"
    entryConfirmation: AsiaLondonConfirmation = "mss"
    useMss: Optional[bool] = None
    useIfvg: Optional[bool] = None
    useCisd: Optional[bool] = None
    confirmationMode: Literal["any", "two", "all"] = "any"
    esSmtConfirm: bool = False
    pivotLength: int = Field(default=3, ge=1, le=20)
    ifvgLookback: int = Field(default=10, ge=1, le=60)
    tpMode: AsiaLondonTpMode = "1:2"
    breakevenAtR: Optional[float] = Field(default=None, gt=0.0, lt=10.0)
    stopBufferTicks: int = Field(default=1, ge=0, le=200)
    oneTradePerSession: bool = True
    direction: DirectionFilter = "both"
    triggerSeconds: Literal[60] = 60
    contract: ContractCode = "MNQ"
    allowProxy: bool = True
    postExitMinutes: int = Field(default=15, ge=0, le=60)
    sizingMode: SizingMode = "risk_percent"
    accountSizeUsd: int = Field(default=50_000, ge=100, le=100_000_000)
    maxContracts: Optional[int] = Field(default=10, ge=1, le=100_000)
    riskPercent: float = Field(default=1.0, gt=0.0, le=25.0)
    contracts: int = Field(default=2, ge=1, le=100_000)
    feeCentsPerContractPerSide: int = Field(default=62, ge=0, le=10_000)
    slippageTicksPerSide: int = Field(default=1, ge=0, le=40)
    allowedRegimes: Optional[str] = None

    @field_validator("allowedRegimes", mode="before")
    @classmethod
    def valid_asia_london_regimes(cls, value: Optional[Union[str, list[str]]]) -> Optional[str]:
        return normalize_allowed_regimes(value)

    @model_validator(mode="before")
    @classmethod
    def hydrate_confirmations(cls, data: object) -> object:
        if not isinstance(data, dict):
            return data
        out = dict(data)
        if out.get("useMss") is None and out.get("useIfvg") is None and out.get("useCisd") is None:
            single = out.get("entryConfirmation", "mss")
            out["useMss"] = single == "mss"
            out["useIfvg"] = single == "ifvg"
            out["useCisd"] = single == "cisd"
        else:
            out["useMss"] = bool(out.get("useMss"))
            out["useIfvg"] = bool(out.get("useIfvg"))
            out["useCisd"] = bool(out.get("useCisd"))
            out["entryConfirmation"] = "mss" if out["useMss"] else ("ifvg" if out["useIfvg"] else "cisd")
        return out

    @model_validator(mode="after")
    def valid_sessions(self) -> "AsiaLondonSettings":
        from zoneinfo import ZoneInfo, ZoneInfoNotFoundError
        try:
            ZoneInfo(self.sessionTimezone)
        except (ValueError, ZoneInfoNotFoundError) as error:
            raise ValueError("Enter a valid IANA time zone (e.g. America/New_York or Europe/London).") from error
        asia_s = minute_of_day(self.asiaStart)
        asia_e = minute_of_day(self.asiaEnd)
        lon_s = minute_of_day(self.londonStart)
        lon_e = minute_of_day(self.londonEnd)
        exit_m = minute_of_day(self.timedExit)
        if asia_s == asia_e:
            raise ValueError("Asia start and end times cannot be identical.")
        asia_s_adj = asia_s - 1440 if asia_s > asia_e else asia_s
        if not (asia_s_adj < asia_e <= lon_s < lon_e <= exit_m):
            raise ValueError(
                "Session windows must be ordered: Asia start < Asia end <= London start < London end <= Time exit."
            )
        max_target_r = 2.0 if self.tpMode == "1:2" else 3.0
        if self.breakevenAtR is not None and self.breakevenAtR >= max_target_r:
            raise ValueError(
                f"Break-even trigger ({self.breakevenAtR:g}R) must be below the final take-profit target ({max_target_r:g}R)."
            )
        enabled_count = int(bool(self.useMss)) + int(bool(self.useIfvg)) + int(bool(self.useCisd))
        if enabled_count < 1:
            raise ValueError("Select at least one entry confirmation (MSS, IFVG, or CISD).")
        if self.confirmationMode == "two" and enabled_count < 2:
            raise ValueError("Select at least two confirmations for the 'At least two' match rule.")
        return self


class MacroSettings(BacktestModel):
    macroStart: Literal["09:45", "09:50", "10:45", "10:50", "both", "09:30"] = "09:50"
    macroSchedule: Literal["original", "extended"] = "original"
    smtMode: Optional[Literal["off", "required"]] = None
    dayAnchor: Literal["cash", "futures", "20:00", "00:00"] = "cash"
    entryModel: Literal["next_open", "fvg_retest", "pullback_fvg_retest", "displacement_fvg_retest"] = "next_open"
    triggerSeconds: Literal[15, 30, 60] = 15
    targetR: Literal[2, 3] = 2
    breakevenAtR: Optional[float] = Field(default=None, gt=0, lt=3)
    londonStart: Optional[Clock] = None
    londonEnd: Optional[Clock] = None
    londonTimezone: str = Field(default="Europe/London", min_length=1, max_length=64)
    asiaStart: Optional[Clock] = None
    asiaEnd: Optional[Clock] = None
    timedExit: Literal["16:00"] = "16:00"
    contract: ContractCode = "MNQ"
    allowProxy: bool = True
    feeCentsPerContractPerSide: int = Field(default=62, ge=0, le=10_000)
    slippageTicksPerSide: int = Field(default=1, ge=0, le=40)
    contracts: Literal[1] = 1
    sizingMode: Literal["fixed_contracts", "risk_percent"] = "fixed_contracts"
    riskPercent: Literal[1] = 1
    accountSizeUsd: int = Field(default=50_000, ge=100, le=100_000_000)
    allowedRegimes: Optional[str] = None

    @field_validator("allowedRegimes", mode="before")
    @classmethod
    def valid_macro_regimes(cls, value: Optional[Union[str, list[str]]]) -> Optional[str]:
        return normalize_allowed_regimes(value)

    @model_validator(mode="after")
    def valid_reference_windows(self) -> "MacroSettings":
        if self.macroSchedule == "extended":
            if self.smtMode is None or self.macroStart in ("09:50", "10:50"):
                raise ValueError("Use the paired NQ/ES setup and select a 30-minute macro.")
        elif self.macroStart in ("09:45", "10:45"):
            raise ValueError("Use the extended schedule for a 30-minute macro.")
        if self.dayAnchor == "00:00" and self.smtMode is None:
            raise ValueError("The midnight range is available for the paired NQ/ES setup.")
        if self.smtMode is not None and (self.triggerSeconds != 60 or self.entryModel == "next_open"):
            raise ValueError("The NQ/ES setup uses 1-minute MSS and an FVG retest.")
        if self.smtMode is None and self.entryModel == "displacement_fvg_retest":
            raise ValueError("Select the paired NQ/ES setup for Displacement MSS.")
        if self.macroStart == "09:30" and self.smtMode is None:
            raise ValueError("The 09:30–14:00 setup requires an explicit SMT setting.")
        if self.breakevenAtR is not None and self.breakevenAtR >= self.targetR:
            raise ValueError("The break-even trigger must be below the profit target.")
        if self.entryModel != "next_open" and (
            self.dayAnchor not in ("20:00", "00:00") or self.sizingMode != "risk_percent"
            or self.londonStart is not None or self.londonEnd is not None
            or self.asiaStart is not None or self.asiaEnd is not None
        ):
            raise ValueError("Use the configured New York day range and 1% risk for the FVG retest setup.")
        if (self.londonStart is None) != (self.londonEnd is None):
            raise ValueError("Enter both London times or leave both blank.")
        if self.londonStart and self.londonEnd and self.londonStart >= self.londonEnd:
            raise ValueError("London end must follow its start.")
        if self.londonStart:
            from zoneinfo import ZoneInfo, ZoneInfoNotFoundError
            try:
                ZoneInfo(self.londonTimezone)
            except (ValueError, ZoneInfoNotFoundError) as error:
                raise ValueError("Enter a valid London time zone, such as Europe/London.") from error
        if (self.asiaStart is None) != (self.asiaEnd is None):
            raise ValueError("Enter both Asia times or leave both blank.")
        if self.asiaStart and self.asiaEnd:
            asia_offsets(self.asiaStart, self.asiaEnd)
        return self


def asia_offsets(start: str, end: str) -> tuple[int, int]:
    """Asia uses New York clocks, with evening hours on the preceding date."""
    offsets = tuple((minute_of_day(clock) - (1440 if clock >= "18:00" else 0)) * 60 for clock in (start, end))
    if not offsets[0] < offsets[1] <= (9 * 60 + 50) * 60:
        raise ValueError("Asia hours must be ordered and end by 09:50 New York time. Times at or after 18:00 are on the previous evening.")
    return offsets


class HtfSettings(BacktestModel):
    """Independent strategy profile. Never inherit opening-session constraints."""
    keyMinutes: Literal[60, 120, 240, 1440]
    structureMinutes: Literal[3, 5, 15, 30, 60] = 15
    entryMinutes: Union[Literal[1, 3, 5, 15], float] = 1
    useFvg: bool = True
    useOb: bool = True
    useSwing: bool = True
    # Missing fields must reproduce runs saved before these controls existed.
    # The strategy registry sets the starting profile for new experiments.
    sweepMode: Literal["off", "swings", "all"] = "off"
    obMode: Literal["basic", "break", "fvg", "both"] = "basic"
    invalidation: Literal["key", "structure"] = "key"
    strength: int = Field(default=2, ge=1, le=10)
    levelAge: int = Field(default=40, ge=3, le=120)
    useMss: bool = True
    useCisd: bool = True
    useIfvg: bool = True
    confirmationMode: Literal["any", "two", "all"] = "any"
    requireDisplacement: bool = False
    displacementBodyPct: int = Field(default=60, ge=1, le=100)
    displacementMultiple: float = Field(default=1.25, ge=0, le=10)
    confirmationBars: int = Field(default=8, ge=1, le=96)
    entryModel: Literal["quadrant", "fvg", "cisd"] = "quadrant"
    fillMode: Literal["next", "limit", "reaction"] = "next"
    quadrant: float = Field(default=50, ge=0, le=100)
    entryBars: int = Field(default=45, ge=1, le=240)
    direction: DirectionFilter = "both"
    stopMode: Literal["level", "structure", "ratio"] = "level"
    stopBufferTicks: int = Field(default=1, ge=0, le=200)
    targetMode: Literal["swing", "fvg", "nearest", "fixed_rr"] = "nearest"
    rewardRisk: float = Field(default=3, ge=0.25, le=20)
    minRewardRisk: float = Field(default=0, ge=0, le=20)
    excludeOpenMinutes: int = Field(default=120, ge=0, le=600)
    excludeCloseMinutes: int = Field(default=120, ge=0, le=600)
    maxSessions: int = Field(default=2, ge=1, le=3)
    weekendMode: Literal["hold", "flat"] = "hold"
    weekendBufferMinutes: int = Field(default=5, ge=1, le=120)
    contract: ContractCode = "MNQ"
    allowProxy: bool = False
    postExitMinutes: int = Field(default=10, ge=0, le=60)
    sizingMode: SizingMode = "risk_percent"
    accountSizeUsd: int = Field(default=50_000, ge=100, le=100_000_000)
    maxContracts: Optional[int] = Field(default=10, ge=1, le=1000)
    riskPercent: float = Field(default=1, gt=0, le=25)
    contracts: int = Field(default=1, ge=1, le=1000)
    feeCentsPerContractPerSide: int = Field(default=62, ge=0, le=10_000)
    slippageTicksPerSide: int = Field(default=1, ge=0, le=40)
    allowedRegimes: Optional[str] = None

    @field_validator("allowedRegimes", mode="before")
    @classmethod
    def valid_htf_regimes(cls, value: Optional[Union[str, list[str]]]) -> Optional[str]:
        return normalize_allowed_regimes(value)

    @field_validator("entryMinutes")
    @classmethod
    def valid_entry_interval(cls, value: Union[int, float]) -> Union[int, float]:
        if isinstance(value, bool):
            raise ValueError("Entry timeframe must be a valid interval.")
        allowed = {0.25: 0.25, 1.0: 1, 3.0: 3, 5.0: 5, 15.0: 15}
        key = float(value)
        if key not in allowed:
            raise ValueError("Choose 15s (0.25m), 1m, 3m, 5m, or 15m for the entry timeframe.")
        return allowed[key]

    @property
    def entry_seconds(self) -> int:
        return int(round(float(self.entryMinutes) * 60))

    @model_validator(mode="after")
    def coherent(self) -> "HtfSettings":
        entry_sec = self.entry_seconds
        structure_sec = self.structureMinutes * 60
        key_sec = self.keyMinutes * 60
        if not (entry_sec <= structure_sec < key_sec) or structure_sec % entry_sec:
            raise ValueError("Use descending timeframes (entry may match structure) with an integral number of entry bars per structure bar.")
        if not any((self.useFvg, self.useOb, self.useSwing)):
            raise ValueError("Choose at least one key level.")
        if not any((self.useMss, self.useCisd, self.useIfvg)):
            raise ValueError("Choose at least one structure confirmation.")
        if self.confirmationMode == "two" and sum((self.useMss, self.useCisd, self.useIfvg)) < 2:
            raise ValueError("Select at least two signals for the two-confirmation rule.")
        if self.entryModel == "cisd" and self.fillMode != "next":
            raise ValueError("CISD requires a confirmed close and a next-open entry.")
        if self.stopMode == "ratio" and self.targetMode == "fixed_rr":
            raise ValueError("A ratio-derived stop needs a swing or opposing gap target.")
        if self.levelAge < self.strength and self.useSwing:
            raise ValueError("Level life must allow time for swing confirmation.")
        return self


class QuadrantSettings(HtfSettings):
    keyMinutes: Literal[240, 1440]
    structureMinutes: Literal[1] = 1
    entryMinutes: Literal[0.25, 0.5, 1] = 1
    minWickPct: int = Field(ge=1, le=100)
    minWickPoints: float = Field(default=10, ge=0.25, le=10000)
    quadrantTarget: Literal["2r", "3r", "opposite"] = "2r"
    requireDisplacement: Literal[True] = True

    @field_validator("entryMinutes", mode="before")
    @classmethod
    def valid_entry_interval(cls, value: Union[int, float]) -> Union[int, float]:
        if isinstance(value, bool) or value not in (0.25, 0.5, 1):
            raise ValueError("Choose a 15-second, 30-second or 1-minute Quadrant confirmation.")
        return value

    @model_validator(mode="after")
    def valid_quadrant(self) -> "QuadrantSettings":
        if self.confirmationMode == "all" and not (self.useMss and self.useCisd and self.useIfvg):
            raise ValueError("Select MSS, CISD and IFVG for all three confirmations.")
        return self


class HistoricalRunRequest(BacktestModel):
    engine: BacktestEngineId = "primus-python"
    strategy: str = Field(default="nq-opening-structure-shift-v1", min_length=1, max_length=80)
    datasetId: str = Field(pattern=r"^[a-f0-9]{64}$")
    months: list[Month] = Field(min_length=1, max_length=MAX_MONTHS)
    settings: Union[QuadrantSettings, HtfSettings, HtfPivotSettings, AsiaLondonSettings, MacroSettings, OpeningSettings] = Field(default_factory=OpeningSettings)

    @property
    def reversal_window(self) -> ReversalWindow:
        return LATE_MORNING_REVERSAL if self.strategy == LATE_MORNING_REVERSAL.strategy_id else OPENING_REVERSAL

    @property
    def permits_minute_bars(self) -> bool:
        interval = self.settings.entry_seconds if isinstance(self.settings, HtfSettings) else self.settings.triggerSeconds
        return self.engine == "primus-python" and interval >= 60

    @model_validator(mode="after")
    def validate_strategy_window(self) -> "HistoricalRunRequest":
        if (self.strategy == HTF_PIVOT_ID) != isinstance(self.settings, HtfPivotSettings):
            raise ValueError("Use the HTF Structure / Weekly Pivots / M15 settings with the matching strategy.")
        if isinstance(self.settings, HtfPivotSettings):
            return self
        if (self.strategy == ASIA_LONDON_ID) != isinstance(self.settings, AsiaLondonSettings):
            raise ValueError("Use the Asia Sweep / London Killzone settings with the matching strategy.")
        if isinstance(self.settings, AsiaLondonSettings):
            return self
        if (self.strategy in (MACRO_ID, SMT_ID)) != isinstance(self.settings, MacroSettings):
            raise ValueError("Use the New York reversal settings with the matching strategy.")
        if isinstance(self.settings, MacroSettings):
            if (self.strategy == SMT_ID) != (self.settings.smtMode is not None):
                raise ValueError("Select the NQ/ES setup for the SMT profile.")
            return self
        if (self.strategy == QUADRANT_ID) != isinstance(self.settings, QuadrantSettings):
            raise ValueError("Use the settings profile matching the Quadrant strategy.")
        if (self.strategy in (HTF_ID, QUADRANT_ID)) != isinstance(self.settings, HtfSettings):
            raise ValueError("Use the settings profile matching the selected strategy.")
        if isinstance(self.settings, HtfSettings):
            return self
        window = self.reversal_window
        if self.settings.entryStart < window.bias_end or self.settings.stopReference < window.start:
            raise ValueError(f"Set entry at or after {window.bias_end} and the stop reference at or after {window.start} New York time.")
        return self

    @field_validator("months")
    @classmethod
    def unique_months(cls, months: list[str]) -> list[str]:
        if len(months) != len(set(months)):
            raise ValueError("Select each month once.")
        return sorted(months)


class HoldoutRequest(BacktestModel):
    months: list[Month] = Field(min_length=1, max_length=MAX_MONTHS)

    @field_validator("months")
    @classmethod
    def unique_months(cls, months: list[str]) -> list[str]:
        return HistoricalRunRequest.unique_months(months)


class HoldoutBaseline(BacktestModel):
    runId: str
    months: list[Month] = Field(min_length=1, max_length=MAX_MONTHS)
    netPnlCents: int
    tradeCount: int
    maxDrawdownCents: int
    coveredSessions: Optional[int]
    unavailableSessions: Optional[int]


class MarketRoles(BacktestModel):
    signal: list[ContractCode]
    confirmation: list[ContractCode]
    prices: ContractCode
    execution: ContractCode


def market_roles(request: HistoricalRunRequest, root: ContractCode) -> MarketRoles:
    paired = request.strategy == SMT_ID
    confirm: list[ContractCode] = ["ES"] if paired and isinstance(request.settings, MacroSettings) and request.settings.smtMode == "required" else []
    if request.settings.allowedRegimes and root != "NQ" and "NQ" not in confirm:
        confirm.append("NQ")
    return MarketRoles(signal=["NQ", "ES"] if paired else [root], confirmation=confirm,
                       prices=root, execution=request.settings.contract)


class ArchivePart(BacktestModel):
    file: str
    barSeconds: Literal[1, 60]
    bytes: int
    version: str


class ExperimentCriteria(BacktestModel):
    hypothesis: Annotated[str, StringConstraints(strip_whitespace=True, min_length=8, max_length=600)]
    metric: Literal["net_per_session", "net_per_trade", "profit_factor"] = "net_per_session"
    minimumValue: float = Field(default=0, ge=-100_000_000, le=100_000_000)
    minimumTrades: int = Field(default=30, ge=1, le=MAX_TRADES)
    minimumCoveragePct: int = Field(default=90, ge=1, le=100)


class FrozenExperiment(ExperimentCriteria):
    id: str
    lockedAt: str
    markets: MarketRoles


class HistoricalRunSnapshot(BacktestModel):
    batchId: str
    month: Month
    request: HistoricalRunRequest
    archiveSizeBytes: int
    archiveModifiedAt: str
    dataContract: Optional[ContractCode] = None
    holdoutBaseline: Optional[HoldoutBaseline] = None
    experiment: Optional[FrozenExperiment] = None
    archiveParts: list[ArchivePart] = Field(default_factory=list)
    regimeVersion: Optional[str] = None
    engineVersion: Optional[str] = None

    @model_validator(mode="after")
    def validate_holdout_period(self) -> "HistoricalRunSnapshot":
        if self.experiment and not self.holdoutBaseline:
            raise ValueError("A locked experiment needs its tuning baseline.")
        if self.holdoutBaseline and min(self.request.months) <= max(self.holdoutBaseline.months):
            raise ValueError("Test months must be later than every tuning month.")
        return self


class LegacyQqqRequest(BacktestModel):
    engine: BacktestEngineId = "primus-python"
    strategy: Literal["qqq-opening-structure-shift-v1"]
    datasetId: str
    months: list[Month]
    settings: dict[ParameterName, Optional[Parameter]]


class LegacyQqqSnapshot(BacktestModel):
    batchId: str
    month: Month
    request: LegacyQqqRequest
    archiveSizeBytes: int
    archiveModifiedAt: str


class StrategySnapshot(BacktestModel):
    name: str = Field(min_length=1, max_length=100)
    version: str = Field(min_length=1, max_length=80)
    parameters: dict[ParameterName, Parameter] = Field(default_factory=dict, max_length=100)
    rules: str = Field(min_length=1, max_length=8000)


class BacktestConfig(BacktestModel):
    strategy: StrategySnapshot
    dataset: str = Field(min_length=1, max_length=200)
    periodStart: str = Field(min_length=10, max_length=10)
    periodEnd: str = Field(min_length=10, max_length=10)
    executionNotes: str = Field(min_length=1, max_length=4000)
    currency: Literal["USD"] = "USD"
    pnlBasis: Literal["net", "gross", "unknown"] = "unknown"
    historical: Optional[HistoricalRunSnapshot] = None
    legacyQqq: Optional[LegacyQqqSnapshot] = None
    forwardPaper: bool = False

    @model_validator(mode="before")
    @classmethod
    def read_legacy_qqq(cls, data: object) -> object:
        if not isinstance(data, dict):
            return data
        snapshot = data.get("historical")
        request = snapshot.get("request") if isinstance(snapshot, dict) else None
        if isinstance(request, dict) and request.get("strategy") == "qqq-opening-structure-shift-v1":
            return {**data, "historical": None, "legacyQqq": snapshot}
        return data

    @model_validator(mode="after")
    def validate_period(self) -> "BacktestConfig":
        if date.fromisoformat(self.periodStart) > date.fromisoformat(self.periodEnd):
            raise ValueError("End date must be on or after the start date.")
        if self.forwardPaper and (self.historical or self.legacyQqq):
            raise ValueError("Forward paper results must come from a paper trade log.")
        return self


class ReplayBar(BacktestModel):
    time: int = Field(ge=0, le=4_102_444_800)
    open: float
    high: float
    low: float
    close: float

    @model_validator(mode="after")
    def valid_bounds(self) -> "ReplayBar":
        if not self.low <= min(self.open, self.close) <= max(self.open, self.close) <= self.high:
            raise ValueError("OHLC prices are inconsistent.")
        return self


class ReplayConfirmation(BacktestModel):
    kind: ConfirmationKind
    confirmedAt: int
    level: float


class ReplayVwapPoint(BacktestModel):
    confirmedAt: int
    value: float


class ReplayPriorSession(BacktestModel):
    date: str
    closeTime: int
    closePrice: float
    levels: dict[PivotLevel, float]


class ReplayIndicators(BacktestModel):
    showVwap: bool = False
    showPivots: bool = False
    signalClose: float
    vwapAtSignal: Optional[float] = None
    vwapMaxDistancePoints: Optional[float] = None
    pivotLevel: Optional[PivotLevel] = None
    pivotMaxDistancePoints: Optional[float] = None
    priorSession: Optional[ReplayPriorSession] = None
    priorSessionIssue: Optional[str] = None
    vwap: list[ReplayVwapPoint] = Field(default_factory=list, max_length=4681)


class TargetResult(BacktestModel):
    target: float
    exitAt: int
    exitKind: ExitKind
    netPnlCents: int


class HtfTrace(BacktestModel):
    levelKind: Literal["FVG", "OB", "Swing"]
    levelLow: float
    levelHigh: float
    knownAt: int
    levelOriginAt: Optional[int] = None
    tapAt: int
    structureAt: int
    confirmation: str = Field(max_length=30)
    legStart: int
    legLow: float
    legHigh: float
    triggerPrice: float
    entryModel: str = Field(max_length=40)
    fillMode: Literal["next", "limit", "reaction"] = "next"
    keyMinutes: Optional[int] = None
    structureMinutes: Optional[int] = None
    entrySeconds: Optional[int] = None
    readyAt: Optional[int] = None
    sweepAt: Optional[int] = None
    sweepPrice: Optional[float] = None
    bodyPct: Optional[float] = Field(default=None, ge=0, le=100)
    gapAt: Optional[int] = None
    gapLow: Optional[float] = None
    gapHigh: Optional[float] = None
    weekendExit: bool = False
    heldWeekend: Optional[bool] = None
    favorableR: Optional[float] = Field(default=None, ge=0)
    adverseR: Optional[float] = Field(default=None, ge=0)
    targetKind: Literal["swing", "fvg", "fixed_rr"]
    comparisons: dict[Literal["swing", "fvg", "fixed_rr"], TargetResult]


class MacroSwingTrace(BacktestModel):
    swingAt: int
    confirmedAt: int
    price: float


class MacroSweepMarket(BacktestModel):
    levelAt: int
    level: float
    wick: float
    swept: bool


class MacroSweepTrace(BacktestModel):
    rangeStart: int
    rangeEnd: int
    sweepAt: int
    side: Literal["high", "low"]
    nq: MacroSweepMarket
    es: MacroSweepMarket


class QuadrantTrace(BacktestModel):
    wickAt: int
    wickKnownAt: int
    keyMinutes: Literal[240, 1440]
    base: float
    tip: float
    lower: list[float] = Field(min_length=2, max_length=2)
    upper: list[float] = Field(min_length=2, max_length=2)
    touchedZone: Literal["lower", "upper"]
    tapAt: int
    swingAt: int
    swingPrice: float
    confirmation: str


class AsiaLondonTrace(BacktestModel):
    asiaStart: int
    asiaEnd: int
    asiaHigh: float
    asiaLow: float
    londonStart: int
    londonEnd: int
    sweptSide: Literal["high", "low"]
    sweepAt: int
    sweepExtreme: float
    confirmationKind: str = Field(max_length=40)
    confirmationLevel: float
    esSmtConfirmed: Optional[bool] = None
    esMssLevel: Optional[float] = None
    tpMode: AsiaLondonTpMode
    tp1Price: float
    tp2Price: Optional[float] = None
    tp1ExitAt: Optional[int] = None
    tp1Qty: Optional[int] = None
    tp2Qty: Optional[int] = None


class HtfPivotTrace(BacktestModel):
    htfMinutes: Literal[240, 1440]
    htfBias: Literal["bullish", "bearish"]
    fibUsed: bool = True
    legLow: float
    legHigh: float
    fibZoneLow: float
    fibZoneHigh: float
    fibMinPct: float
    fibMaxPct: float
    pivotName: str = Field(max_length=12)
    pivotPrice: float
    reactionKind: Literal["Rejection", "Acceptance"]
    reactionAt: int
    m15SwingPrice: float
    mssLevel: float
    stopSource: str = Field(max_length=40)
    targetName: str = Field(max_length=40)
    weeklyPivots: dict[str, float] = Field(default_factory=dict)


class ReplayMetadata(BacktestModel):
    htf: Optional[HtfTrace] = None
    macroSwing: Optional[MacroSwingTrace] = None
    macroSweep: Optional[MacroSweepTrace] = None
    quadrant: Optional[QuadrantTrace] = None
    asiaLondon: Optional[AsiaLondonTrace] = None
    htfPivot: Optional[HtfPivotTrace] = None
    side: Literal["long", "short"]
    barIntervalSeconds: Literal[5, 15, 30, 60, 900] = 60
    signalTime: Optional[int] = None
    signalConfirmedAt: Optional[int] = None
    signalKind: Optional[Literal["CISD", "IFVG", "CISD + IFVG"]] = None
    modeledEntryAt: Optional[int] = None
    modeledExitAt: Optional[int] = None
    eligibleEntryAt: Optional[int] = None
    entryOrder: Optional[Literal["next_open", "resting_limit"]] = None
    competingLevels: Optional[bool] = None
    nativeEntryAt: Optional[float] = None
    nativeExitAt: Optional[float] = None
    entryTime: int
    exitTime: int
    entryPrice: float
    stopPrice: float
    targetPrice: Optional[float] = None
    exitPrice: float
    exitKind: ExitKind
    shares: Optional[int] = Field(default=None, ge=1, le=10_000_000)
    pointMultiplier: Optional[int] = Field(default=None, ge=1, le=1000)
    entryConfirmations: list[ReplayConfirmation] = Field(default_factory=list, max_length=2)
    indicators: Optional[ReplayIndicators] = None


class TradeReplay(ReplayMetadata):
    bars: list[ReplayBar] = Field(min_length=1, max_length=4681)
    macroEsBars: list[ReplayBar] = Field(default_factory=list, max_length=1200)
    keyBars: list[ReplayBar] = Field(default_factory=list, max_length=240)
    structureBars: list[ReplayBar] = Field(default_factory=list, max_length=500)

    @model_validator(mode="after")
    def valid_replay(self) -> "TradeReplay":
        if self.htf:
            h = self.htf
            limit = h.fillMode == "limit"
            ready = h.readyAt or h.structureAt
            coarsened = (h.entrySeconds or 60) < self.barIntervalSeconds
            if (self.signalTime is None or self.signalConfirmedAt is None or self.modeledEntryAt is None
                    or self.modeledExitAt is None or not (
                        h.knownAt <= h.tapAt < h.structureAt <= ready
                        <= self.signalConfirmedAt <= self.modeledEntryAt <= self.modeledExitAt
                    ) or (not coarsened and not (ready <= self.signalTime <= self.signalConfirmedAt))
                    or (coarsened and not (self.signalTime <= self.signalConfirmedAt))
                    or (not limit and self.signalTime == self.signalConfirmedAt)
                    or (limit and (self.signalConfirmedAt != self.modeledEntryAt or self.signalTime != self.entryTime
                                   or self.entryPrice != h.triggerPrice or h.readyAt is None))
                    or (h.sweepAt is None) != (h.sweepPrice is None)
                    or (h.sweepAt is not None and not h.tapAt <= h.sweepAt < h.structureAt)
                    or (h.gapLow is None) != (h.gapHigh is None)
                    or (h.gapLow is None) != (h.gapAt is None)
                    or (h.gapLow is not None and (h.gapHigh <= h.gapLow
                        or not h.structureAt < h.gapAt <= (h.readyAt or 0)))
                    or h.legStart >= h.structureAt or h.legLow >= h.legHigh or h.levelLow > h.levelHigh):
                raise ValueError("Invalid HTF level, structure, entry or exit sequence.")
            selected = h.comparisons.get(h.targetKind)
            if (not selected or selected.target != self.targetPrice or selected.exitAt != self.modeledExitAt
                    or selected.exitKind != self.exitKind
                    or any(result.exitAt < self.modeledEntryAt for result in h.comparisons.values())):
                raise ValueError("HTF comparison must include the actual target and respect the entry time.")
        times = [bar.time for bar in self.bars]
        if times != sorted(set(times)) or self.entryTime not in times or self.exitTime not in times:
            raise ValueError("Replay bars must be unique and chronological and contain the entry and exit.")
        if self.entryTime > self.exitTime:
            raise ValueError("The replay exit cannot precede entry.")
        if self.signalTime is not None and (self.signalTime not in times or (
                self.signalTime >= self.entryTime and not (
                    self.htf and (self.htf.fillMode == "limit" or (self.htf.entrySeconds or 60) < self.barIntervalSeconds)
                ))):
            raise ValueError("The replay signal must identify a bar before entry.")
        if any(event.confirmedAt > (self.signalConfirmedAt or self.entryTime) for event in self.entryConfirmations):
            raise ValueError("Entry confirmations must be known by the signal close.")
        if self.targetPrice is not None:
            direction = 1 if self.side == "long" else -1
            if (self.targetPrice - self.entryPrice) * direction <= 0:
                raise ValueError("The target price must be on the profitable side of entry.")
        elif self.exitKind == "target":
            raise ValueError("A target exit requires a target price.")
        return self


class ReferenceContext(BacktestModel):
    rangePoints: float = Field(ge=0)
    netMovePoints: float
    moveToRange: float = Field(ge=0, le=1)


class BacktestSession(BacktestModel):
    date: str = Field(min_length=10, max_length=10)
    outcome: Literal["traded", "skipped", "unavailable"]
    reason: str = Field(min_length=1, max_length=500)
    sourceBarSeconds: Optional[Literal[1, 60]] = None
    referenceContext: Optional[ReferenceContext] = None
    htfStats: Optional[dict[str, Annotated[int, Field(ge=0)]]] = None


class ClosedTrade(BacktestModel):
    sessionDate: Optional[str] = None

    @property
    def accounting_day(self) -> str:
        return self.sessionDate or self.closedAt[:10]

    @model_validator(mode="after")
    def validate_session(self) -> "ClosedTrade":
        if self.replay and self.replay.htf:
            trace = self.replay.htf
            if trace.comparisons[trace.targetKind].netPnlCents != self.netPnlCents:
                raise ValueError("HTF target comparison does not match the trade's net result.")
        if self.sessionDate is not None:
            closed = datetime.fromisoformat(self.closedAt.replace("Z", "+00:00")).astimezone(NY)
            expected = closed.date() + timedelta(days=int(closed.hour >= 18))
            if self.sessionDate != expected.isoformat():
                raise ValueError("The reported ETH session must match the close timestamp.")
        return self

    closedAt: str = Field(min_length=19, max_length=40)
    netPnlCents: int = Field(ge=-MAX_TRADE_CENTS, le=MAX_TRADE_CENTS)
    grossPnlCents: Optional[int] = Field(default=None, ge=-MAX_TRADE_CENTS, le=MAX_TRADE_CENTS)
    symbol: str = Field(default="", max_length=40)
    reason: str = Field(default="", max_length=500)
    replay: Optional[TradeReplay] = None

    @field_validator("closedAt")
    @classmethod
    def normalize_close(cls, value: str) -> str:
        timestamp = datetime.fromisoformat(value[:-1] + "+00:00" if value.endswith("Z") else value)
        if timestamp.tzinfo is None:
            raise ValueError("Trade close time must include a time zone, such as Z or +00:00.")
        return timestamp.astimezone(timezone.utc).isoformat(timespec="microseconds").replace("+00:00", "Z")


class BacktestCreate(BacktestConfig):
    trades: list[ClosedTrade] = Field(max_length=MAX_TRADES)
    sessions: list[BacktestSession] = Field(default_factory=list, max_length=MAX_SESSIONS)

    @model_validator(mode="after")
    def validate_trade_period(self) -> "BacktestCreate":
        if any(not self.periodStart <= trade.accounting_day <= self.periodEnd for trade in self.trades):
            raise ValueError("Every trade close must fall inside the run's date range.")
        if self.sessions:
            trade_days = {trade.accounting_day for trade in self.trades}
            dates = {session.date for session in self.sessions}
            if len(dates) != len(self.sessions) or any(
                not self.periodStart <= date.fromisoformat(day).isoformat() <= self.periodEnd for day in dates
            ):
                raise ValueError("Coverage dates must be unique and inside the run's date range.")
            if trade_days != {session.date for session in self.sessions if session.outcome == "traded"}:
                raise ValueError("Coverage must mark the accounting dates with closed trades as traded.")
        return self


class BacktestImport(BacktestConfig):
    tradeCsv: str = Field(min_length=1, max_length=MAX_CSV_CHARS)


class RunSummary(BacktestModel):
    id: str
    createdAt: str
    strategyName: str
    strategyVersion: str
    periodStart: str
    periodEnd: str
    tradeCount: int
    netPnlCents: int
    maxDrawdownCents: int
    batchId: Optional[str] = None
    grossPnlCents: Optional[int] = None
    wins: Optional[int] = None
    coveredSessions: Optional[int] = None
    unavailableSessions: Optional[int] = None
    settingsLabel: Optional[str] = None
    selectedMonths: Optional[int] = None
    dataInstrument: Optional[str] = None
    executionInstrument: Optional[str] = None
    evidence: Optional[Literal["exploration", "legacy_holdout", "locked_holdout", "forward_paper", "imported"]] = None
    saved: bool = True


def snapshot_labels(raw: dict) -> dict[str, object]:
    snapshot = raw.get("historical") or raw.get("legacyQqq") or {}
    request = snapshot.get("request") or {}
    settings = request.get("settings") or {}
    months = request.get("months") or []
    execution = settings.get("contract")
    data = snapshot.get("dataContract")
    if request.get("strategy") == "qqq-opening-structure-shift-v1":
        data = execution = "QQQ"
    if execution in CONTRACT_MULTIPLIERS and not data:
        # Older futures runs preserve source expiries in trade symbols like MNQ (NQH6).
        for trade in raw.get("trades") or []:
            symbol = trade.get("symbol", "")
            match = re.search(r"\((MNQ|NQ|ES)[.HMUZ]", symbol)
            if match:
                data = match.group(1)
                break
    return {"selectedMonths": len(months) or None,
            "dataInstrument": data, "executionInstrument": execution}


def summarize_run_settings(
    parameters: dict[str, object],
    engine: Optional[str] = None,
) -> Optional[str]:
    if not parameters and engine not in ("lean", "lumibot"):
        return None
    parts: list[str] = []
    if engine == "lean":
        parts.append("LEAN")
    elif engine == "lumibot":
        parts.append("LumiBot")
    contract = parameters.get("contract")
    if isinstance(contract, str) and contract in CONTRACT_MULTIPLIERS:
        if contract == "XAUUSD":
            parts.append("XAUUSD ($1/oz)")
        elif contract in ("EURUSD", "GBPUSD"):
            parts.append(f"{contract} ($0.10/pip)")
        else:
            parts.append(f"{contract} (${CONTRACT_MULTIPLIERS[contract]}/pt)")
    if "htfMinutes" in parameters and "pivotReaction" in parameters:
        htf_lbl = "1D" if parameters.get("htfMinutes") == 1440 else "4H"
        react_lbl = {
            "both": "Rejection/Acceptance",
            "rejection": "Rejection only",
            "acceptance": "Acceptance only",
        }.get(str(parameters.get("pivotReaction")), "Pivot")
        tgt_lbl = {
            "nearest": "Nearest liquidity/pivot",
            "next_pivot": "Next Weekly Pivot",
            "prior_day": "PDH/PDL",
            "prior_week": "PWH/PWL",
            "htf_swing": f"{htf_lbl} Swing",
        }.get(str(parameters.get("targetMode")), "Liquidity")
        entry_lbl = (
            f"Retrace {parameters.get('retracePct', 38):g}%"
            if parameters.get("entryMode") == "retrace_limit"
            else "Next open"
        )
        parts.extend([
            f"{htf_lbl} → M15 MSS",
            entry_lbl,
            f"Fib {parameters.get('fibMinPct', 62):g}–{parameters.get('fibMaxPct', 79):g}%" if parameters.get("requireFib") else "Fib off",
            react_lbl,
            f"Snap {parameters.get('pivotSnapPct', 25)}%",
            tgt_lbl,
            "Intraday 16:00" if parameters.get("holdMode") == "intraday_cash" else "Overnight (flat wknd)",
        ])
    elif "tpMode" in parameters and "asiaStart" in parameters:
        enabled = [
            lbl for flag, lbl in (("useMss", "MSS"), ("useIfvg", "IFVG"), ("useCisd", "CISD"))
            if parameters.get(flag)
        ]
        if enabled:
            conf_name = " + ".join(enabled)
            if len(enabled) > 1 and parameters.get("confirmationMode"):
                conf_name = f"{conf_name} ({parameters['confirmationMode']})"
            elif enabled == ["MSS"] and parameters.get("pivotLength"):
                conf_name = f"MSS (L={parameters['pivotLength']})"
            elif enabled == ["IFVG"] and parameters.get("ifvgLookback"):
                conf_name = f"IFVG ({parameters['ifvgLookback']}b)"
        else:
            conf_name = str(parameters.get("entryConfirmation", "mss")).upper()
        tp_mode = parameters.get("tpMode")
        tp_label = "50/50 (1:2 + 1:3)" if tp_mode == "both_50_50" else f"{tp_mode} RR"
        parts.extend([
            f"Asia {parameters.get('asiaStart')}–{parameters.get('asiaEnd')}",
            f"London {parameters.get('londonStart')}–{parameters.get('londonEnd')}",
            f"1m {conf_name}",
            tp_label,
        ])
        if parameters.get("esSmtConfirm"):
            parts.append("ES SMT")
        if parameters.get("oneTradePerSession") is False:
            parts.append("Multi-trade")
    elif "keyMinutes" in parameters:
        def _fmt_tf(val: object) -> str:
            if isinstance(val, (int, float)) and not isinstance(val, bool):
                if val < 1:
                    return f"{int(round(val * 60))}s"
                if val == 1440:
                    return "1D"
                if val >= 60 and val % 60 == 0:
                    return f"{int(val // 60)}H"
                return f"{int(val) if float(val).is_integer() else val:g}m"
            return f"{val}m"
        is_quadrant = "quadrantTarget" in parameters
        if is_quadrant:
            target = parameters["quadrantTarget"]
            parts.extend([f"{_fmt_tf(parameters.get('keyMinutes'))} wick",
                          f"{_fmt_tf(parameters.get('entryMinutes'))} confirmation", "swing stop",
                          "opposite quadrant target" if target == "opposite" else f"{str(target).upper()} target"])
        else:
            parts.extend([f"{_fmt_tf(parameters.get('keyMinutes'))} / {_fmt_tf(parameters.get('structureMinutes'))} / {_fmt_tf(parameters.get('entryMinutes'))}",
                          f"{parameters.get('entryModel')} entry", f"{parameters.get('stopMode')} stop",
                          f"{parameters.get('targetMode')} target", f"{parameters.get('rewardRisk')}R benchmark"])
        if "confirmationMode" in parameters:
            names = [name for name in ("MSS", "CISD", "IFVG") if parameters.get("use" + name.title())]
            parts.append(f"{parameters['confirmationMode']} of {'/'.join(names)}")
            if not is_quadrant:
                parts.extend([f"{parameters.get('fillMode', 'next')} fill", f"weekends {parameters.get('weekendMode', 'hold')}"])
            if parameters.get("requireDisplacement"):
                parts.append("displacement")
    trigger = parameters.get("triggerSeconds")
    if isinstance(trigger, int) and not isinstance(trigger, bool) and trigger != 5 and "pivotReaction" not in parameters and "tpMode" not in parameters:
        parts.append(f"{trigger}s trigger")
    confirmation = parameters.get("entryConfirmation")
    if isinstance(confirmation, str) and confirmation != "mss_only" and confirmation in CONFIRMATION_LABELS:
        parts.append(CONFIRMATION_LABELS[confirmation])
    direction = parameters.get("direction")
    if direction == "long_only":
        parts.append("Long only")
    elif direction == "short_only":
        parts.append("Short only")

    stop_mode = parameters.get("stopMode")
    stop_ref = parameters.get("stopReference")
    if stop_mode == "morning_extreme":
        parts.append("Morning extreme")
    elif stop_mode == "structure_swing":
        parts.append("Swing stop")
    elif isinstance(stop_ref, str) and stop_ref:
        parts.append(f"{stop_ref} stop")

    stop_buf = parameters.get("stopBufferTicks")
    if isinstance(stop_buf, int) and not isinstance(stop_buf, bool) and stop_buf > 0:
        parts.append(f"+{stop_buf}t buf")

    target_mode = parameters.get("targetMode")
    min_rr = parameters.get("minRewardRisk")
    rng_pct = parameters.get("targetRangePercent")
    if target_mode == "or_midpoint":
        pct_val = rng_pct if isinstance(rng_pct, (int, float)) and not isinstance(rng_pct, bool) else 50
        parts.append(f"{pct_val:g}% OR target")
    elif target_mode == "fixed_rr" and "keyMinutes" not in parameters and isinstance(min_rr, (int, float)) and not isinstance(min_rr, bool):
        parts.append(f"{min_rr:g}R target")
    elif target_mode == "opening_open":
        window = str(parameters.get("openingWindow", OPENING_REVERSAL.label))
        parts.append(f"{window.split('–')[0]} open target")
    elif target_mode == "nearest_swing" or ("triggerSeconds" in parameters and target_mode is None):
        parts.append("Nearest swing")
    if target_mode != "fixed_rr" and isinstance(min_rr, (int, float)) and not isinstance(min_rr, bool) and min_rr > 0:
        parts.append(f"≥{min_rr:g}R")
    be_r = parameters.get("breakevenAtR")
    if isinstance(be_r, (int, float)) and not isinstance(be_r, bool) and be_r > 0:
        parts.append(f"BE@{be_r:g}R")

    min_tgt = parameters.get("minTargetPoints")
    if isinstance(min_tgt, (int, float)) and not isinstance(min_tgt, bool) and min_tgt > 0:
        parts.append(f"tgt≥{min_tgt:g}pt")
    min_stop = parameters.get("minStopPoints")
    if isinstance(min_stop, (int, float)) and not isinstance(min_stop, bool) and min_stop > 0:
        ms_mode = parameters.get("minStopMode")
        parts.append(f"stop≥{min_stop:g}pt widen" if ms_mode == "widen" else f"stop≥{min_stop:g}pt")
    cap_or = parameters.get("maxStopRangeMultiple")
    if isinstance(cap_or, (int, float)) and not isinstance(cap_or, bool) and cap_or > 0:
        pct = round(cap_or * 1000) / 10
        parts.append(f"stop≤{pct:g}% OR")
    cap = parameters.get("maxStopPoints")
    if isinstance(cap, (int, float)) and not isinstance(cap, bool) and cap > 0:
        parts.append(f"cap {cap:g}pt")
    mv_rng = parameters.get("maxMoveToRange")
    if isinstance(mv_rng, (int, float)) and not isinstance(mv_rng, bool):
        pct = round(mv_rng * 1000) / 10
        parts.append(f"trend≤{pct:g}%")

    timed = parameters.get("timedExit")
    if isinstance(timed, str) and timed and timed != "09:45":
        parts.append(f"exit {timed}")
    slip = parameters.get("slippageTicksPerSide")
    if isinstance(slip, int) and not isinstance(slip, bool):
        parts.append(f"{slip}t slip")
    fee = parameters.get("feeCentsPerContractPerSide")
    if isinstance(fee, int) and not isinstance(fee, bool) and fee > 0:
        parts.append(f"${fee / 100:.2f}/side")
    sizing_mode = parameters.get("sizingMode")
    acct = parameters.get("accountSizeUsd")
    risk_pct = parameters.get("riskPercent")
    if (
        sizing_mode == "risk_percent"
        and isinstance(acct, (int, float))
        and not isinstance(acct, bool)
        and isinstance(risk_pct, (int, float))
        and not isinstance(risk_pct, bool)
    ):
        risk_usd = acct * risk_pct / 100.0
        acct_str = f"${acct / 1000:g}k" if acct >= 1000 and acct % 1000 == 0 else f"${acct:,.0f}"
        parts.append(f"${risk_usd:,.0f} risk ({risk_pct:g}% of {acct_str})")
    else:
        ct = parameters.get("contracts")
        if isinstance(ct, int) and not isinstance(ct, bool) and ct >= 1:
            parts.append(f"{ct} ct")
    max_ct = parameters.get("maxContracts")
    if isinstance(max_ct, int) and not isinstance(max_ct, bool) and max_ct > 0:
        parts.append(f"max {max_ct} ct")
    regimes = parameters.get("allowedRegimes")
    if isinstance(regimes, str) and regimes:
        labels = [REGIME_SHORT_LABELS.get(code, code) for code in regimes.split(",") if code]
        if labels:
            parts.append("Regime: " + " + ".join(labels))

    return " · ".join(parts) if parts else None


class HistoricalJob(BacktestModel):
    phase: Literal["queued", "metadata", "archive", "sessions", "lean", "preview", "completed", "failed"] = "queued"
    id: str
    status: Literal["queued", "running", "completed", "failed"]
    message: str
    sessionsRead: int = 0
    totalSessions: int = 0
    results: list[RunSummary] = Field(default_factory=list)


SimulationMethod = Literal["trade-order-shuffle-v1", "session-block-bootstrap-v1"]


class SimulationRequest(BacktestModel):
    method: SimulationMethod = "trade-order-shuffle-v1"
    blockSessions: int = Field(default=3, ge=1, le=30)
    trials: int = Field(default=1000, ge=100, le=1000)
    seed: int = Field(default=42, ge=0, le=2**32 - 1)


class DrawdownBin(BacktestModel):
    fromCents: int
    toCents: int
    count: int


class SimulationEquityFan(BacktestModel):
    indices: list[int]
    actual: list[int]
    p05: list[int]
    p50: list[int]
    p95: list[int]
    samples: list[list[int]]


class SimulationResult(BacktestModel):
    method: SimulationMethod = "trade-order-shuffle-v1"
    blockSessions: Optional[int] = None
    p05EndingPnlCents: Optional[int] = None
    medianEndingPnlCents: Optional[int] = None
    p95EndingPnlCents: Optional[int] = None
    trials: int
    seed: int
    medianDrawdownCents: int
    p95DrawdownCents: int
    worstSampledDrawdownCents: int
    bins: list[DrawdownBin]
    equityFan: Optional[SimulationEquityFan] = None


class BacktestMetrics(BacktestModel):
    wins: int
    losses: int
    breakeven: int
    positivePnlCents: int
    negativePnlCents: int
    profitFactor: Optional[float]
    averageTradeCents: Optional[float]
    averageWinCents: Optional[float]
    averageLossCents: Optional[float]
    bestTradeCents: Optional[int]
    worstTradeCents: Optional[int]
    coveredSessions: int
    skippedSessions: int
    unavailableSessions: int
    sharpe: Optional[float]
    sortino: Optional[float]


def performance(run: BacktestCreate) -> BacktestMetrics:
    amounts = [trade.netPnlCents for trade in run.trades]
    wins = [amount for amount in amounts if amount > 0]
    losses = [amount for amount in amounts if amount < 0]
    gains = sum(wins)
    loss = -sum(losses)
    daily = {session.date: 0 for session in run.sessions if session.outcome != "unavailable"}
    if daily:
        for trade in run.trades:
            daily[trade.accounting_day] += trade.netPnlCents
    values = list(daily.values())
    sharpe = sortino = None
    if len(values) >= 2:
        average = mean(values)
        deviation = stdev(values)
        downside = sqrt(mean(min(0, value) ** 2 for value in values))
        if deviation:
            sharpe = sqrt(252) * average / deviation
        if downside:
            sortino = sqrt(252) * average / downside
    return BacktestMetrics(
        wins=len(wins), losses=len(losses), breakeven=len(amounts) - len(wins) - len(losses),
        positivePnlCents=gains, negativePnlCents=loss, profitFactor=gains / loss if loss else None,
        averageTradeCents=mean(amounts) if amounts else None, averageWinCents=mean(wins) if wins else None,
        averageLossCents=mean(losses) if losses else None, bestTradeCents=max(amounts, default=None),
        worstTradeCents=min(amounts, default=None), coveredSessions=len(values),
        skippedSessions=sum(session.outcome == "skipped" for session in run.sessions),
        unavailableSessions=sum(session.outcome == "unavailable" for session in run.sessions),
        sharpe=sharpe, sortino=sortino,
    )


class BacktestDetail(BacktestCreate):
    summary: RunSummary
    metrics: BacktestMetrics
    simulation: Optional[SimulationResult] = None


def build_backtest_detail(
    payload: BacktestCreate,
    run_id: str,
    created_at: str,
    saved: bool = True,
) -> tuple[BacktestCreate, BacktestDetail]:
    """Normalize trade ordering and compute RunSummary + BacktestMetrics for a saved or draft run."""
    trades = sorted(payload.trades, key=lambda trade: trade.closedAt)
    run = payload.model_copy(update={"trades": trades})
    metrics = performance(run)
    amounts = [trade.netPnlCents for trade in trades]
    gross = sum(trade.grossPnlCents for trade in trades if trade.grossPnlCents is not None)
    labels = snapshot_labels({"historical": run.historical.model_dump() if run.historical else None,
                              "legacyQqq": run.legacyQqq.model_dump() if run.legacyQqq else None,
                              "trades": [{"symbol": trade.symbol} for trade in trades]})
    summary = RunSummary(
        id=run_id,
        createdAt=created_at,
        strategyName=run.strategy.name,
        strategyVersion=run.strategy.version,
        periodStart=run.periodStart,
        periodEnd=run.periodEnd,
        tradeCount=len(trades),
        netPnlCents=sum(amounts),
        maxDrawdownCents=max_drawdown(amounts),
        batchId=(run.historical or run.legacyQqq).batchId if (run.historical or run.legacyQqq) else None,
        grossPnlCents=gross if (run.historical or run.legacyQqq) else None,
        wins=metrics.wins,
        coveredSessions=metrics.coveredSessions if run.sessions else None,
        unavailableSessions=metrics.unavailableSessions if run.sessions else None,
        settingsLabel=summarize_run_settings(
            run.strategy.parameters,
            engine=(run.historical or run.legacyQqq).request.engine if (run.historical or run.legacyQqq) else None,
        ),
        saved=saved,
        evidence=("forward_paper" if run.forwardPaper else "locked_holdout" if run.historical and run.historical.experiment else
                  "legacy_holdout" if run.historical and run.historical.holdoutBaseline else
                  "exploration" if run.historical or run.legacyQqq else "imported"),
        **labels,
    )
    detail = BacktestDetail(**dict(run), summary=summary, metrics=metrics)
    return run, detail


def parse_trade_csv(text: str) -> list[ClosedTrade]:
    reader = csv.DictReader(io.StringIO(text.lstrip("\ufeff"), newline=""), strict=True)
    try:
        fields = reader.fieldnames or []
        required = {"closed_at", "net_pnl"}
        if not required.issubset(fields) or len(set(fields)) != len(fields):
            raise ValueError("CSV needs unique closed_at and net_pnl columns.")
        trades = []
        for row in reader:
            line = reader.line_num
            if len(trades) == MAX_TRADES:
                raise ValueError(f"A run supports up to {MAX_TRADES:,} trades.")
            try:
                amount = (row["net_pnl"] or "").strip()
                if None in row or not re.fullmatch(r"[+-]?\d{1,10}(?:\.\d{1,2})?", amount):
                    raise ValueError("use a USD net P&L amount with at most two decimals")
                trades.append(ClosedTrade(
                    closedAt=row["closed_at"] or "",
                    netPnlCents=int(Decimal(amount) * 100),
                    symbol=row.get("symbol") or "",
                    reason=row.get("reason") or "",
                ))
            except ValidationError as exc:
                raise ValueError(f"CSV line {line}: {exc.errors()[0]['msg']}") from exc
            except (ValueError, OverflowError) as exc:
                raise ValueError(f"CSV line {line}: {exc}") from exc
        return trades
    except csv.Error as exc:
        raise ValueError(f"CSV line {reader.line_num}: {exc}") from exc


def max_drawdown(pnl: Iterable[int]) -> int:
    equity = peak = drawdown = 0
    for change in pnl:
        equity += change
        peak = max(peak, equity)
        drawdown = max(drawdown, peak - equity)
    return drawdown


class EquityFan:
    """Keep at most 241 equity points per trial for the report."""

    def __init__(self, changes: list[int]) -> None:
        intervals = min(240, len(changes))
        self.indices = [index * len(changes) // intervals for index in range(intervals + 1)]
        self.actual = self.curve(changes)
        self.trials: list[list[int]] = []

    def curve(self, changes: Iterable[int]) -> list[int]:
        points = [0]
        equity = 0
        for index, change in enumerate(changes, 1):
            equity += change
            if index == self.indices[len(points)]:
                points.append(equity)
        return points

    def result(self) -> SimulationEquityFan:
        columns = [sorted(column) for column in zip(*self.trials)]

        def band(percentile: int) -> list[int]:
            rank = (percentile * len(self.trials) + 99) // 100 - 1
            return [column[rank] for column in columns]

        return SimulationEquityFan(
            indices=self.indices, actual=self.actual, p05=band(5), p50=band(50), p95=band(95),
            samples=self.trials[:22],
        )


def simulate_trade_order(pnl: list[int], settings: SimulationRequest) -> SimulationResult:
    if len(pnl) < 2:
        raise ValueError("At least two closed trades are needed to reshuffle their order.")
    generator = Random(settings.seed)
    path = pnl.copy()
    fan = EquityFan(pnl)
    values = []
    for _ in range(settings.trials):
        generator.shuffle(path)
        values.append(max_drawdown(path))
        fan.trials.append(fan.curve(path))
    return simulation_result(values, settings).model_copy(update={"equityFan": fan.result()})


def simulate_backtest(run: BacktestCreate, settings: SimulationRequest) -> SimulationResult:
    if settings.method == "trade-order-shuffle-v1":
        return simulate_trade_order([trade.netPnlCents for trade in run.trades], settings)
    sessions = sorted(run.sessions, key=lambda session: session.date)
    covered = sum(session.outcome != "unavailable" for session in sessions)
    if covered < 2 or not run.trades:
        raise ValueError("Session sampling needs at least two covered sessions and one closed trade.")
    if settings.blockSessions >= covered:
        raise ValueError("Block length must be shorter than the covered sample.")
    daily: dict[str, list[int]] = {}
    for trade in sorted(run.trades, key=lambda trade: trade.closedAt):
        daily.setdefault(trade.accounting_day, []).append(trade.netPnlCents)
    blocks: list[list[list[int]]] = []
    segment: list[list[int]] = []
    prev_date: Optional[date] = None
    for session in sessions:
        cur_date = date.fromisoformat(session.date)
        if session.outcome == "unavailable":
            segment.clear()
            prev_date = cur_date
            continue
        if prev_date is not None and (cur_date - prev_date).days > 5:
            segment.clear()
        segment.append(daily.get(session.date, []))
        prev_date = cur_date
        if len(segment) >= settings.blockSessions:
            blocks.append(segment[-settings.blockSessions:])
    if len(blocks) < 2 or not any(any(block) for block in blocks):
        raise ValueError("Not enough consecutive covered sessions with trade data for this block length. Try a shorter block.")
    generator = Random(settings.seed)
    fan = EquityFan([sum(daily.get(session.date, [])) for session in sessions if session.outcome != "unavailable"])
    drawdowns = []
    for _ in range(settings.trials):
        remaining = covered
        path: list[int] = []
        daily_path = []
        while remaining > 0:
            block = generator.choice(blocks)[:remaining]
            path.extend(amount for day in block for amount in day)
            daily_path.extend(sum(day) for day in block)
            remaining -= len(block)
        drawdowns.append(max_drawdown(path))
        fan.trials.append(fan.curve(daily_path))
    equity_fan = fan.result()
    return simulation_result(drawdowns, settings).model_copy(update={
        "blockSessions": settings.blockSessions,
        "equityFan": equity_fan,
        "p05EndingPnlCents": equity_fan.p05[-1],
        "medianEndingPnlCents": equity_fan.p50[-1],
        "p95EndingPnlCents": equity_fan.p95[-1],
    })


def simulation_result(values: list[int], settings: SimulationRequest) -> SimulationResult:
    values.sort()
    low, high = values[0], values[-1]
    width = max(1, (high - low + 10) // 10)
    counts = [0] * ((high - low) // width + 1)
    for value in values:
        counts[(value - low) // width] += 1
    return SimulationResult(
        method=settings.method, trials=settings.trials,
        seed=settings.seed,
        medianDrawdownCents=values[(50 * len(values) + 99) // 100 - 1],
        p95DrawdownCents=values[(95 * len(values) + 99) // 100 - 1],
        worstSampledDrawdownCents=high,
        bins=[
            DrawdownBin(fromCents=low + index * width, toCents=min(high, low + (index + 1) * width - 1), count=count)
            for index, count in enumerate(counts)
        ],
    )
