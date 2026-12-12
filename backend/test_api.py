import asyncio
import json
import tempfile
from concurrent.futures import ThreadPoolExecutor
from threading import Barrier
import unittest
from pathlib import Path
from typing import Optional

from backend.db import DeskStore, DomainError
from backend.main import app
from backend.models import AccountCreate, AccountUpdate, BotCreate, DataSourceCreate, StrategyCreate
from pydantic import ValidationError


async def call_asgi(method: str, path: str, body: Optional[dict] = None, query: str = "") -> tuple[int, dict]:
    raw_body = json.dumps(body).encode("utf-8") if body is not None else b""
    headers = [(b"content-type", b"application/json")] if body is not None else []
    scope = {
        "type": "http",
        "asgi": {"version": "3.0"},
        "http_version": "1.1",
        "method": method,
        "scheme": "http",
        "path": path,
        "raw_path": path.encode("utf-8"),
        "query_string": query.encode("utf-8"),
        "headers": headers,
        "client": ("127.0.0.1", 12345),
        "server": ("127.0.0.1", 8000),
    }
    sent = False
    status_code = 500
    chunks: list[bytes] = []

    async def receive():
        nonlocal sent
        if not sent:
            sent = True
            return {"type": "http.request", "body": raw_body, "more_body": False}
        return {"type": "http.disconnect"}

    async def send(message):
        nonlocal status_code
        if message["type"] == "http.response.start":
            status_code = message["status"]
        elif message["type"] == "http.response.body":
            chunks.append(message.get("body", b""))

    await app(scope, receive, send)
    payload = json.loads(b"".join(chunks).decode("utf-8"))
    return status_code, payload


class DeskStoreTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.db_path = Path(self.tmp.name) / "test.db"
        self.store = DeskStore(db_path=self.db_path, data_roots=(Path(self.tmp.name),))

    def tearDown(self):
        self.tmp.cleanup()

    def test_starts_completely_empty_with_zero_fake_data(self):
        state = self.store.get_state()
        self.assertEqual(state.accounts, [])
        self.assertEqual(state.strategies, [])
        self.assertEqual(state.bots, [])
        self.assertEqual(state.dataSources, [])
        self.assertEqual(state.summary.totalAccounts, 0)
        self.assertEqual(state.summary.totalBots, 0)

    def test_account_strategy_bot_lifecycle_and_kill_switch_invariants(self):
        acc = self.store.create_account(
            AccountCreate(
                name="Topstep 50K #1",
                category="prop_eval",
                firm="Topstep",
                startingBalance=50_000,
                dailyLossLimit=1_000,
                trailingDrawdownLimit=2_000,
                drawdownMode="eod",
                profitTarget=3_000,
                maxContracts=2,
            )
        )
        self.assertIsNone(acc.currentBalance)
        self.assertIsNone(acc.dailyPnl)
        self.assertEqual(acc.connectionStatus, "disconnected")
        self.assertEqual(acc.killSwitch, "armed")

        strat = self.store.create_strategy(
            StrategyCreate(
                code="orb-nq",
                name="NQ Opening Range Breakout",
                instruments=["nq", "es"],
                timeframe="1m",
                direction="both",
                parameters={"stopPoints": 8, "targetPoints": 16},
            )
        )
        self.assertEqual(strat.code, "ORB-NQ")
        self.assertEqual(strat.instruments, ["NQ", "ES"])

        # Reject bot exceeding account contract cap
        with self.assertRaises(DomainError) as ctx:
            self.store.create_bot(
                BotCreate(
                    code="bot-1",
                    name="NQ ORB Bot",
                    accountId=acc.id,
                    strategyId=strat.id,
                    symbol="NQ",
                    maxContracts=5,
                )
            )
        self.assertEqual(ctx.exception.status_code, 400)

        bot = self.store.create_bot(
            BotCreate(
                code="bot-1",
                name="NQ ORB Bot",
                accountId=acc.id,
                strategyId=strat.id,
                symbol="NQ",
                maxContracts=2,
            )
        )
        self.assertEqual(bot.status, "stopped")

        armed = self.store.command_bot(bot.id, "arm")
        self.assertEqual(armed.status, "armed")

        # Latch kill switch halts all bots on account
        latched = self.store.latch_account_kill_switch(acc.id)
        self.assertEqual(latched.killSwitch, "latched")
        state = self.store.get_state()
        self.assertEqual(state.bots[0].status, "halted")

        # Cannot arm bot while kill switch is latched
        with self.assertRaises(DomainError) as ctx:
            self.store.command_bot(bot.id, "arm")
        self.assertEqual(ctx.exception.status_code, 409)

        # Reset kill switch keeps bot halted until explicitly re-armed
        reset = self.store.reset_account_kill_switch(acc.id)
        self.assertEqual(reset.killSwitch, "armed")
        self.assertEqual(self.store.get_state().bots[0].status, "halted")

        # Force disconnect removes account and linked bots cleanly
        with self.assertRaises(DomainError) as ctx:
            self.store.delete_account(acc.id, force=False)
        self.assertEqual(ctx.exception.status_code, 409)

        self.store.delete_account(acc.id, force=True)
        final = self.store.get_state()
        self.assertEqual(final.accounts, [])
        self.assertEqual(final.bots, [])

    def test_commands_check_risk_and_reject_unsupported_activation(self):
        account = self.store.create_account(AccountCreate(
            name="Account", category="personal", firm="Firm", startingBalance=1000, maxContracts=2,
        ))
        strategy = self.store.create_strategy(StrategyCreate(code="NQ", name="Strategy", instruments=["NQ"]))
        payload = dict(name="Bot", accountId=account.id, strategyId=strategy.id, symbol="NQ", maxContracts=2)
        bot = self.store.create_bot(BotCreate(code="B1", **payload))
        with self.assertRaises(DomainError):
            self.store.command_bot(bot.id, "pause")
        self.store.command_bot(bot.id, "arm")
        with self.assertRaises(DomainError):
            self.store.delete_bot(bot.id)
        self.store.update_account(account.id, AccountUpdate(maxContracts=1))
        self.assertEqual(self.store.get_state().bots[0].status, "halted")
        with self.assertRaises(DomainError) as blocked:
            self.store.command_bot(bot.id, "arm")
        self.assertEqual(blocked.exception.code, "contracts_exceed_account_limit")
        paper = self.store.create_bot(BotCreate(code="B2", mode="paper", **dict(payload, maxContracts=1)))
        with self.assertRaises(DomainError) as blocked:
            self.store.command_bot(paper.id, "arm")
        self.assertEqual(blocked.exception.code, "execution_unavailable")

    def test_latch_and_arm_from_independent_connections(self):
        account = self.store.create_account(AccountCreate(
            name="Account", category="personal", firm="Firm", startingBalance=1000,
        ))
        strategy = self.store.create_strategy(StrategyCreate(code="NQ", name="Strategy", instruments=["NQ"]))
        bot = self.store.create_bot(BotCreate(
            code="B1", name="Bot", accountId=account.id, strategyId=strategy.id, symbol="NQ",
        ))
        second = DeskStore(db_path=self.db_path, data_roots=(Path(self.tmp.name),))
        barrier = Barrier(2)

        def arm():
            barrier.wait(timeout=2)
            try:
                second.command_bot(bot.id, "arm")
            except DomainError as exc:
                self.assertEqual(exc.code, "kill_switch_latched")

        with ThreadPoolExecutor(max_workers=1) as pool:
            pending = pool.submit(arm)
            barrier.wait(timeout=2)
            self.store.latch_account_kill_switch(account.id)
            pending.result(timeout=3)
        state = self.store.get_state()
        self.assertEqual(state.accounts[0].killSwitch, "latched")
        self.assertEqual(state.bots[0].status, "halted")
        with self.assertRaises(DomainError):
            self.store.command_bot(bot.id, "stop")
        self.store.clear_audit_log()
        self.assertEqual(len(self.store.get_state().events), 1)
        with self.store._conn(write=False) as conn:
            self.assertGreater(conn.execute("SELECT COUNT(*) FROM audit_events").fetchone()[0], 1)

    def test_scan_rejects_escaping_paths_and_empty_is_not_ready(self):
        folder = Path(self.tmp.name) / "empty"
        folder.mkdir()
        ds = self.store.create_data_source(DataSourceCreate(name="Empty", path=str(folder)))
        self.assertEqual(ds.status, "empty")
        (folder / "outside").symlink_to(Path(self.tmp.name).parent, target_is_directory=True)
        self.assertEqual(self.store.rescan_data_source(ds.id).status, "scan_incomplete")
        with self.assertRaises(DomainError):
            self.store.create_data_source(DataSourceCreate(name="Escape", path=str(folder / "outside")))
        with self.assertRaises(ValidationError):
            DataSourceCreate(name="Blank", path=" ")
        with self.assertRaises(ValidationError):
            AccountUpdate(name=None)
        with self.assertRaises(ValidationError):
            AccountUpdate(startingBalance=float("inf"))

    def test_databento_real_path_scanning_and_disconnect(self):
        data_dir = Path(self.tmp.name) / "databento_nq"
        data_dir.mkdir()
        (data_dir / "glbx-mdp3-20250101.ohlcv-1m.dbn.zst").write_bytes(b"0" * 1024)
        (data_dir / "es-20250101.parquet").write_bytes(b"1" * 2048)

        ds = self.store.create_data_source(
            DataSourceCreate(
                name="CME NQ/ES 1m",
                provider="databento",
                path=str(data_dir),
                symbols=["nq", "es"],
                schemaType="ohlcv-1m",
            )
        )
        self.assertEqual(ds.status, "invalid")
        self.assertEqual(ds.fileCount, 2)
        self.assertEqual(ds.totalBytes, 3072)
        self.assertEqual(ds.detectedFormats, [".dbn.zst", ".parquet"])

        self.store.delete_data_source(ds.id)
        self.assertEqual(self.store.get_state().dataSources, [])
        # Local files untouched on disk
        self.assertTrue((data_dir / "es-20250101.parquet").exists())

    def test_missing_databento_path_reports_path_missing(self):
        missing = Path(self.tmp.name) / "does_not_exist"
        ds = self.store.create_data_source(
            DataSourceCreate(
                name="Unmounted Archive",
                provider="databento",
                path=str(missing),
                symbols=["NQ"],
                schemaType="ohlcv-1m",
            )
        )
        self.assertEqual(ds.status, "path_missing")
        self.assertEqual(ds.fileCount, 0)


class FastApiRouteTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.db_path = Path(self.tmp.name) / "api_test.db"
        app.state.store = DeskStore(db_path=self.db_path, data_roots=(Path(self.tmp.name),))

    def tearDown(self):
        self.tmp.cleanup()

    def test_holdout_freezes_saved_settings_validates_months_and_persists_both_periods(self):
        from unittest.mock import patch
        from backend.backtest_jobs import BacktestJobs, DatasetOption, LocalArchive, MonthCoverage
        from backend.backtests import BacktestSession, HistoricalRunRequest, HistoricalRunSnapshot, OpeningSettings
        from backend.nq_structure_shift import build_run

        settings = OpeningSettings(contract="MNQ", allowProxy=True, entryConfirmation="ifvg_only",
                                   timedExit="09:50", riskPercent=1.5, feeCentsPerContractPerSide=77)
        tuning = HistoricalRunRequest(datasetId="a" * 64, months=["2026-01", "2026-03"], settings=settings)
        path = Path(self.tmp.name) / "local.dbn.zst"
        snapshot = HistoricalRunSnapshot(batchId="tune", month=tuning.months[0], request=tuning,
                                         archiveSizeBytes=10, archiveModifiedAt="123", dataContract="NQ")
        old_session = BacktestSession(date="2026-01-05", outcome="skipped", reason="No setup.")
        saved = app.state.store.save_backtest(build_run(path, tuning.months, settings, [], [old_session], snapshot))
        endpoint = f"/api/backtests/{saved.summary.id}/holdout"
        archive = LocalArchive(path, DatasetOption(id=tuning.datasetId, label=path.name, dataContracts=["NQ"],
                               archiveSizeBytes=10, archiveModifiedAt="123",
                               months=[MonthCoverage(month="2026-04", coverage="in-range")]))

        def runner(data_path, request, job_id, progress):
            self.assertEqual(data_path, path)
            self.assertEqual(request, tuning.model_copy(update={"months": ["2026-04"]}))
            run_snapshot = snapshot.model_copy(update={"batchId": job_id, "month": "2026-04", "request": request})
            test_session = BacktestSession(date="2026-04-01", outcome="skipped", reason="No setup.")
            return [build_run(path, request.months, request.settings, [], [test_session], run_snapshot)]

        with patch("backend.main.BACKTEST_JOBS", BacktestJobs()), \
                patch("backend.main.select_runner", return_value=runner), \
                patch("backend.backtest_jobs.select_runner", return_value=runner), \
                patch("backend.main.pick_archive", return_value=archive) as pick:
            for month in ("2026-02", "2026-03"):
                status, result = asyncio.run(call_asgi("POST", endpoint, {"months": [month]}))
                self.assertEqual((status, result["code"]), (422, "invalid_holdout_period"))
            status, _ = asyncio.run(call_asgi("POST", endpoint, {"months": ["2026-04", "2026-04"]}))
            self.assertEqual(status, 422)
            pick.assert_not_called()

            pick.return_value = LocalArchive(path, archive.option.model_copy(update={"archiveModifiedAt": "456"}))
            status, result = asyncio.run(call_asgi("POST", endpoint, {"months": ["2026-04"]}))
            self.assertEqual((status, result["code"]), (409, "tuning_archive_changed"))
            pick.return_value = archive
            status, queued = asyncio.run(call_asgi("POST", endpoint, {"months": ["2026-04"]}))
            self.assertEqual(status, 202, queued)
            self.assertEqual(queued["phase"], "queued")
            status, completed = asyncio.run(call_asgi("GET", f"/api/backtests/jobs/{queued['id']}"))
            self.assertEqual((status, completed["status"]), (200, "completed"), completed)
            self.assertEqual(completed["phase"], "completed")
            draft = completed["results"][0]["id"]
            status, result = asyncio.run(call_asgi("POST", f"/api/backtests/drafts/{draft}/save"))
            self.assertEqual(status, 201, result)

        restarted_store = DeskStore(db_path=self.db_path)
        persisted = restarted_store.get_backtest(result["summary"]["id"])
        self.assertEqual(persisted.historical.request.settings, tuning.settings)
        self.assertEqual(persisted.historical.request.months, ["2026-04"])
        self.assertEqual(persisted.historical.holdoutBaseline.runId, saved.summary.id)
        self.assertEqual(persisted.historical.holdoutBaseline.months, ["2026-01", "2026-03"])
        self.assertEqual(persisted.historical.holdoutBaseline.coveredSessions, 1)

    def test_backtests_import_keep_rules_and_save_repeatable_simulation(self):
        request = {
            "strategy": {
                "name": "Test Fixture", "version": "test-only", "parameters": {"maxTrades": 3},
                "rules": "Check saved run metadata.",
            },
            "dataset": "Test fixture only",
            "periodStart": "2025-01-02", "periodEnd": "2025-01-02",
            "executionNotes": "Fixture net amounts already include costs.",
            "tradeCsv": "closed_at,net_pnl,symbol,reason\n"
                        "2025-01-02T12:00:00Z,-3,NQ,Exit\n"
                        "2025-01-02T11:00:00Z,10.00,NQ,Exit\n"
                        "2025-01-02T12:01:00Z,-6.12,NQ,Exit\n",
        }
        status, saved = asyncio.run(call_asgi("POST", "/api/backtests/import", request))
        self.assertEqual(status, 201, saved)
        self.assertEqual(saved["summary"]["netPnlCents"], 88)
        self.assertEqual(saved["summary"]["maxDrawdownCents"], 912)
        self.assertEqual(saved["strategy"], request["strategy"])
        path = f"/api/backtests/{saved['summary']['id']}"
        status, result = asyncio.run(call_asgi("POST", f"{path}/monte-carlo", {"trials": 100, "seed": 9}))
        self.assertEqual(status, 200, result)
        self.assertEqual(sum(item["count"] for item in result["bins"]), 100)
        self.assertEqual(result, asyncio.run(call_asgi("POST", f"{path}/monte-carlo", {"trials": 100, "seed": 9}))[1])
        app.state.store = DeskStore(db_path=self.db_path, data_roots=(Path(self.tmp.name),))
        self.assertEqual(asyncio.run(call_asgi("GET", path))[1]["simulation"], result)
        self.assertEqual(asyncio.run(call_asgi("GET", "/api/backtests"))[1], [saved["summary"]])
        request["tradeCsv"] = "closed_at,net_pnl\n2025-01-02T09:00:00,2.001"
        status, error = asyncio.run(call_asgi("POST", "/api/backtests/import", request))
        self.assertEqual((status, error["code"]), (422, "invalid_trade_log"))
        self.assertEqual(len(asyncio.run(call_asgi("GET", "/api/backtests"))[1]), 1)

    def test_end_to_end_http_desk_workflow(self):
        status, health = asyncio.run(call_asgi("GET", "/api/health"))
        self.assertEqual(status, 200)
        self.assertEqual(health, {"status": "ok"})

        status, initial = asyncio.run(call_asgi("GET", "/api/desk"))
        self.assertEqual(status, 200)
        self.assertEqual(initial["summary"]["totalAccounts"], 0)

        # Create prop account
        status, state = asyncio.run(
            call_asgi(
                "POST",
                "/api/accounts",
                {
                    "name": "Apex 50K PA",
                    "category": "prop_funded",
                    "firm": "Apex",
                    "startingBalance": 50000,
                    "dailyLossLimit": 1000,
                    "trailingDrawdownLimit": 2500,
                    "drawdownMode": "intraday",
                    "maxContracts": 3,
                },
            )
        )
        self.assertEqual(status, 201)
        acc_id = state["accounts"][0]["id"]

        # Create strategy
        status, state = asyncio.run(
            call_asgi(
                "POST",
                "/api/strategies",
                {
                    "code": "LDN-SWEEP",
                    "name": "London Sweep & Reclaim",
                    "instruments": ["NQ", "ES"],
                    "timeframe": "1m",
                    "direction": "both",
                },
            )
        )
        self.assertEqual(status, 201)
        strat_id = state["strategies"][0]["id"]

        # Deploy bot & arm it
        status, state = asyncio.run(
            call_asgi(
                "POST",
                "/api/bots",
                {
                    "code": "BOT-01",
                    "name": "Apex NQ Bot",
                    "accountId": acc_id,
                    "strategyId": strat_id,
                    "symbol": "NQ",
                    "maxContracts": 2,
                    "mode": "backtest_only",
                },
            )
        )
        self.assertEqual(status, 201)
        bot_id = state["bots"][0]["id"]

        status, state = asyncio.run(call_asgi("POST", f"/api/bots/{bot_id}/command", {"action": "arm"}))
        self.assertEqual(status, 200)
        self.assertEqual(state["bots"][0]["status"], "armed")

        # Global emergency stop latches kill switch and halts bot
        status, state = asyncio.run(call_asgi("POST", "/api/emergency-stop"))
        self.assertEqual(status, 200)
        self.assertEqual(state["accounts"][0]["killSwitch"], "latched")
        self.assertEqual(state["bots"][0]["status"], "halted")

        # Arming fails with 409 while latched
        status, err = asyncio.run(call_asgi("POST", f"/api/bots/{bot_id}/command", {"action": "arm"}))
        self.assertEqual(status, 409)
        self.assertEqual(err["code"], "kill_switch_latched")

        # Connect Databento path and disconnect
        data_dir = Path(self.tmp.name) / "db_data"
        data_dir.mkdir()
        (data_dir / "nq.dbn.zst").write_bytes(b"abc")
        status, state = asyncio.run(
            call_asgi(
                "POST",
                "/api/data-sources",
                {
                    "name": "NQ Archive",
                    "provider": "databento",
                    "path": str(data_dir),
                    "symbols": ["NQ"],
                    "schemaType": "ohlcv-1m",
                },
            )
        )
        self.assertEqual(status, 201)
        ds_id = state["dataSources"][0]["id"]
        self.assertEqual(state["dataSources"][0]["fileCount"], 1)

        status, state = asyncio.run(call_asgi("DELETE", f"/api/data-sources/{ds_id}"))
        self.assertEqual(status, 200)
        self.assertEqual(state["dataSources"], [])

        # Force disconnect account cleans up bot
        status, state = asyncio.run(call_asgi("DELETE", f"/api/accounts/{acc_id}", query="force=true"))
        self.assertEqual(status, 200)
        self.assertEqual(state["accounts"], [])
        self.assertEqual(state["bots"], [])

    def test_delete_and_clear_backtests(self):
        payload = {
            "strategy": {"name": "NQ Test", "version": "v1", "parameters": {}, "rules": "Test rules"},
            "dataset": "Test dataset",
            "periodStart": "2025-01-01",
            "periodEnd": "2025-01-31",
            "executionNotes": "Test notes",
            "trades": [{"closedAt": "2025-01-02T14:45:00Z", "netPnlCents": 100}],
        }
        status, run1 = asyncio.run(call_asgi("POST", "/api/backtests", payload))
        self.assertEqual(status, 201)
        status, run2 = asyncio.run(call_asgi("POST", "/api/backtests", payload))
        self.assertEqual(status, 201)

        status, remaining = asyncio.run(call_asgi("DELETE", f"/api/backtests/{run1['summary']['id']}"))
        self.assertEqual(status, 200)
        self.assertEqual([r["id"] for r in remaining], [run2["summary"]["id"]])

        status, cleared = asyncio.run(call_asgi("DELETE", "/api/backtests"))
        self.assertEqual(status, 200)
        self.assertEqual(cleared, [])

        # save_simulation on a missing/deleted run returns 404
        from backend.backtests import SimulationResult
        with self.assertRaises(DomainError) as missing:
            app.state.store.save_simulation(
                run1["summary"]["id"],
                SimulationResult(trials=100, seed=1, medianDrawdownCents=0, p95DrawdownCents=0, worstSampledDrawdownCents=0, bins=[]),
            )
        self.assertEqual(missing.exception.status_code, 404)

    def test_draft_backtest_lifecycle_strategy_catalog_and_blueprint(self):
        from backend.backtests import BacktestCreate, ClosedTrade, HistoricalRunRequest, HistoricalRunSnapshot
        from backend.main import BACKTEST_JOBS

        BACKTEST_JOBS.clear_drafts()
        self.addCleanup(BACKTEST_JOBS.clear_drafts)

        # Options expose isolated strategy catalog and blueprint endpoint works
        from unittest.mock import patch
        with patch("backend.backtest_jobs.lean_available", return_value=False):
            status, opts = asyncio.run(call_asgi("GET", "/api/backtests/options"))
        self.assertEqual(status, 200)
        ids = {item["id"]: item for item in opts["strategies"]}
        self.assertIn("nq-opening-structure-shift-v1", ids)
        self.assertTrue(ids["nq-opening-structure-shift-v1"]["runnable"])
        self.assertNotIn("qqq-opening-structure-shift-v1", ids)

        status, bp = asyncio.run(call_asgi("GET", "/api/backtests/blueprint"))
        self.assertEqual(status, 200)
        self.assertEqual(bp["path"], "docs/strategy-engine-log.md")
        self.assertIn("Copy-Paste Prompt", bp["markdown"])

        # Reject unknown strategy before launching a job
        status, bad = asyncio.run(call_asgi("POST", "/api/backtests/jobs", {
            "engine": "primus-python", "strategy": "unknown-strat", "datasetId": "a" * 64, "months": ["2025-01"],
        }))
        self.assertEqual(status, 422)
        self.assertEqual(bad["code"], "unknown_strategy")

        self.assertEqual(
            {engine["id"]: engine["available"] for engine in opts["engines"]},
            {"primus-python": True, "lumibot": False, "lean": False},
        )
        for engine in ("lumibot", "lean"):
            with self.subTest(engine=engine):
                with patch("backend.backtest_jobs.lean_available", return_value=False):
                    status, unavailable = asyncio.run(call_asgi("POST", "/api/backtests/jobs", {
                        "engine": engine, "datasetId": "a" * 64, "months": ["2025-01"],
                    }))
                self.assertEqual(status, 422)
                self.assertEqual(unavailable["code"], "backtest_engine_unavailable")

        # Seed two draft runs sharing a batch -> SQLite remains empty until explicit Save
        req = HistoricalRunRequest(datasetId="a" * 64, months=["2025-01", "2025-02"])
        p1 = BacktestCreate(
            strategy={"name": "NQ Test", "version": "nq-opening-structure-shift-v1", "parameters": {}, "rules": "Rules"},
            dataset="Test archive", periodStart="2025-01-01", periodEnd="2025-01-31", executionNotes="Notes",
            pnlBasis="net",
            historical=HistoricalRunSnapshot(batchId="batch_demo", month="2025-01", request=req, archiveSizeBytes=10, archiveModifiedAt="1"),
            trades=[
                {"closedAt": "2025-01-02T14:45:00Z", "netPnlCents": 100, "grossPnlCents": 102},
                {"closedAt": "2025-01-03T14:45:00Z", "netPnlCents": -40, "grossPnlCents": -38},
            ],
        )
        p2 = p1.model_copy(update={
            "periodStart": "2025-02-01", "periodEnd": "2025-02-28",
            "historical": HistoricalRunSnapshot(batchId="batch_demo", month="2025-02", request=req, archiveSizeBytes=10, archiveModifiedAt="1"),
            "trades": [ClosedTrade(closedAt="2025-02-03T14:45:00Z", netPnlCents=50, grossPnlCents=52)],
        })
        drafts = BACKTEST_JOBS._store_drafts([p1, p2])
        self.assertEqual(len(drafts), 2)
        self.assertFalse(drafts[0].summary.saved)

        status, saved_before = asyncio.run(call_asgi("GET", "/api/backtests"))
        self.assertEqual(status, 200)
        self.assertEqual(saved_before, [])

        status, draft_list = asyncio.run(call_asgi("GET", "/api/backtests/drafts"))
        self.assertEqual(status, 200)
        self.assertEqual(len(draft_list), 2)

        # Preview Monte Carlo on draft 1 without saving
        d1_id = drafts[0].summary.id
        d2_id = drafts[1].summary.id
        status, sim = asyncio.run(call_asgi("POST", f"/api/backtests/drafts/{d1_id}/monte-carlo", {"trials": 100, "seed": 7}))
        self.assertEqual(status, 200)
        self.assertEqual(sim["seed"], 7)

        # Save draft 1 -> persists with simulation, removed from drafts
        status, saved_one = asyncio.run(call_asgi("POST", f"/api/backtests/drafts/{d1_id}/save", query="includeReplay=false"))
        self.assertEqual(status, 201)
        self.assertTrue(saved_one["summary"]["saved"])
        self.assertTrue(saved_one["summary"]["id"].startswith("run_"))
        self.assertEqual(saved_one["simulation"]["seed"], 7)
        status, reloaded = asyncio.run(call_asgi("GET", "/api/backtests/" + saved_one["summary"]["id"],
                                                query="includeReplay=false"))
        self.assertEqual(status, 200)
        self.assertEqual(reloaded, saved_one)

        status, remaining_drafts = asyncio.run(call_asgi("GET", "/api/backtests/drafts"))
        self.assertEqual([d["id"] for d in remaining_drafts], [d2_id])

        # Discard draft 2 -> never saved to SQLite
        status, after_discard = asyncio.run(call_asgi("DELETE", f"/api/backtests/drafts/{d2_id}"))
        self.assertEqual(status, 200)
        self.assertEqual(after_discard, [])

        status, saved_final = asyncio.run(call_asgi("GET", "/api/backtests"))
        self.assertEqual(len(saved_final), 1)
        self.assertEqual(saved_final[0]["id"], saved_one["summary"]["id"])

        # Batch save persists remaining drafts together
        b_drafts = BACKTEST_JOBS._store_drafts([p1, p2])
        self.assertEqual(len(b_drafts), 2)
        status, batch_saved = asyncio.run(call_asgi("POST", "/api/backtests/drafts/batch/batch_demo/save"))
        self.assertEqual(status, 201)
        self.assertEqual(len(batch_saved), 2)
        status, empty_drafts = asyncio.run(call_asgi("GET", "/api/backtests/drafts"))
        self.assertEqual(empty_drafts, [])


if __name__ == "__main__":
    unittest.main()
