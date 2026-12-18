import csv
import tempfile
import unittest
from datetime import datetime, timezone
from pathlib import Path
from unittest.mock import patch

from .backtest_jobs import BacktestJobs, DatasetOption, LocalArchive
from .backtests import (
    BacktestCreate, BacktestSession, ClosedTrade, HistoricalRunRequest, HistoricalRunSnapshot, OpeningSettings, StrategySnapshot,
)
from .db import DeskStore, DomainError
from .portfolio import PortfolioBotInput, PortfolioSimulateRequest, simulate_portfolio
from .portfolio_risk import replay_positions
from .quote_sample import find_quote
from .research_plans import LockExperimentRequest, list_experiments, lock_experiment, prepared_experiment


def time(iso: str) -> int:
    return int(datetime.fromisoformat(iso.replace("Z", "+00:00")).timestamp())


def sample_run(month: str, days: tuple[str, ...], pnl: int, unavailable: tuple[str, ...] = ()) -> BacktestCreate:
    sessions = [BacktestSession(date=day, outcome="traded", reason="Sample trade") for day in days]
    sessions.extend(BacktestSession(date=day, outcome="unavailable", reason="Missing bars") for day in unavailable)
    return BacktestCreate(strategy=StrategySnapshot(name="Sample", version="nq-opening-structure-shift-v1", rules="Sample"),
                          dataset="Sample archive", executionNotes="Sample", pnlBasis="net",
                          periodStart=f"{month}-01", periodEnd=f"{month}-28", sessions=sessions,
                          trades=[ClosedTrade(closedAt=f"{day}T14:30:00Z", netPnlCents=pnl) for day in days])


class LockedExperimentTests(unittest.TestCase):
    def test_lock_survives_restart_checks_data_and_can_record_one_result(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder)
            store = DeskStore(path / "test.sqlite", (path,))
            original = HistoricalRunRequest(datasetId="a" * 64, months=["2025-01"], settings=OpeningSettings(contract="NQ"))
            option = DatasetOption(id=original.datasetId, label="Sample", months=[], dataContracts=["NQ"],
                                   archiveSizeBytes=567, archiveModifiedAt="123")
            archive = LocalArchive(path / "data.dbn.zst", option)
            baseline = sample_run("2025-01", ("2025-01-07",), 2000)
            baseline = baseline.model_copy(update={"historical": HistoricalRunSnapshot(
                batchId="batch_test", month="2025-01", request=original, dataContract="NQ",
                archiveSizeBytes=567, archiveModifiedAt="123")})
            saved = store.save_backtest(baseline)
            request = LockExperimentRequest(baselineRunId=saved.summary.id, months=["2025-02"],
                                            hypothesis="Average daily P&L is positive after costs.", minimumValue=10, minimumTrades=1)
            with patch("backend.research_plans.pick_archive", return_value=archive) as select:
                plan = lock_experiment(store, request)
                restarted = DeskStore(path / "test.sqlite", (path,))
                self.assertEqual(list_experiments(restarted), [plan])
                self.assertEqual(prepared_experiment(restarted, plan.experiment.id), (plan, archive))
                select.return_value = LocalArchive(archive.path, option.model_copy(update={"archiveModifiedAt": "999"}))
                with self.assertRaisesRegex(DomainError, "data version"):
                    prepared_experiment(restarted, plan.experiment.id)

            replay = sample_run("2025-02", ("2025-02-07",), 1500)
            replay = replay.model_copy(update={"historical": HistoricalRunSnapshot(
                batchId="batch_test", month="2025-02", request=plan.request, dataContract="NQ",
                archiveSizeBytes=567, archiveModifiedAt="123")})
            jobs = BacktestJobs()
            job = jobs.enqueue(plan.experiment.id)
            with patch("backend.backtest_jobs.select_runner", return_value=lambda *_: [replay]):
                jobs.execute(archive, plan.request, job.id, plan.baseline, plan.experiment, plan.regimeVersion)
            draft_id = jobs.get(job.id).results[0].id
            with self.assertRaisesRegex(DomainError, "result draft"):
                jobs.enqueue(plan.experiment.id)
            draft = jobs.get_draft(draft_id)
            payload = BacktestCreate.model_validate(draft.model_dump(exclude={"summary", "metrics", "simulation"}))
            saved_result = store.save_backtest(payload)
            persisted, = list_experiments(store)
            self.assertTrue(persisted.result.passed)
            self.assertEqual(persisted.result.measuredValue, 15)
            self.assertEqual(persisted.resultRunId, saved_result.summary.id)
            self.assertEqual(saved_result.summary.evidence, "locked_holdout")
            with self.assertRaisesRegex(DomainError, "already has a result"):
                store.save_backtest(payload)

    def test_correlation_uses_common_coverage_and_does_not_impute_missing_weeks(self):
        with tempfile.TemporaryDirectory() as folder:
            store = DeskStore(Path(folder) / "test.sqlite")
            one = store.save_backtest(sample_run("2025-01", ("2025-01-02", "2025-01-06"), 3000,
                                                unavailable=("2025-01-03",)))
            two = store.save_backtest(sample_run("2025-01", ("2025-01-03", "2025-01-07"), -3000,
                                                unavailable=("2025-01-06",)))
            result = simulate_portfolio(store, PortfolioSimulateRequest(
                bots=[PortfolioBotInput(runId=one.summary.id), PortfolioBotInput(runId=two.summary.id)]))
            self.assertEqual(result.correlationMatrix.sampleSessions, [[2, 0], [0, 2]])
            self.assertIsNone(result.correlationMatrix.values[0][1])
            self.assertEqual(result.commonCoveredSessions, 0)
            self.assertIsNone(result.monteCarlo)


class ExecutionAuditTests(unittest.TestCase):
    def test_portfolio_admission_uses_pending_and_live_risk_at_entry(self):
        start = time("2025-01-02T15:00:00Z")

        def trade(offset: int, fill: int, exit_after: int, risk: int, mark=None):
            entry = start + fill
            closed = datetime.fromtimestamp(start + exit_after, timezone.utc).isoformat()
            return {"closedAt": closed, "day": "2025-01-02", "net": 3_000,
                    "position": {"entryAt": entry, "settleAt": start + exit_after,
                                 "reserveAt": start + offset if offset < fill else None,
                                 "risk": risk, "cost": 0, "marks": [mark] if mark else [],
                                 "entryKey": ("NQH5", entry, 1, 20000)}}

        resting = trade(0, 12, 60, 40_000, (start + 16, -35_000))
        overlaps = trade(4, 4, 90, 35_000)
        after_mark = trade(20, 20, 100, 10_000)
        executed, blocked, stats = replay_positions([resting, overlaps, after_mark], daily_limit=30_000, risk_cap=70_000)
        self.assertEqual(executed, [resting])
        self.assertEqual(blocked, 1)
        self.assertEqual(stats.blockedByRiskCap, 1)
        self.assertEqual(stats.markedDrawdownCents, 35_000)
        self.assertEqual(stats.peakPendingOrders, 1)
        self.assertEqual(stats.peakOpenPositions, 1)

    def test_same_timestamp_marks_are_applied_before_daily_admission(self):
        start = time("2025-01-02T15:00:00Z")

        def trade(entry_offset: int, mark: int):
            entry = start + entry_offset
            return {
                "closedAt": "2025-01-02T15:01:00Z", "day": "2025-01-02", "net": 0,
                "position": {"entryAt": entry, "settleAt": start + 60, "reserveAt": None,
                             "risk": 10_000, "cost": 0, "marks": [(start + 10, mark)] if mark else [],
                             "entryKey": ("NQH5", entry, 1, 20000)},
            }

        trades = [trade(0, -35_000), trade(1, 35_000), trade(10, 0)]
        executed, blocked, stats = replay_positions(trades, daily_limit=30_000, risk_cap=40_000)
        self.assertEqual(executed, trades)
        self.assertEqual(blocked, 0)
        self.assertEqual(stats.peakOpenPositions, 3)
        self.assertEqual(stats.markedDrawdownCents, 0)

    def test_quote_audit_requires_an_outright_and_never_uses_future_quotes(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            quotes = root / "execution-quotes"
            quotes.mkdir()
            with (quotes / "NQH5-2025-01-02.csv").open("w", newline="") as stream:
                csv.writer(stream).writerows([
                    ["timestamp", "bid", "ask"], ["2025-01-02T15:00:00Z", "20001", "20001.25"],
                    ["2025-01-02T14:59:59Z", "20000", "20000.25"], ["2025-01-02T14:59:58Z", "20002", "20001"],
                ])
            at = time("2025-01-02T14:59:59Z")
            self.assertEqual(find_quote((root,), "NQH5", at).ask, 20000.25)
            self.assertIsNone(find_quote((root,), "NQ", at))
            self.assertIsNone(find_quote((root,), "NQH5", at + 10))
