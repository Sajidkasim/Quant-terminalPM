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

    def test_session_sampling_is_seeded_and_preserves_within_session_drawdown(self):
        from backend.backtests import BacktestCreate, BacktestSession, ClosedTrade, simulate_backtest
        run = BacktestCreate(
            strategy={"name": "Test", "version": "test", "rules": "Test"},
            dataset="fixture", periodStart="2025-01-02", periodEnd="2025-01-07",
            executionNotes="Test",
            trades=[
                ClosedTrade(closedAt="2025-01-02T09:30:00Z", netPnlCents=100),
                ClosedTrade(closedAt="2025-01-02T09:31:00Z", netPnlCents=-150),
                ClosedTrade(closedAt="2025-01-07T09:30:00Z", netPnlCents=200),
            ],
            sessions=[
                BacktestSession(date=f"2025-01-{day}", outcome=outcome, reason="Test")
                for day, outcome in (("02", "traded"), ("03", "skipped"), ("06", "unavailable"), ("07", "traded"))
            ],
        )
        request = SimulationRequest(method="session-block-bootstrap-v1", trials=100, blockSessions=1)
        actual = simulate_backtest(run, request)
        self.assertEqual(actual, simulate_backtest(run, request))
        self.assertEqual(sum(bucket.count for bucket in actual.bins), 100)
        self.assertGreaterEqual(actual.worstSampledDrawdownCents, 150)
        self.assertLess(actual.p05EndingPnlCents, actual.p95EndingPnlCents)
        with self.assertRaisesRegex(ValueError, "consecutive covered sessions"):
            simulate_backtest(run, request.model_copy(update={"blockSessions": 2}))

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

    def test_lookahead_guard_rejects_future_veto_of_valid_entry(self):
        from unittest.mock import patch
        from backend import qqq_structure_shift as strategy

        day = date(2025, 2, 3)
        seconds = {minute: Bar(120, 120, 99, 105) for minute in range(0, CUTOFF + 1, 60)}
        seconds.update(self.seconds)
        settings = OpeningSettings()
        self.assertIsInstance(strategy.plan_session(day, seconds, settings), strategy.PlannedTrade)
        plan_entry = strategy.plan_entry

        def future_veto(session, bars, minutes, config):
            result = plan_entry(session, bars, minutes, config)
            if isinstance(result, strategy.PlannedTrade) and CUTOFF in bars:
                return strategy.BacktestSession(date=session.isoformat(), outcome="skipped", reason="Future veto")
            return result

        with patch.object(strategy, "plan_entry", side_effect=future_veto):
            with self.assertRaisesRegex(ValueError, "lookahead check failed"):
                strategy.plan_session(day, seconds, settings)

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

    def test_structural_stops_fixed_rr_and_volatility_cap(self):
        # Prices in integer PRICE_SCALE units (10**9 = $1.00, 10**7 = 1 cent)
        c = 10**7
        scaled = {
            second: Bar(bar.open * c, bar.high * c, bar.low * c, bar.close * c)
            for second, bar in self.seconds.items()
        }
        candles = aggregate(scaled, 5)
        # Morning extreme long stop is the lowest low through the signal candle (103 cents)
        # Entry is 111 cents -> risk = 8 cents -> 1.5R fixed target = 111 + 12 = 123 cents
        entry, reason = find_entry(
            scaled, candles, 1, 99 * c,
            OpeningSettings(stopMode="morning_extreme", targetMode="fixed_rr", minRewardRisk=1.5),
        )
        self.assertEqual(reason, "")
        self.assertIsNotNone(entry)
        self.assertEqual(entry.stop, 103 * c)
        self.assertEqual(entry.target, 123 * c)

        # Volatility cap skips entries whose stop distance exceeds maxStopCents
        capped, cap_reason = find_entry(
            scaled, candles, 1, 99 * c,
            OpeningSettings(stopMode="morning_extreme", targetMode="fixed_rr", minRewardRisk=1.5, maxStopCents=5),
        )
        self.assertIsNone(capped)
        self.assertIn("volatility cap", cap_reason)

        # Min R:R filter skips setups with nearest-swing reward < minRewardRisk * risk
        # Here risk = 111 - 103 = 8c, nearest swing target = 115c -> reward = 4c (0.5R < 1.5R)
        low_rr, rr_reason = find_entry(
            scaled, candles, 1, 99 * c,
            OpeningSettings(stopMode="morning_extreme", targetMode="nearest_swing", minRewardRisk=1.5),
        )
        self.assertIsNone(low_rr)
        self.assertIn("below 1.5R", rr_reason)

        # fixed_rr requires minRewardRisk > 0
        with self.assertRaises(ValidationError):
            OpeningSettings(targetMode="fixed_rr", minRewardRisk=0.0)

        # build_month omits None optional fields (e.g. maxStopCents=None) cleanly
        from pathlib import Path
        from backend.backtests import summarize_run_settings
        from backend.qqq_structure_shift import build_month
        built = build_month(Path("qqq.dbn.zst"), "2025-01", OpeningSettings(maxStopCents=None), [], [], None)
        self.assertNotIn("maxStopCents", built.strategy.parameters)

        # Odd-cent risk in fixed_rr rounds away from entry so valid setups are never falsely skipped
        for shift in (0, 1):
            odd = {
                580: Bar((105 + shift) * c, (110 + shift) * c, (104 + shift) * c, (108 + shift) * c),
                585: Bar((108 + shift) * c, (115 + shift) * c, (100 + shift) * c, (112 + shift) * c),
                590: Bar((105 + shift) * c, (106 + shift) * c, (103 + shift) * c, (104 + shift) * c),
                595: Bar((104 + shift) * c, (109 + shift) * c, (104 + shift) * c, (108 + shift) * c),
                600: Bar((106 + shift) * c, (108 + shift) * c, (104 + shift) * c, (107 + shift) * c),
                605: Bar((107 + shift) * c, (112 + shift) * c, (106 + shift) * c, (110 + shift) * c),
                611: Bar((111 + shift) * c, (113 + shift) * c, (108 + shift) * c, (112 + shift) * c),
            }
            long_odd, err = find_entry(
                odd, aggregate(odd, 5), 1, 99 * c,
                OpeningSettings(stopMode="morning_extreme", targetMode="fixed_rr", minRewardRisk=1.5),
            )
            self.assertEqual(err, "")
            self.assertEqual(long_odd.target, (111 + shift + 17) * c)

            mirrored = {t: Bar(300 * c - b.open, 300 * c - b.low, 300 * c - b.high, 300 * c - b.close)
                        for t, b in odd.items()}
            short_odd, err = find_entry(
                mirrored, aggregate(mirrored, 5), -1, 201 * c,
                OpeningSettings(stopMode="morning_extreme", targetMode="fixed_rr", minRewardRisk=1.5),
            )
            self.assertEqual(err, "")
            self.assertEqual(short_odd.target, (300 - 111 - shift - 17) * c)

        # structure_swing stop & opening_open target
        swing_entry, swing_err = find_entry(
            scaled, candles, 1, 99 * c,
            OpeningSettings(stopMode="structure_swing", targetMode="opening_open", minRewardRisk=1.0),
            opening_open=130 * c,
        )
        self.assertEqual(swing_err, "")
        self.assertEqual(swing_entry.stop, 103 * c)
        self.assertEqual(swing_entry.target, 130 * c)

        label = summarize_run_settings({
            "stopMode": "morning_extreme", "targetMode": "fixed_rr",
            "minRewardRisk": 1.5, "maxStopCents": 60, "slippageCentsPerSharePerSide": 1, "shares": 10,
        })
        self.assertEqual(label, "Morning extreme · 1.5R target · cap $0.60 · 1¢ slip · 10 sh")

    def test_or_midpoint_trend_filter_direction_and_trigger_intervals(self):
        c = 10**7
        # 10-minute opening range: 09:30 opens at 200, drops to 100 low, closes 09:39 at 140
        # or_high=200, or_low=100 -> or_range=100, or_midpoint=150, |move|=60 -> ratio=0.60
        day = date(2025, 2, 4)
        seconds = {}
        for m in range(0, 600, 60):
            seconds[m] = Bar(200 * c, 200 * c, 100 * c, 140 * c)
        # Confirmed long 5s shift after 09:40 (kept at >=600 so 09:39 close stays 140 -> ratio 0.60)
        seconds[600] = Bar(115 * c, 120 * c, 110 * c, 118 * c)
        seconds[605] = Bar(118 * c, 126 * c, 116 * c, 122 * c)
        seconds[610] = Bar(122 * c, 124 * c, 118 * c, 120 * c)
        seconds[615] = Bar(121 * c, 129 * c, 120 * c, 128 * c)  # closes above 126 swing
        seconds[621] = Bar(130 * c, 132 * c, 129 * c, 131 * c)  # entry at 130
        seconds[660] = Bar(131 * c, 152 * c, 130 * c, 150 * c)  # hits 150 OR midpoint target
        for m in range(720, 960, 60):
            seconds[m] = Bar(150 * c, 151 * c, 149 * c, 150 * c)

        trade, session = evaluate(day, seconds, OpeningSettings(
            stopMode="morning_extreme", targetMode="or_midpoint",
            minTargetCents=10, maxStopRangeMultiple=0.5, maxMoveToRange=0.65, timedExit="09:45",
        ))
        self.assertEqual(session.outcome, "traded")
        self.assertEqual(trade.replay.targetPrice, 1.50)
        self.assertEqual(trade.replay.exitKind, "target")
        self.assertEqual(trade.replay.stopPrice, 1.00)

        # Trend-drive filter rejects ratio 0.60 when maxMoveToRange=0.50
        _, trend_skip = evaluate(day, seconds, OpeningSettings(
            stopMode="morning_extreme", targetMode="or_midpoint", maxMoveToRange=0.50,
        ))
        self.assertEqual(trend_skip.outcome, "skipped")
        self.assertIn("Trend-drive", trend_skip.reason)

        # Direction filter skips long fade when short_only
        _, dir_skip = evaluate(day, seconds, OpeningSettings(
            stopMode="morning_extreme", targetMode="or_midpoint", direction="short_only",
        ))
        self.assertEqual(dir_skip.outcome, "skipped")
        self.assertIn("short only", dir_skip.reason)

        # OR-multiple stop cap rejects 30c stop when max is 0.20 * 100c = 20c
        _, or_cap_skip = evaluate(day, seconds, OpeningSettings(
            stopMode="morning_extreme", targetMode="or_midpoint", maxStopRangeMultiple=0.20,
        ))
        self.assertEqual(or_cap_skip.outcome, "skipped")
        self.assertIn("opening range", or_cap_skip.reason)

        # Structural check precedes optional maxStop: if entry is already past 50% midpoint,
        # report "already crossed" instead of blaming maxStopRangeMultiple.
        past_mid = dict(seconds)
        past_mid[621] = Bar(160 * c, 162 * c, 159 * c, 161 * c)  # above 150 midpoint AND risk=60 > 50% of 100
        _, crossed_skip = evaluate(day, past_mid, OpeningSettings(
            stopMode="morning_extreme", targetMode="or_midpoint", maxStopRangeMultiple=0.50,
        ))
        self.assertEqual(crossed_skip.outcome, "skipped")
        self.assertIn("already crossed", crossed_skip.reason)

        # Min target filter rejects 20c target when minTargetCents=25
        _, min_tgt_skip = evaluate(day, seconds, OpeningSettings(
            stopMode="morning_extreme", targetMode="or_midpoint", minTargetCents=25,
        ))
        self.assertEqual(min_tgt_skip.outcome, "skipped")
        self.assertIn("minimum", min_tgt_skip.reason)

        # 60s trigger requires at least a 2-minute entry window
        with self.assertRaises(ValidationError):
            OpeningSettings(triggerSeconds=60, entryStart="09:40", entryEnd="09:41")

        # 15s trigger execution & replay interval + dynamic executionNotes
        from pathlib import Path
        from backend.qqq_structure_shift import build_month
        seconds_15 = {m: Bar(200 * c, 200 * c, 100 * c, 140 * c) for m in range(0, 600, 60)}
        seconds_15[600] = Bar(115 * c, 120 * c, 110 * c, 118 * c)
        seconds_15[615] = Bar(118 * c, 126 * c, 116 * c, 122 * c)
        seconds_15[630] = Bar(122 * c, 124 * c, 118 * c, 120 * c)
        seconds_15[645] = Bar(121 * c, 129 * c, 120 * c, 128 * c)
        seconds_15[662] = Bar(130 * c, 152 * c, 129 * c, 150 * c)
        for m in range(720, 960, 60):
            seconds_15[m] = Bar(150 * c, 151 * c, 149 * c, 150 * c)
        s15 = OpeningSettings(triggerSeconds=15, stopMode="morning_extreme", targetMode="or_midpoint", timedExit="09:45")
        trade_15, sess_15 = evaluate(day, seconds_15, s15)
        self.assertEqual(sess_15.outcome, "traded")
        self.assertEqual(trade_15.replay.barIntervalSeconds, 15)
        self.assertEqual(trade_15.replay.targetPrice, 1.50)
        month_payload = build_month(Path("qqq.dbn.zst"), "2025-02", s15, [trade_15], [sess_15], None)
        self.assertIn("15-second", month_payload.executionNotes)
        self.assertIn("15s Structure Shift", month_payload.strategy.name)
        self.assertEqual(OpeningSettings(triggerSeconds=15, entryStart="09:40", entryEnd="09:41").triggerSeconds, 15)

    def test_execution_model_stop_buffer_range_percent_and_breakeven(self):
        from backend.execution_model import (
            CENT_SCALE, ExitConfig, TradePlan, apply_stop_buffer, compute_range_target, simulate_bracket_exit,
        )

        # Range target % for longs and shorts
        self.assertEqual(compute_range_target(100 * CENT_SCALE, 200 * CENT_SCALE, 1, 50), 150 * CENT_SCALE)
        self.assertEqual(compute_range_target(100 * CENT_SCALE, 200 * CENT_SCALE, 1, 75), 175 * CENT_SCALE)
        self.assertEqual(compute_range_target(100 * CENT_SCALE, 200 * CENT_SCALE, -1, 75), 125 * CENT_SCALE)
        self.assertEqual(compute_range_target(100 * CENT_SCALE, 200 * CENT_SCALE, 1, 100), 200 * CENT_SCALE)
        self.assertEqual(compute_range_target(100 * CENT_SCALE, 200 * CENT_SCALE, -1, 100), 100 * CENT_SCALE)

        # Stop buffer pushes stop away from entry
        self.assertEqual(apply_stop_buffer(100 * CENT_SCALE, 1, 3), 97 * CENT_SCALE)
        self.assertEqual(apply_stop_buffer(200 * CENT_SCALE, -1, 3), 203 * CENT_SCALE)

        # Long bracket: entry=120, stop=100 (risk=20), target=180, breakeven at 1.0R (140)
        plan = TradePlan(
            side=1, signal_second=600, entry_second=605,
            entry_price=120 * CENT_SCALE, stop_price=100 * CENT_SCALE, target_price=180 * CENT_SCALE,
            stop_label="morning extreme", target_label="3R target",
        )
        cfg = ExitConfig(cutoff_second=620, cutoff_label="09:40", breakeven_at_r=1.0)

        # Same-second stop + breakeven trigger: stop MUST win (zero lookahead)
        same_sec = {
            605: Bar(120 * CENT_SCALE, 145 * CENT_SCALE, 99 * CENT_SCALE, 135 * CENT_SCALE),
            620: Bar(135 * CENT_SCALE, 136 * CENT_SCALE, 134 * CENT_SCALE, 135 * CENT_SCALE),
        }
        out_stop = simulate_bracket_exit(same_sec, plan, cfg)
        self.assertEqual(out_stop.kind, "stop")
        self.assertEqual(out_stop.price, 100 * CENT_SCALE)

        # Surviving second hits +1R (140), next second pulls back to entry -> breakeven exit
        be_bars = {
            605: Bar(120 * CENT_SCALE, 142 * CENT_SCALE, 118 * CENT_SCALE, 138 * CENT_SCALE),
            606: Bar(138 * CENT_SCALE, 139 * CENT_SCALE, 115 * CENT_SCALE, 116 * CENT_SCALE),
            620: Bar(116 * CENT_SCALE, 117 * CENT_SCALE, 115 * CENT_SCALE, 116 * CENT_SCALE),
        }
        out_be = simulate_bracket_exit(be_bars, plan, cfg)
        self.assertEqual(out_be.kind, "breakeven")
        self.assertEqual(out_be.price, 120 * CENT_SCALE)
        self.assertEqual(out_be.second, 606)

        # Gap open worse than entry after breakeven arms -> gap_stop at worse open
        gap_bars = {
            605: Bar(120 * CENT_SCALE, 142 * CENT_SCALE, 118 * CENT_SCALE, 138 * CENT_SCALE),
            606: Bar(117 * CENT_SCALE, 119 * CENT_SCALE, 115 * CENT_SCALE, 116 * CENT_SCALE),
            620: Bar(116 * CENT_SCALE, 117 * CENT_SCALE, 115 * CENT_SCALE, 116 * CENT_SCALE),
        }
        out_gap = simulate_bracket_exit(gap_bars, plan, cfg)
        self.assertEqual(out_gap.kind, "gap_stop")
        self.assertEqual(out_gap.price, 117 * CENT_SCALE)

        # End-to-end evaluate() applies stopBufferCents and targetRangePercent=75
        day = date(2025, 2, 4)
        seconds = {m: Bar(200 * CENT_SCALE, 200 * CENT_SCALE, 100 * CENT_SCALE, 140 * CENT_SCALE) for m in range(0, 600, 60)}
        seconds[600] = Bar(115 * CENT_SCALE, 120 * CENT_SCALE, 110 * CENT_SCALE, 118 * CENT_SCALE)
        seconds[605] = Bar(118 * CENT_SCALE, 126 * CENT_SCALE, 116 * CENT_SCALE, 122 * CENT_SCALE)
        seconds[610] = Bar(122 * CENT_SCALE, 124 * CENT_SCALE, 118 * CENT_SCALE, 120 * CENT_SCALE)
        seconds[615] = Bar(121 * CENT_SCALE, 129 * CENT_SCALE, 120 * CENT_SCALE, 128 * CENT_SCALE)
        seconds[621] = Bar(130 * CENT_SCALE, 132 * CENT_SCALE, 129 * CENT_SCALE, 131 * CENT_SCALE)
        seconds[660] = Bar(131 * CENT_SCALE, 176 * CENT_SCALE, 99 * CENT_SCALE, 175 * CENT_SCALE)  # dips to 99 (saved by 2c buffer -> stop=98!), hits 175 target
        for m in range(720, 960, 60):
            seconds[m] = Bar(175 * CENT_SCALE, 176 * CENT_SCALE, 174 * CENT_SCALE, 175 * CENT_SCALE)
        trade, sess = evaluate(day, seconds, OpeningSettings(
            stopMode="morning_extreme", stopBufferCents=2,
            targetMode="or_midpoint", targetRangePercent=75, timedExit="09:45",
        ))
        self.assertEqual(sess.outcome, "traded")
        self.assertEqual(trade.replay.stopPrice, 0.98)
        self.assertEqual(trade.replay.targetPrice, 1.75)
        self.assertEqual(trade.replay.exitKind, "target")

    def test_risk_percent_sizing_and_post_exit_replay_bars(self):
        from backend.backtests import summarize_run_settings
        from backend.execution_model import CENT_SCALE

        day = date(2025, 2, 4)
        # 10m OR: 200 -> 100 low, close 140 (or_mid=150). Long entry at 130, stop at 100 -> $0.30/sh risk.
        seconds = {m: Bar(200 * CENT_SCALE, 200 * CENT_SCALE, 100 * CENT_SCALE, 140 * CENT_SCALE) for m in range(0, 600, 60)}
        seconds[600] = Bar(115 * CENT_SCALE, 120 * CENT_SCALE, 110 * CENT_SCALE, 118 * CENT_SCALE)
        seconds[605] = Bar(118 * CENT_SCALE, 126 * CENT_SCALE, 116 * CENT_SCALE, 122 * CENT_SCALE)
        seconds[610] = Bar(122 * CENT_SCALE, 124 * CENT_SCALE, 118 * CENT_SCALE, 120 * CENT_SCALE)
        seconds[615] = Bar(121 * CENT_SCALE, 129 * CENT_SCALE, 120 * CENT_SCALE, 128 * CENT_SCALE)
        seconds[621] = Bar(130 * CENT_SCALE, 132 * CENT_SCALE, 129 * CENT_SCALE, 131 * CENT_SCALE)
        seconds[660] = Bar(131 * CENT_SCALE, 152 * CENT_SCALE, 130 * CENT_SCALE, 150 * CENT_SCALE)  # hits 150 target at 660s (09:41:00)
        for m in range(720, 960, 60):
            seconds[m] = Bar(150 * CENT_SCALE, 151 * CENT_SCALE, 149 * CENT_SCALE, 150 * CENT_SCALE)
        # Post-exit candles: 1200s (+9m after exit=660) included, 1260s (+10m) included, 1320s (+11m) excluded
        seconds[1200] = Bar(152 * CENT_SCALE, 155 * CENT_SCALE, 151 * CENT_SCALE, 154 * CENT_SCALE)
        seconds[1260] = Bar(154 * CENT_SCALE, 156 * CENT_SCALE, 153 * CENT_SCALE, 155 * CENT_SCALE)
        seconds[1320] = Bar(160 * CENT_SCALE, 162 * CENT_SCALE, 159 * CENT_SCALE, 161 * CENT_SCALE)

        # $50,000 account, 1% risk = $500.00 budget -> floor($500 / $0.30) = 1,666 shares
        trade, sess = evaluate(day, seconds, OpeningSettings(
            stopMode="morning_extreme", targetMode="or_midpoint", timedExit="09:45",
            postExitMinutes=10, sizingMode="risk_percent", accountSizeUsd=50_000, riskPercent=1.0,
            slippageCentsPerSharePerSide=1,
        ))
        self.assertEqual(sess.outcome, "traded")
        self.assertEqual(trade.replay.shares, 1666)
        # Gross = 1666 * $0.20 = $333.20 (33320c); slip = 2 * 1c * 1666 = 3332c; net = 29988c
        self.assertEqual(trade.grossPnlCents, 33320)
        self.assertEqual(trade.netPnlCents, 29988)
        # Bars include up to exit(660) + 600 = 1260s, NOT 1320s
        bar_offsets = [b.time - trade.replay.exitTime for b in trade.replay.bars]
        self.assertIn(540, bar_offsets)
        self.assertIn(600, bar_offsets)
        self.assertNotIn(660, bar_offsets)

        capped_settings = OpeningSettings(
            stopMode="morning_extreme", targetMode="or_midpoint", timedExit="09:45",
            sizingMode="risk_percent", buyingPowerUsd=100, slippageCentsPerSharePerSide=1,
        )
        for settings in (capped_settings, capped_settings.model_copy(update={"sizingMode": "fixed_shares", "shares": 100})):
            with self.subTest(sizing_mode=settings.sizingMode):
                capped, session = evaluate(day, seconds, settings)
                self.assertEqual(session.outcome, "traded")
                self.assertEqual(capped.replay.shares, 76)
                self.assertEqual(capped.netPnlCents, 1368)
                self.assertIn("Buying power capped", capped.reason)

        _, no_buying_power = evaluate(day, seconds, capped_settings.model_copy(update={"buyingPowerUsd": 1}))
        self.assertEqual(no_buying_power.outcome, "skipped")
        self.assertIn("could not cover one QQQ share", no_buying_power.reason)

        # Tiny budget where floor(risk / stop) == 0 -> cleanly skipped
        _, too_wide = evaluate(day, seconds, OpeningSettings(
            stopMode="morning_extreme", targetMode="or_midpoint", timedExit="09:45",
            sizingMode="risk_percent", accountSizeUsd=100, riskPercent=0.1,  # $0.10 budget < $0.30/sh stop
        ))
        self.assertEqual(too_wide.outcome, "skipped")
        self.assertIn("risk budget", too_wide.reason)

        # Summary label describes $500 risk (1% of $50k), optional BP cap, and LEAN engine badge
        label = summarize_run_settings({
            "stopMode": "morning_extreme", "targetMode": "or_midpoint",
            "sizingMode": "risk_percent", "accountSizeUsd": 50_000, "riskPercent": 1.0,
            "slippageCentsPerSharePerSide": 1,
        })
        self.assertIn("$500 risk (1% of $50k)", label)
        self.assertNotIn("BP ", label)

        capped_lean_label = summarize_run_settings({
            "stopMode": "morning_extreme", "targetMode": "or_midpoint",
            "sizingMode": "risk_percent", "accountSizeUsd": 50_000, "riskPercent": 1.0,
            "buyingPowerUsd": 50_000, "slippageCentsPerSharePerSide": 1,
        }, engine="lean")
        self.assertTrue(capped_lean_label.startswith("LEAN · "))
        self.assertIn("BP $50k", capped_lean_label)

    def test_lean_runner_serialization_validation_and_zero_trade_skip(self):
        import json
        import tempfile
        from decimal import Decimal
        from pathlib import Path
        from unittest.mock import MagicMock, patch

        from backend.execution_model import CENT_SCALE
        from backend.lean_runner import _encode_orders_json, run_lean

        # Exact Decimal serialization preserves sub-cent precision without binary float drift
        raw = _encode_orders_json("20250204", "20250204", 50_000, {
            "20250204": {
                "Entry": 621, "Cutoff": 900, "Shares": 100, "Side": 1,
                "Price": 1_000_000_123_456, "Stop": 472_640_000_000,
                "Target": 475_000_000_000, "BreakevenTrigger": None,
            },
        })
        parsed = json.loads(raw, parse_float=Decimal)
        self.assertEqual(parsed["Plans"]["20250204"]["Price"], Decimal("1000.000123456"))
        self.assertEqual(parsed["Plans"]["20250204"]["Stop"], Decimal("472.64"))
        self.assertEqual(parsed["Plans"]["20250204"]["Target"], 475)
        self.assertIsNone(parsed["Plans"]["20250204"]["BreakevenTrigger"])

        day = date(2025, 2, 4)
        seconds = {m: Bar(200 * CENT_SCALE, 200 * CENT_SCALE, 100 * CENT_SCALE, 140 * CENT_SCALE) for m in range(0, 600, 60)}
        seconds[600] = Bar(115 * CENT_SCALE, 120 * CENT_SCALE, 110 * CENT_SCALE, 118 * CENT_SCALE)
        seconds[605] = Bar(118 * CENT_SCALE, 126 * CENT_SCALE, 116 * CENT_SCALE, 122 * CENT_SCALE)
        seconds[610] = Bar(122 * CENT_SCALE, 124 * CENT_SCALE, 118 * CENT_SCALE, 120 * CENT_SCALE)
        seconds[615] = Bar(121 * CENT_SCALE, 129 * CENT_SCALE, 120 * CENT_SCALE, 128 * CENT_SCALE)
        seconds[621] = Bar(130 * CENT_SCALE, 132 * CENT_SCALE, 129 * CENT_SCALE, 131 * CENT_SCALE)
        seconds[660] = Bar(131 * CENT_SCALE, 152 * CENT_SCALE, 130 * CENT_SCALE, 150 * CENT_SCALE)
        for m in range(720, 960, 60):
            seconds[m] = Bar(150 * CENT_SCALE, 151 * CENT_SCALE, 149 * CENT_SCALE, 150 * CENT_SCALE)

        req = HistoricalRunRequest(
            engine="lean",
            datasetId="a" * 64,
            months=["2025-02"],
            settings=OpeningSettings(
                stopMode="morning_extreme", targetMode="or_midpoint", timedExit="09:45",
                sizingMode="risk_percent", accountSizeUsd=50_000, riskPercent=1.0,
                buyingPowerUsd=100, breakevenAtR=0.5, slippageCentsPerSharePerSide=1,
            ),
        )

        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            archive = tmp_path / "qqq.dbn.zst"
            archive.write_bytes(b"stub")
            runtime = tmp_path / "lean-runtime"
            runtime.mkdir()
            (runtime / "version").write_text("rev1234\n")

            good_fills = [
                {"Date": "20250204", "Second": 621, "Kind": "entry", "Price": Decimal("1.30"), "Quantity": 76, "NativeTime": 1738680022.0},
                {"Date": "20250204", "Second": 660, "Kind": "target", "Price": Decimal("1.50"), "Quantity": -76, "NativeTime": 1738680061.0},
            ]
            statuses: list[str] = []

            def run_with_fills(fills, day_bars=seconds):
                with (
                    patch("backend.lean_runner.runtime_path", return_value=runtime),
                    patch("backend.lean_runner.archive_header", return_value=MagicMock()),
                    patch("backend.lean_runner.scheduled_days", return_value=[day]),
                    patch("backend.lean_runner.read_sessions", return_value=iter([(day, day_bars, "")])),
                    patch("backend.lean_runner.launch", return_value=fills) as mock_launch,
                ):
                    return run_lean(archive, req, "batch_1", lambda d, t: None, on_status=statuses.append), mock_launch

            runs, mock_launch = run_with_fills(good_fills)
            self.assertEqual(mock_launch.call_count, 1)
            self.assertEqual(statuses, ["Running LEAN order replay…"])
            self.assertEqual(len(runs), 1)
            replay = runs[0].trades[0].replay
            self.assertEqual(replay.shares, 76)
            self.assertEqual(replay.modeledEntryAt - replay.entryTime, 1)
            self.assertEqual(replay.signalConfirmedAt, replay.entryTime)
            self.assertEqual(replay.nativeEntryAt, float(replay.modeledEntryAt + 1))
            self.assertEqual(replay.nativeExitAt, float(replay.modeledExitAt + 1))
            self.assertEqual(runs[0].trades[0].netPnlCents, 1368)
            self.assertIn("LEAN rev1234", runs[0].executionNotes)

            # Error paths: incomplete fills, entry mismatch, invalid exit kind/second
            with self.assertRaisesRegex(ValueError, "incomplete fill report"):
                run_with_fills([good_fills[0]])
            with self.assertRaisesRegex(ValueError, "did not match the planned entry"):
                run_with_fills([{**good_fills[0], "Quantity": 99}, good_fills[1]])
            with self.assertRaisesRegex(ValueError, "invalid exit"):
                run_with_fills([good_fills[0], {**good_fills[1], "Kind": "bogus"}])
            with self.assertRaisesRegex(ValueError, "invalid exit"):
                run_with_fills([good_fills[0], {**good_fills[1], "Second": 999}])

            # 0-trade batch skips launch and never flashes "Running LEAN order replay…"
            statuses.clear()
            flat = {m: Bar(100 * CENT_SCALE, 100 * CENT_SCALE, 100 * CENT_SCALE, 100 * CENT_SCALE) for m in range(0, 960, 60)}
            zero_runs, zero_launch = run_with_fills([], day_bars=flat)
            self.assertEqual(zero_launch.call_count, 0)
            self.assertEqual(statuses, [])
            self.assertEqual(zero_runs[0].trades, [])

            # Missing runtime version file raises ValueError (not misleading archive OSError)
            (runtime / "version").unlink()
            with self.assertRaisesRegex(ValueError, "LEAN runtime version"):
                run_with_fills([], day_bars=flat)
