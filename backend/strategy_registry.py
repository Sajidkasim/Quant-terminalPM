"""Isolated strategy registry for the local Primus Python backtest desk.

Every strategy lives in its own module with its own entry/stop/target rules and
reuses backend/execution_model.py for conservative 1-second fill simulation.
See docs/strategy-engine-log.md before adding or generating a new strategy.
"""

from dataclasses import dataclass
from pathlib import Path
from typing import Callable, Literal, Optional

from .backtests import BacktestCreate, BacktestModel, HistoricalRunRequest, OpeningSettings
from .nq_structure_shift import run_request as run_nq_structure_shift

ProgressFn = Callable[[int, int], None]
StrategyRunner = Callable[[Path, HistoricalRunRequest, str, ProgressFn], list[BacktestCreate]]

DEFAULT_NQ_SETTINGS = OpeningSettings(
    contract="MNQ",
    entryStart="09:40",
    entryEnd="09:45",
    triggerSeconds=5,
    direction="both",
    stopMode="morning_extreme",
    stopBufferTicks=0,
    targetMode="or_midpoint",
    targetRangePercent=50.0,
    breakevenAtR=None,
    minRewardRisk=0.0,
    minTargetPoints=None,
    minStopPoints=15.0,
    maxStopPoints=None,
    maxStopRangeMultiple=None,
    maxMoveToRange=0.65,
    timedExit="09:55",
    postExitMinutes=10,
    sizingMode="risk_percent",
    accountSizeUsd=50_000,
    maxContracts=None,
    riskPercent=1.0,
    contracts=1,
    feeCentsPerContractPerSide=62,
    slippageTicksPerSide=1,
)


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
    runnerKind: Literal["opening_structure_shift", "none"] = "none"
    defaultSettings: Optional[OpeningSettings] = None


@dataclass(frozen=True)
class StrategyRegistration:
    entry: StrategyCatalogEntry
    runner: Optional[StrategyRunner] = None


STRATEGIES: tuple[StrategyRegistration, ...] = (
    StrategyRegistration(
        entry=StrategyCatalogEntry(
            id="nq-opening-structure-shift-v1",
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
)

_BY_ID: dict[str, StrategyRegistration] = {item.entry.id: item for item in STRATEGIES}


def list_catalog() -> list[StrategyCatalogEntry]:
    return [item.entry for item in STRATEGIES]


def get_registration(strategy_id: str) -> Optional[StrategyRegistration]:
    return _BY_ID.get(strategy_id)
