import logging
import sqlite3
from contextlib import closing
from dataclasses import dataclass
from datetime import date, datetime, timezone
from hashlib import sha256
from itertools import islice
from pathlib import Path
from threading import Lock
from typing import Literal, Optional

from zstandard import ZstdError

from .backtests import (
    ASIA_LONDON_ID,
    ArchivePart,
    BacktestCreate,
    BacktestDetail,
    BacktestEngineId,
    BacktestModel,
    HTF_PIVOT_ID,
    SMT_ID,
    SPOT_CONTRACTS,
    HistoricalJob,
    HistoricalRunRequest,
    HistoricalRunSnapshot,
    HoldoutBaseline,
    FrozenExperiment,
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
from .nq_es_smt import paired_header
from .replay_data import ENGINE_VERSION, archive_version, regime_version, spot_coverage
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
    expectedSessions: int = 0
    estimatedSessions: int = 0


class DatasetOption(BacktestModel):
    id: str
    label: str
    months: list[MonthCoverage]
    archiveSizeBytes: int
    archiveModifiedAt: str
    dataContracts: list[str]
    schemaType: Literal["ohlcv-1s", "ohlcv-1m"] = "ohlcv-1s"
    paired: bool = False
    isSpot: bool = False
    secondMonths: Optional[list[MonthCoverage]] = None


class SpotDataset(BacktestModel):
    symbol: str
    firstDay: str
    lastDay: str
    candles: int


class EngineOption(BacktestModel):
    id: BacktestEngineId
    name: str
    available: bool
    detail: str


def engine_options() -> list[EngineOption]:
    lean_ready = lean_available()
    return [
        EngineOption(id="primus-python", name="Primus Python", available=True,
                     detail="Local Databento replay at the selected archive's available resolution."),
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
    spotDatasets: list[SpotDataset] = []
    settings: OpeningSettings = DEFAULT_NQ_SETTINGS
    strategies: list[StrategyCatalogEntry] = []
    blueprintPath: str = "docs/strategy-engine-log.md"


@dataclass(frozen=True)
class LocalArchive:
    path: Path
    option: DatasetOption
    fallback: Optional[Path] = None
    parts: tuple[ArchivePart, ...] = ()
    spot_symbol: Optional[str] = None


@dataclass
class DraftRun:
    payload: BacktestCreate
    detail: BacktestDetail


def build_options(store: DeskStore) -> BacktestOptions:
    return BacktestOptions(
        engines=engine_options(),
        datasets=[archive.option for archive in local_archives(store).values()],
        spotDatasets=[SpotDataset(**item) for item in spot_coverage(store.data_roots)],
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
        if item["schemaType"] in ("ohlcv-1s", "ohlcv-1m") and supported_syms.intersection(item["symbols"])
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
    calendars: dict[str, set[date]] = {}
    outrights: set[str] = set()
    for path in sorted(files):
        try:
            if path.resolve() != path or not path.is_file():
                continue
            header = archive_header(path, allow_minutes=True)
            schema_type = str(header.schema)
            roots = archive_contracts(header)
            groups = [(roots, False)]
            if schema_type == "ohlcv-1m":
                groups = [([root], False) for root in roots]
                if str(header.stype_in) == "parent" and {"NQ.FUT", "ES.FUT"} <= set(header.symbols):
                    paired_header(path, header)
                    groups.append((["NQ"], True))
            degraded_dates = load_degraded_dates(path)
            # Metadata bounds are nominal. Only replay can establish actual bar coverage.
            start = datetime.fromtimestamp(header.start // PRICE_SCALE, timezone.utc).date()
            end = datetime.fromtimestamp((header.end - 1) // PRICE_SCALE, timezone.utc).date()
            info = path.stat()
            is_merged = 0 if ("merged" in path.parent.name.lower() or "outrights" in path.name.lower()) else 1
            for contracts, paired in groups:
                month = max(start.replace(day=1), month_range("2000-01")[0])
                months, available = [], set()
                while month <= end and month.year < 2100:
                    key = month.isoformat()[:7]
                    sessions = scheduled_days(key)
                    covered = {
                        day for day in sessions
                        if header.start <= epoch(day, OPEN_MINUTE) * PRICE_SCALE < header.end
                        and day.isoformat() not in degraded_dates
                        and any(resolve_contract_for_day(header, day, root)[1] is not None for root in contracts)
                        and (not paired or resolve_contract_for_day(header, day, "ES")[1] is not None)
                    }
                    available.update(covered)
                    months.append(month_coverage(key, len(covered), len(sessions)))
                    _, month = month_range(key)
                if not available:
                    continue
                token = str(path) if schema_type == "ohlcv-1s" or paired else f"{path}\n{contracts[0]}"
                dataset_id = sha256(token.encode()).hexdigest()
                calendars[dataset_id] = available
                if str(header.stype_in) == "parent":
                    outrights.add(dataset_id)
                name = "NQ + ES · 1m · SMT" if paired else f"{contracts[0]} · 1m" if schema_type == "ohlcv-1m" else path.name
                candidates.append((
                    (is_merged, -sum(item.coverage != "outside-range" for item in months), path.name),
                    LocalArchive(path, DatasetOption(
                        id=dataset_id, label=name, months=months, archiveSizeBytes=info.st_size,
                        archiveModifiedAt=str(info.st_mtime_ns), dataContracts=contracts, schemaType=schema_type, paired=paired,
                    ), parts=(ArchivePart(file=path.name, barSeconds=60 if schema_type == "ohlcv-1m" else 1,
                                          bytes=info.st_size, version=str(info.st_mtime_ns)),)),
                ))
        except (OSError, OverflowError, TypeError, ValueError, RuntimeError, ZstdError):
            continue
    candidates.sort(key=lambda item: item[0])
    archives = [archive for _, archive in candidates]
    combined = []
    for root in SUPPORTED_PARENTS:
        contracts = [root.removesuffix(".FUT")]
        eligible = [archive for archive in archives if archive.option.dataContracts == contracts
                    and archive.option.id in outrights and not archive.option.paired]
        second = next((a for a in eligible if a.option.schemaType == "ohlcv-1s"), None)
        minute = next((a for a in eligible if a.option.schemaType == "ohlcv-1m"), None)
        if second is None or minute is None:
            continue
        dates = calendars[second.option.id] | calendars[minute.option.id]
        keys = sorted({item.month for a in (second, minute) for item in a.option.months})
        months = [month_coverage(key, sum(day in dates for day in days), len(days))
                  for key in keys if (days := scheduled_days(key))]
        size, version = archive_version(second.path, minute.path)
        combined.append(LocalArchive(second.path, DatasetOption(
            id=sha256(f"{second.option.id}\n{minute.option.id}".encode()).hexdigest(),
            label=f"{contracts[0]} · 1s + 1m fallback", months=months, archiveSizeBytes=size, archiveModifiedAt=version,
            dataContracts=contracts, secondMonths=second.option.months,
        ), fallback=minute.path, parts=second.parts + minute.parts))
    spot_archives = _discover_spot_archives(store.data_roots)
    return {archive.option.id: archive for archive in [*combined, *archives, *spot_archives]}


def _discover_spot_archives(roots: tuple[Path, ...]) -> list[LocalArchive]:
    results: list[LocalArchive] = []
    seen_dbs: set[Path] = set()
    for root in roots:
        db_path = root / "spot-dukascopy" / "dukascopy-replay.db"
        try:
            if db_path in seen_dbs or db_path.resolve() != db_path or not db_path.is_file():
                continue
            seen_dbs.add(db_path)
            info = db_path.stat()
            with closing(sqlite3.connect(db_path.as_uri() + "?mode=ro", uri=True)) as db:
                rows = db.execute(
                    "SELECT symbol, day, count FROM spot_days "
                    "WHERE count >= 200 AND symbol IN ('XAUUSD','EURUSD','GBPUSD') ORDER BY symbol, day"
                ).fetchall()
        except (OSError, sqlite3.Error):
            continue
        by_symbol: dict[str, set[str]] = {}
        for symbol, day_str, _ in rows:
            by_symbol.setdefault(str(symbol), set()).add(str(day_str))
        for symbol in SPOT_CONTRACTS:
            sym_days = by_symbol.get(symbol)
            if not sym_days:
                continue
            start = date.fromisoformat(min(sym_days))
            end = date.fromisoformat(max(sym_days))
            month = max(start.replace(day=1), month_range("2000-01")[0])
            months: list[MonthCoverage] = []
            while month <= end and month.year < 2100:
                key = month.isoformat()[:7]
                sessions = scheduled_days(key)
                covered = sum(1 for day in sessions if day.isoformat() in sym_days)
                months.append(month_coverage(key, covered, len(sessions)))
                _, month = month_range(key)
            if not any(m.coverage != "outside-range" for m in months):
                continue
            dataset_id = sha256(f"{db_path}\nspot\n{symbol}".encode()).hexdigest()
            results.append(LocalArchive(
                path=db_path,
                option=DatasetOption(
                    id=dataset_id,
                    label=f"{symbol} · 1m (Spot)",
                    months=months,
                    archiveSizeBytes=info.st_size,
                    archiveModifiedAt=str(info.st_mtime_ns),
                    dataContracts=[symbol],
                    schemaType="ohlcv-1m",
                    paired=False,
                    isSpot=True,
                ),
                parts=(ArchivePart(
                    file=f"{db_path.name}:{symbol}",
                    barSeconds=60,
                    bytes=info.st_size,
                    version=str(info.st_mtime_ns),
                ),),
                spot_symbol=symbol,
            ))
    return results


def month_coverage(month: str, count: int, total: int) -> MonthCoverage:
    return MonthCoverage(month=month, coverage="outside-range" if not count else "in-range" if count == total else "partial",
                         expectedSessions=total, estimatedSessions=count)


class BacktestJobs:
    """Runs local backtests one at a time and keeps results as unsaved drafts until saved explicitly."""

    def __init__(self) -> None:
        self._lock = Lock()
        self._jobs: dict[str, HistoricalJob] = {}
        self._drafts: dict[str, DraftRun] = {}
        self._saving: set[str] = set()

    def enqueue(self, experiment_id: Optional[str] = None) -> HistoricalJob:
        with self._lock:
            if any(job.status in ("queued", "running") for job in self._jobs.values()):
                raise DomainError(409, "backtest_running", "A backtest is already running. Wait for it to finish and try again.")
            if experiment_id and any(draft.payload.historical and draft.payload.historical.experiment
                                     and draft.payload.historical.experiment.id == experiment_id for draft in self._drafts.values()):
                raise DomainError(409, "experiment_draft_exists", "This experiment has a result draft in Backtests. Save or discard it first.")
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
                holdout_baseline: Optional[HoldoutBaseline] = None,
                experiment: Optional[FrozenExperiment] = None,
                frozen_context: Optional[str] = None) -> None:
        def progress(done: int, total: int) -> None:
            message = (f"Checked {done} of {total} scheduled sessions." if done else
                       "Reading the archive up to the first selected session…")
            self._set(job_id, status="running", phase="sessions" if done else "archive", sessionsRead=done, totalSessions=total, message=message)

        try:
            runner = select_runner(request)
            context_version = regime_version(bool(request.settings.allowedRegimes))
            if experiment and frozen_context != context_version:
                raise ValueError("Market regime data changed after the experiment was locked.")
            self._set(job_id, status="running", phase="metadata", message="Reading archive metadata…")
            if runner is run_lean:
                runs = run_lean(
                    archive.path, request, job_id, progress,
                    on_status=lambda msg: self._set(job_id, status="running", phase="lean", message=msg),
                )
            elif archive.fallback:
                runs = runner(archive.path, request, job_id, progress, fallback=archive.fallback)
            else:
                runs = runner(archive.path, request, job_id, progress)
            if context_version != regime_version(bool(request.settings.allowedRegimes)):
                raise ValueError("Market regime data changed during replay.")
            snapshots = []
            for run in runs:
                if run.historical is None:
                    if holdout_baseline:
                        raise ValueError("The frozen test did not record its archive and settings.")
                    snapshots.append(run)
                    continue
                if holdout_baseline and (run.historical.request != request or (
                        run.historical.archiveSizeBytes != archive.option.archiveSizeBytes
                        or run.historical.archiveModifiedAt != archive.option.archiveModifiedAt
                    )):
                    raise ValueError("The frozen test did not use the approved settings and archive version.")
                snapshot = HistoricalRunSnapshot.model_validate({
                    **run.historical.model_dump(), "holdoutBaseline": holdout_baseline,
                    "experiment": experiment, "regimeVersion": context_version,
                    "engineVersion": ENGINE_VERSION,
                    "archiveParts": [part for part in archive.parts
                                                               if not archive.fallback or request.permits_minute_bars or part.barSeconds == 1],
                })
                snapshots.append(run.model_copy(update={"historical": snapshot}))
            self._set(job_id, phase="preview", message="Preparing unsaved preview…")
            drafts = self._store_drafts(snapshots)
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
        raise DomainError(404, "backtest_dataset_missing", "The selected archive is no longer available.")
    if ((request.strategy == SMT_ID) != archive.option.paired or
            (archive.option.schemaType == "ohlcv-1m" and not request.permits_minute_bars) or
            (archive.fallback is not None and request.engine != "primus-python")):
        raise DomainError(422, "backtest_resolution_mismatch", "Select a compatible archive. Sub-minute backtests require one-second data.")
    if request.engine == "lean" and (request.settings.contract == "ES" or archive.spot_symbol is not None):
        raise DomainError(422, "backtest_engine_incompatible", "Use Primus Python for ES and Spot FX/Gold replay.")
    if archive.spot_symbol is not None and request.strategy not in (HTF_PIVOT_ID, ASIA_LONDON_ID):
        raise DomainError(
            422,
            "backtest_instrument_mismatch",
            "Spot FX/Gold datasets (XAUUSD, EURUSD, GBPUSD) are supported on HTF Weekly Pivot · M15 MSS and Asia Sweep · London Killzone.",
        )
    if archive.spot_symbol is not None and request.strategy == ASIA_LONDON_ID and getattr(request.settings, "esSmtConfirm", False):
        raise DomainError(
            422,
            "backtest_instrument_mismatch",
            "ES SMT confirmation requires CME NQ/MNQ futures. Turn off ES SMT to run on Spot FX/Gold.",
        )
    try:
        choose_data_contract(archive.option.dataContracts, request.settings.contract, request.settings.allowProxy)
    except ValueError as exc:
        raise DomainError(422, "backtest_instrument_mismatch", str(exc)) from exc
    months = archive.option.secondMonths if archive.fallback and not request.permits_minute_bars else archive.option.months
    eligible = {month.month for month in months or [] if month.coverage != "outside-range"}
    if any(month not in eligible for month in request.months):
        raise DomainError(422, "backtest_month_unavailable", "Select months within the archive's available date range.")
    return archive
