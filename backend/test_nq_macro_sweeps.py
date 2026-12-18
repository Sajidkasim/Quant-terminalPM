import unittest

from .execution_model import NQ_TICK_SCALE
from .historical_bars import Bar
from .nq_macro_sweeps import EXTENDED_MACRO_WINDOWS, MACRO_WINDOWS, detect_sweeps


def clock(hour, minute, second=0):
    return hour * 3600 + minute * 60 + second


def bar(high, low):
    return Bar(high * NQ_TICK_SCALE, high * NQ_TICK_SCALE,
               low * NQ_TICK_SCALE, low * NQ_TICK_SCALE)


class MacroSweepTests(unittest.TestCase):
    def test_next_minute_can_take_new_low_without_future_data(self):
        a, b, c = clock(9, 50), clock(9, 51), clock(9, 52)
        seconds = {a: bar(108, 96), a + 40: bar(108, 95), b: bar(105, 95),
                   b + 7: bar(105, 94), b + 20: bar(105, 93), c: bar(100, 92)}
        sweeps = list(detect_sweeps(seconds, clock(9, 30)))
        self.assertEqual([(x.second, x.side, x.level // NQ_TICK_SCALE) for x in sweeps],
                         [(b + 7, "low", 95), (c, "low", 93)])
        pruned = {second: value for second, value in seconds.items() if second <= b + 7}
        self.assertEqual(list(detect_sweeps(pruned, clock(9, 30))), sweeps[:1])

    def test_both_macros_and_end_exclusive(self):
        first, second = MACRO_WINDOWS
        seconds = {clock(9, 49): bar(100, 90), first[0]: bar(101, 91),
                   first[1]: bar(102, 91), second[0]: bar(103, 91),
                   second[1]: bar(104, 91)}
        sweeps = list(detect_sweeps(seconds, clock(9, 30)))
        self.assertEqual([(x.second, x.level // NQ_TICK_SCALE) for x in sweeps],
                         [(first[0], 100), (second[0], 102)])

    def test_midnight_baseline_and_extended_window_boundaries(self):
        seconds = {-60: bar(200, 80), 0: bar(100, 90), clock(9, 44): bar(101, 91),
                   clock(9, 45): bar(102, 91), clock(10, 14): bar(103, 91),
                   clock(10, 15): bar(104, 91), clock(10, 45): bar(105, 91),
                   clock(11, 14): bar(106, 91), clock(11, 15): bar(107, 91)}
        sweeps = list(detect_sweeps(seconds, 0, windows=EXTENDED_MACRO_WINDOWS))
        self.assertEqual([(x.second, x.level // NQ_TICK_SCALE) for x in sweeps],
                         [(clock(9, 45), 101), (clock(10, 14), 102),
                          (clock(10, 45), 104), (clock(11, 14), 105)])
        self.assertFalse(list(detect_sweeps(seconds, -60, windows=EXTENDED_MACRO_WINDOWS)))

    def test_london_is_separate_and_a_prior_take_consumes_the_level(self):
        a = clock(9, 55)
        london = (clock(3, 0), clock(5, 0))
        seconds = {london[0]: bar(110, 85), clock(9, 30): bar(100, 84), a: bar(111, 83)}
        sweeps = list(detect_sweeps(seconds, clock(9, 30), london))
        self.assertCountEqual([(x.reference, x.side, x.level // NQ_TICK_SCALE) for x in sweeps],
                              [("london", "high", 110), ("day", "high", 100), ("day", "low", 84)])

    def test_trading_day_carries_overnight_extremes_into_both_macros(self):
        previous_evening = clock(20, 0) - 86400
        asia = (previous_evening, clock(2, 0))
        london = (clock(2, 0), clock(7, 0))
        first, second = (window[0] for window in MACRO_WINDOWS)
        seconds = {previous_evening: bar(120, 80), clock(3, 0): bar(110, 85),
                   clock(9, 30): bar(100, 90), first: bar(111, 85),
                   second: bar(121, 79)}
        sweeps = list(detect_sweeps(seconds, clock(18, 0) - 86400, london, asia))
        actual = [(x.second, x.reference, x.side, x.level // NQ_TICK_SCALE) for x in sweeps]
        self.assertCountEqual(actual, [(first, "london", "high", 110),
                                      (second, "day", "high", 120), (second, "day", "low", 80),
                                      (second, "asia", "high", 120), (second, "asia", "low", 80),
                                      (second, "london", "low", 85)])


if __name__ == "__main__":
    unittest.main()
