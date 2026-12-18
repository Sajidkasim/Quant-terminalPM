import unittest
from dataclasses import asdict
from datetime import date, time
from zoneinfo import ZoneInfo

from .backtests import SMT_ID, HistoricalRunRequest, MacroSettings, asia_offsets
from .execution_model import NQ_TICK_SCALE
from .historical_bars import Bar
from .nq_es_smt import SMT_WINDOW, paired_sweeps
from .nq_macro_reversal import MACRO_DAY_OPEN, MACRO_WINDOWS, bucket, local_london, replay


def bar(open_, high, low, close):
    return Bar(*(tick * NQ_TICK_SCALE for tick in (open_, high, low, close)))


class MacroReversalTests(unittest.TestCase):
    sweep = 9 * 3600 + 50 * 60

    def fixture(self):
        start = self.sweep
        return {
            start - 60: bar(105, 110, 100, 105),
            start - 45: bar(105, 108, 95, 104),
            start - 30: bar(104, 108, 99, 104),
            start - 15: bar(104, 109, 101, 104),
            start: bar(104, 111, 98, 104),
            start + 14: bar(104, 105, 93, 94),
            start + 15: bar(94, 95, 55, 61),
            16 * 3600 - 1: bar(68, 70, 67, 70),
        }

    def test_targets_share_entry_and_stop_and_final_extreme_is_review_only(self):
        seconds = self.fixture()
        results = [row for row in replay(seconds) if row.interval == 15]
        two, three = results
        self.assertEqual((two.sweep_at, two.mss_at, two.entry_at), ("09:50:00", "09:50:15", "09:50:15"))
        self.assertEqual((two.entry, two.stop), (23.5, 28.0))
        self.assertEqual((two.entry, two.stop), (three.entry, three.stop))
        self.assertEqual((two.target, three.target), (14.5, 10.0))
        self.assertEqual((two.exit_kind, three.exit_kind), ("target", "timed"))
        self.assertEqual((two.net_cents, three.net_cents), (1576, 976))
        self.assertTrue(two.extreme_is_final_cash_high_or_low)
        seconds[16 * 3600 - 5] = bar(103, 122, 102, 105)
        revised = [row for row in replay(seconds) if row.interval == 15]
        self.assertFalse(revised[0].extreme_is_final_cash_high_or_low)
        self.assertEqual((revised[0].entry_at, revised[0].entry, revised[0].stop),
                         (two.entry_at, two.entry, two.stop))
        summary = bucket([asdict(row) for row in revised])
        self.assertIsNone(summary[0]["final_day_extreme"]["win_rate_pct"])

    def test_a_post_market_open_print_cannot_trigger_entry(self):
        seconds = self.fixture()
        seconds.pop(self.sweep + 15)
        self.assertFalse(replay(seconds))

    def test_london_local_time_handles_us_uk_dst_gap(self):
        zone = ZoneInfo("Europe/London")
        self.assertEqual(local_london(date(2026, 3, 9), zone, time(8), time(10)), (4 * 3600, 6 * 3600))
        self.assertEqual(local_london(date(2026, 4, 7), zone, time(8), time(10)), (3 * 3600, 5 * 3600))

    def test_both_macros_with_one_candle_size(self):
        first = self.fixture()
        later = {second + 3600: Bar(*(price + 20 * NQ_TICK_SCALE for price in (b.open, b.high, b.low, b.close)))
                 for second, b in first.items() if second < 11 * 3600}
        results = replay({**first, **later}, intervals=(15,))
        self.assertEqual([(row.macro, row.interval, row.target_r) for row in results],
                         [("09:50", 15, 2), ("09:50", 15, 3), ("10:50", 15, 2), ("10:50", 15, 3)])
        first_only = replay({**first, **later}, intervals=(15,), windows=((self.sweep, self.sweep + 1200),))
        self.assertEqual([r for r in results if r.macro == "09:50"], first_only)

    def test_asia_uses_new_york_hours_across_midnight(self):
        self.assertEqual(asia_offsets("20:00", "02:00"), (-4 * 3600, 2 * 3600))
        with self.assertRaises(ValueError):
            MacroSettings(asiaStart="20:00")

    def fvg_fixture(self):
        seconds = self.fixture()
        seconds[self.sweep + 15] = bar(84, 88, 79, 82)
        seconds[self.sweep + 30] = bar(84, 89, 82, 87)
        return seconds

    def test_fvg_retest_waits_for_confirmation_and_sizes_the_same_for_both_targets(self):
        seconds = self.fvg_fixture()
        results = replay(seconds, intervals=(15,), fvg_retest=True, account_size_usd=5_000)
        two, three = results
        self.assertEqual((two.mss_at, two.gap_confirmed_at, two.entry_at),
                         ("09:50:15", "09:50:30", "09:50:30"))
        self.assertEqual((two.entry, two.stop, two.contracts), (22.0, 28.0, 3))
        self.assertEqual((two.entry_at, two.entry, two.stop, two.contracts),
                         (three.entry_at, three.entry, three.stop, three.contracts))
        self.assertEqual((two.target, three.target), (10.0, 4.0))
        self.assertEqual(replay(seconds, intervals=(15,), fvg_retest=True, account_size_usd=1_000), [])

    def test_fvg_retest_requires_a_tap_and_rejects_gap_through(self):
        seconds = self.fvg_fixture()
        seconds.pop(self.sweep + 30)
        self.assertEqual(replay(seconds, fvg_retest=True, intervals=(15,)), [])
        seconds[self.sweep + 30] = bar(104, 105, 85, 90)
        self.assertEqual(replay(seconds, fvg_retest=True, intervals=(15,)), [])

    def test_target_price_at_retest_bar_open_cannot_exit_before_fill(self):
        seconds = self.fvg_fixture()
        seconds[self.sweep + 30] = bar(35, 89, 30, 80)
        results = replay(seconds, intervals=(15,), fvg_retest=True)
        self.assertEqual([row.exit_kind for row in results], ["timed", "timed"])

    def test_20_ny_anchor_counts_overnight_extreme_from_the_first_print(self):
        seconds = self.fvg_fixture()
        seconds[MACRO_DAY_OPEN - 1] = bar(130, 135, 95, 122)
        seconds[MACRO_DAY_OPEN] = bar(100, 110, 96, 105)
        self.assertEqual(len(replay(seconds, day_start=MACRO_DAY_OPEN, fvg_retest=True, intervals=(15,))), 2)
        seconds[MACRO_DAY_OPEN] = bar(120, 125, 96, 115)
        self.assertEqual(replay(seconds, day_start=MACRO_DAY_OPEN, fvg_retest=True, intervals=(15,)), [])

    def test_break_even_acts_after_trigger_second_and_honors_costs(self):
        seconds = self.fvg_fixture()
        seconds[self.sweep + 31] = bar(85, 89, 63, 81)  # +1R and trades back through entry
        seconds[self.sweep + 32] = bar(80, 90, 79, 89)
        off = replay(seconds, intervals=(15,), fvg_retest=True)
        enabled = replay(seconds, intervals=(15,), fvg_retest=True, breakeven_at_r=1)
        self.assertEqual(off[0].exit_kind, "timed")
        self.assertEqual((enabled[0].exit_kind, enabled[0].exit_at), ("breakeven", "09:50:32"))
        self.assertEqual(enabled[0].exit, enabled[0].entry)
        self.assertEqual(enabled[0].net_cents, -224 * enabled[0].contracts)

    def test_three_r_target_can_move_to_break_even_at_two_r(self):
        seconds = self.fvg_fixture()
        seconds[self.sweep + 31] = bar(84, 85, 39, 68)
        seconds[self.sweep + 32] = bar(76, 89, 76, 89)
        two, three = replay(seconds, intervals=(15,), fvg_retest=True, breakeven_at_r=2)
        self.assertEqual((two.exit_kind, three.exit_kind), ("target", "breakeven"))
        self.assertEqual(three.exit_at, "09:50:32")
        self.assertEqual(MacroSettings(targetR=3, breakevenAtR=2).breakevenAtR, 2)
        self.assertIsNone(MacroSettings().breakevenAtR)
        with self.assertRaisesRegex(ValueError, "below the profit target"):
            MacroSettings(targetR=2, breakevenAtR=2)

    def pullback_fixture(self):
        start = self.sweep
        return {
            start - 60: bar(105, 110, 95, 105),
            start: bar(105, 111, 105, 108),
            start + 15: bar(108, 108, 95, 98),
            start + 30: bar(98, 106, 97, 104),
            start + 45: bar(104, 105, 97, 101),
            start + 60: bar(101, 101, 88, 89),
            start + 75: bar(90, 94, 88, 91),
            start + 90: bar(92, 95, 91, 93),
            16 * 3600 - 1: bar(68, 70, 67, 70),
        }

    def test_break_of_post_sweep_swing_uses_wick_level_in_both_directions(self):
        bearish = self.pullback_fixture()
        # Mirror the same price sequence to exercise the long direction too.
        mirror = 250 * NQ_TICK_SCALE
        bullish = {second: Bar(mirror - b.open, mirror - b.low, mirror - b.high, mirror - b.close)
                   for second, b in bearish.items()}
        for side, seconds, level in (("high", bearish, 23.75), ("low", bullish, 38.75)):
            two, three = replay(seconds, fvg_retest=True, require_pullback=True, intervals=(15,))
            self.assertEqual((two.swept_high_or_low, two.swing_at, two.mss_at, two.entry_at),
                             (side, "09:50:15", "09:51:15", "09:51:30"))
            self.assertEqual(two.mss_level, level)
            self.assertLessEqual(two.gap_low, level)
            self.assertGreaterEqual(two.gap_high, level)
            self.assertEqual(two.entry_at, three.entry_at)

    def test_strict_mss_ignores_wick_touches_and_cisd_without_a_pullback(self):
        seconds = self.pullback_fixture()
        seconds[self.sweep + 60] = bar(101, 101, 88, 96)  # Low crossed the swing. Body did not.
        self.assertFalse(replay(seconds, fvg_retest=True, require_pullback=True, intervals=(15,)))
        self.assertTrue(replay(self.fvg_fixture(), fvg_retest=True, intervals=(15,)))
        self.assertFalse(replay(self.fvg_fixture(), fvg_retest=True, require_pullback=True, intervals=(15,)))

    def test_gap_must_span_the_broken_swing_level(self):
        seconds = self.pullback_fixture()
        seconds[self.sweep + 45] = bar(104, 105, 94, 101)
        seconds[self.sweep + 75] = bar(90, 93, 88, 91)  # Gap sits entirely below the 95 swing.
        self.assertFalse(replay(seconds, fvg_retest=True, require_pullback=True, intervals=(15,)))

    def test_smt_compares_both_markets_against_their_own_levels_inside_same_minute(self):
        t = self.sweep
        nq = {t - 60: bar(100, 110, 90, 100), t: bar(104, 111, 92, 105),
              t + 60: bar(104, 109, 89, 95), t + 120: bar(102, 112, 88, 95)}
        es = {t - 60: bar(195, 200, 185, 195), t: bar(195, 199, 191, 195),
              t + 60: bar(195, 198, 184, 194), t + 120: bar(194, 201, 183, 193)}
        _, sources = paired_sweeps(nq, es, MACRO_DAY_OPEN)
        self.assertEqual(sources[(t, "high")], "NQ")
        self.assertEqual(sources[(t + 60, "low")], "both")
        self.assertEqual(sources[(t + 120, "high")], "both")
        es[t] = bar(195, 202, 191, 195)
        nq[t] = bar(104, 110, 92, 105)
        _, sources = paired_sweeps(nq, es, MACRO_DAY_OPEN)
        self.assertEqual(sources[(t, "high")], "ES")
        es.pop(t)
        self.assertNotIn((t, "high"), paired_sweeps(nq, es, MACRO_DAY_OPEN)[1])

    def test_paired_replay_filters_joint_sweep_without_changing_off_entry(self):
        old = self.pullback_fixture()
        nq = {self.sweep + (t - self.sweep) * 4: b for t, b in old.items() if t < 11 * 3600}
        nq[16 * 3600 - 60] = bar(68, 70, 67, 70)
        es = {stamp: bar(195, 200, 185, 195) for stamp in nq}
        kwargs = dict(fvg_retest=True, require_pullback=True, intervals=(60,), windows=(SMT_WINDOW,))
        with_smt = replay(nq, es=es, require_smt=True, **kwargs)
        self.assertTrue(with_smt)
        self.assertEqual((with_smt[0].sweep_extreme, with_smt[0].stop), (27.75, 28.0))
        self.assertEqual(with_smt, replay(nq, es=es, **kwargs))
        es[self.sweep] = bar(195, 201, 185, 195)
        self.assertFalse(replay(nq, es=es, require_smt=True, **kwargs))
        self.assertEqual(replay(nq, es=es, **kwargs)[0].entry_at, with_smt[0].entry_at)

    def test_es_led_stop_stays_at_nq_sweep_minute_and_invalidates_if_breached(self):
        t = self.sweep
        nq = {t + (second - t) * 4: candle for second, candle in self.pullback_fixture().items()
              if second < 11 * 3600}
        nq[16 * 3600 - 60] = bar(68, 70, 67, 70)
        nq[t - 240] = bar(105, 120, 95, 105)
        es = {second: bar(195, 200, 185, 195) for second in nq}
        es[t] = bar(195, 201, 185, 195)
        kwargs = dict(es=es, require_smt=True, fvg_retest=True, require_pullback=True,
                      intervals=(60,), windows=(SMT_WINDOW,))
        large, _ = replay(nq, **kwargs)
        small, _ = replay(nq, account_size_usd=5_000, **kwargs)
        self.assertEqual((large.sweep_source, large.sweep_extreme, large.stop), ("ES", 27.75, 28.0))
        self.assertEqual((large.entry, large.stop, large.target), (small.entry, small.stop, small.target))
        self.assertGreater(large.contracts, small.contracts)

        nq[t + 180] = bar(104, 114, 97, 101)
        self.assertFalse(replay(nq, **kwargs))

    def test_smt_profile_requires_its_own_window_and_one_minute_interval(self):
        settings = dict(macroStart="09:30", smtMode="off", dayAnchor="20:00", triggerSeconds=60,
                        entryModel="pullback_fvg_retest", sizingMode="risk_percent")
        request = HistoricalRunRequest(strategy=SMT_ID, datasetId="0" * 64, months=["2026-10"], settings=settings)
        self.assertEqual(request.settings.smtMode, "off")
        with self.assertRaisesRegex(ValueError, "1-minute"):
            MacroSettings(**{**settings, "triggerSeconds": 15})
        for window in ("09:50", "10:50", "both"):
            request = HistoricalRunRequest(strategy=SMT_ID, datasetId="0" * 64, months=["2026-10"],
                                           settings={**settings, "macroStart": window, "entryModel": "fvg_retest"})
            self.assertEqual(request.settings.macroStart, window)

    def test_paired_classic_mss_works_in_both_macros_without_strict_pullback(self):
        nq = {self.sweep + (t - self.sweep) * 4: b for t, b in self.fvg_fixture().items() if t < 11 * 3600}
        nq.update({t + 3600: Bar(*(price + 20 * NQ_TICK_SCALE for price in (b.open, b.high, b.low, b.close)))
                   for t, b in nq.items()})
        nq[16 * 3600 - 60] = bar(68, 70, 67, 70)
        es = {t: bar(195, 200, 185, 195) for t in nq}
        kwargs = dict(es=es, fvg_retest=True, intervals=(60,), require_smt=True)
        classic = replay(nq, windows=MACRO_WINDOWS, **kwargs)
        self.assertEqual([row.macro for row in classic], ["09:50", "09:50", "10:50", "10:50"])
        self.assertEqual(replay(nq, windows=MACRO_WINDOWS[1:], **kwargs), classic[2:])
        self.assertFalse(replay(nq, windows=MACRO_WINDOWS, require_pullback=True, **kwargs))
        self.assertFalse(replay(nq, windows=MACRO_WINDOWS, require_displacement=True, **kwargs))

    def test_displacement_body_creates_gap_after_either_market_sweeps(self):
        t = self.sweep
        source = self.pullback_fixture()
        nq = {t + (second - t) * 4: candle for second, candle in source.items() if second < 11 * 3600}
        nq[16 * 3600 - 60] = bar(68, 70, 67, 70)
        es = {second: bar(195, 200, 185, 195) for second in nq}
        kwargs = dict(fvg_retest=True, require_displacement=True, intervals=(60,), windows=MACRO_WINDOWS)
        short, _ = replay(nq, es=es, require_smt=True, **kwargs)
        self.assertEqual((short.sweep_source, short.swing_at, short.mss_at, short.gap_confirmed_at, short.entry_at),
                         ("NQ", "09:51:00", "09:55:00", "09:56:00", "09:56:00"))
        missing_tap = dict(nq)
        del missing_tap[t + 360]
        self.assertFalse(replay(missing_tap, es=es, require_smt=True, **kwargs))
        mirrored = {second: bar(250 - b.open // NQ_TICK_SCALE, 250 - b.low // NQ_TICK_SCALE,
                               250 - b.high // NQ_TICK_SCALE, 250 - b.close // NQ_TICK_SCALE)
                    for second, b in nq.items()}
        long, _ = replay(mirrored, es=es, require_smt=True, **kwargs)
        self.assertEqual((long.swept_high_or_low, long.entry_at), ("low", short.entry_at))

        es[t] = bar(195, 201, 185, 195)
        self.assertFalse(replay(nq, es=es, require_smt=True, **kwargs))
        self.assertEqual(replay(nq, es=es, **kwargs)[0].sweep_source, "both")
        nq[t - 240] = bar(105, 120, 95, 105)
        self.assertEqual(replay(nq, es=es, require_smt=True, **kwargs)[0].sweep_source, "ES")

        nq[t + 240] = bar(94, 94, 88, 89)  # Opens past the swing and never crosses it with the body.
        self.assertTrue(replay(nq, es=es, require_smt=True, **{**kwargs, "require_displacement": False}))
        self.assertFalse(replay(nq, es=es, require_smt=True, **kwargs))
        nq[t + 240] = bar(101, 101, 88, 96)  # Wick crosses the swing, body closes above.
        self.assertFalse(replay(nq, es=es, require_smt=True, **kwargs))


if __name__ == "__main__":
    unittest.main()
