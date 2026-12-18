import asyncio
import tempfile
import unittest
from datetime import date, timedelta
from pathlib import Path
from unittest import mock

from pydantic import ValidationError

from . import market_regime, portfolio, research_loop
from .backtests import (
    BacktestCreate,
    BacktestSession,
    ClosedTrade,
    HtfSettings,
    MacroSettings,
    OpeningSettings,
    QuadrantSettings,
    StrategySnapshot,
    normalize_allowed_regimes,
    summarize_run_settings,
)
from .db import DeskStore
from .main import app
from .market_regime import RegimeCache, SessionRegime, session_regime_gate
from .portfolio import PortfolioBotInput, PortfolioSimulateRequest, simulate_portfolio
from .research_loop import (
    ResearchEvaluateRequest,
    audit_all_runs,
    delete_experiment,
    evaluate_and_log,
    evaluate_run_against_gates,
    get_research_log,
)
from .test_api import call_asgi


def _make_fake_regime_cache(days: list[tuple[str, str]]) -> RegimeCache:
    sessions = []
    for d, reg in days:
        vol = "high" if reg.startswith("high_") else "low"
        trend = "trend" if reg.endswith("_trend") else "chop"
        sessions.append(
            SessionRegime(
                date=d,
                asOfDate=d,
                regime=reg,  # type: ignore[arg-type]
                volatility=vol,  # type: ignore[arg-type]
                trend=trend,  # type: ignore[arg-type]
                bias="bull",
                atr20Pct=1.5 if vol == "high" else 0.7,
                volBaselinePct=1.0,
                efficiency20=0.45 if trend == "trend" else 0.15,
            )
        )
    return RegimeCache(
        sourceArchive="synthetic.dbn.zst",
        through=date.fromisoformat(days[-1][0]),
        sessions=sessions,
    )


def _save_synthetic_run(
    store: DeskStore,
    *,
    name: str,
    version: str,
    trades: list[tuple[str, int, str]],
    params: dict,
) -> str:
    """Create and persist a compact synthetic BacktestCreate run."""
    bt_trades = [
        ClosedTrade(
            closedAt=f"{day}T{ts}Z",
            sessionDate=day,
            netPnlCents=pnl,
            grossPnlCents=pnl + 224,
            symbol="MNQ",
            reason="Synthetic trade",
            replay=None,
        )
        for day, pnl, ts in trades
    ]
    unique_days = sorted({d for d, _, _ in trades})
    sessions = [
        BacktestSession(date=d, outcome="traded", reason="Synthetic session")
        for d in unique_days
    ]
    payload = BacktestCreate(
        strategy=StrategySnapshot(
            name=name,
            version=version,
            rules="Synthetic test rules",
            parameters=params,
        ),
        dataset="synthetic.dbn.zst",
        periodStart=unique_days[0],
        periodEnd=unique_days[-1],
        executionNotes="Synthetic execution",
        pnlBasis="net",
        trades=bt_trades,
        sessions=sessions,
    )
    detail = store.save_backtest(payload)
    return detail.summary.id


class Phase1RegimeGateTests(unittest.TestCase):
    def test_normalize_allowed_regimes_canonical_and_collapse(self):
        self.assertIsNone(normalize_allowed_regimes(None))
        with self.assertRaises(ValueError):
            normalize_allowed_regimes("")
        with self.assertRaises(ValueError):
            normalize_allowed_regimes([])
        # All 4 collapses to None (unrestricted)
        self.assertIsNone(
            normalize_allowed_regimes(["high_vol_chop", "low_vol_trend", "low_vol_chop", "high_vol_trend"])
        )
        # Canonical ordering & deduplication
        self.assertEqual(
            normalize_allowed_regimes(["high_vol_trend", "low_vol_trend", "high_vol_trend"]),
            "low_vol_trend,high_vol_trend",
        )
        self.assertEqual(
            normalize_allowed_regimes(" high_vol_chop , low_vol_trend "),
            "low_vol_trend,high_vol_chop",
        )
        with self.assertRaises(ValueError):
            normalize_allowed_regimes("invalid_regime_box")

    def test_all_strategy_settings_accept_allowed_regimes(self):
        op = OpeningSettings(allowedRegimes=["high_vol_chop"])
        self.assertEqual(op.allowedRegimes, "high_vol_chop")

        mac = MacroSettings(allowedRegimes=["low_vol_trend", "high_vol_trend"])
        self.assertEqual(mac.allowedRegimes, "low_vol_trend,high_vol_trend")

        htf = HtfSettings(keyMinutes=60, structureMinutes=5, entryMinutes=1, allowedRegimes=["high_vol_chop"])
        self.assertEqual(htf.allowedRegimes, "high_vol_chop")

        quad = QuadrantSettings(
            keyMinutes=1440,
            structureMinutes=1,
            entryMinutes=1,
            minWickPct=35,
            minWickPoints=10,
            quadrantTarget="opposite",
            allowedRegimes=["high_vol_chop"],
        )
        self.assertEqual(quad.allowedRegimes, "high_vol_chop")

        label = summarize_run_settings(op.model_dump())
        self.assertIn("Regime:", label)
        self.assertIn("High-Vol Chop", label)

        with self.assertRaises(ValidationError):
            OpeningSettings(allowedRegimes="bogus_box")

    def test_session_regime_gate_allows_and_blocks(self):
        cache = _make_fake_regime_cache([
            ("2024-01-02", "low_vol_trend"),
            ("2024-01-03", "low_vol_chop"),
        ])
        reason = session_regime_gate("low_vol_trend,high_vol_trend", "2024-01-02", cache=cache)
        self.assertIsNone(reason)

        reason2 = session_regime_gate("low_vol_trend,high_vol_trend", "2024-01-03", cache=cache)
        self.assertIsNotNone(reason2)
        self.assertIn("Low-Vol Chop", reason2 or "")

        reason3 = session_regime_gate(None, "2024-01-03", cache=cache)
        self.assertIsNone(reason3)


class Phase2PortfolioTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.db_path = Path(self.tmp.name) / "test.db"
        self.store = DeskStore(db_path=self.db_path, data_roots=(Path(self.tmp.name),))
        app.state.store = self.store

        # Build 40 weekdays spanning IS (2022) and OOS (2023)
        self.days: list[str] = []
        d = date(2022, 11, 1)
        while len(self.days) < 20:
            if d.weekday() < 5:
                self.days.append(d.isoformat())
            d += timedelta(days=1)
        d = date(2023, 1, 3)
        while len(self.days) < 40:
            if d.weekday() < 5:
                self.days.append(d.isoformat())
            d += timedelta(days=1)

        # Assign alternating regimes so Trend & Chop bots stay separated
        self.regime_pairs = [
            (day, "low_vol_trend" if i % 2 == 0 else "high_vol_chop")
            for i, day in enumerate(self.days)
        ]
        self.fake_cache = _make_fake_regime_cache(self.regime_pairs)

        # Bot A: wins strongly on even days (Trend), loses on odd days (Chop)
        bot_a_trades = [
            (day, 60_000 if i % 2 == 0 else -40_000, "14:00:00")
            for i, day in enumerate(self.days)
        ]
        # Bot B: opposite pattern -> loses on even days (Trend), wins on odd days (Chop)
        bot_b_trades = [
            (day, -30_000 if i % 2 == 0 else 50_000, "15:00:00")
            for i, day in enumerate(self.days)
        ]

        self.run_a = _save_synthetic_run(
            self.store,
            name="Trend Specialist Bot",
            version="nq-es-ny-smt-reversal-v1",
            trades=bot_a_trades,
            params={"targetR": 3, "smtMode": "required"},
        )
        self.run_b = _save_synthetic_run(
            self.store,
            name="Chop Fade Bot",
            version="nq-rejection-quadrant-v1",
            trades=bot_b_trades,
            params={"keyMinutes": 1440, "quadrantTarget": "opposite"},
        )

    def tearDown(self):
        self.tmp.cleanup()

    def test_regime_routing_weights_correlation_and_daily_cap(self):
        with mock.patch.object(portfolio, "load_regime_cache", return_value=self.fake_cache):
            # 1. Regime-routed portfolio: Bot A only on Trend, Bot B only on Chop (weight 0.5)
            req = PortfolioSimulateRequest(
                bots=[
                    PortfolioBotInput(runId=self.run_a, weight=1.0, allowedRegimes=["low_vol_trend"]),
                    PortfolioBotInput(runId=self.run_b, weight=0.5, allowedRegimes=["high_vol_chop"]),
                ],
                startingBalanceUsd=50_000,
                dailyLossLimitUsd=1_000,
                monteCarloTrials=200,
                seed=7,
            )
            res = simulate_portfolio(self.store, req)
            # 20 Trend trades * $600 + 20 Chop trades * $250 = $12,000 + $5,000 = $17,000
            self.assertEqual(res.tradeCount, 40)
            self.assertEqual(res.netPnlCents, 1_700_000)
            self.assertEqual(res.blockedByDailyLimit, 0)
            self.assertEqual(res.inSample.trades, 20)
            self.assertEqual(res.outOfSample.trades, 20)
            self.assertGreater(res.inSample.netPnlCents, 0)
            self.assertGreater(res.outOfSample.netPnlCents, 0)
            # Deterministic Monte Carlo with same seed
            res2 = simulate_portfolio(self.store, req)
            self.assertEqual(res.monteCarlo, res2.monteCarlo)

            # 2. Daily loss limit test: Bot A (loses -$400 at 14:00) blocks Bot B at 15:00 when daily cap is $300
            req_cap = PortfolioSimulateRequest(
                bots=[
                    PortfolioBotInput(runId=self.run_a, weight=1.0, allowedRegimes=None),
                    PortfolioBotInput(runId=self.run_b, weight=1.0, allowedRegimes=None),
                ],
                startingBalanceUsd=50_000,
                dailyLossLimitUsd=300,
                monteCarloTrials=100,
                seed=7,
            )
            res_cap = simulate_portfolio(self.store, req_cap)
            # On all 20 odd days, Bot A loses -$400 at 14:00 which breaches the -$300 daily cap -> Bot B blocked!
            self.assertEqual(res_cap.blockedByDailyLimit, 20)
            # Correlation between un-gated opposite bots should be strongly negative (< -0.5)
            corr_01 = res_cap.correlationMatrix.values[0][1]
            self.assertIsNotNone(corr_01)
            self.assertLess(corr_01, -0.5)

            # 3. API endpoint check
            status, payload = asyncio.run(
                call_asgi("POST", "/api/portfolio/simulate", req.model_dump(mode="json"))
            )
            self.assertEqual(status, 200)
            self.assertEqual(payload["tradeCount"], 40)
            self.assertEqual(payload["netPnlCents"], 1_700_000)


class Phase3ResearchLoopTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.db_path = Path(self.tmp.name) / "test.db"
        self.log_path = Path(self.tmp.name) / "research-log.json"
        self.store = DeskStore(db_path=self.db_path, data_roots=(Path(self.tmp.name),))
        app.state.store = self.store

        # Create 60 IS trades (2022) + 30 OOS trades (2023)
        is_days = []
        d = date(2022, 6, 1)
        while len(is_days) < 60:
            if d.weekday() < 5:
                is_days.append(d.isoformat())
            d += timedelta(days=1)
        oos_days = []
        d = date(2023, 2, 1)
        while len(oos_days) < 30:
            if d.weekday() < 5:
                oos_days.append(d.isoformat())
            d += timedelta(days=1)

        all_days = is_days + oos_days
        self.regime_map = {day: "low_vol_trend" for day in all_days}

        # Clean winner: 60% WR, +$600 win / -$300 loss -> PF ~3.0, high slippage cushion, low DD
        winner_trades = [
            (day, 60_000 if i % 5 != 0 else -30_000, "14:00:00")
            for i, day in enumerate(all_days)
        ]
        # Over-parameterized HTF loser
        loser_trades = [
            (day, -35_000 if i % 3 != 0 else 20_000, "14:00:00")
            for i, day in enumerate(all_days)
        ]
        self.winner_id = _save_synthetic_run(
            self.store,
            name="Clean SMT Winner",
            version="nq-es-ny-smt-reversal-v1",
            trades=winner_trades,
            params={"targetR": 3, "smtMode": "required"},
        )
        self.loser_id = _save_synthetic_run(
            self.store,
            name="Complex HTF Loser",
            version="nq-htf-precision-v1",
            trades=loser_trades,
            params={"keyMinutes": 60, "structureMinutes": 5, "entryMinutes": 1},
        )

    def tearDown(self):
        self.tmp.cleanup()

    def test_five_gate_promotion_and_rejection_and_persistence(self):
        # 1. Clean winner passes all 5 gates -> PROMOTED
        exp_win = evaluate_run_against_gates(
            self.store,
            self.winner_id,
            hypothesis="SMT 3R trending baseline passes all 5 gates",
            changed_variable="Baseline",
            regime_by_date=self.regime_map,
        )
        self.assertEqual(exp_win.verdict, "promoted")
        self.assertEqual(exp_win.passedGates, 5)
        self.assertTrue(all(g.passed for g in exp_win.gates))

        # 2. Complex HTF loser fails gates -> REJECTED
        exp_lose = evaluate_run_against_gates(
            self.store,
            self.loser_id,
            hypothesis="HTF stack fails simplicity and profitability",
            changed_variable="Baseline",
            regime_by_date=self.regime_map,
        )
        self.assertEqual(exp_lose.verdict, "rejected")
        self.assertLess(exp_lose.passedGates, 5)
        simplicity_gate = next(g for g in exp_lose.gates if g.id == "simplicity")
        self.assertFalse(simplicity_gate.passed)

        # 3. Persist via evaluate_and_log, read back, and delete
        with mock.patch.object(research_loop, "_load_regime_map", return_value=self.regime_map):
            log1 = evaluate_and_log(
                self.store,
                ResearchEvaluateRequest(
                    runId=self.winner_id,
                    hypothesis="Manual 5-gate evaluation",
                    changedVariable="targetR = 3",
                ),
                log_path=self.log_path,
            )
            self.assertEqual(log1.promotedCount, 1)
            self.assertEqual(len(log1.experiments), 1)
            exp_id = log1.experiments[0].id

            # audit_all_runs evaluates both saved runs without duplicates
            log2 = audit_all_runs(self.store, log_path=self.log_path)
            self.assertGreaterEqual(log2.promotedCount, 1)
            self.assertGreaterEqual(log2.rejectedCount, 1)
            self.assertTrue(len(log2.proposals) >= 1)

            # Delete works
            log3 = delete_experiment(self.store, exp_id, log_path=self.log_path)
            self.assertNotIn(exp_id, [e.id for e in log3.experiments])

            # API routes work
            with mock.patch.object(research_loop, "DEFAULT_LOG_PATH", self.log_path):
                # Patch default kwarg target by monkeypatching helper functions via DEFAULT_LOG_PATH
                status, data = asyncio.run(call_asgi("GET", "/api/research/log"))
                self.assertEqual(status, 200)
                self.assertIn("experiments", data)
                self.assertIn("coverage", data)
                self.assertIn("proposals", data)


if __name__ == "__main__":
    unittest.main()
