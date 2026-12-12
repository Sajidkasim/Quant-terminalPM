import logging
from dataclasses import dataclass
from datetime import datetime, timezone
from hashlib import sha256
from itertools import islice
from pathlib import Path
from threading import Lock
from typing import Literal, Optional

from zstandard import ZstdError

from .backtests import (
    BacktestCreate,
    BacktestDetail,
    BacktestEngineId,
    BacktestModel,
    HistoricalJob,
    HistoricalRunRequest,
    HistoricalRunSnapshot,
    HoldoutBaseline,
    OpeningSettings,
    RunSummary,
    SimulationRequest,
    SimulationResult,
    TradeReplay,
    build_backtest_detail,
    month_range,
    simulate_backtest,
)
from .datasets import discover_downloads
from .db import DeskStore, DomainError, make_id, utc_now
from .historical_bars import PRICE_SCALE, epoch
from .lean_runner import lean_available, run_lean
from .nq_structure_shift import (
    OPEN_MINUTE,
    SUPPORTED_CONTINUOUS,
    SUPPORTED_PARENTS,
    archive_header,
    archive_contracts,
    choose_data_contract,
    load_degraded_dates,
    resolve_contract_for_day,
    scheduled_days,
)
from .strategy_registry import (
    DEFAULT_NQ_SETTINGS,
    StrategyCatalogEntry,
    StrategyRegistration,
    StrategyRunner,
    get_registration,
    list_catalog,
)

MAX_DRAFTS = 48
MAX_JOBS = 16
BLUEPRINT_PATH = Path(__file__).resolve().parents[1] / "docs" / "strategy-engine-log.md"
logger = logging.getLogger(__name__)


class MonthCoverage(BacktestModel):
    month: str
    coverage: Literal["in-range", "partial", "outside-range"]


class DatasetOption(BacktestModel):
    id: str
    label: str
    months: list[MonthCoverage]
    archiveSizeBytes: int
    archiveModifiedAt: str
    dataContracts: list[str]


class EngineOption(BacktestModel):
    id: BacktestEngineId
    name: str
    available: bool
    detail: str


def engine_options() -> list[EngineOption]:
    lean_ready = lean_available()
    return [
        EngineOption(id="primus-python", name="Primus Python", available=True,
                     detail="Local Databento replay with 1-second order fills."),
        EngineOption(id="lumibot", name="LumiBot", available=False,
                     detail="Reserved for future strategies using minute or daily bars."),
        EngineOption(
            id="lean", name="LEAN", available=lean_ready,
            detail="Local LEAN order replay with the Primus bracket rules." if lean_ready else
                   "Install the local LEAN runtime; see the project README.",
        ),
    ]


class BacktestOptions(BacktestModel):
    engines: list[EngineOption]
    datasets: list[DatasetOption]
    settings: OpeningSettings = DEFAULT_NQ_SETTINGS
    strategies: list[StrategyCatalogEntry] = []
    blueprintPath: str = "docs/strategy-engine-log.md"


@dataclass(frozen=True)
class LocalArchive:
    path: Path
    option: DatasetOption


@dataclass
class DraftRun:
    payload: BacktestCreate
    detail: BacktestDetail


def build_options(store: DeskStore) -> BacktestOptions:
    return BacktestOptions(
        engines=engine_options(),
        datasets=[archive.option for archive in local_archives(store).values()],
        settings=DEFAULT_NQ_SETTINGS,
        strategies=list_catalog(),
    )


def require_runnable_strategy(strategy_id: str) -> StrategyRegistration:
    reg = get_registration(strategy_id)
    if reg is None:
        raise DomainError(422, "unknown_strategy", f"Unknown backtest strategy '{strategy_id}'.")
    if not reg.entry.runnable or reg.runner is None:
        raise DomainError(
            422,
            "strategy_not_runnable",
            f"'{reg.entry.name}' is currently {reg.entry.status} and cannot be launched from the web runner.",
        )
    return reg


def select_runner(request: HistoricalRunRequest) -> StrategyRunner:
    strategy = require_runnable_strategy(request.strategy)
    if request.engine == "primus-python":
        assert strategy.runner is not None
        return strategy.runner
    engine = next(option for option in engine_options() if option.id == request.engine)
    if engine.id == "lean" and engine.available and strategy.entry.runnerKind == "opening_structure_shift":
        return run_lean
    if engine.available:
        raise DomainError(422, "backtest_engine_incompatible", f"{engine.name} does not support this strategy.")
    raise DomainError(422, "backtest_engine_unavailable", f"{engine.name} is unavailable. {engine.detail}")


def read_blueprint_markdown() -> str:
    if not BLUEPRINT_PATH.is_file():
        return "# Strategy Engine Log\n\nNo strategy engine log file found at `docs/strategy-engine-log.md`."
    return BLUEPRINT_PATH.read_text(encoding="utf-8")


def local_archives(store: DeskStore) -> dict[str, LocalArchive]:
    discovered = discover_downloads(store.data_roots)
    supported_syms = set(SUPPORTED_PARENTS) | set(SUPPORTED_CONTINUOUS)
    inputs = {
        Path(item["path"])
        for item in discovered
        if item["schemaType"] == "ohlcv-1s" and supported_syms.intersection(item["symbols"])
    }
    inputs.update(Path(source.path) for source in store.get_state().dataSources if source.provider == "databento")
    files: set[Path] = set()
    for path in sorted(inputs):
        try:
            if not any(path.is_relative_to(root) for root in store.data_roots) or path.resolve() != path:
                continue
            if path.is_dir():
                files.update(islice(path.glob("*.dbn.zst"), 100))
            elif path.name.endswith(".dbn.zst"):
                files.add(path)
        except (OSError, RuntimeError):
            continue

    candidates: list[tuple[tuple[int, int, str], LocalArchive]] = []
    for path in sorted(files):
        try:
            if path.resolve() != path or not path.is_file():
                continue
            header = archive_header(path)
            data_contracts = archive_contracts(header)
            degraded_dates = load_degraded_dates(path)
            # Metadata bounds are nominal. Only replay can establish actual bar coverage.
            start = datetime.fromtimestamp(header.start // PRICE_SCALE, timezone.utc).date()
            end = datetime.fromtimestamp((header.end - 1) // PRICE_SCALE, timezone.utc).date()
            month = max(start.replace(day=1), month_range("2000-01")[0])
            months = []
            while month <= end and month.year < 2100:
                key = month.isoformat()[:7]
                sessions = scheduled_days(key)
                count = 0
                for day in sessions:
                    if not (header.start <= epoch(day, OPEN_MINUTE) * PRICE_SCALE < header.end):
                        continue
                    if day.isoformat() in degraded_dates:
                        continue
                    if any(resolve_contract_for_day(header, day, root)[1] is not None for root in data_contracts):
                        count += 1
                coverage = "outside-range" if not count else "in-range" if count == len(sessions) else "partial"
                months.append(MonthCoverage(month=key, coverage=coverage))
                _, month = month_range(key)
            covered_months = sum(1 for item in months if item.coverage != "outside-range")
            if not covered_months:
                continue
            dataset_id = sha256(str(path).encode()).hexdigest()
            info = path.stat()
            is_merged = 0 if ("merged" in path.parent.name.lower() or "outrights" in path.name.lower()) else 1
            candidates.append((
                (is_merged, -covered_months, path.name),
                LocalArchive(path, DatasetOption(
                    id=dataset_id, label=path.name, months=months,
                    archiveSizeBytes=info.st_size, archiveModifiedAt=str(info.st_mtime_ns),
                    dataContracts=data_contracts,
                )),
            ))
        except (OSError, OverflowError, TypeError, ValueError, RuntimeError, ZstdError):
            continue
    candidates.sort(key=lambda item: item[0])
    return {archive.option.id: archive for _, archive in candidates}


class BacktestJobs:
    """Runs local backtests one at a time and keeps results as unsaved drafts until saved explicitly."""

    def __init__(self) -> None:
        self._lock = Lock()
        self._jobs: dict[str, HistoricalJob] = {}
        self._drafts: dict[str, DraftRun] = {}
        self._saving: set[str] = set()

    def enqueue(self) -> HistoricalJob:
        with self._lock:
            if any(job.status in ("queued", "running") for job in self._jobs.values()):
                raise DomainError(409, "backtest_running", "A backtest is already running. Wait for it to finish and try again.")
            if len(self._jobs) >= MAX_JOBS:
                del self._jobs[next(iter(self._jobs))]
            job = HistoricalJob(id=make_id("batch"), status="queued", message="Waiting to read the local archive…")
            self._jobs[job.id] = job
            return job

    def get(self, job_id: str) -> HistoricalJob:
        with self._lock:
            job = self._jobs.get(job_id)
        if job is None:
            raise DomainError(404, "job_not_found", "This replay status is no longer available. Check drafts or saved runs before retrying.")
        return job

    def _set(self, job_id: str, **values: object) -> None:
        with self._lock:
            self._jobs[job_id] = self._jobs[job_id].model_copy(update=values)

    def _store_drafts(self, payloads: list[BacktestCreate]) -> list[BacktestDetail]:
        created: list[DraftRun] = []
        now = utc_now()
        for payload in payloads:
            normalized, detail = build_backtest_detail(payload, make_id("draft"), now, saved=False)
            created.append(DraftRun(payload=normalized, detail=detail))
        with self._lock:
            for item in created:
                self._drafts[item.detail.summary.id] = item
            while len(self._drafts) > MAX_DRAFTS:
                oldest = next(iter(self._drafts))
                if oldest in self._saving:
                    break
                del self._drafts[oldest]
        return [item.detail for item in created]

    def list_drafts(self) -> list[RunSummary]:
        with self._lock:
            items = [draft.detail.summary for draft in self._drafts.values()]
        return list(reversed(items))

    def get_draft(self, draft_id: str) -> BacktestDetail:
        with self._lock:
            draft = self._drafts.get(draft_id)
        if draft is None:
            raise DomainError(404, "draft_not_found", "This unsaved draft is no longer in memory (it may have been saved, discarded, or cleared by a server restart).")
        return draft.detail

    def get_draft_trade_replay(self, draft_id: str, trade_index: int) -> TradeReplay:
        detail = self.get_draft(draft_id)
        if trade_index < 0 or trade_index >= len(detail.trades):
            raise DomainError(404, "trade_replay_not_found", "This trade replay could not be found.")
        replay = detail.trades[trade_index].replay
        if replay is None:
            raise DomainError(404, "trade_replay_not_found", "This trade has no saved candle replay.")
        return replay

    def discard_draft(self, draft_id: str) -> list[RunSummary]:
        with self._lock:
            if draft_id in self._saving:
                raise DomainError(409, "draft_saving", "This draft is currently being saved.")
            if draft_id not in self._drafts:
                raise DomainError(404, "draft_not_found", "This unsaved draft no longer exists.")
            del self._drafts[draft_id]
            items = [draft.detail.summary for draft in self._drafts.values()]
        return list(reversed(items))

    def clear_drafts(self) -> list[RunSummary]:
        with self._lock:
            self._drafts = {k: v for k, v in self._drafts.items() if k in self._saving}
            items = [draft.detail.summary for draft in self._drafts.values()]
        return list(reversed(items))

    def save_draft(self, store: DeskStore, draft_id: str) -> BacktestDetail:
        with self._lock:
            if draft_id in self._saving:
                raise DomainError(409, "draft_saving", "This draft is already being saved.")
            draft = self._drafts.get(draft_id)
            if draft is None:
                raise DomainError(404, "draft_not_found", "This unsaved draft is no longer available to save.")
            self._saving.add(draft_id)
        try:
            saved = store.save_backtest(draft.payload)
            if draft.detail.simulation is not None:
                store.save_simulation(saved.summary.id, draft.detail.simulation)
                saved = saved.model_copy(update={"simulation": draft.detail.simulation})
            with self._lock:
                self._drafts.pop(draft_id, None)
            return saved
        finally:
            with self._lock:
                self._saving.discard(draft_id)

    def save_batch(self, store: DeskStore, batch_id: str) -> list[BacktestDetail]:
        with self._lock:
            matching = [
                (draft_id, draft)
                for draft_id, draft in self._drafts.items()
                if draft.detail.summary.batchId == batch_id and draft_id not in self._saving
            ]
            if not matching:
                raise DomainError(404, "draft_batch_not_found", "No unsaved drafts found for this batch.")
            matching.sort(key=lambda pair: pair[1].detail.summary.periodStart)
            ids = [draft_id for draft_id, _ in matching]
            self._saving.update(ids)
        try:
            saved_list = store.save_backtests([draft.payload for _, draft in matching])
            results: list[BacktestDetail] = []
            for (_, draft), saved in zip(matching, saved_list):
                if draft.detail.simulation is not None:
                    store.save_simulation(saved.summary.id, draft.detail.simulation)
                    saved = saved.model_copy(update={"simulation": draft.detail.simulation})
                results.append(saved)
            with self._lock:
                for draft_id in ids:
                    self._drafts.pop(draft_id, None)
            return results
        finally:
            with self._lock:
                self._saving.difference_update(ids)

    def simulate_draft(self, draft_id: str, settings: SimulationRequest) -> SimulationResult:
        with self._lock:
            draft = self._drafts.get(draft_id)
            if draft is None:
                raise DomainError(404, "draft_not_found", "This unsaved draft is no longer available.")
            run = draft.detail
        try:
            result = simulate_backtest(run, settings)
        except ValueError as exc:
            raise DomainError(422, "insufficient_trades", str(exc)) from exc
        with self._lock:
            current = self._drafts.get(draft_id)
            if current is not None:
                current.detail = current.detail.model_copy(update={"simulation": result})
        return result

    def execute(self, archive: LocalArchive, request: HistoricalRunRequest, job_id: str,
                holdout_baseline: Optional[HoldoutBaseline] = None) -> None:
        def progress(done: int, total: int) -> None:
            message = (f"Checked {done} of {total} scheduled sessions." if done else
                       "Reading the archive up to the first selected session…")
            self._set(job_id, status="running", phase="sessions" if done else "archive", sessionsRead=done, totalSessions=total, message=message)

        try:
            runner = select_runner(request)
            self._set(job_id, status="running", phase="metadata", message="Reading archive metadata…")
            if runner is run_lean:
                runs = run_lean(
                    archive.path, request, job_id, progress,
                    on_status=lambda msg: self._set(job_id, status="running", phase="lean", message=msg),
                )
            else:
                runs = runner(archive.path, request, job_id, progress)
            if holdout_baseline is not None:
                frozen_runs = []
                for run in runs:
                    if run.historical is None or run.historical.request != request or (
                        run.historical.archiveSizeBytes != archive.option.archiveSizeBytes
                        or run.historical.archiveModifiedAt != archive.option.archiveModifiedAt
                    ):
                        raise ValueError("The frozen test did not use the approved settings and archive version.")
                    snapshot = HistoricalRunSnapshot.model_validate({
                        **run.historical.model_dump(), "holdoutBaseline": holdout_baseline,
                    })
                    frozen_runs.append(run.model_copy(update={"historical": snapshot}))
                runs = frozen_runs
            self._set(job_id, phase="preview", message="Preparing unsaved preview…")
            drafts = self._store_drafts(runs)
            self._set(
                job_id,
                status="completed", phase="completed",
                message="Finished as unsaved draft. Click Save run to keep.",
                results=[item.summary for item in drafts],
            )
        except (ValueError, DomainError) as exc:
            message = exc.message if isinstance(exc, DomainError) else str(exc)
            self._set(job_id, status="failed", phase="failed", message=message)
        except (OSError, ZstdError):
            self._set(job_id, status="failed", phase="failed", message="The local archive could not be read. Check the file and try again.")
        except Exception:
            logger.exception("Unexpected backtest failure")
            self._set(job_id, status="failed", phase="failed", message="The backtest failed unexpectedly. Check the local server log.")


def pick_archive(store: DeskStore, request: HistoricalRunRequest) -> LocalArchive:
    archive = local_archives(store).get(request.datasetId)
    if archive is None:
        raise DomainError(404, "backtest_dataset_missing", "The selected NQ archive is no longer available.")
    try:
        choose_data_contract(archive.option.dataContracts, request.settings.contract, request.settings.allowProxy)
    except ValueError as exc:
        raise DomainError(422, "backtest_instrument_mismatch", str(exc)) from exc
    eligible = {month.month for month in archive.option.months if month.coverage != "outside-range"}
    if any(month not in eligible for month in request.months):
        raise DomainError(422, "backtest_month_unavailable", "Select months within the archive's available date range.")
    return archive
