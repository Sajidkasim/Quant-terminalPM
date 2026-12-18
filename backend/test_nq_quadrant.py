import unittest
from datetime import date
from pathlib import Path
from tempfile import TemporaryDirectory

from .backtests import QUADRANT_ID, BacktestCreate, HistoricalRunRequest, QuadrantSettings, StrategySnapshot, TradeReplay
from .db import DeskStore
from .eth_sessions import Candle, Session
from .execution_model import NQ_TICK_SCALE
from .historical_bars import Bar, epoch
from .nq_quadrant import evaluate, rejection_wicks
from .nq_structure_shift import aggregate


def candle(at, ticks, width=60):
    return Candle(at, at + width, Bar(*(n * NQ_TICK_SCALE for n in ticks)), at)


def reaction_fixture(width=60):
    day = date(2025, 7, 15)
    open_at = epoch(day, 570)
    bars = [candle(open_at + i * width, (110, 113, 108, 111), width) for i in range(-15, -5)]
    sequence = [
        (111, 114, 109, 111), (111, 116, 109, 112), (111, 114, 108, 112),
        (109, 113, 106, 108), (108, 112, 107, 109),
        (109, 112, 103, 108), (108, 112, 105, 109), (108, 121, 107, 120),
        (120, 122, 119, 121), (121, 160, 120, 158),
    ]
    bars.extend(candle(open_at + i * width, ticks, width) for i, ticks in enumerate(sequence, -5))
    seconds = {bar.start: bar.bar for bar in bars}
    minutes = [Candle(start, start + 60, bar, start) for start, bar in aggregate(seconds, 60).items()]
    session = Session(day, open_at - 60 * 60, epoch(day, 1020), True, "NQU5", 1,
                      seconds=seconds, minutes=minutes)
    profile = QuadrantSettings(keyMinutes=240, minWickPct=50, minWickPoints=1, strength=1,
                               useMss=True, useCisd=False, useIfvg=False, displacementMultiple=1.5,
                               entryMinutes=width / 60)
    wick, = rejection_wicks(candle(open_at - 6 * 3600, (120, 132, 80, 122), 4 * 3600), profile)
    return session, profile, wick, open_at


class QuadrantTests(unittest.TestCase):
    def test_reversed_fibonacci_bands_only_measure_the_wick(self):
        profile = QuadrantSettings(keyMinutes=240, minWickPct=50, minWickPoints=1)
        wick, = rejection_wicks(candle(0, (120, 132, 80, 122)), profile)
        self.assertEqual((wick.base, wick.tip), (120 * NQ_TICK_SCALE, 80 * NQ_TICK_SCALE))
        self.assertEqual(wick.band("lower"), (26_200_000_000, 27_900_000_000))
        self.assertEqual(wick.band("upper"), (22_100_000_000, 23_800_000_000))
        self.assertFalse(rejection_wicks(candle(0, (120, 132, 80, 122)),
                                         profile.model_copy(update={"minWickPoints": 12})))

    def test_same_side_touch_then_later_displacement_fills_and_uses_local_swing(self):
        session, profile, wick, open_at = reaction_fixture()
        day = session.day
        # This synthetic feed already supplies the completed higher-timeframe wick.
        trade = evaluate(session, profile, [wick])
        self.assertIsNotNone(trade)
        replay = TradeReplay.model_validate_json(trade.replay.model_dump_json())
        self.assertEqual((replay.quadrant.touchedZone, replay.quadrant.confirmation), ("lower", "MSS"))
        self.assertEqual((replay.signalTime, replay.modeledEntryAt, replay.stopPrice),
                         (open_at + 120, open_at + 180, 25.5))
        self.assertEqual(replay.exitKind, "target")
        with TemporaryDirectory() as path:
            store = DeskStore(db_path=Path(path) / "desk.db")
            saved = store.save_backtest(BacktestCreate(
                strategy=StrategySnapshot(name="Quadrant", version=QUADRANT_ID, rules="Wick reaction fixture"),
                periodStart=day.isoformat(), periodEnd=day.isoformat(), dataset="Fixture", trades=[trade],
                executionNotes="Storage round trip",
            ))
            summary = store.compact_backtest(saved.summary.id)
            self.assertEqual(summary["trades"][0]["replay"]["quadrant"], replay.quadrant.model_dump(mode="json"))
            self.assertEqual(store.get_backtest_trade_replay(saved.summary.id, 0).quadrant, replay.quadrant)
        self.assertIsNone(evaluate(session, profile.model_copy(update={"displacementMultiple": 10,
                                                                       "displacementBodyPct": 99}), [wick]))
        self.assertIsNone(evaluate(session, profile.model_copy(update={"quadrantTarget": "opposite"}), [wick]))

    def test_subminute_confirmations_fill_on_the_next_bucket_and_replay_native_bars(self):
        for width in (15, 30):
            with self.subTest(width=width):
                session, profile, wick, opened = reaction_fixture(width)
                trade = evaluate(session, profile, [wick])
                self.assertIsNotNone(trade)
                replay = trade.replay
                self.assertEqual((replay.barIntervalSeconds, replay.signalTime, replay.signalConfirmedAt),
                                 (width, opened + 2 * width, opened + 3 * width))
                self.assertEqual((replay.modeledEntryAt, replay.stopPrice, replay.exitKind),
                                 (opened + 3 * width, 25.5, "target"))
                self.assertIn(opened + 2 * width, [bar.time for bar in replay.bars])

    def test_quadrant_request_preserves_profile_and_requires_all_three_when_selected(self):
        settings = dict(keyMinutes=1440, minWickPct=50, quadrantTarget="opposite")
        request = HistoricalRunRequest(strategy=QUADRANT_ID, datasetId="a" * 64, months=["2025-07"], settings=settings)
        self.assertIsInstance(request.settings, QuadrantSettings)
        self.assertEqual(request.model_dump()["settings"]["quadrantTarget"], "opposite")
        with self.assertRaisesRegex(ValueError, "all three"):
            QuadrantSettings(**settings, confirmationMode="all", useIfvg=False)


if __name__ == "__main__":
    unittest.main()
