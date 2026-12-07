import unittest
from datetime import date

from pydantic import ValidationError

from backend.backtests import HistoricalRunRequest, OpeningSettings, SimulationRequest, max_drawdown, parse_trade_csv, simulate_trade_order
from backend.equity_calendar import session_close
from backend.historical_bars import Bar
from backend.qqq_structure_shift import CUTOFF, Entry, aggregate, evaluate, find_entry, find_exit, scheduled_days


class AnalysisTests(unittest.TestCase):
    def test_drawdown_counts_initial_losses_and_recovers_at_new_peaks(self):
        self.assertEqual(max_drawdown([]), 0)
        self.assertEqual(max_drawdown([1, 2]), 0)
        self.assertEqual(max_drawdown([-8, 10, -4, -6, 20, -2]), 10)

    def test_shuffling_preserves_input_and_reports_constant_drawdown(self):
        pnl = [-10, -20]
        result = simulate_trade_order(pnl, SimulationRequest(trials=100))
        self.assertEqual(pnl, [-10, -20])
        self.assertEqual(result.p95DrawdownCents, 30)
        self.assertEqual([(item.fromCents, item.toCents, item.count) for item in result.bins], [(30, 30, 100)])
        with self.assertRaisesRegex(ValueError, "At least two"):
            simulate_trade_order([10], SimulationRequest())

    def test_trade_csv_rejects_naive_time_and_formats_cents_exactly(self):
        header = "closed_at,net_pnl\n"
        with self.assertRaisesRegex(ValueError, "time zone"):
            parse_trade_csv(header + "2025-01-02T10:00:00,0.03")
        trade = parse_trade_csv(header + "2025-01-02T10:00:00+01:00,-0.03")[0]
        self.assertEqual((trade.closedAt, trade.netPnlCents), ("2025-01-02T09:00:00.000000Z", -3))

    def test_risk_ratios_include_only_covered_sessions(self):
        from math import sqrt
        from backend.backtests import BacktestCreate, BacktestSession, ClosedTrade, StrategySnapshot, performance

        run = BacktestCreate(
            strategy=StrategySnapshot(name="Test", version="1", rules="Test"),
            dataset="Test fixture", periodStart="2025-01-02", periodEnd="2025-01-06", executionNotes="Test",
            trades=[ClosedTrade(closedAt="2025-01-02T14:45:00Z", netPnlCents=-100)],
            sessions=[
                BacktestSession(date="2025-01-02", outcome="traded", reason="Stop"),
                BacktestSession(date="2025-01-03", outcome="skipped", reason="Invalid stop"),
                BacktestSession(date="2025-01-06", outcome="unavailable", reason="Missing bars"),
            ],
        )
        metrics = performance(run)
        self.assertEqual((metrics.coveredSessions, metrics.skippedSessions, metrics.unavailableSessions), (2, 1, 1))
        self.assertAlmostEqual(metrics.sharpe, -sqrt(126))
        self.assertAlmostEqual(metrics.sortino, -sqrt(126))
        self.assertEqual(metrics.profitFactor, 0)
        self.assertIsNone(performance(run.model_copy(update={"sessions": []})).sharpe)

    def test_replay_prices_preserve_the_fixed_timed_exit_and_stop_gap(self):
        from backend.opening_reversal import Bar, evaluate

        bars = {minute: Bar(100, 108, 96, 100) for minute in range(570, 586)}
        bars[579] = Bar(102, 110, 100, 107)
        bars[580] = Bar(104, 106, 101, 102)
        for minute in range(581, 585):
            bars[minute] = Bar(102, 105, 98, 101)
        bars[585] = Bar(99, 101, 97, 99)
        trade, error = evaluate(bars)
        self.assertEqual(error, "")
        self.assertEqual((trade.side, trade.entry, trade.stop, trade.exit, trade.minute), (-1, 104, 108, 99, 585))
        bars[581] = Bar(110, 112, 109, 111)
        trade, _ = evaluate(bars)
        self.assertEqual((trade.kind, trade.exit, trade.minute), ("gap_stop", 110, 581))


class StructureShiftTests(unittest.TestCase):
    def setUp(self):
        self.seconds = {
            580: Bar(105, 110, 104, 108),
            585: Bar(108, 115, 107, 112),
            590: Bar(105, 106, 103, 104),
            595: Bar(104, 109, 104, 108),
            600: Bar(106, 108, 104, 107),
            605: Bar(107, 112, 106, 110),
            611: Bar(111, 113, 108, 112),
        }

    def test_entry_waits_for_close_and_uses_next_candle_and_confirmed_target(self):
        entry, reason = find_entry(self.seconds, aggregate(self.seconds, 5), 1, 99)
        self.assertEqual(reason, "")
        self.assertEqual(entry, Entry(second=611, signal=605, price=111, reference=109, stop=99, target=115, side=1))

        mirrored = {second: Bar(200 - bar.open, 200 - bar.low, 200 - bar.high, 200 - bar.close)
                    for second, bar in self.seconds.items()}
        short, reason = find_entry(mirrored, aggregate(mirrored, 5), -1, 101)
        self.assertEqual(reason, "")
        self.assertEqual(short, Entry(second=611, signal=605, price=89, reference=91, stop=101, target=85, side=-1))

    def test_wick_touch_and_unconfirmed_future_target_do_not_trigger_entry(self):
        wick_only = {**self.seconds, 605: Bar(107, 112, 106, 109), 611: Bar(108, 111, 107, 108)}
        trade, reason = find_entry(wick_only, aggregate(wick_only, 5), 1, 99)
        self.assertIsNone(trade)
        self.assertIn("No 5-second close", reason)

        future = {second: bar for second, bar in self.seconds.items() if second >= 590}
        future[615] = Bar(112, 120, 110, 115)
        future[620] = Bar(115, 116, 113, 114)
        trade, reason = find_entry(future, aggregate(future, 5), 1, 99)
        self.assertIsNone(trade)
        self.assertIn("no confirmed swing", reason)

    def test_exit_uses_one_second_ordering_and_respects_cutoff(self):
        entry = Entry(second=611, signal=605, price=111, reference=109, stop=99, target=115, side=1)
        target_first = find_exit({611: Bar(111, 115, 110, 114), 612: Bar(105, 105, 97, 98)}, entry)
        self.assertEqual((target_first.kind, target_first.price, target_first.second), ("target", 115, 611))
        same_second = find_exit({611: Bar(111, 116, 98, 100)}, entry)
        self.assertEqual((same_second.kind, same_second.price), ("stop", 99))
        gap = find_exit({611: Bar(111, 113, 108, 110), 612: Bar(97, 115, 97, 110)}, entry)
        self.assertEqual((gap.kind, gap.price), ("gap_stop", 97))
        timed = find_exit({611: Bar(111, 113, 110, 112), CUTOFF: Bar(113, 116, 98, 114)}, entry)
        self.assertEqual((timed.kind, timed.price, timed.second), ("timed", 113, CUTOFF))

    def test_configurable_entry_window_and_unavailable_vs_flat_session(self):
        self.assertIsNone(find_entry(self.seconds, aggregate(self.seconds, 5), 1, 99,
                                     OpeningSettings(entryStart="09:41"))[0])
        day = date(2025, 2, 3)
        flat = {offset: Bar(100, 100, 100, 100) for offset in range(0, CUTOFF + 1, 60)}
        self.assertEqual(evaluate(day, flat)[1].outcome, "skipped")
        del flat[CUTOFF]
        self.assertEqual(evaluate(day, flat)[1].outcome, "unavailable")

    def test_historical_request_rejects_ambiguous_or_lookahead_settings(self):
        with self.assertRaises(ValidationError):
            HistoricalRunRequest(datasetId="a" * 64, months=["2025-01", "2025-01"])
        with self.assertRaises(ValidationError):
            OpeningSettings(stopReference="09:40")
        with self.assertRaises(ValidationError):
            OpeningSettings(entryEnd="09:46", timedExit="09:45")
        self.assertEqual(len(scheduled_days("2025-01")), 20)
        self.assertEqual(len(scheduled_days("2025-02")), 19)
        self.assertEqual(session_close(date(2025, 4, 18)), 0)
        self.assertEqual(session_close(date(2025, 11, 28)), 13 * 60)
