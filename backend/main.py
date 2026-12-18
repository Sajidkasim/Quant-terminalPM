from contextlib import asynccontextmanager
from pathlib import Path
from threading import BoundedSemaphore
from typing import Optional

from pydantic import ValidationError

from fastapi import BackgroundTasks, FastAPI, Query, Request
from fastapi.middleware.gzip import GZipMiddleware
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles

from .backtest_diagnostics import DiagnosticContext, diagnostic_context
from .backtests import (
    BacktestCreate, BacktestDetail, BacktestImport, HistoricalJob, HistoricalRunRequest, HoldoutBaseline, HoldoutRequest, RunSummary,
    SimulationRequest, SimulationResult, TradeReplay,
    parse_trade_csv, simulate_backtest,
)
from .backtest_jobs import (
    BacktestJobs,
    BacktestOptions,
    build_options,
    pick_archive,
    read_blueprint_markdown,
    select_runner,
)
from .db import DeskStore, DomainError
from .datasets import discover_downloads
from .models import (
    AccountCreate,
    AccountUpdate,
    BotAction,
    BotCreate,
    DataSourceCreate,
    DeskState,
    StrategyCreate,
)
from .portfolio import PortfolioSimulateRequest, PortfolioSimulateResponse, simulate_portfolio
from .quote_sample import QuoteSample, find_quote
from .research_plans import LockExperimentRequest, ResearchPlan, list_experiments, lock_experiment, prepared_experiment
from .research_loop import (
    ResearchEvaluateRequest,
    ResearchLogResponse,
    audit_all_runs,
    delete_experiment,
    evaluate_and_log,
    get_research_log,
)

SIMULATION_SLOT = BoundedSemaphore(1)
BACKTEST_JOBS = BacktestJobs()
UI_DIST = Path(__file__).resolve().parents[1] / "frontend" / "dist"


@asynccontextmanager
async def lifespan(app: FastAPI):
    app.state.store = DeskStore()
    yield


app = FastAPI(
    title="Quant Terminal PM",
    version="1.0.0",
    description="Multi-account futures desk for prop & personal accounts, strategy orchestration, and Databento datasets.",
    lifespan=lifespan,
)

app.add_middleware(GZipMiddleware, minimum_size=1024, compresslevel=3)

app.mount("/assets", StaticFiles(directory=UI_DIST / "assets", check_dir=False), name="frontend_assets")


@app.get("/", include_in_schema=False)
def serve_terminal():
    index = UI_DIST / "index.html"
    if not index.is_file():
        return JSONResponse(status_code=503, content={"message": "Build the dashboard with pnpm --dir frontend build."})
    return FileResponse(index, headers={"Cache-Control": "no-cache"})


@app.exception_handler(DomainError)
async def handle_domain_error(_request: Request, exc: DomainError) -> JSONResponse:
    return JSONResponse(
        status_code=exc.status_code,
        content={"code": exc.code, "message": exc.message},
    )


def _store(request: Request) -> DeskStore:
    if not hasattr(request.app.state, "store"):
        request.app.state.store = DeskStore()
    return request.app.state.store


@app.get("/api/health")
def health() -> dict[str, str]:
    return {"status": "ok"}


@app.get("/api/desk", response_model=DeskState)
def get_desk(request: Request) -> DeskState:
    return _store(request).get_state()


# --- Accounts ---


@app.post("/api/accounts", response_model=DeskState, status_code=201)
def create_account(request: Request, payload: AccountCreate) -> DeskState:
    store = _store(request)
    store.create_account(payload)
    return store.get_state()


@app.patch("/api/accounts/{account_id}", response_model=DeskState)
def update_account(request: Request, account_id: str, payload: AccountUpdate) -> DeskState:
    store = _store(request)
    store.update_account(account_id, payload)
    return store.get_state()


@app.post("/api/accounts/{account_id}/kill-switch/latch", response_model=DeskState)
def latch_kill_switch(request: Request, account_id: str) -> DeskState:
    store = _store(request)
    store.latch_account_kill_switch(account_id)
    return store.get_state()


@app.post("/api/accounts/{account_id}/kill-switch/reset", response_model=DeskState)
def reset_kill_switch(request: Request, account_id: str) -> DeskState:
    store = _store(request)
    store.reset_account_kill_switch(account_id)
    return store.get_state()


@app.delete("/api/accounts/{account_id}", response_model=DeskState)
def delete_account(
    request: Request,
    account_id: str,
    force: bool = Query(default=False),
) -> DeskState:
    store = _store(request)
    store.delete_account(account_id, force=force)
    return store.get_state()


@app.post("/api/emergency-stop", response_model=DeskState)
def global_emergency_stop(request: Request) -> DeskState:
    store = _store(request)
    store.global_emergency_stop()
    return store.get_state()


# --- Strategies ---


@app.post("/api/strategies", response_model=DeskState, status_code=201)
def create_strategy(request: Request, payload: StrategyCreate) -> DeskState:
    store = _store(request)
    store.create_strategy(payload)
    return store.get_state()


@app.delete("/api/strategies/{strategy_id}", response_model=DeskState)
def delete_strategy(
    request: Request,
    strategy_id: str,
    force: bool = Query(default=False),
) -> DeskState:
    store = _store(request)
    store.delete_strategy(strategy_id, force=force)
    return store.get_state()


# --- Bots ---


@app.post("/api/bots", response_model=DeskState, status_code=201)
def create_bot(request: Request, payload: BotCreate) -> DeskState:
    store = _store(request)
    store.create_bot(payload)
    return store.get_state()


@app.post("/api/bots/{bot_id}/command", response_model=DeskState)
def command_bot(request: Request, bot_id: str, payload: BotAction) -> DeskState:
    store = _store(request)
    store.command_bot(bot_id, payload.action)
    return store.get_state()


@app.delete("/api/bots/{bot_id}", response_model=DeskState)
def delete_bot(request: Request, bot_id: str) -> DeskState:
    store = _store(request)
    store.delete_bot(bot_id)
    return store.get_state()


# --- Data Sources (Databento Local Datasets) ---


@app.get("/api/data-sources/discover")
def discover_data_sources(request: Request):
    roots = _store(request).data_roots
    return {"roots": [str(root) for root in roots], "downloads": discover_downloads(roots)}


@app.post("/api/data-sources", response_model=DeskState, status_code=201)
def create_data_source(request: Request, payload: DataSourceCreate, check: bool = False) -> DeskState:
    store = _store(request)
    store.create_data_source(payload, check=check)
    return store.get_state()


@app.post("/api/data-sources/{source_id}/rescan", response_model=DeskState)
def rescan_data_source(request: Request, source_id: str) -> DeskState:
    store = _store(request)
    store.rescan_data_source(source_id)
    return store.get_state()


@app.delete("/api/data-sources/{source_id}", response_model=DeskState)
def delete_data_source(request: Request, source_id: str) -> DeskState:
    store = _store(request)
    store.delete_data_source(source_id)
    return store.get_state()


# --- Audit ---


@app.delete("/api/events", response_model=DeskState)
def clear_events(request: Request) -> DeskState:
    store = _store(request)
    store.clear_audit_log()
    return store.get_state()

@app.get("/api/backtests", response_model=list[RunSummary])
def list_backtests(request: Request) -> list[RunSummary]:
    return _store(request).list_backtests()


@app.post("/api/backtests", response_model=BacktestDetail, status_code=201)
def save_backtest(request: Request, payload: BacktestCreate) -> BacktestDetail:
    if payload.historical and payload.historical.experiment:
        raise DomainError(422, "invalid_experiment_import", "Save a replay draft to record a locked experiment result.")
    return _store(request).save_backtest(payload)


@app.post("/api/backtests/import", response_model=BacktestDetail, status_code=201)
def import_backtest(request: Request, payload: BacktestImport) -> BacktestDetail:
    if payload.historical and payload.historical.experiment:
        raise DomainError(422, "invalid_experiment_import", "A CSV cannot supply a locked experiment result.")
    try:
        config = payload.model_dump(exclude={"tradeCsv"})
        run = BacktestCreate(**dict(config, pnlBasis="net"), trades=parse_trade_csv(payload.tradeCsv))
    except ValidationError as exc:
        raise DomainError(422, "invalid_trade_log", exc.errors()[0]["msg"]) from exc
    except ValueError as exc:
        raise DomainError(422, "invalid_trade_log", str(exc)) from exc
    return _store(request).save_backtest(run)


@app.get("/api/backtests/options", response_model=BacktestOptions)
def backtest_options(request: Request) -> BacktestOptions:
    return build_options(_store(request))


@app.get("/api/execution/quote", response_model=Optional[QuoteSample])
def execution_quote(request: Request, contract: str = Query(max_length=12),
                    at: int = Query(ge=5, le=4_102_444_800)):
    return find_quote(_store(request).data_roots, contract, at)


@app.get("/api/backtests/blueprint")
def backtest_blueprint() -> dict[str, str]:
    return {"path": "docs/strategy-engine-log.md", "markdown": read_blueprint_markdown()}


@app.post("/api/backtests/jobs", response_model=HistoricalJob, status_code=202)
def launch_backtest(request: Request, payload: HistoricalRunRequest, background: BackgroundTasks) -> HistoricalJob:
    store = _store(request)
    select_runner(payload)
    archive = pick_archive(store, payload)
    job = BACKTEST_JOBS.enqueue()
    background.add_task(BACKTEST_JOBS.execute, archive, payload, job.id)
    return job


@app.post("/api/backtests/{run_id}/holdout", response_model=HistoricalJob, status_code=202)
def launch_holdout(request: Request, run_id: str, payload: HoldoutRequest, background: BackgroundTasks) -> HistoricalJob:
    store = _store(request)
    tuning = store.get_backtest(run_id)
    snapshot = tuning.historical
    if snapshot is None or snapshot.holdoutBaseline is not None or tuning.pnlBasis != "net":
        raise DomainError(422, "invalid_tuning_run", "Choose a saved historical tuning run with net P&L.")
    if min(payload.months) <= max(snapshot.request.months):
        raise DomainError(422, "invalid_holdout_period", "Test months must be later than every tuning month.")
    frozen = snapshot.request.model_copy(update={"months": payload.months})
    select_runner(frozen)
    archive = pick_archive(store, frozen)
    if (archive.option.archiveSizeBytes, archive.option.archiveModifiedAt) != (
        snapshot.archiveSizeBytes, snapshot.archiveModifiedAt,
    ):
        raise DomainError(409, "tuning_archive_changed", "The archive changed after the tuning run. Save a new tuning baseline first.")
    baseline = HoldoutBaseline(
        runId=tuning.summary.id, months=snapshot.request.months,
        netPnlCents=tuning.summary.netPnlCents, tradeCount=tuning.summary.tradeCount,
        maxDrawdownCents=tuning.summary.maxDrawdownCents,
        coveredSessions=tuning.summary.coveredSessions, unavailableSessions=tuning.summary.unavailableSessions,
    )
    job = BACKTEST_JOBS.enqueue()
    background.add_task(BACKTEST_JOBS.execute, archive, frozen, job.id, baseline)
    return job


@app.get("/api/backtests/jobs/{job_id}", response_model=HistoricalJob)
def backtest_job(job_id: str) -> HistoricalJob:
    return BACKTEST_JOBS.get(job_id)


@app.get("/api/research/plans", response_model=list[ResearchPlan])
def research_plans(request: Request) -> list[ResearchPlan]:
    return list_experiments(_store(request))


@app.post("/api/research/plans", response_model=ResearchPlan, status_code=201)
def create_research_plan(request: Request, payload: LockExperimentRequest) -> ResearchPlan:
    return lock_experiment(_store(request), payload)


@app.post("/api/research/plans/{plan_id}/run", response_model=HistoricalJob, status_code=202)
def run_research_plan(request: Request, plan_id: str, background: BackgroundTasks) -> HistoricalJob:
    plan, archive = prepared_experiment(_store(request), plan_id)
    job = BACKTEST_JOBS.enqueue(plan_id)
    background.add_task(BACKTEST_JOBS.execute, archive, plan.request, job.id, plan.baseline, plan.experiment, plan.regimeVersion)
    return job


@app.get("/api/backtests/drafts", response_model=list[RunSummary])
def list_backtest_drafts() -> list[RunSummary]:
    return BACKTEST_JOBS.list_drafts()


@app.delete("/api/backtests/drafts", response_model=list[RunSummary])
def clear_backtest_drafts() -> list[RunSummary]:
    return BACKTEST_JOBS.clear_drafts()


@app.post("/api/backtests/drafts/batch/{batch_id}/save", response_model=list[BacktestDetail], status_code=201)
def save_backtest_draft_batch(request: Request, batch_id: str) -> list[BacktestDetail]:
    return BACKTEST_JOBS.save_batch(_store(request), batch_id)


def _serialize_detail(detail: BacktestDetail, include_replay: bool, *, status_code: int = 200) -> object:
    if include_replay:
        return detail
    data = detail.model_dump(mode="json", exclude={
        "trades": {"__all__": {"replay": {"bars": True, "macroEsBars": True, "keyBars": True, "structureBars": True, "indicators": {"vwap"}}}},
    })
    for trade in data.get("trades", []):
        if trade.get("replay") is not None:
            trade["replay"]["bars"] = []
            trade["replay"]["macroEsBars"] = []
            trade["replay"]["keyBars"] = []
            trade["replay"]["structureBars"] = []
            if trade["replay"].get("indicators") is not None:
                trade["replay"]["indicators"]["vwap"] = []
    return JSONResponse(content=data, status_code=status_code)


@app.get("/api/backtests/drafts/{draft_id}")
def read_backtest_draft(draft_id: str, includeReplay: bool = True):
    return _serialize_detail(BACKTEST_JOBS.get_draft(draft_id), includeReplay)


@app.get("/api/backtests/drafts/{draft_id}/trades/{trade_index}/replay", response_model=TradeReplay)
def read_draft_trade_replay(draft_id: str, trade_index: int) -> TradeReplay:
    return BACKTEST_JOBS.get_draft_trade_replay(draft_id, trade_index)

@app.get("/api/backtests/drafts/{draft_id}/diagnostics", response_model=DiagnosticContext)
def draft_diagnostics(draft_id: str) -> DiagnosticContext:
    return diagnostic_context(BACKTEST_JOBS.get_draft(draft_id))


@app.post("/api/backtests/drafts/{draft_id}/save", status_code=201)
def save_backtest_draft(request: Request, draft_id: str, includeReplay: bool = True):
    return _serialize_detail(BACKTEST_JOBS.save_draft(_store(request), draft_id), includeReplay, status_code=201)


@app.delete("/api/backtests/drafts/{draft_id}", response_model=list[RunSummary])
def discard_backtest_draft(draft_id: str) -> list[RunSummary]:
    return BACKTEST_JOBS.discard_draft(draft_id)


@app.post("/api/backtests/drafts/{draft_id}/monte-carlo", response_model=SimulationResult)
def monte_carlo_draft(draft_id: str, settings: SimulationRequest) -> SimulationResult:
    if not SIMULATION_SLOT.acquire(blocking=False):
        raise DomainError(503, "simulation_busy", "Another simulation is running. Try again shortly.")
    try:
        return BACKTEST_JOBS.simulate_draft(draft_id, settings)
    finally:
        SIMULATION_SLOT.release()


@app.get("/api/backtests/{run_id}")
def read_backtest(request: Request, run_id: str, includeReplay: bool = True):
    store = _store(request)
    if not includeReplay:
        return JSONResponse(content=store.compact_backtest(run_id))
    return store.get_backtest(run_id)


@app.get("/api/backtests/{run_id}/trades/{trade_index}/replay", response_model=TradeReplay)
def read_backtest_trade_replay(request: Request, run_id: str, trade_index: int) -> TradeReplay:
    return _store(request).get_backtest_trade_replay(run_id, trade_index)

@app.get("/api/backtests/{run_id}/diagnostics", response_model=DiagnosticContext)
def backtest_diagnostics(request: Request, run_id: str) -> DiagnosticContext:
    return diagnostic_context(_store(request).get_backtest_for_diagnostics(run_id))


@app.delete("/api/backtests/{run_id}", response_model=list[RunSummary])
def delete_backtest(request: Request, run_id: str) -> list[RunSummary]:
    return _store(request).delete_backtest(run_id)


@app.delete("/api/backtests", response_model=list[RunSummary])
def clear_backtests(request: Request) -> list[RunSummary]:
    return _store(request).clear_backtests()


@app.post("/api/backtests/{run_id}/monte-carlo", response_model=SimulationResult)
def monte_carlo(request: Request, run_id: str, settings: SimulationRequest) -> SimulationResult:
    if not SIMULATION_SLOT.acquire(blocking=False):
        raise DomainError(503, "simulation_busy", "Another simulation is running. Try again shortly.")
    try:
        store = _store(request)
        run = store.get_backtest(run_id)
        try:
            result = simulate_backtest(run, settings)
        except ValueError as exc:
            raise DomainError(422, "insufficient_trades", str(exc)) from exc
        store.save_simulation(run_id, result)
        return result
    finally:
        SIMULATION_SLOT.release()


# --- Multi-Bot Portfolio Simulator & Guardrailed Research Loop ---


@app.post("/api/portfolio/simulate", response_model=PortfolioSimulateResponse)
def portfolio_simulate(request: Request, payload: PortfolioSimulateRequest) -> PortfolioSimulateResponse:
    return simulate_portfolio(_store(request), payload)


@app.get("/api/research/log", response_model=ResearchLogResponse)
def research_log(request: Request) -> ResearchLogResponse:
    return get_research_log(_store(request))


@app.post("/api/research/evaluate", response_model=ResearchLogResponse)
def research_evaluate(request: Request, payload: ResearchEvaluateRequest) -> ResearchLogResponse:
    return evaluate_and_log(_store(request), payload)


@app.post("/api/research/audit-all", response_model=ResearchLogResponse)
def research_audit_all(request: Request) -> ResearchLogResponse:
    return audit_all_runs(_store(request))


@app.delete("/api/research/log/{exp_id}", response_model=ResearchLogResponse)
def research_delete(request: Request, exp_id: str) -> ResearchLogResponse:
    return delete_experiment(_store(request), exp_id)

