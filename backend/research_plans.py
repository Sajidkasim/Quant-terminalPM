"""Persist an experiment and its decision rule before the held-out replay."""

import json
from sqlite3 import Connection
from typing import Optional

from pydantic import Field

from .backtest_jobs import LocalArchive, pick_archive, select_runner
from .backtests import (
    ArchivePart, BacktestDetail, BacktestModel, ExperimentCriteria, FrozenExperiment,
    HistoricalRunRequest, HistoricalRunSnapshot, HoldoutBaseline, HoldoutRequest, RunSummary, market_roles,
)
from .db import DeskStore, DomainError, _decode_run_json, make_id, utc_now
from .nq_structure_shift import choose_data_contract
from .replay_data import ENGINE_VERSION, regime_version


class LockExperimentRequest(ExperimentCriteria, HoldoutRequest):
    baselineRunId: str = Field(min_length=1, max_length=120)


class ExperimentResult(BacktestModel):
    passed: Optional[bool]
    measuredValue: Optional[float]
    trades: int
    coveragePct: Optional[float]
    reason: str


class ResearchPlan(BacktestModel):
    experiment: FrozenExperiment
    baseline: HoldoutBaseline
    baselineName: str
    request: HistoricalRunRequest
    archiveSizeBytes: int
    archiveModifiedAt: str
    archiveParts: list[ArchivePart] = Field(default_factory=list)
    regimeVersion: Optional[str] = None
    engineVersion: str
    result: Optional[ExperimentResult] = None
    resultRunId: Optional[str] = None


def lock_experiment(store: DeskStore, payload: LockExperimentRequest) -> ResearchPlan:
    row = store._backtest_row(payload.baselineRunId)
    raw = json.loads(_decode_run_json(row["run_json"]))
    history = raw.get("historical")
    if not history or history.get("holdoutBaseline") or raw.get("pnlBasis") != "net":
        raise DomainError(422, "invalid_tuning_run", "Choose a saved exploratory backtest with net P&L.")
    snapshot = HistoricalRunSnapshot.model_validate(history)
    if min(payload.months) <= max(snapshot.request.months):
        raise DomainError(422, "invalid_holdout_period", "Choose test months after every baseline month.")
    request = snapshot.request.model_copy(update={"months": payload.months})
    select_runner(request)
    if snapshot.engineVersion and snapshot.engineVersion != ENGINE_VERSION:
        raise DomainError(409, "tuning_engine_changed", "The replay engine changed after the baseline. Save a new baseline first.")
    archive = pick_archive(store, request)
    if (archive.option.archiveSizeBytes, archive.option.archiveModifiedAt) != (
        snapshot.archiveSizeBytes, snapshot.archiveModifiedAt,
    ):
        raise DomainError(409, "tuning_archive_changed", "The archive changed after the baseline. Save a new baseline first.")
    root = choose_data_contract(archive.option.dataContracts, request.settings.contract, request.settings.allowProxy)
    context = regime_version(bool(request.settings.allowedRegimes))
    if snapshot.regimeVersion and snapshot.regimeVersion != context:
        raise DomainError(409, "tuning_context_changed", "Market regime data changed after the baseline. Save a new baseline first.")
    summary = RunSummary.model_validate_json(row["summary_json"])
    plan = ResearchPlan(
        experiment=FrozenExperiment(id=make_id("experiment"), lockedAt=utc_now(), markets=market_roles(request, root),
                                    **payload.model_dump(exclude={"months", "baselineRunId"})),
        baseline=HoldoutBaseline(runId=summary.id, months=snapshot.request.months, netPnlCents=summary.netPnlCents,
                                 tradeCount=summary.tradeCount, maxDrawdownCents=summary.maxDrawdownCents,
                                 coveredSessions=summary.coveredSessions, unavailableSessions=summary.unavailableSessions),
        baselineName=summary.strategyName, request=request,
        archiveSizeBytes=archive.option.archiveSizeBytes, archiveModifiedAt=archive.option.archiveModifiedAt,
        archiveParts=[part for part in archive.parts if not archive.fallback or request.permits_minute_bars or part.barSeconds == 1],
        regimeVersion=context,
        engineVersion=ENGINE_VERSION,
    )
    with store._conn() as conn:
        conn.execute("INSERT INTO frozen_experiments (id, locked_at, plan_json) VALUES (?, ?, ?)",
                     (plan.experiment.id, plan.experiment.lockedAt, plan.model_dump_json()))
    return plan


def list_experiments(store: DeskStore) -> list[ResearchPlan]:
    with store._conn(write=False) as conn:
        rows = conn.execute("""
            SELECT e.plan_json, e.result_json, r.id AS saved_id
            FROM frozen_experiments e LEFT JOIN backtest_runs r ON e.result_run_id = r.id
            ORDER BY e.locked_at DESC, e.rowid DESC LIMIT 200
        """).fetchall()
    return [ResearchPlan.model_validate({**json.loads(row["plan_json"]),
             "result": json.loads(row["result_json"]) if row["result_json"] else None,
             "resultRunId": row["saved_id"]}) for row in rows]


def prepared_experiment(store: DeskStore, plan_id: str) -> tuple[ResearchPlan, LocalArchive]:
    with store._conn(write=False) as conn:
        row = conn.execute("SELECT * FROM frozen_experiments WHERE id = ?", (plan_id,)).fetchone()
    if row is None:
        raise DomainError(404, "experiment_missing", "This locked experiment could not be found.")
    if row["result_json"]:
        raise DomainError(409, "experiment_completed", "This experiment already has a saved result.")
    plan = ResearchPlan.model_validate_json(row["plan_json"])
    if plan.engineVersion != ENGINE_VERSION:
        raise DomainError(409, "experiment_engine_changed", "The replay engine no longer matches the locked experiment.")
    select_runner(plan.request)
    archive = pick_archive(store, plan.request)
    if (archive.option.archiveSizeBytes, archive.option.archiveModifiedAt) != (plan.archiveSizeBytes, plan.archiveModifiedAt):
        raise DomainError(409, "experiment_archive_changed", "The data version no longer matches the locked experiment.")
    if regime_version(bool(plan.request.settings.allowedRegimes)) != plan.regimeVersion:
        raise DomainError(409, "experiment_context_changed", "Market regime data changed after the experiment was locked.")
    return plan, archive


def assess_experiment(run: BacktestDetail, criteria: ExperimentCriteria) -> ExperimentResult:
    total = run.metrics.coveredSessions + run.metrics.unavailableSessions
    coverage = 100 * run.metrics.coveredSessions / total if total else None
    trades = run.summary.tradeCount
    if criteria.metric == "profit_factor":
        value = run.metrics.profitFactor
    else:
        denominator = trades if criteria.metric == "net_per_trade" else run.metrics.coveredSessions
        value = run.summary.netPnlCents / 100 / denominator if denominator else None
    if coverage is None or coverage < criteria.minimumCoveragePct:
        passed, reason = None, "Coverage was below the minimum set in the experiment."
    elif trades < criteria.minimumTrades:
        passed, reason = None, "The test recorded fewer trades than required."
    elif value is None:
        passed, reason = None, "The selected metric is undefined for this test."
    else:
        passed = value >= criteria.minimumValue
        reason = "Met the locked threshold." if passed else "Fell below the locked threshold."
    return ExperimentResult(passed=passed, measuredValue=value, trades=trades,
                            coveragePct=round(coverage, 2) if coverage is not None else None, reason=reason)


def complete_experiment(conn: Connection, run: BacktestDetail) -> None:
    snapshot = run.historical
    assert snapshot and snapshot.experiment
    row = conn.execute("SELECT plan_json, result_json FROM frozen_experiments WHERE id = ?",
                       (snapshot.experiment.id,)).fetchone()
    if row is None or row["result_json"]:
        raise DomainError(409, "experiment_result_conflict", "The locked experiment is missing or already has a result.")
    plan = ResearchPlan.model_validate_json(row["plan_json"])
    if (snapshot.experiment != plan.experiment or snapshot.request != plan.request or snapshot.holdoutBaseline != plan.baseline
            or (snapshot.archiveSizeBytes, snapshot.archiveModifiedAt) != (plan.archiveSizeBytes, plan.archiveModifiedAt)
            or snapshot.archiveParts != plan.archiveParts or snapshot.regimeVersion != plan.regimeVersion
            or snapshot.engineVersion != plan.engineVersion or run.pnlBasis != "net"):
        raise DomainError(409, "experiment_result_mismatch", "This result does not match the locked settings and data version.")
    result = assess_experiment(run, plan.experiment)
    conn.execute("UPDATE frozen_experiments SET result_run_id = ?, result_json = ? WHERE id = ?",
                 (run.summary.id, result.model_dump_json(), plan.experiment.id))
