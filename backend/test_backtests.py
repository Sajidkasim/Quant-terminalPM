import unittest
from datetime import date

from pydantic import ValidationError

from backend.backtests import HistoricalRunRequest, OpeningSettings, SimulationRequest, max_drawdown, parse_trade_csv, simulate_trade_order
from backend.equity_calendar import session_close
from backend.historical_bars import Bar
from backend.nq_structure_shift import (
    CUTOFF, Entry, active_front_month_symbol, aggregate, evaluate, find_entry, find_exit,
    choose_data_contract, resolve_contract_for_day, scheduled_days,
)


class AnalysisTests(unittest.TestCase):
    def test_hybrid_archive_only_supplies_minute_only_months_to_minute_runs(self):
        from pathlib import Path
        from unittest.mock import patch
        from backend.backtest_jobs import DatasetOption, LocalArchive, MonthCoverage, pick_archive
        from backend.db import DomainError

        dataset_id = "a" * 64
        covered = MonthCoverage(month="2025-03", coverage="in-range")
        archive = LocalArchive(Path("seconds"), DatasetOption(
            id=dataset_id, label="NQ", dataContracts=["NQ"], months=[covered],
            secondMonths=[covered.model_copy(update={"coverage": "outside-range"})],
            archiveSizeBytes=100, archiveModifiedAt="1",
        ), fallback=Path("minutes"))
        self.assertEqual(choose_data_contract(["ES", "NQ"], "MNQ", True), "NQ")
        with patch("backend.backtest_jobs.local_archives", return_value={dataset_id: archive}):
            for interval in (15, 30, 60):
                request = HistoricalRunRequest(datasetId=dataset_id, months=["2025-03"],
                                               settings=OpeningSettings(contract="NQ", triggerSeconds=interval))
                if interval == 60:
                    self.assertIs(pick_archive(None, request), archive)
                else:
                    with self.assertRaises(DomainError) as error:
                        pick_archive(None, request)
                    self.assertEqual(error.exception.code, "backtest_month_unavailable")

    def test_minute_fallback_replaces_the_session_without_mixing_bars(self):
        from pathlib import Path
        from types import SimpleNamespace
        from unittest.mock import patch
        from backend.nq_structure_shift import replay_sessions

        day = date(2025, 3, 10)
        primary_path, fallback_path = Path("seconds"), Path("minutes")
        bar = Bar(100, 102, 99, 101)
        seconds = (day, {1: bar}, "", "NQH5", None, "")
        minute_data = (day, {0: bar, 60: bar}, "", "NQH5", None, "")
        for candidate, expected in [(minute_data, (minute_data, 60)),
                                    ((day, {0: bar}, "", "NQH5", None, ""), (seconds, 1)),
                                    ((day, {0: bar, 60: bar}, "", "NQM5", None, ""), (seconds, 1))]:
            with patch("backend.nq_structure_shift.archive_header"), patch(
                "backend.nq_structure_shift.read_sessions", side_effect=[(row for row in [seconds]),
                                                                        (row for row in [candidate])],
            ):
                rows = list(replay_sessions(primary_path, [day], OpeningSettings(triggerSeconds=60),
                                            SimpleNamespace(schema="ohlcv-1s"), fallback=fallback_path))
            self.assertEqual(rows, [expected])

    def test_job_reports_phases_and_retains_progress_on_failure(self):
        from pathlib import Path
        from unittest.mock import patch
        from backend.backtest_jobs import BacktestJobs, LocalArchive
        from backend.db import DomainError

        jobs = BacktestJobs()
        job = jobs.enqueue()
        self.assertEqual(job.phase, "queued")
        with self.assertRaises(DomainError) as duplicate:
            jobs.enqueue()
        self.assertEqual(duplicate.exception.status_code, 409)

        def fail_after_one(path, request, job_id, report):
            self.assertEqual(jobs.get(job_id).phase, "metadata")
            report(0, 3)
            self.assertEqual(jobs.get(job_id).phase, "archive")
            report(1, 3)
            self.assertEqual(jobs.get(job_id).phase, "sessions")
            raise ValueError("Missing session record")

        with patch("backend.backtest_jobs.select_runner", return_value=fail_after_one):
            request = HistoricalRunRequest(datasetId="a" * 64, months=["2026-01"])
            jobs.execute(LocalArchive(Path("unused"), None), request, job.id)
        result = jobs.get(job.id)
        self.assertEqual((result.phase, result.status, result.message), ("failed", "failed", "Missing session record"))
        self.assertEqual((result.sessionsRead, result.totalSessions), (1, 3))
        self.assertFalse(jobs.list_drafts())

    def test_replay_reference_excludes_later_candles_and_requires_every_minute(self):
        from backend.backtest_diagnostics import replay_reference
        from backend.backtests import ReplayBar, TradeReplay
        from backend.historical_bars import epoch

        day = date(2026, 1, 5)
        start = epoch(day, 11 * 60 + 10)
        end = start + 600
        bars = [ReplayBar(time=start + offset, open=100, high=110, low=90, close=103)
                for offset in range(0, 600, 60)]
        replay = TradeReplay(side="long", entryTime=end, exitTime=end, entryPrice=102, stopPrice=95,
                             exitPrice=102, exitKind="timed",
                             bars=[*bars, ReplayBar(time=end, open=100, high=1000, low=10, close=150)])
        context = replay_reference(replay, day.isoformat(), "11:10", "11:20")
        self.assertIsNotNone(context)
        self.assertEqual((context.rangePoints, context.netMovePoints, context.moveToRange), (20, 3, 0.15))
        missing = replay.model_copy(update={"bars": replay.bars[1:]})
        self.assertIsNone(replay_reference(missing, day.isoformat(), "11:10", "11:20"))

    def test_rate_context_uses_only_prior_available_vintages(self):
        from backend.macro_context import RateCache, RateVintage, match_rates

        observed = date(2026, 1, 5)
        cache = RateCache(through=date(2026, 2, 1), observations=[
            RateVintage(observationDate=observed, availableFrom=date(2026, 1, 6),
                        availableThrough=date(2026, 1, 7), percent=3.2),
            RateVintage(observationDate=observed, availableFrom=date(2026, 1, 8),
                        availableThrough=date(2026, 2, 1), percent=4.2),
        ])
        matches = match_rates(["2026-01-06", "2026-01-07", "2026-01-08", "2026-01-09", "2026-01-21"], cache)
        self.assertEqual([(row.date, row.percent) for row in matches],
                         [("2026-01-07", 3.2), ("2026-01-08", 3.2), ("2026-01-09", 4.2)])

    def test_drawdown_counts_initial_losses_and_recovers_at_new_peaks(self):
        self.assertEqual(max_drawdown([]), 0)
        self.assertEqual(max_drawdown([1, 2]), 0)
        self.assertEqual(max_drawdown([-8, 10, -4, -6, 20, -2]), 10)

    def test_shuffling_preserves_input_and_reports_constant_drawdown(self):
        pnl = [-10, -20]
        result = simulate_trade_order(pnl, SimulationRequest(trials=100))
        self.assertEqual(pnl, [-10, -20])
        self.assertEqual(result.p95DrawdownCents, 30)
        fan = result.equityFan
        self.assertIsNotNone(fan)
        self.assertEqual(fan.indices, [0, 1, 2])
        self.assertEqual(fan.actual, [0, -10, -30])
        self.assertTrue(all(max_drawdown([path[1], path[2] - path[1]]) == 30 for path in fan.samples))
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
        fan = actual.equityFan
        self.assertIsNotNone(fan)
        self.assertEqual(fan.indices, [0, 1, 2, 3])
        self.assertEqual(fan.actual, [0, -50, -50, 150])
        self.assertEqual(fan.p05[-1], actual.p05EndingPnlCents)
        self.assertEqual(fan.p50[-1], actual.medianEndingPnlCents)
        self.assertEqual(fan.p95[-1], actual.p95EndingPnlCents)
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
        legacy = OpeningSettings(stopMode="reference_candle", targetMode="nearest_swing", minRewardRisk=0.0)
        entry, reason = find_entry(self.seconds, aggregate(self.seconds, 5), 1, 99, legacy)
        self.assertEqual(reason, "")
        self.assertEqual(entry, Entry(second=611, signal=605, price=111, reference=109, stop=99, target=115, side=1))

        mirrored = {second: Bar(200 - bar.open, 200 - bar.low, 200 - bar.high, 200 - bar.close)
                    for second, bar in self.seconds.items()}
        short, reason = find_entry(mirrored, aggregate(mirrored, 5), -1, 101, legacy)
        self.assertEqual(reason, "")
        self.assertEqual(short, Entry(second=611, signal=605, price=89, reference=91, stop=101, target=85, side=-1))

    def confirmation_fixture(self):
        return {
            590: Bar(115, 116, 112, 113),
            595: Bar(113, 114, 108, 109),
            600: Bar(109, 110, 105, 106),
            605: Bar(106, 111, 106, 110),
            610: Bar(110, 110, 106, 108),
            615: Bar(108, 117, 108, 116),
            621: Bar(116, 118, 114, 117),
        }

    def test_extra_entry_confirmations_gate_the_mss_close(self):
        bars = self.confirmation_fixture()
        settings = OpeningSettings(stopMode="reference_candle", targetMode="fixed_rr", minRewardRisk=2.0)
        for mode, kinds in {
            "mss_only": [], "cisd": ["CISD"], "ifvg": ["IFVG"],
            "either": ["CISD", "IFVG"], "both": ["CISD", "IFVG"],
        }.items():
            with self.subTest(mode=mode):
                entry, reason = find_entry(bars, aggregate(bars, 5), 1, 99,
                                           settings.model_copy(update={"entryConfirmation": mode}))
                self.assertEqual(reason, "")
                self.assertEqual((entry.signal, entry.second), (615, 621))
                self.assertEqual([event.kind for event in entry.confirmations], kinds)

        both = settings.model_copy(update={"entryConfirmation": "both"})
        # The MSS candle wicks through the far edge but closes exactly on it.
        # Later inversion on the fill candle cannot qualify that MSS.
        wick_only = {**bars, 615: Bar(108, 117, 108, 112)}
        entry, reason = find_entry(wick_only, aggregate(wick_only, 5), 1, 99, both)
        self.assertIsNone(entry)
        self.assertIn("confirmation was missing", reason)
        either = settings.model_copy(update={"entryConfirmation": "either"})
        entry, _ = find_entry(wick_only, aggregate(wick_only, 5), 1, 99, either)
        self.assertEqual([event.kind for event in entry.confirmations], ["CISD"])

        from backend.execution_model import NQ_TICK_SCALE as tick

        mirrored = {second: Bar((300 - bar.open) * tick, (300 - bar.low) * tick,
                                (300 - bar.high) * tick, (300 - bar.close) * tick)
                    for second, bar in bars.items()}
        entry, reason = find_entry(mirrored, aggregate(mirrored, 5), -1, 201 * tick, both)
        self.assertEqual(reason, "")
        self.assertEqual([(event.kind, event.level // tick) for event in entry.confirmations], [("CISD", 190), ("IFVG", 188)])

    def test_extra_confirmation_cannot_survive_a_close_back_through_its_level(self):
        from backend.entry_confirmation import EntryConfirmations

        tracker = EntryConfirmations(1)
        bars = self.confirmation_fixture()
        for time in range(590, 616, 5):
            tracker.observe(time, bars[time], bars.get(time - 5), bars.get(time - 10))
        self.assertEqual([event.kind for event in tracker.active(600)], ["CISD", "IFVG"])
        self.assertEqual(tracker.active(620), ())
        tracker.observe(620, Bar(116, 117, 111, 112), bars[615], bars[610])
        self.assertEqual([event.kind for event in tracker.active(600)], ["CISD"])

    def standalone_fixture(self):
        # No local swing high forms before the breakout from the falling sequence.
        return {
            590: Bar(115, 116, 112, 113),
            595: Bar(113, 114, 108, 109),
            600: Bar(109, 110, 105, 106),
            605: Bar(106, 116, 106, 116),
            611: Bar(116, 118, 114, 117),
        }

    def test_standalone_triggers_enter_without_a_structure_shift(self):
        bars = self.standalone_fixture()
        settings = OpeningSettings(stopMode="reference_candle", targetMode="fixed_rr", minRewardRisk=2.0)
        for mode, kind in (("mss_only", None), ("cisd", None), ("ifvg", None),
                           ("cisd_only", "CISD"), ("ifvg_only", "IFVG")):
            with self.subTest(mode=mode):
                configured = settings.model_copy(update={"entryConfirmation": mode})
                entry, _ = find_entry(bars, aggregate(bars, 5), 1, 99, configured)
                if kind is None:
                    self.assertIsNone(entry)
                else:
                    self.assertEqual((entry.signal, entry.second), (605, 611))
                    self.assertEqual([event.kind for event in entry.confirmations], [kind])

        ifvg_only = {**bars, 605: Bar(106, 116, 106, 113), 611: Bar(113, 114, 112, 113)}
        entry, _ = find_entry(ifvg_only, aggregate(ifvg_only, 5), 1, 99,
                              settings.model_copy(update={"entryConfirmation": "cisd_only"}))
        self.assertIsNone(entry)
        entry, _ = find_entry(ifvg_only, aggregate(ifvg_only, 5), 1, 99,
                              settings.model_copy(update={"entryConfirmation": "ifvg_only"}))
        self.assertEqual((entry.signal, entry.second), (605, 611))

    def test_cisd_ifvg_match_rules_use_the_correct_entry_close_without_mss(self):
        bars = {**self.standalone_fixture(), 605: Bar(106, 116, 106, 113),
                610: Bar(113, 117, 113, 116), 616: Bar(116, 118, 114, 117)}
        bars.pop(611)
        settings = OpeningSettings(stopMode="reference_candle", targetMode="fixed_rr", minRewardRisk=2.0)
        both = settings.model_copy(update={"entryConfirmation": "cisd_ifvg_both"})
        entry, _ = find_entry(bars, aggregate(bars, 5), 1, 99, both)
        self.assertEqual((entry.signal, entry.second), (610, 616))
        self.assertEqual({(event.kind, event.candle) for event in entry.confirmations}, {("IFVG", 605), ("CISD", 610)})

        either = settings.model_copy(update={"entryConfirmation": "cisd_ifvg_either"})
        entry, _ = find_entry(bars, aggregate(bars, 5), 1, 99, either)
        self.assertEqual((entry.signal, entry.second), (605, 610))
        self.assertEqual([event.kind for event in entry.confirmations], ["IFVG"])

        invalidated = {**bars, 610: Bar(113, 114, 111, 112), 615: Bar(112, 117, 112, 116),
                       620: Bar(116, 118, 114, 117)}
        entry, _ = find_entry(invalidated, aggregate(invalidated, 5), 1, 99, both)
        self.assertIsNone(entry)

    def test_triggers_without_mss_replay_in_both_strategy_windows(self):
        from backend.backtests import LATE_MORNING_REVERSAL, OPENING_REVERSAL, TradeReplay
        from backend.execution_model import NQ_TICK_SCALE as t
        from backend.nq_1120_reversal import DEFAULT_1120_SETTINGS
        from backend.nq_structure_shift import opening_offset

        for window, preset in ((OPENING_REVERSAL, OpeningSettings()), (LATE_MORNING_REVERSAL, DEFAULT_1120_SETTINGS)):
            for mode, kind in (("cisd_only", "CISD"), ("ifvg_only", "IFVG"),
                               ("cisd_ifvg_both", "CISD + IFVG"), ("cisd_ifvg_either", "CISD + IFVG")):
                with self.subTest(strategy=window.strategy_id, mode=mode):
                    settings = OpeningSettings.model_validate(preset.model_dump() | {
                        "entryConfirmation": mode, "stopMode": "reference_candle", "targetMode": "fixed_rr",
                        "minRewardRisk": 2.0, "sizingMode": "fixed_contracts", "minStopPoints": None,
                        "maxMoveToRange": None,
                    })
                    start = opening_offset(window.start)
                    cutoff = opening_offset(settings.timedExit)
                    bars = {minute: Bar(120*t, 120*t, 99*t, 105*t) for minute in range(start, cutoff + 1, 60)}
                    bars.update({start + second: Bar(bar.open*t, bar.high*t, bar.low*t, bar.close*t)
                                 for second, bar in self.standalone_fixture().items()})
                    trade, session = evaluate(date(2026, 1, 5), bars, settings, window=window)
                    self.assertEqual(session.outcome, "traded")
                    replay = TradeReplay.model_validate_json(trade.replay.model_dump_json())
                    self.assertEqual(replay.signalKind, kind)
                    self.assertEqual([(event.kind, event.confirmedAt) for event in replay.entryConfirmations],
                                     [(signal, replay.signalConfirmedAt) for signal in kind.split(" + ")])
                    self.assertLess(replay.signalConfirmedAt, replay.modeledEntryAt)
                    self.assertNotIn("confirmed swing", trade.reason)

    def test_confluence_evidence_round_trips_for_both_strategies(self):
        from backend.backtests import LATE_MORNING_REVERSAL, OPENING_REVERSAL, TradeReplay
        from backend.execution_model import NQ_TICK_SCALE
        from backend.nq_1120_reversal import DEFAULT_1120_SETTINGS
        from backend.nq_structure_shift import opening_offset

        t = NQ_TICK_SCALE
        defaults = OpeningSettings()
        for window, preset in ((OPENING_REVERSAL, defaults), (LATE_MORNING_REVERSAL, DEFAULT_1120_SETTINGS)):
            with self.subTest(strategy=window.strategy_id):
                settings = preset.model_copy(update={
                    "entryConfirmation": "both", "stopMode": "reference_candle", "targetMode": "fixed_rr",
                    "minRewardRisk": 2.0, "sizingMode": "fixed_contracts", "minStopPoints": None,
                    "maxMoveToRange": None,
                })
                start = opening_offset(window.start)
                cutoff = opening_offset(settings.timedExit)
                bars = {minute: Bar(120*t, 120*t, 99*t, 105*t) for minute in range(start, cutoff + 1, 60)}
                bars.update({start + second: Bar(bar.open*t, bar.high*t, bar.low*t, bar.close*t)
                             for second, bar in self.confirmation_fixture().items()})
                trade, session = evaluate(date(2026, 1, 5), bars, settings, window=window)
                self.assertEqual(session.outcome, "traded")
                replay = TradeReplay.model_validate_json(trade.replay.model_dump_json())
                self.assertEqual([event.kind for event in replay.entryConfirmations], ["CISD", "IFVG"])
                self.assertTrue(all(event.confirmedAt == replay.signalConfirmedAt for event in replay.entryConfirmations))
                self.assertLess(replay.signalConfirmedAt, replay.modeledEntryAt)
                # Historical payloads without the new field remain valid.
                legacy = replay.model_dump(exclude={"entryConfirmations"})
                self.assertEqual(TradeReplay.model_validate(legacy).entryConfirmations, [])

    def test_indicator_filters_and_chart_flags_are_independent_in_both_windows(self):
        from dataclasses import replace
        from backend.backtests import LATE_MORNING_REVERSAL, OPENING_REVERSAL
        from backend.historical_bars import PRICE_SCALE, epoch
        from backend.market_indicators import prior_session
        from backend.nq_1120_reversal import DEFAULT_1120_SETTINGS
        from backend.nq_structure_shift import opening_offset

        day = date(2026, 1, 5)
        previous = date(2026, 1, 2)
        t = PRICE_SCALE
        prior = prior_session(previous, epoch(previous, 16 * 60), 140*t, 96*t, 112*t)
        for window, defaults in ((OPENING_REVERSAL, OpeningSettings()), (LATE_MORNING_REVERSAL, DEFAULT_1120_SETTINGS)):
            with self.subTest(strategy=window.strategy_id):
                config = defaults.model_copy(update={
                    "entryConfirmation": "ifvg_only", "stopMode": "reference_candle", "targetMode": "fixed_rr",
                    "minRewardRisk": 2.0, "sizingMode": "fixed_contracts", "minStopPoints": None, "maxMoveToRange": None,
                })
                start = opening_offset(window.start)
                cutoff = opening_offset(config.timedExit)
                bars = {minute: Bar(120*t, 120*t, 99*t, 105*t, 3) for minute in range(0, cutoff + 1, 60)}
                bars.update({start + offset: Bar(bar.open*t, bar.high*t, bar.low*t, bar.close*t, 2)
                             for offset, bar in self.standalone_fixture().items()})
                unfiltered, _ = evaluate(day, bars, config, window=window)
                self.assertIsNone(unfiltered.replay.indicators)

                overlay = config.model_copy(update={"showSessionVwap": True, "showPriorPivots": True})
                shown, _ = evaluate(day, bars, overlay, prior=prior, window=window)
                self.assertEqual(shown.model_dump(exclude={"replay": {"indicators"}}), unfiltered.model_dump(exclude={"replay": {"indicators"}}))
                evidence = shown.replay.indicators
                self.assertEqual(evidence.signalClose, 116.0)
                self.assertEqual(evidence.priorSession.levels["pivot"], 116.0)
                self.assertNotEqual(evidence.vwapAtSignal, evidence.signalClose)

                passed = config.model_copy(update={"vwapMaxDistancePoints": 100.0, "pivotMaxDistancePoints": 0.0})
                filtered, _ = evaluate(day, bars, passed, prior=prior, window=window)
                self.assertEqual(filtered.netPnlCents, unfiltered.netPnlCents)
                self.assertFalse(filtered.replay.indicators.showVwap)
                self.assertFalse(filtered.replay.indicators.showPivots)
                # A large volume print after the signal changes the chart path, never the signal evidence.
                fill_offset = filtered.replay.modeledEntryAt - epoch(day, 9 * 60 + 30)
                changed = {**bars, fill_offset: replace(bars[fill_offset], volume=10**9)}
                shifted, _ = evaluate(day, changed, passed, prior=prior, window=window)
                self.assertEqual(shifted.replay.indicators.vwapAtSignal, evidence.vwapAtSignal)
                self.assertEqual(shifted.replay.modeledEntryAt, filtered.replay.modeledEntryAt)

                for field, label in (("vwapMaxDistancePoints", "VWAP"), ("pivotMaxDistancePoints", "priorHigh")):
                    rejected = config.model_copy(update={field: 0.0, "pivotLevel": "priorHigh"})
                    trade, report = evaluate(day, bars, rejected, prior=prior, window=window)
                    self.assertIsNone(trade)
                    self.assertIn(label, report.reason)
                    self.assertEqual(report.outcome, "skipped")
                _, missing = evaluate(day, bars, passed, window=window, prior_issue="Previous regular session rolled.")
                self.assertEqual((missing.outcome, missing.reason), ("unavailable", "Previous regular session rolled."))

    def test_vwap_uses_hlc3_volume_and_stops_after_missing_history(self):
        from backend.market_indicators import closed_vwap

        first = {0: Bar(100, 110, 90, 106, 2), 1: Bar(108, 112, 104, 108, 1)}
        self.assertEqual(closed_vwap(first, 5), {0: 104})
        self.assertEqual(closed_vwap({**first, 120: Bar(150, 150, 150, 150, 10)}, 5), {0: 104})
        self.assertEqual(closed_vwap({**first, 4: Bar(100, 100, 100, 100)}, 5), {})

    def test_prior_regular_levels_use_early_close_and_same_contract(self):
        from pathlib import Path
        from types import SimpleNamespace
        from unittest.mock import patch
        from backend.historical_bars import PRICE_SCALE, epoch
        from backend.nq_structure_shift import read_sessions

        day = date(2026, 11, 30)
        prior_day = date(2026, 11, 27)
        open_at = epoch(prior_day, 9 * 60 + 30)
        close_at = epoch(prior_day, 13 * 60)
        def msg(timestamp, px):
            return SimpleNamespace(ts_event=timestamp * PRICE_SCALE, instrument_id=1,
                                   open=px, high=px, low=px, close=px, volume=7)
        raw = [msg(second, 110 if second == close_at - 60 else 100) for second in range(open_at, close_at, 60)]
        raw.extend([msg(close_at, 999), msg(epoch(day, 9 * 60 + 30), 105)])
        header = SimpleNamespace(stype_in="parent", symbols=["NQ.FUT"], schema="ohlcv-1s")
        settings = OpeningSettings(contract="NQ", showPriorPivots=True)

        def read(records, today_id):
            with patch("backend.nq_structure_shift.read_bars", side_effect=lambda _: (item for item in records)), \
                    patch("backend.nq_structure_shift.resolve_contract_for_day",
                          side_effect=lambda _, d, __: ("NQZ6", 1 if d == prior_day else today_id, "")):
                return list(read_sessions(Path("fixture"), [day], settings, header))[0]

        _, bars, _, _, prior, issue = read(raw, 1)
        self.assertEqual(bars[0].volume, 7)
        self.assertEqual((prior.day, prior.close_time, prior.close, issue), (prior_day, close_at, 110, ""))
        self.assertEqual(prior.levels, {"priorHigh": 110, "priorLow": 100, "pivot": 107, "r1": 113, "s1": 103, "r2": 117, "s2": 97})
        self.assertIn("rollover", read(raw, 2)[5])
        self.assertIn("incomplete", read(raw[1:], 1)[5])
        with self.assertRaisesRegex(ValueError, "Duplicate NQZ6"):
            read([msg(open_at, 999), *raw], 1)
        with self.assertRaisesRegex(ValueError, "Out-of-order NQZ6"):
            read([raw[1], raw[0], *raw[2:]], 1)

    def test_1120_reversal_shifts_entry_and_uses_only_its_reference_window(self):
        from datetime import datetime
        from backend.backtests import LATE_MORNING_REVERSAL
        from backend.execution_model import NQ_TICK_SCALE
        from backend.historical_bars import NY
        from backend.nq_1120_reversal import DEFAULT_1120_SETTINGS
        from backend.nq_structure_shift import opening_offset

        day = date(2026, 1, 5)
        tick = NQ_TICK_SCALE
        morning = {minute: Bar(120 * tick, 120 * tick, 99 * tick, 105 * tick)
                   for minute in range(0, CUTOFF + 1, 60)}
        morning.update({second: Bar(b.open * tick, b.high * tick, b.low * tick, b.close * tick)
                        for second, b in self.seconds.items()})
        settings = OpeningSettings(stopMode="reference_candle", targetMode="nearest_swing",
                                   minRewardRisk=0.0, timedExit="09:45", sizingMode="fixed_contracts")
        original, original_session = evaluate(day, morning, settings)
        self.assertEqual(original_session.outcome, "traded")
        self.assertIsNotNone(original)

        window = LATE_MORNING_REVERSAL
        offset = opening_offset(window.start)
        late_settings = DEFAULT_1120_SETTINGS.model_copy(update={
            "stopMode": "reference_candle", "targetMode": "nearest_swing", "minStopPoints": None,
            "maxMoveToRange": None, "timedExit": "11:25", "sizingMode": "fixed_contracts",
        })
        shifted = {second + offset: bar for second, bar in morning.items()}
        shifted[0] = Bar(tick, 1000 * tick, tick, 1000 * tick)
        late, session = evaluate(day, shifted, late_settings, window=window)
        self.assertEqual(session.outcome, "traded")
        self.assertIsNotNone(late)
        self.assertEqual(late.netPnlCents, original.netPnlCents)
        self.assertEqual(late.replay.modeledEntryAt, original.replay.modeledEntryAt + offset)
        self.assertEqual(datetime.fromtimestamp(late.replay.modeledEntryAt, NY).strftime("%H:%M:%S"), "11:20:11")
        self.assertEqual(late.replay.stopPrice, original.replay.stopPrice)
        self.assertEqual(late.replay.targetPrice, original.replay.targetPrice)
        self.assertEqual(session.referenceContext, original_session.referenceContext)

        shifted.pop(offset)
        _, missing = evaluate(day, shifted, late_settings, window=window)
        self.assertEqual(missing.outcome, "unavailable")
        self.assertIsNone(missing.referenceContext)

    def test_1120_request_rejects_settings_from_the_opening_window(self):
        from backend.backtests import LATE_MORNING_REVERSAL
        from backend.nq_1120_reversal import DEFAULT_1120_SETTINGS

        request = dict(datasetId="a" * 64, months=["2026-01"], strategy=LATE_MORNING_REVERSAL.strategy_id)
        self.assertEqual(HistoricalRunRequest(**request, settings=DEFAULT_1120_SETTINGS).reversal_window, LATE_MORNING_REVERSAL)
        with self.assertRaisesRegex(ValidationError, "at or after 11:20"):
            HistoricalRunRequest(**request, settings=OpeningSettings())

    def test_wick_touch_and_unconfirmed_future_target_do_not_trigger_entry(self):
        legacy = OpeningSettings(stopMode="reference_candle", targetMode="nearest_swing", minRewardRisk=0.0)
        wick_only = {**self.seconds, 605: Bar(107, 112, 106, 109), 611: Bar(108, 111, 107, 108)}
        trade, reason = find_entry(wick_only, aggregate(wick_only, 5), 1, 99, legacy)
        self.assertIsNone(trade)
        self.assertIn("No 5-second close", reason)

        future = {second: bar for second, bar in self.seconds.items() if second >= 590}
        future[615] = Bar(112, 120, 110, 115)
        future[620] = Bar(115, 116, 113, 114)
        trade, reason = find_entry(future, aggregate(future, 5), 1, 99, legacy)
        self.assertIsNone(trade)
        self.assertIn("no confirmed swing", reason)

    def test_lookahead_guard_rejects_future_veto_of_valid_entry(self):
        from unittest.mock import patch
        from backend import nq_structure_shift as strategy
        from backend.execution_model import NQ_TICK_SCALE

        day = date(2022, 6, 6)
        t = NQ_TICK_SCALE
        seconds = {minute: Bar(120 * t, 120 * t, 99 * t, 105 * t) for minute in range(0, CUTOFF + 1, 60)}
        seconds.update({sec: Bar(b.open * t, b.high * t, b.low * t, b.close * t) for sec, b in self.seconds.items()})
        settings = OpeningSettings(stopMode="reference_candle", targetMode="nearest_swing", minRewardRisk=0.0, timedExit="09:45", sizingMode="fixed_contracts")
        self.assertIsInstance(strategy.plan_session(day, seconds, settings), strategy.PlannedTrade)
        plan_entry = strategy.plan_entry

        def future_veto(session, bars, minutes, config, **context):
            result = plan_entry(session, bars, minutes, config, **context)
            if isinstance(result, strategy.PlannedTrade) and CUTOFF in bars:
                return strategy.BacktestSession(date=session.isoformat(), outcome="skipped", reason="Future veto")
            return result

        with patch.object(strategy, "plan_entry", side_effect=future_veto):
            with self.assertRaisesRegex(ValueError, "lookahead check failed"):
                strategy.plan_session(day, seconds, settings)

    def test_exit_uses_one_second_ordering_and_respects_cutoff(self):
        legacy = OpeningSettings(stopMode="reference_candle", targetMode="nearest_swing", minRewardRisk=0.0, timedExit="09:45")
        entry = Entry(second=611, signal=605, price=111, reference=109, stop=99, target=115, side=1)
        target_first = find_exit({611: Bar(111, 115, 110, 114), 612: Bar(105, 105, 97, 98)}, entry, legacy)
        self.assertEqual((target_first.kind, target_first.price, target_first.second), ("target", 115, 611))
        same_second = find_exit({611: Bar(111, 116, 98, 100)}, entry, legacy)
        self.assertEqual((same_second.kind, same_second.price), ("stop", 99))
        gap = find_exit({611: Bar(111, 113, 108, 110), 612: Bar(97, 115, 97, 110)}, entry, legacy)
        self.assertEqual((gap.kind, gap.price), ("gap_stop", 97))
        timed = find_exit({611: Bar(111, 113, 110, 112), CUTOFF: Bar(113, 116, 98, 114)}, entry, legacy)
        self.assertEqual((timed.kind, timed.price, timed.second), ("timed", 113, CUTOFF))

    def test_configurable_entry_window_and_unavailable_vs_flat_session(self):
        legacy = OpeningSettings(entryStart="09:41", stopMode="reference_candle", targetMode="nearest_swing", minRewardRisk=0.0, timedExit="09:45")
        self.assertIsNone(find_entry(self.seconds, aggregate(self.seconds, 5), 1, 99, legacy)[0])
        day = date(2022, 6, 6)
        flat = {offset: Bar(100, 100, 100, 100) for offset in range(0, CUTOFF + 1, 60)}
        self.assertEqual(evaluate(day, flat, OpeningSettings(timedExit="09:45"))[1].outcome, "skipped")
        del flat[CUTOFF]
        self.assertEqual(evaluate(day, flat, OpeningSettings(timedExit="09:45"))[1].outcome, "unavailable")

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
        # Prices in integer NQ_TICK_SCALE units (1 tick = 0.25 pt = 250_000_000)
        from backend.execution_model import NQ_TICK_SCALE
        t = NQ_TICK_SCALE
        scaled = {
            second: Bar(bar.open * t, bar.high * t, bar.low * t, bar.close * t)
            for second, bar in self.seconds.items()
        }
        candles = aggregate(scaled, 5)
        # Morning extreme long stop is 103 ticks (25.75 pts), entry 111 ticks (27.75 pts) -> risk = 8 ticks (2.0 pts)
        # 1.5R fixed target = 111 + 12 = 123 ticks (30.75 pts)
        entry, reason = find_entry(
            scaled, candles, 1, 99 * t,
            OpeningSettings(stopMode="morning_extreme", targetMode="fixed_rr", minRewardRisk=1.5),
        )
        self.assertEqual(reason, "")
        self.assertIsNotNone(entry)
        self.assertEqual(entry.stop, 103 * t)
        self.assertEqual(entry.target, 123 * t)

        # Volatility cap skips entries whose stop distance (2.0 pts) exceeds maxStopPoints (1.25 pts)
        capped, cap_reason = find_entry(
            scaled, candles, 1, 99 * t,
            OpeningSettings(stopMode="morning_extreme", targetMode="fixed_rr", minRewardRisk=1.5, maxStopPoints=1.25),
        )
        self.assertIsNone(capped)
        self.assertIn("volatility cap", cap_reason)

        # Min R:R filter skips setups with nearest-swing reward < minRewardRisk * risk
        low_rr, rr_reason = find_entry(
            scaled, candles, 1, 99 * t,
            OpeningSettings(stopMode="morning_extreme", targetMode="nearest_swing", minRewardRisk=1.5),
        )
        self.assertIsNone(low_rr)
        self.assertIn("below 1.5R", rr_reason)

        # fixed_rr requires minRewardRisk > 0
        with self.assertRaises(ValidationError):
            OpeningSettings(targetMode="fixed_rr", minRewardRisk=0.0)

        # build_month omits None optional fields (e.g. maxStopPoints=None) cleanly
        from pathlib import Path
        from backend.backtests import summarize_run_settings
        from backend.nq_structure_shift import build_month
        built = build_month(Path("nq.dbn.zst"), "2022-06", OpeningSettings(maxStopPoints=None), [], [], None)
        self.assertNotIn("maxStopPoints", built.strategy.parameters)

        # Odd-tick risk in fixed_rr rounds strictly away from entry to nearest 0.25-pt tick
        for shift in (0, 1):
            odd = {
                580: Bar((105 + shift) * t, (110 + shift) * t, (104 + shift) * t, (108 + shift) * t),
                585: Bar((108 + shift) * t, (115 + shift) * t, (100 + shift) * t, (112 + shift) * t),
                590: Bar((105 + shift) * t, (106 + shift) * t, (103 + shift) * t, (104 + shift) * t),
                595: Bar((104 + shift) * t, (109 + shift) * t, (104 + shift) * t, (108 + shift) * t),
                600: Bar((106 + shift) * t, (108 + shift) * t, (104 + shift) * t, (107 + shift) * t),
                605: Bar((107 + shift) * t, (112 + shift) * t, (106 + shift) * t, (110 + shift) * t),
                611: Bar((111 + shift) * t, (113 + shift) * t, (108 + shift) * t, (112 + shift) * t),
            }
            long_odd, err = find_entry(
                odd, aggregate(odd, 5), 1, 99 * t,
                OpeningSettings(stopMode="morning_extreme", targetMode="fixed_rr", minRewardRisk=1.5),
            )
            self.assertEqual(err, "")
            self.assertEqual(long_odd.target, (111 + shift + 17) * t)

            mirrored = {k: Bar(300 * t - b.open, 300 * t - b.low, 300 * t - b.high, 300 * t - b.close)
                        for k, b in odd.items()}
            short_odd, err = find_entry(
                mirrored, aggregate(mirrored, 5), -1, 201 * t,
                OpeningSettings(stopMode="morning_extreme", targetMode="fixed_rr", minRewardRisk=1.5),
            )
            self.assertEqual(err, "")
            self.assertEqual(short_odd.target, (300 - 111 - shift - 17) * t)

        # structure_swing stop & opening_open target
        swing_entry, swing_err = find_entry(
            scaled, candles, 1, 99 * t,
            OpeningSettings(stopMode="structure_swing", targetMode="opening_open", minRewardRisk=1.0),
            opening_open=130 * t,
        )
        self.assertEqual(swing_err, "")
        self.assertEqual(swing_entry.stop, 103 * t)
        self.assertEqual(swing_entry.target, 130 * t)

        label = summarize_run_settings({
            "contract": "MNQ", "stopMode": "morning_extreme", "targetMode": "fixed_rr",
            "minRewardRisk": 1.5, "maxStopPoints": 30, "slippageTicksPerSide": 1, "contracts": 5,
            "sizingMode": "fixed_contracts",
        })
        self.assertEqual(label, "MNQ ($2/pt) · Morning extreme · 1.5R target · cap 30pt · 1t slip · 5 ct")

    def test_or_midpoint_trend_filter_direction_and_trigger_intervals(self):
        from backend.execution_model import NQ_TICK_SCALE
        # 10-minute opening range: 09:30 opens at 200 ticks (50.00), drops to 100 ticks (25.00), closes 140 ticks (35.00)
        # or_high=50.00, or_low=25.00 -> or_range=25.00 pts, or_midpoint=37.50 (150 ticks), |move|=15.00 -> ratio=0.60
        t = NQ_TICK_SCALE
        day = date(2022, 6, 7)
        seconds = {}
        for m in range(0, 600, 60):
            seconds[m] = Bar(200 * t, 200 * t, 100 * t, 140 * t)
        seconds[600] = Bar(115 * t, 120 * t, 110 * t, 118 * t)
        seconds[605] = Bar(118 * t, 126 * t, 116 * t, 122 * t)
        seconds[610] = Bar(122 * t, 124 * t, 118 * t, 120 * t)
        seconds[615] = Bar(121 * t, 129 * t, 120 * t, 128 * t)  # closes above 126 swing
        seconds[621] = Bar(130 * t, 132 * t, 129 * t, 131 * t)  # entry at 32.50 (130 ticks)
        seconds[660] = Bar(131 * t, 152 * t, 130 * t, 150 * t)  # hits 37.50 OR midpoint target
        for m in range(720, 960, 60):
            seconds[m] = Bar(150 * t, 151 * t, 149 * t, 150 * t)

        trade, session = evaluate(day, seconds, OpeningSettings(
            stopMode="morning_extreme", targetMode="or_midpoint",
            minTargetPoints=2.5, maxStopRangeMultiple=0.5, maxMoveToRange=0.65, timedExit="09:45",
        ))
        self.assertEqual(session.outcome, "traded")
        self.assertEqual(trade.replay.targetPrice, 37.50)
        self.assertEqual(trade.replay.exitKind, "target")
        self.assertEqual(trade.replay.stopPrice, 25.00)

        # Trend-drive filter rejects ratio 0.60 when maxMoveToRange=0.50
        _, trend_skip = evaluate(day, seconds, OpeningSettings(
            stopMode="morning_extreme", targetMode="or_midpoint", maxMoveToRange=0.50, timedExit="09:45",
        ))
        self.assertEqual(trend_skip.outcome, "skipped")
        self.assertIn("Trend-drive", trend_skip.reason)

        # Direction filter skips long fade when short_only
        _, dir_skip = evaluate(day, seconds, OpeningSettings(
            stopMode="morning_extreme", targetMode="or_midpoint", direction="short_only", timedExit="09:45",
        ))
        self.assertEqual(dir_skip.outcome, "skipped")
        self.assertIn("short only", dir_skip.reason)

        # OR-multiple stop cap rejects 7.5pt stop when max is 0.20 * 25pt = 5pt
        _, or_cap_skip = evaluate(day, seconds, OpeningSettings(
            stopMode="morning_extreme", targetMode="or_midpoint", maxStopRangeMultiple=0.20, timedExit="09:45",
        ))
        self.assertEqual(or_cap_skip.outcome, "skipped")
        self.assertIn("opening range", or_cap_skip.reason)

        # Structural check precedes optional maxStop: if entry is already past 50% midpoint,
        # report "already crossed" instead of blaming maxStopRangeMultiple.
        past_mid = dict(seconds)
        past_mid[621] = Bar(160 * t, 162 * t, 159 * t, 161 * t)
        _, crossed_skip = evaluate(day, past_mid, OpeningSettings(
            stopMode="morning_extreme", targetMode="or_midpoint", maxStopRangeMultiple=0.50, timedExit="09:45",
        ))
        self.assertEqual(crossed_skip.outcome, "skipped")
        self.assertIn("already crossed", crossed_skip.reason)

        # Min target filter rejects 5.0pt target when minTargetPoints=6.0
        _, min_tgt_skip = evaluate(day, seconds, OpeningSettings(
            stopMode="morning_extreme", targetMode="or_midpoint", minTargetPoints=6.0, timedExit="09:45",
        ))
        self.assertEqual(min_tgt_skip.outcome, "skipped")
        self.assertIn("minimum", min_tgt_skip.reason)

        # 60s trigger requires at least a 2-minute entry window
        with self.assertRaises(ValidationError):
            OpeningSettings(triggerSeconds=60, entryStart="09:40", entryEnd="09:41")

        # 15s trigger execution & replay interval + dynamic executionNotes
        from pathlib import Path
        from backend.nq_structure_shift import build_month
        seconds_15 = {m: Bar(200 * t, 200 * t, 100 * t, 140 * t) for m in range(0, 600, 60)}
        seconds_15[600] = Bar(115 * t, 120 * t, 110 * t, 118 * t)
        seconds_15[615] = Bar(118 * t, 126 * t, 116 * t, 122 * t)
        seconds_15[630] = Bar(122 * t, 124 * t, 118 * t, 120 * t)
        seconds_15[645] = Bar(121 * t, 129 * t, 120 * t, 128 * t)
        seconds_15[662] = Bar(130 * t, 152 * t, 129 * t, 150 * t)
        for m in range(720, 960, 60):
            seconds_15[m] = Bar(150 * t, 151 * t, 149 * t, 150 * t)
        s15 = OpeningSettings(triggerSeconds=15, stopMode="morning_extreme", targetMode="or_midpoint", timedExit="09:45")
        trade_15, sess_15 = evaluate(day, seconds_15, s15)
        self.assertEqual(sess_15.outcome, "traded")
        self.assertEqual(trade_15.replay.barIntervalSeconds, 15)
        self.assertEqual(trade_15.replay.targetPrice, 37.50)
        month_payload = build_month(Path("nq.dbn.zst"), "2022-06", s15, [trade_15], [sess_15], None)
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

        # End-to-end evaluate() applies stopBufferTicks (2 ticks = 0.50 pt) and targetRangePercent=75
        from backend.execution_model import NQ_TICK_SCALE
        t = NQ_TICK_SCALE
        day = date(2022, 6, 7)
        seconds = {m: Bar(200 * t, 200 * t, 100 * t, 140 * t) for m in range(0, 600, 60)}
        seconds[600] = Bar(115 * t, 120 * t, 110 * t, 118 * t)
        seconds[605] = Bar(118 * t, 126 * t, 116 * t, 122 * t)
        seconds[610] = Bar(122 * t, 124 * t, 118 * t, 120 * t)
        seconds[615] = Bar(121 * t, 129 * t, 120 * t, 128 * t)
        seconds[621] = Bar(130 * t, 132 * t, 129 * t, 131 * t)
        seconds[660] = Bar(131 * t, 176 * t, 99 * t, 175 * t)  # dips to 99 ticks (saved by 2-tick buffer -> stop=98 ticks = 24.50!), hits 175 ticks = 43.75
        for m in range(720, 960, 60):
            seconds[m] = Bar(175 * t, 176 * t, 174 * t, 175 * t)
        trade, sess = evaluate(day, seconds, OpeningSettings(
            stopMode="morning_extreme", stopBufferTicks=2,
            targetMode="or_midpoint", targetRangePercent=75, timedExit="09:45",
        ))
        self.assertEqual(sess.outcome, "traded")
        self.assertEqual(trade.replay.stopPrice, 24.50)
        self.assertEqual(trade.replay.targetPrice, 43.75)
        self.assertEqual(trade.replay.exitKind, "target")

    def test_risk_percent_sizing_and_post_exit_replay_bars(self):
        from backend.backtests import summarize_run_settings
        from backend.execution_model import NQ_TICK_SCALE

        day = date(2022, 6, 7)
        t = NQ_TICK_SCALE
        # 10m OR: 50.00 -> 25.00 low, close 35.00 (or_mid=37.50). Long entry at 32.50, stop at 25.00 -> 7.50 pts risk.
        # MNQ ($2/pt): 1 contract risk = $15.00 -> floor($500 / $15) = 33 MNQ contracts!
        # NQ ($20/pt): 1 contract risk = $150.00 -> floor($500 / $150) = 3 NQ contracts!
        seconds = {m: Bar(200 * t, 200 * t, 100 * t, 140 * t) for m in range(0, 600, 60)}
        seconds[600] = Bar(115 * t, 120 * t, 110 * t, 118 * t)
        seconds[605] = Bar(118 * t, 126 * t, 116 * t, 122 * t)
        seconds[610] = Bar(122 * t, 124 * t, 118 * t, 120 * t)
        seconds[615] = Bar(121 * t, 129 * t, 120 * t, 128 * t)
        seconds[621] = Bar(130 * t, 132 * t, 129 * t, 131 * t)
        seconds[660] = Bar(131 * t, 152 * t, 130 * t, 150 * t)  # hits 37.50 (+5.00 pts) at 660s
        for m in range(720, 960, 60):
            seconds[m] = Bar(150 * t, 151 * t, 149 * t, 150 * t)
        seconds[1200] = Bar(152 * t, 155 * t, 151 * t, 154 * t)
        seconds[1260] = Bar(154 * t, 156 * t, 153 * t, 155 * t)
        seconds[1320] = Bar(160 * t, 162 * t, 159 * t, 161 * t)

        # MNQ: 33 contracts * 5.00 pts * $2/pt = $330.00 gross (33000c);
        # costs = 2 * ($0.62 + 1 tick * $0.50) * 33 = 2 * 112c * 33 = 7392c -> net = 25608c
        trade, sess = evaluate(day, seconds, OpeningSettings(
            contract="MNQ", stopMode="morning_extreme", targetMode="or_midpoint", timedExit="09:45",
            postExitMinutes=10, sizingMode="risk_percent", accountSizeUsd=50_000, riskPercent=1.0,
            feeCentsPerContractPerSide=62, slippageTicksPerSide=1,
        ), contract_symbol="NQM2")
        self.assertEqual(sess.outcome, "traded")
        self.assertEqual(trade.symbol, "MNQ (NQM2)")
        self.assertEqual(trade.replay.shares, 33)
        self.assertEqual(trade.replay.pointMultiplier, 2)
        self.assertEqual(trade.grossPnlCents, 33000)
        self.assertEqual(trade.netPnlCents, 25608)
        bar_offsets = [b.time - trade.replay.exitTime for b in trade.replay.bars]
        self.assertIn(540, bar_offsets)
        self.assertIn(600, bar_offsets)
        self.assertNotIn(660, bar_offsets)

        # NQ ($20/pt): 3 contracts * 5.00 pts * $20/pt = $300.00 gross (30000c);
        # costs = 2 * ($2.25 + 1 tick * $5.00) * 3 = 2 * 725c * 3 = 4350c -> net = 25650c
        nq_trade, nq_sess = evaluate(day, seconds, OpeningSettings(
            contract="NQ", stopMode="morning_extreme", targetMode="or_midpoint", timedExit="09:45",
            sizingMode="risk_percent", accountSizeUsd=50_000, riskPercent=1.0,
            feeCentsPerContractPerSide=225, slippageTicksPerSide=1,
        ), contract_symbol="NQM2")
        self.assertEqual(nq_sess.outcome, "traded")
        self.assertEqual(nq_trade.symbol, "NQ (NQM2)")
        self.assertEqual(nq_trade.replay.shares, 3)
        self.assertEqual(nq_trade.replay.pointMultiplier, 20)
        self.assertEqual(nq_trade.grossPnlCents, 30000)
        self.assertEqual(nq_trade.netPnlCents, 25650)

        # Optional maxContracts cap works in both risk_percent and fixed_contracts modes
        capped_settings = OpeningSettings(
            contract="MNQ", stopMode="morning_extreme", targetMode="or_midpoint", timedExit="09:45",
            sizingMode="risk_percent", maxContracts=10, feeCentsPerContractPerSide=62, slippageTicksPerSide=1,
        )
        for settings in (capped_settings, capped_settings.model_copy(update={"sizingMode": "fixed_contracts", "contracts": 20})):
            with self.subTest(sizing_mode=settings.sizingMode):
                capped, session = evaluate(day, seconds, settings)
                self.assertEqual(session.outcome, "traded")
                self.assertEqual(capped.replay.shares, 10)
                self.assertEqual(capped.netPnlCents, 10000 - 2 * 112 * 10)
                self.assertIn("Max-contract cap", capped.reason)

        # Tiny budget where floor(risk / stop_per_contract) == 0 -> cleanly skipped
        _, too_wide = evaluate(day, seconds, OpeningSettings(
            contract="NQ", stopMode="morning_extreme", targetMode="or_midpoint", timedExit="09:45",
            sizingMode="risk_percent", accountSizeUsd=10_000, riskPercent=1.0,  # $100 budget < $150 1-NQ stop
        ))
        self.assertEqual(too_wide.outcome, "skipped")
        self.assertIn("risk budget", too_wide.reason)

        # CME quarterly rollover & 10-year symbol reuse resolution
        self.assertEqual(active_front_month_symbol(date(2022, 6, 10)), "NQM2")  # Friday before roll Monday
        self.assertEqual(active_front_month_symbol(date(2022, 6, 13)), "NQU2")  # Roll Monday (4d before 3rd Fri June 17)
        self.assertEqual(active_front_month_symbol(date(2022, 12, 12)), "NQH3")  # Dec roll Monday -> next year H3
        from unittest.mock import MagicMock
        hdr = MagicMock(stype_in="parent", symbols=["NQ.FUT"], mappings={
            "NQM2": [
                {"start_date": date(2011, 3, 2), "end_date": date(2012, 9, 30), "symbol": "20924"},
                {"start_date": date(2021, 3, 7), "end_date": date(2022, 6, 26), "symbol": "2895"},
            ],
        })
        self.assertEqual(resolve_contract_for_day(hdr, date(2012, 5, 10)), ("NQM2", 20924, ""))
        self.assertEqual(resolve_contract_for_day(hdr, date(2022, 5, 10)), ("NQM2", 2895, ""))

        # Summary label describes MNQ, $500 risk (1% of $50k), optional maxContracts, and LEAN engine badge
        label = summarize_run_settings({
            "contract": "MNQ", "stopMode": "morning_extreme", "targetMode": "or_midpoint",
            "sizingMode": "risk_percent", "accountSizeUsd": 50_000, "riskPercent": 1.0,
            "slippageTicksPerSide": 1, "feeCentsPerContractPerSide": 62,
        })
        self.assertIn("MNQ ($2/pt)", label)
        self.assertIn("$500 risk (1% of $50k)", label)
        self.assertNotIn("max ", label)

        capped_lean_label = summarize_run_settings({
            "contract": "NQ", "stopMode": "morning_extreme", "targetMode": "or_midpoint",
            "sizingMode": "risk_percent", "accountSizeUsd": 50_000, "riskPercent": 1.0,
            "maxContracts": 5, "slippageTicksPerSide": 1,
        }, engine="lean")
        self.assertTrue(capped_lean_label.startswith("LEAN · NQ ($20/pt)"))
        self.assertIn("max 5 ct", capped_lean_label)

    def test_archive_contract_selection_requires_explicit_proxy_and_prefers_native(self):
        self.assertEqual(choose_data_contract(["MNQ", "NQ"], "MNQ", True), "MNQ")
        self.assertEqual(choose_data_contract(["NQ"], "MNQ", True), "NQ")
        with self.assertRaisesRegex(ValueError, "Native MNQ"):
            choose_data_contract(["NQ"], "MNQ", False)

    def test_lean_runner_serialization_validation_and_zero_trade_skip(self):
        import json
        import tempfile
        from decimal import Decimal
        from pathlib import Path
        from unittest.mock import MagicMock, patch

        from backend.execution_model import NQ_TICK_SCALE
        from backend.lean_runner import _encode_orders_json, run_lean

        # Exact Decimal serialization preserves precision without binary float drift
        raw = _encode_orders_json("20220607", "20220607", 50_000, {
            "20220607": {
                "Entry": 621, "Cutoff": 900, "Shares": 10, "Side": 1,
                "Price": 12_450_250_000_000, "Stop": 12_425_000_000_000,
                "Target": 12_475_750_000_000, "BreakevenTrigger": None,
            },
        })
        parsed = json.loads(raw, parse_float=Decimal)
        self.assertEqual(parsed["Plans"]["20220607"]["Price"], Decimal("12450.25"))
        self.assertEqual(parsed["Plans"]["20220607"]["Stop"], 12425)
        self.assertEqual(parsed["Plans"]["20220607"]["Target"], Decimal("12475.75"))
        self.assertIsNone(parsed["Plans"]["20220607"]["BreakevenTrigger"])

        day = date(2022, 6, 7)
        t = NQ_TICK_SCALE
        seconds = {m: Bar(200 * t, 200 * t, 100 * t, 140 * t) for m in range(0, 600, 60)}
        seconds[600] = Bar(115 * t, 120 * t, 110 * t, 118 * t)
        seconds[605] = Bar(118 * t, 126 * t, 116 * t, 122 * t)
        seconds[610] = Bar(122 * t, 124 * t, 118 * t, 120 * t)
        seconds[615] = Bar(121 * t, 129 * t, 120 * t, 128 * t)
        seconds[621] = Bar(130 * t, 132 * t, 129 * t, 131 * t)
        seconds[660] = Bar(131 * t, 152 * t, 130 * t, 150 * t)
        for m in range(720, 960, 60):
            seconds[m] = Bar(150 * t, 151 * t, 149 * t, 150 * t)

        req = HistoricalRunRequest(
            engine="lean",
            datasetId="a" * 64,
            months=["2022-06"],
            settings=OpeningSettings(
                contract="MNQ", allowProxy=True, stopMode="morning_extreme", targetMode="or_midpoint", timedExit="09:45",
                sizingMode="risk_percent", accountSizeUsd=50_000, riskPercent=1.0,
                maxContracts=10, breakevenAtR=0.5, feeCentsPerContractPerSide=62, slippageTicksPerSide=1,
            ),
        )

        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            archive = tmp_path / "nq.dbn.zst"
            archive.write_bytes(b"stub")
            runtime = tmp_path / "lean-runtime"
            runtime.mkdir()
            (runtime / "version").write_text("rev1234\n")

            good_fills = [
                {"Date": "20220607", "Second": 621, "Kind": "entry", "Price": Decimal("32.50"), "Quantity": 10, "NativeTime": 1654609222.0},
                {"Date": "20220607", "Second": 660, "Kind": "target", "Price": Decimal("37.50"), "Quantity": -10, "NativeTime": 1654609261.0},
            ]
            statuses: list[str] = []

            def run_with_fills(fills, day_bars=seconds):
                with (
                    patch("backend.lean_runner.runtime_path", return_value=runtime),
                    patch("backend.lean_runner.archive_header", return_value=MagicMock(stype_in="parent", symbols=["NQ.FUT"])),
                    patch("backend.lean_runner.scheduled_days", return_value=[day]),
                    patch("backend.lean_runner.read_sessions", return_value=iter([(day, day_bars, "", "NQM2", None, "")])),
                    patch("backend.lean_runner.launch", return_value=fills) as mock_launch,
                ):
                    return run_lean(archive, req, "batch_1", lambda d, t: None, on_status=statuses.append), mock_launch

            runs, mock_launch = run_with_fills(good_fills)
            self.assertEqual(mock_launch.call_count, 1)
            self.assertEqual(statuses, ["Running LEAN order replay…"])
            self.assertEqual(len(runs), 1)
            replay = runs[0].trades[0].replay
            self.assertEqual(runs[0].trades[0].symbol, "MNQ (NQM2)")
            self.assertEqual(runs[0].historical.dataContract, "NQ")
            self.assertEqual(replay.shares, 10)
            self.assertEqual(replay.pointMultiplier, 2)
            self.assertEqual(replay.modeledEntryAt - replay.entryTime, 1)
            self.assertEqual(replay.signalConfirmedAt, replay.entryTime)
            self.assertEqual(replay.nativeEntryAt, float(replay.modeledEntryAt + 1))
            self.assertEqual(replay.nativeExitAt, float(replay.modeledExitAt + 1))
            self.assertEqual(runs[0].trades[0].netPnlCents, 10000 - 2 * 112 * 10)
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
            flat = {m: Bar(100 * t, 100 * t, 100 * t, 100 * t) for m in range(0, 960, 60)}
            zero_runs, zero_launch = run_with_fills([], day_bars=flat)
            self.assertEqual(zero_launch.call_count, 0)
            self.assertEqual(statuses, [])
            self.assertEqual(zero_runs[0].trades, [])

            # Missing runtime version file raises ValueError (not misleading archive OSError)
            (runtime / "version").unlink()
            with self.assertRaisesRegex(ValueError, "LEAN runtime version"):
                run_with_fills([], day_bars=flat)

        # Multi-month execute_months() returns 1 unified run spanning periodStart..periodEnd
        from backend.nq_structure_shift import execute_months
        with (
            patch("backend.nq_structure_shift.archive_header", return_value=MagicMock(stype_in="parent", symbols=["NQ.FUT"])),
            patch("backend.nq_structure_shift.scheduled_days", side_effect=lambda m: [date(2022, 5, 2)] if m == "2022-05" else [date(2022, 6, 7)]),
            patch("backend.nq_structure_shift.read_sessions", return_value=iter([
                (date(2022, 5, 2), seconds, "", "NQM2", None, ""),
                (date(2022, 6, 7), seconds, "", "NQM2", None, ""),
            ])),
        ):
            unified = execute_months(
                Path("nq.dbn.zst"), ["2022-05", "2022-06"],
                OpeningSettings(timedExit="09:45", allowProxy=True), lambda d, t: None, {},
            )
            self.assertEqual(len(unified), 1)
            self.assertEqual((unified[0].periodStart, unified[0].periodEnd), ("2022-05-01", "2022-06-30"))
            self.assertEqual(len(unified[0].trades), 2)
            self.assertEqual(len(unified[0].sessions), 2)

    def test_hurricane_sandy_and_multiyear_limits(self):
        from backend.equity_calendar import session_close
        from backend.backtests import month_range

        self.assertEqual(session_close(date(2012, 10, 29)), 0)
        self.assertEqual(session_close(date(2012, 10, 30)), 0)
        self.assertEqual(session_close(date(2012, 10, 31)), 16 * 60)

        # Full 2010-06 -> 2022-07 (146 months) validates cleanly
        months: list[str] = []
        cursor = date(2010, 6, 1)
        while cursor <= date(2022, 7, 1):
            months.append(cursor.isoformat()[:7])
            _, cursor = month_range(cursor.isoformat()[:7])
        self.assertEqual(len(months), 146)
        req = HistoricalRunRequest(datasetId="a" * 64, months=months)
        self.assertEqual(len(req.months), 146)

    def test_cutoff_minute_fallback_and_strict_unavailable(self):
        from backend.historical_bars import PRICE_SCALE

        t = PRICE_SCALE // 4
        # Opening drop -> long reversal; entry fills at 621, price drifts without hitting stop/target until cutoff.
        base = {m: Bar(400 * t, 404 * t, 396 * t, 398 * t) for m in range(0, 900, 60)}
        base[0] = Bar(440 * t, 444 * t, 400 * t, 402 * t)
        base[540] = Bar(396 * t, 400 * t, 380 * t, 384 * t)
        # Confirmed 5s swing high at 590..600 -> break at 615 -> entry at 621
        base[585] = Bar(384 * t, 388 * t, 382 * t, 386 * t)
        base[590] = Bar(386 * t, 392 * t, 384 * t, 390 * t)
        base[595] = Bar(390 * t, 390 * t, 384 * t, 386 * t)
        base[610] = Bar(386 * t, 390 * t, 385 * t, 388 * t)
        base[615] = Bar(388 * t, 396 * t, 388 * t, 395 * t)
        base[621] = Bar(394 * t, 395 * t, 392 * t, 394 * t)

        # Missing exact 09:45:00 (900), first real print in cutoff minute is 09:45:03 (903)
        with_fallback = dict(base)
        with_fallback[903] = Bar(397 * t, 398 * t, 396 * t, 397 * t)
        settings = OpeningSettings(
            stopMode="morning_extreme", targetMode="fixed_rr", minRewardRisk=2.0, timedExit="09:45",
        )
        trade, session = evaluate(date(2010, 6, 10), with_fallback, settings, contract_symbol="NQM0")
        self.assertIsNotNone(trade)
        self.assertEqual(session.outcome, "traded")
        self.assertEqual(trade.replay.exitKind, "timed")
        self.assertEqual(trade.replay.modeledExitAt - trade.replay.modeledEntryAt, 903 - 621)
        self.assertIn("09:45:03", trade.reason)

        # Entire 09:45 cutoff minute empty (next print is 09:46:00 = 960) -> strictly unavailable
        no_cutoff_minute = dict(base)
        no_cutoff_minute[960] = Bar(397 * t, 398 * t, 396 * t, 397 * t)
        trade2, session2 = evaluate(date(2010, 6, 10), no_cutoff_minute, settings, contract_symbol="NQM0")
        self.assertIsNone(trade2)
        self.assertEqual(session2.outcome, "unavailable")

    def test_lean_year_chunking_multi_year(self):
        import json
        from decimal import Decimal
        from pathlib import Path
        from tempfile import TemporaryDirectory
        from unittest.mock import MagicMock, patch
        from backend.historical_bars import PRICE_SCALE
        from backend.lean_runner import run_lean

        t = PRICE_SCALE
        seconds = {m: Bar(100 * t, 101 * t, 99 * t, 100 * t) for m in range(0, 960, 60)}
        seconds[0] = Bar(105 * t, 105 * t, 100 * t, 100 * t)
        seconds[540] = Bar(100 * t, 100 * t, 98 * t, 99 * t)
        seconds[590] = Bar(99 * t, 99 * t, 97 * t, 98 * t)
        seconds[595] = Bar(98 * t, 99 * t, 97 * t, 98 * t)
        seconds[600] = Bar(98 * t, 101 * t, 98 * t, 100 * t)
        seconds[605] = Bar(100 * t, 100 * t, 99 * t, 99 * t)
        seconds[610] = Bar(99 * t, 100 * t, 99 * t, 100 * t)
        seconds[615] = Bar(100 * t, 102 * t, 100 * t, 102 * t)
        seconds[621] = Bar(101 * t, 101 * t, 100 * t, 101 * t)
        seconds[660] = Bar(101 * t, 120 * t, 101 * t, 120 * t)
        # Fallback cutoff at 902 (no bar at 900)
        seconds.pop(900)
        seconds[902] = Bar(101 * t, 102 * t, 100 * t, 101 * t)

        d1, d2 = date(2021, 6, 7), date(2022, 6, 7)
        req = HistoricalRunRequest(
            engine="lean", datasetId="a" * 64, months=["2021-06", "2022-06"],
            settings=OpeningSettings(
                stopMode="morning_extreme", targetMode="fixed_rr", minRewardRisk=1.0, timedExit="09:45", allowProxy=True,
            ),
        )
        with TemporaryDirectory() as tmp:
            archive = Path(tmp) / "nq.dbn.zst"
            archive.write_bytes(b"stub")
            runtime = Path(tmp) / "lean-runtime"
            runtime.mkdir()
            (runtime / "version").write_text("rev1234\n")
            statuses: list[str] = []
            seen_cutoffs: list[int] = []

            def fake_launch(_runtime, work: Path):
                orders = json.loads((work / "orders.json").read_text())
                out = []
                for key, plan in orders["Plans"].items():
                    seen_cutoffs.append(plan["Cutoff"])
                    out.append({"Date": key, "Second": plan["Entry"], "Kind": "entry", "Price": Decimal(str(plan["Price"])), "Quantity": plan["Shares"] * plan["Side"], "NativeTime": 1.0})
                    out.append({"Date": key, "Second": 660, "Kind": "target", "Price": Decimal(str(plan["Target"])), "Quantity": -plan["Shares"] * plan["Side"], "NativeTime": 2.0})
                return out

            with (
                patch("backend.lean_runner.runtime_path", return_value=runtime),
                patch("backend.lean_runner.archive_header", return_value=MagicMock(stype_in="parent", symbols=["NQ.FUT"])),
                patch("backend.lean_runner.scheduled_days", side_effect=lambda m: [d1] if m == "2021-06" else [d2]),
                patch("backend.lean_runner.read_sessions", return_value=iter([
                    (d1, seconds, "", "NQM1", None, ""),
                    (d2, seconds, "", "NQM2", None, ""),
                ])),
                patch("backend.lean_runner.launch", side_effect=fake_launch) as mock_launch,
            ):
                runs = run_lean(archive, req, "batch_multi", lambda d, t: None, on_status=statuses.append)

            self.assertEqual(mock_launch.call_count, 2)
            self.assertEqual(seen_cutoffs, [902, 902])
            self.assertEqual(statuses, [
                "Running LEAN order replay · 2021 (1/2)…",
                "Running LEAN order replay · 2022 (2/2)…",
            ])
            self.assertEqual(len(runs), 1)
            self.assertEqual(len(runs[0].trades), 2)
            self.assertEqual((runs[0].periodStart, runs[0].periodEnd), ("2021-06-01", "2022-06-30"))

    def test_compressed_storage_and_lazy_trade_replay_api(self):
        import json
        from pathlib import Path
        from tempfile import TemporaryDirectory
        from backend.db import DeskStore, DomainError, _decode_run_json, _encode_run_json
        from backend.historical_bars import PRICE_SCALE
        from backend.main import _serialize_detail

        big_text = json.dumps({"padding": "x" * 300_000})
        blob = _encode_run_json(big_text)
        self.assertIsInstance(blob, bytes)
        self.assertLess(len(blob), 5000)
        self.assertEqual(_decode_run_json(blob), big_text)

        # Save a run with replay bars, serialize lightweight (include_replay=False), then fetch single-trade replay
        t = PRICE_SCALE // 4
        bars = {m: Bar(400 * t, 404 * t, 396 * t, 398 * t) for m in range(0, 960, 60)}
        bars[0] = Bar(440 * t, 444 * t, 400 * t, 402 * t)
        bars[540] = Bar(396 * t, 400 * t, 380 * t, 384 * t)
        bars[585] = Bar(384 * t, 388 * t, 382 * t, 386 * t)
        bars[590] = Bar(386 * t, 392 * t, 384 * t, 390 * t)
        bars[595] = Bar(390 * t, 390 * t, 384 * t, 386 * t)
        bars[610] = Bar(386 * t, 390 * t, 385 * t, 388 * t)
        bars[615] = Bar(388 * t, 396 * t, 388 * t, 395 * t)
        bars[621] = Bar(394 * t, 395 * t, 392 * t, 394 * t)
        bars[660] = Bar(394 * t, 460 * t, 394 * t, 460 * t)
        settings = OpeningSettings(stopMode="morning_extreme", targetMode="fixed_rr", minRewardRisk=1.0, timedExit="09:45")
        trade, sess = evaluate(date(2022, 6, 7), bars, settings, contract_symbol="NQM2")
        self.assertIsNotNone(trade)

        with TemporaryDirectory() as tmp:
            store = DeskStore(db_path=Path(tmp) / "desk.db")
            from backend.nq_structure_shift import build_run
            payload = build_run(Path("nq.dbn.zst"), ["2022-06"], settings, [trade], [sess], None)
            from backend.backtests import ReplayIndicators, ReplayVwapPoint
            indicators = ReplayIndicators(showVwap=True, signalClose=101, vwapAtSignal=100,
                                          vwap=[ReplayVwapPoint(confirmedAt=trade.replay.entryTime, value=100)])
            annotated = trade.model_copy(update={"replay": trade.replay.model_copy(update={"indicators": indicators})})
            saved = store.save_backtest(payload.model_copy(update={"trades": [annotated]}))

            # Verify list_backtests works without reading run_json blobs and get_backtest round-trips
            listed = store.list_backtests()
            self.assertEqual(len(listed), 1)
            self.assertEqual(listed[0].id, saved.summary.id)

            light_resp = _serialize_detail(store.get_backtest(saved.summary.id), include_replay=False)
            light_body = json.loads(light_resp.body.decode("utf-8"))
            self.assertEqual(light_body["trades"][0]["replay"]["bars"], [])
            self.assertEqual(light_body["trades"][0]["replay"]["side"], "long")

            self.assertEqual(store.compact_backtest(saved.summary.id), light_body)
            self.assertEqual(light_body["trades"][0]["replay"]["indicators"]["vwap"], [])
            self.assertEqual(light_body["trades"][0]["replay"]["indicators"]["vwapAtSignal"], 100)
            full_replay = store.get_backtest_trade_replay(saved.summary.id, 0)
            self.assertEqual(full_replay.indicators, indicators)
            self.assertEqual(len(full_replay.bars), len(trade.replay.bars))
            with self.assertRaises(DomainError) as ctx:
                store.get_backtest_trade_replay(saved.summary.id, 99)
            self.assertEqual(ctx.exception.status_code, 404)
            store.delete_backtest(saved.summary.id)
            with self.assertRaises(DomainError):
                store.get_backtest_trade_replay(saved.summary.id, 0)

    def test_session_block_bootstrap_splits_at_missing_month_calendar_gaps(self):
        from backend.backtests import BacktestCreate, BacktestSession, ClosedTrade, simulate_backtest

        # Two separate 2-day islands separated by a 10-month gap (e.g. Jan 2025 -> Dec 2025):
        # blockSessions=3 must fail instead of bridging across the missing months!
        run = BacktestCreate(
            strategy={"name": "Test", "version": "test", "rules": "Test"},
            dataset="fixture", periodStart="2025-01-02", periodEnd="2025-12-23",
            executionNotes="Test",
            trades=[
                ClosedTrade(closedAt="2025-01-02T14:50:00Z", netPnlCents=50000),
                ClosedTrade(closedAt="2025-12-22T14:50:00Z", netPnlCents=-25000),
            ],
            sessions=[
                BacktestSession(date="2025-01-02", outcome="traded", reason="Trade"),
                BacktestSession(date="2025-01-03", outcome="skipped", reason="Skip"),
                BacktestSession(date="2025-12-22", outcome="traded", reason="Trade"),
                BacktestSession(date="2025-12-23", outcome="skipped", reason="Skip"),
            ],
        )
        with self.assertRaisesRegex(ValueError, "Not enough consecutive covered sessions"):
            simulate_backtest(run, SimulationRequest(method="session-block-bootstrap-v1", blockSessions=3))
        # blockSessions=2 succeeds cleanly using the two separate 2-day blocks without bridging the gap!
        res = simulate_backtest(run, SimulationRequest(method="session-block-bootstrap-v1", blockSessions=2, trials=100, seed=7))
        self.assertEqual(res.blockSessions, 2)

    def test_min_stop_points_skips_tight_signal_and_allows_valid_stop(self):
        from backend.backtests import summarize_run_settings
        from backend.historical_bars import PRICE_SCALE

        # Validation: minStopPoints > maxStopPoints rejected
        with self.assertRaises(ValidationError):
            OpeningSettings(minStopPoints=25.0, maxStopPoints=10.0)

        t = PRICE_SCALE
        # Opening drop -> long reversal.
        # Entry at 621 has price=100, morning low=92 -> 8-pt stop!
        bars = {m: Bar(100 * t, 102 * t, 98 * t, 100 * t) for m in range(0, 960, 60)}
        bars[0] = Bar(120 * t, 120 * t, 100 * t, 100 * t)
        bars[540] = Bar(99 * t, 100 * t, 92 * t, 96 * t)
        bars[585] = Bar(96 * t, 97 * t, 95 * t, 96 * t)
        bars[590] = Bar(96 * t, 99 * t, 95 * t, 97 * t)
        bars[595] = Bar(97 * t, 98 * t, 95 * t, 96 * t)
        bars[610] = Bar(96 * t, 98 * t, 95 * t, 97 * t)
        bars[615] = Bar(97 * t, 101 * t, 97 * t, 100 * t)
        bars[621] = Bar(100 * t, 101 * t, 99 * t, 100 * t)
        bars[660] = Bar(100 * t, 130 * t, 100 * t, 130 * t)

        # With minStopPoints=15 -> 8-pt stop is skipped cleanly with exact reason
        s_skip = OpeningSettings(stopMode="morning_extreme", targetMode="fixed_rr", minRewardRisk=2.0, minStopPoints=15.0, timedExit="09:45")
        tr_skip, sess_skip = evaluate(date(2022, 6, 7), bars, s_skip, contract_symbol="NQM2")
        self.assertIsNone(tr_skip)
        self.assertEqual(sess_skip.outcome, "skipped")
        self.assertIn("15-point minimum", sess_skip.reason)

        # With minStopPoints=8 -> 8-pt stop meets minimum and enters cleanly
        s_ok = s_skip.model_copy(update={"minStopPoints": 8.0})
        tr_ok, sess_ok = evaluate(date(2022, 6, 7), bars, s_ok, contract_symbol="NQM2")
        self.assertIsNotNone(tr_ok)
        self.assertEqual(sess_ok.outcome, "traded")

        # With minStopPoints=15, minStopMode='widen' -> takes trade, widens stop from 92 -> 85 (15 pts),
        # scales 2R target to 130 (30 pts), and sizes whole contracts off the widened 15-pt stop ($30/MNQ -> 16 ct)
        s_widen = s_skip.model_copy(update={"minStopMode": "widen"})
        tr_widen, sess_widen = evaluate(date(2022, 6, 7), bars, s_widen, contract_symbol="NQM2")
        self.assertIsNotNone(tr_widen)
        self.assertEqual(sess_widen.outcome, "traded")
        self.assertEqual(tr_widen.replay.stopPrice, 85.0)
        self.assertEqual(tr_widen.replay.targetPrice, 130.0)
        self.assertEqual(tr_widen.replay.shares, 16)
        self.assertIn("stop≥15pt widen", summarize_run_settings(s_widen.model_dump(exclude_none=True)))

        # Settings label shows concise stop≥15pt pill
        label = summarize_run_settings(s_skip.model_dump(exclude_none=True))
        self.assertIn("stop≥15pt", label)
