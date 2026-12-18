"""Isolated strategy registry for the local Primus Python backtest desk.

Every strategy lives in its own module with its own entry/stop/target rules and
reuses backend/execution_model.py for conservative 1-second fill simulation.
See docs/strategy-engine-log.md before adding or generating a new strategy.
"""

from dataclasses import dataclass
from pathlib import Path
from typing import Callable, Literal, Optional

from .backtests import (
    ASIA_LONDON_ID, AsiaLondonSettings, BacktestCreate, BacktestModel, Clock, HTF_ID, HTF_PIVOT_ID,
    MACRO_ID, QUADRANT_ID, SMT_ID, HtfPivotSettings, HtfSettings, HistoricalRunRequest,
    LATE_MORNING_REVERSAL, MacroSettings, OPENING_REVERSAL, OpeningSettings, QuadrantSettings,
)
from .htf_precision import run_request as run_htf
from .nq_1120_reversal import DEFAULT_1120_SETTINGS, run_request as run_nq_1120
from .nq_asia_london import DEFAULT_ASIA_LONDON_SETTINGS, run_request as run_asia_london
from .nq_htf_pivot_m15 import DEFAULT_HTF_PIVOT_SETTINGS, run_request as run_htf_pivot
from .nq_macro_reversal import run_request as run_macro
from .nq_quadrant import run_request as run_quadrant
from .nq_structure_shift import DEFAULT_NQ_SETTINGS, run_request as run_nq_structure_shift

ProgressFn = Callable[[int, int], None]
StrategyRunner = Callable[[Path, HistoricalRunRequest, str, ProgressFn], list[BacktestCreate]]

class StrategyCatalogEntry(BacktestModel):
    id: str
    name: str
    shortName: str
    category: Literal["mean_reversion", "momentum", "breakout", "custom"]
    status: Literal["ready", "cli_only"]
    runnable: bool
    symbol: str
    datasetRequirement: str
    modulePath: str
    summary: str
    entryModel: str
    stopModel: str
    targetModel: str
    runnerKind: Literal["opening_structure_shift", "htf_precision", "macro_reversal", "asia_london", "htf_pivot_m15", "none"] = "none"
    defaultHtf: Optional[HtfSettings] = None
    defaultQuadrant: Optional[QuadrantSettings] = None
    defaultSettings: Optional[OpeningSettings] = None
    defaultMacro: Optional[MacroSettings] = None
    defaultAsiaLondon: Optional[AsiaLondonSettings] = None
    defaultHtfPivot: Optional[HtfPivotSettings] = None
    supportsSpot: bool = False
    referenceStart: Clock = OPENING_REVERSAL.start
    referenceEnd: Clock = OPENING_REVERSAL.bias_end


@dataclass(frozen=True)
class StrategyRegistration:
    entry: StrategyCatalogEntry
    runner: Optional[StrategyRunner] = None


STRATEGIES: tuple[StrategyRegistration, ...] = (
    StrategyRegistration(
        entry=StrategyCatalogEntry(
            id=OPENING_REVERSAL.strategy_id,
            name="NQ / MNQ Opening Reversal · Structure Shift",
            shortName="NQ / MNQ Opening Reversal",
            category="mean_reversion",
            status="ready",
            runnable=True,
            symbol="MNQ / NQ",
            datasetRequirement="Databento GLBX.MDP3 · ohlcv-1s",
            modulePath="backend/nq_structure_shift.py",
            summary="Fades the 09:30–09:40 NY opening move on CME NQ 1-second outrights with MNQ ($2/pt) or NQ ($20/pt) whole-contract sizing.",
            entryModel="Close through last confirmed 5s / 15s / 30s / 60s swing; enters on next candle open.",
            stopModel="Morning extreme, recent swing, or fixed minute candle.",
            targetModel="Opening range % (default 50%), fixed R:R multiple, 09:30 open, or nearest swing (snapped to 0.25-pt ticks).",
            runnerKind="opening_structure_shift",
            defaultSettings=DEFAULT_NQ_SETTINGS,
        ),
        runner=run_nq_structure_shift,
    ),
    StrategyRegistration(
        entry=StrategyCatalogEntry(
            id=LATE_MORNING_REVERSAL.strategy_id,
            name="NQ / MNQ 11:20 Reversal · Structure Shift",
            shortName="NQ / MNQ 11:20 Reversal",
            category="mean_reversion",
            status="ready",
            runnable=True,
            symbol="MNQ / NQ",
            datasetRequirement="Databento GLBX.MDP3 · ohlcv-1s",
            modulePath="backend/nq_1120_reversal.py",
            summary="Fades the 11:10–11:20 New York move. The default entry window is 11:20–11:25, with a time exit at 11:35.",
            entryModel="Close through the last confirmed 5s / 15s / 30s / 60s swing. Enter at the next candle’s first print.",
            stopModel="Extreme from 11:10 through the signal, confirmed opposite swing, or a fixed minute candle.",
            targetModel="50% of the 11:10–11:20 range by default. Also supports fixed R:R, the 11:10 open, or the nearest confirmed swing.",
            runnerKind="opening_structure_shift",
            defaultSettings=DEFAULT_1120_SETTINGS,
            referenceStart=LATE_MORNING_REVERSAL.start,
            referenceEnd=LATE_MORNING_REVERSAL.bias_end,
        ),
        runner=run_nq_1120,
    ),
    StrategyRegistration(
        entry=StrategyCatalogEntry(
            id=MACRO_ID, name="NQ / MNQ New York Macro Reversal", shortName="New York Macro Reversal",
            category="mean_reversion", status="ready", runnable=True, symbol="MNQ / NQ",
            datasetRequirement="Databento GLBX.MDP3 · ohlcv-1s",
            modulePath="backend/nq_macro_reversal.py", runnerKind="macro_reversal",
            defaultMacro=MacroSettings(macroStart="both", dayAnchor="20:00", entryModel="pullback_fvg_retest",
                                       sizingMode="risk_percent", londonTimezone="America/New_York"),
            referenceStart="09:50", referenceEnd="11:10",
            summary="Fade a sweep of the running day high or low from 20:00 New York on the previous evening.",
            entryModel="After a sweep and pullback, require a 15s, 30s or 1m body to close through the confirmed swing. Retest the FVG that spans the broken level.",
            stopModel="One tick beyond the sweep extreme. Size to 1% of the reference account, including modeled costs. Timed exit at the cash close.",
            targetModel="Run 2R or 3R on the same entry and stop. Save both runs to compare.",
        ),
        runner=run_macro,
    ),
    StrategyRegistration(
        entry=StrategyCatalogEntry(
            id=SMT_ID, name="NQ / ES New York Reversal · Optional SMT", shortName="NQ / ES New York Reversal · SMT",
            category="mean_reversion", status="ready", runnable=True, symbol="NQ / ES",
            datasetRequirement="Databento GLBX.MDP3 · paired NQ / ES one-minute bars",
            modulePath="backend/nq_macro_reversal.py", runnerKind="macro_reversal",
            defaultMacro=MacroSettings(macroStart="both", macroSchedule="extended", smtMode="required", dayAnchor="00:00", triggerSeconds=60,
                                       entryModel="displacement_fvg_retest", sizingMode="risk_percent",
                                       londonTimezone="America/New_York"),
            referenceStart="09:30", referenceEnd="14:00",
            summary="Choose the extended New York window or either macro. Use paired NQ and ES bars with optional SMT.",
            entryModel="After the sweep, a one-minute candle body must cross the last confirmed swing and form the middle candle of an FVG. Entry waits for a retest.",
            stopModel="One tick beyond the NQ wick in the sweep minute. Size whole contracts to 1% planned risk. Time exit 16:00 New York.",
            targetModel="Run a fixed 2R or 3R target. Compare matched runs with SMT required and off.",
        ),
        runner=run_macro,
    ),
    StrategyRegistration(
        entry=StrategyCatalogEntry(
            id=QUADRANT_ID, name="NQ / MNQ Quadrant · Rejection Wick", shortName="Quadrant · Rejection Wick",
            category="custom", status="ready", runnable=True, symbol="NQ / MNQ",
            datasetRequirement="Databento GLBX.MDP3 · NQ/MNQ one-second outrights",
            modulePath="backend/nq_quadrant.py", runnerKind="htf_precision",
            defaultQuadrant=QuadrantSettings(keyMinutes=240, minWickPct=50, allowProxy=True, maxContracts=None,
                                             strength=1, fillMode="next", stopMode="structure",
                                             targetMode="fixed_rr", rewardRisk=2),
            referenceStart="09:30", referenceEnd="11:30",
            summary="Trade a reaction to either Fibonacci band of a completed daily or 4h rejection wick.",
            entryModel="Touch a band, then confirm with selected 15s, 30s or 1m MSS, CISD or IFVG and displacement.",
            stopModel="One tick beyond the local confirmation swing by default.",
            targetModel="2R, 3R or the first edge of the opposite quadrant. Flat at the New York cash close.",
        ),
        runner=run_quadrant,
    ),
    StrategyRegistration(
        entry=StrategyCatalogEntry(
            id=HTF_ID, name="NQ / MNQ · HTF Precision", shortName="HTF Precision",
            category="custom", status="ready", runnable=True, symbol="MNQ / NQ",
            datasetRequirement="Databento GLBX.MDP3 · full ETH ohlcv-1s",
            modulePath="backend/htf_precision.py", runnerKind="htf_precision",
            defaultHtf=HtfSettings(keyMinutes=240, allowProxy=True, sweepMode="swings",
                                   confirmationMode="two", requireDisplacement=True,
                                   fillMode="limit", weekendMode="flat"),
            referenceStart="18:00", referenceEnd="17:00",
            summary="Trade a fresh higher-timeframe level after a confirmed structure change. Overnight holds allowed.",
            entryModel="Select same-close confirmations, displacement and a limit, reaction or next-open fill.",
            stopModel="Key level or confirmed structure high/low plus a tick buffer.",
            targetModel="Compare opposing swings, gaps and a fixed R multiple on identical entries.",
        ),
        runner=run_htf,
    ),
    StrategyRegistration(
        entry=StrategyCatalogEntry(
            id=ASIA_LONDON_ID,
            name="NQ / MNQ Asia Sweep · London Killzone Reversal",
            shortName="Asia Sweep · London Killzone",
            category="mean_reversion",
            status="ready",
            runnable=True,
            symbol="MNQ / NQ / XAU / GBP / EUR",
            datasetRequirement="Databento Futures (1s/1m) + Spot (XAUUSD, GBPUSD, EURUSD)",
            modulePath="backend/nq_asia_london.py",
            runnerKind="asia_london",
            defaultAsiaLondon=DEFAULT_ASIA_LONDON_SETTINGS,
            supportsSpot=True,
            referenceStart="20:00",
            referenceEnd="02:00",
            summary="Tracks the Asia Range (20:00–02:00 NY) and fades the first London Killzone (02:00–05:00) sweep on 1-minute candle-close confirmation.",
            entryModel="First Asia High/Low sweep locks bearish/bullish bias. Confirms via 1m candle close: MSS (pivot length), IFVG (lookback), or CISD.",
            stopModel="Continuously tracked sweep extreme wick plus configurable tick buffer.",
            targetModel="1:2 RR, 1:3 RR, or 50/50 split across 1:2 and 1:3 RR. Optional 1-trade-per-London-session limit.",
        ),
        runner=run_asia_london,
    ),
    StrategyRegistration(
        entry=StrategyCatalogEntry(
            id=HTF_PIVOT_ID,
            name="HTF Structure · Weekly Pivots · M15 MSS",
            shortName="HTF Weekly Pivot · M15 MSS",
            category="momentum",
            status="ready",
            runnable=True,
            symbol="MNQ / NQ / ES / XAU / GBP / EUR",
            datasetRequirement="All datasets · Futures (1s/1m) + Spot (XAUUSD, GBPUSD, EURUSD)",
            modulePath="backend/nq_htf_pivot_m15.py",
            runnerKind="htf_pivot_m15",
            defaultHtfPivot=DEFAULT_HTF_PIVOT_SETTINGS,
            supportsSpot=True,
            referenceStart="18:00",
            referenceEnd="17:00",
            summary="Higher-timeframe (4H / Daily) structure continuation into 62%–79% Fib retracement and Weekly Pivots (P, S1–S3, R1–R3) with mandatory M15 Market Structure Shift.",
            entryModel="HTF BOS sets bias & Fib leg (62%–79%). Requires Weekly Pivot Rejection or Acceptance followed by a mandatory M15 MSS close; enters on next M15 open.",
            stopModel="M15 swing forming the MSS, or exact Weekly Pivot (zero extra buffer) when a pivot sits within the configured snap %.",
            targetModel="Nearest qualifying HTF liquidity (PDH/PDL, PWH/PWL, H4 Swing) or next Weekly Pivot meeting minimum R:R (default 1.5R). Overnight holds allowed.",
        ),
        runner=run_htf_pivot,
    ),
)

_BY_ID: dict[str, StrategyRegistration] = {item.entry.id: item for item in STRATEGIES}


def list_catalog() -> list[StrategyCatalogEntry]:
    return [item.entry for item in STRATEGIES]


def get_registration(strategy_id: str) -> Optional[StrategyRegistration]:
    return _BY_ID.get(strategy_id)
