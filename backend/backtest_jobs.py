import logging
from dataclasses import dataclass
from datetime import datetime, timezone
from hashlib import sha256
from itertools import islice
from pathlib import Path
from threading import Lock
from typing import Literal

from zstandard import ZstdError

from .backtests import BacktestModel, HistoricalJob, HistoricalRunRequest, OpeningSettings, month_range
from .datasets import discover_downloads
from .db import DeskStore, DomainError, make_id
from .historical_bars import PRICE_SCALE, epoch
from .qqq_structure_shift import OPEN_MINUTE, SYMBOL, archive_header, run_request, scheduled_days

ENGINE_ADAPTERS = {"primus-python": run_request}
logger = logging.getLogger(__name__)


class MonthCoverage(BacktestModel):
    month: str
    coverage: Literal["in-range", "partial", "outside-range"]


class DatasetOption(BacktestModel):
    id: str
    label: str
    months: list[MonthCoverage]


class BacktestOptions(BacktestModel):
    datasets: list[DatasetOption]
    settings: OpeningSettings = OpeningSettings()


@dataclass(frozen=True)
class LocalArchive:
    path: Path
    option: DatasetOption


def local_archives(store: DeskStore) -> dict[str, LocalArchive]:
    discovered = discover_downloads(store.data_roots)
    inputs = {Path(item["path"]) for item in discovered if item["schemaType"] == "ohlcv-1s" and SYMBOL in item["symbols"]}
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

    archives: dict[str, LocalArchive] = {}
    for path in sorted(files):
        try:
            if path.resolve() != path or not path.is_file():
                continue
            header = archive_header(path)
            # Metadata bounds are nominal. Only replay can establish actual bar coverage.
            start = datetime.fromtimestamp(header.start // PRICE_SCALE, timezone.utc).date()
            end = datetime.fromtimestamp((header.end - 1) // PRICE_SCALE, timezone.utc).date()
            month = max(start.replace(day=1), month_range("2000-01")[0])
            months = []
            mappings = header.mappings[SYMBOL]
            while month <= end and month.year < 2100:
                key = month.isoformat()[:7]
                sessions = scheduled_days(key)
                count = sum(
                    header.start <= epoch(day, OPEN_MINUTE) * PRICE_SCALE < header.end
                    and any(mapping["start_date"] <= day < mapping["end_date"] for mapping in mappings)
                    for day in sessions
                )
                coverage = "outside-range" if not count else "in-range" if count == len(sessions) else "partial"
                months.append(MonthCoverage(month=key, coverage=coverage))
                _, month = month_range(key)
            if not any(month.coverage != "outside-range" for month in months):
                continue
            dataset_id = sha256(str(path).encode()).hexdigest()
            archives[dataset_id] = LocalArchive(path, DatasetOption(id=dataset_id, label=path.name, months=months))
        except (OSError, OverflowError, TypeError, ValueError, RuntimeError, ZstdError):
            continue
    return archives


class BacktestJobs:
    def __init__(self) -> None:
        self._lock = Lock()
        self._jobs: dict[str, HistoricalJob] = {}

    def enqueue(self) -> HistoricalJob:
        with self._lock:
            if any(job.status in ("queued", "running") for job in self._jobs.values()):
                raise DomainError(409, "backtest_running", "A backtest is already running. Wait for it to finish and try again.")
            if len(self._jobs) >= 16:
                del self._jobs[next(iter(self._jobs))]
            job = HistoricalJob(id=make_id("batch"), status="queued", message="Waiting to read the local archive…")
            self._jobs[job.id] = job
            return job

    def get(self, job_id: str) -> HistoricalJob:
        with self._lock:
            job = self._jobs.get(job_id)
        if job is None:
            raise DomainError(404, "job_not_found", "This replay status is no longer available. Check saved runs before retrying.")
        return job

    def _set(self, job_id: str, **values: object) -> None:
        with self._lock:
            self._jobs[job_id] = self._jobs[job_id].model_copy(update=values)

    def execute(self, store: DeskStore, archive: LocalArchive, request: HistoricalRunRequest, job_id: str) -> None:
        def progress(done: int, total: int) -> None:
            self._set(job_id, status="running", sessionsRead=done, totalSessions=total,
                      message=f"Checked {done} of {total} scheduled sessions." if done else
                              "Reading the archive up to the first selected session…")

        try:
            self._set(job_id, status="running", message="Reading archive metadata…")
            runs = ENGINE_ADAPTERS[request.engine](archive.path, request, job_id, progress)
            self._set(job_id, message="Saving monthly results…")
            saved = store.save_backtests(runs)
            self._set(job_id, status="completed", message="Monthly results saved.",
                      results=[item.summary for item in saved])
        except (ValueError, DomainError) as exc:
            message = exc.message if isinstance(exc, DomainError) else str(exc)
            self._set(job_id, status="failed", message=message)
        except (OSError, ZstdError):
            self._set(job_id, status="failed", message="The local archive could not be read. Check the file and try again.")
        except Exception:
            logger.exception("Unexpected backtest failure")
            self._set(job_id, status="failed", message="The backtest failed unexpectedly. Check the local server log.")


def pick_archive(store: DeskStore, request: HistoricalRunRequest) -> LocalArchive:
    archive = local_archives(store).get(request.datasetId)
    if archive is None:
        raise DomainError(404, "backtest_dataset_missing", "The selected QQQ archive is no longer available.")
    eligible = {month.month for month in archive.option.months if month.coverage != "outside-range"}
    if any(month not in eligible for month in request.months):
        raise DomainError(422, "backtest_month_unavailable", "Select months within the archive's available date range.")
    return archive
