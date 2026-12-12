"""Isolated strategy registry for the local Primus Python backtest desk.

Every strategy lives in its own module with its own entry/stop/target rules and
reuses backend/execution_model.py for conservative 1-second fill simulation.
See docs/strategy-engine-log.md before adding or generating a new strategy.
"""

from dataclasses import dataclass
from pathlib import Path
from typing import Callable, Literal, Optional

from .backtests import (
    BacktestCreate, BacktestModel, Clock, HTF_ID, HtfSettings, HistoricalRunRequest, LATE_MORNING_REVERSAL, OPENING_REVERSAL, OpeningSettings,
)
from .htf_precision import run_request as run_htf
from .nq_1120_reversal import DEFAULT_1120_SETTINGS, run_request as run_nq_1120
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
    runnerKind: Literal["opening_structure_shift", "htf_precision", "none"] = "none"
    defaultHtf: Optional[HtfSettings] = None
    defaultSettings: Optional[OpeningSettings] = None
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
            stopModel="Key level plus a tick buffer or a stop derived from target distance.",
            targetModel="Compare opposing swings, gaps and a fixed R multiple on identical entries.",
        ),
        runner=run_htf,
    ),
)

_BY_ID: dict[str, StrategyRegistration] = {item.entry.id: item for item in STRATEGIES}


def list_catalog() -> list[StrategyCatalogEntry]:
    return [item.entry for item in STRATEGIES]


def get_registration(strategy_id: str) -> Optional[StrategyRegistration]:
    return _BY_ID.get(strategy_id)
