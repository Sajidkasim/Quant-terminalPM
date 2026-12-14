"""Causal boundaries, tick math, overnight accounting and storage for HTF Precision."""

import unittest
from datetime import date, timedelta
from pathlib import Path
from tempfile import TemporaryDirectory

from pydantic import ValidationError

from backend.backtest_jobs import select_runner
from backend.backtests import (
    HTF_ID, BacktestCreate, HistoricalRunRequest, HtfSettings, StrategySnapshot, TradeReplay,
)
from backend.db import DeskStore, DomainError
from backend.eth_sessions import Candle, Session, calendar, eth_close
from backend.historical_bars import Bar, PRICE_SCALE as P, epoch
from backend.htf_precision import bracket, outcome, plan_session, record, run_request
from backend.htf_signals import Leg, Level, LevelBook, Setup, SignalEngine, Structure

DAY = date(2026, 10, 6)
OPEN = epoch(DAY - timedelta(days=1), 18 * 60)


def config(**changes):
    return HtfSettings(keyMinutes=240, **changes)


def candle(minute, o, h, low, close, width=1, start=OPEN):
    t = start + minute * 60
    return Candle(t, t + width * 60, Bar(*(int(v * P) for v in (o, h, low, close))), t)


def session(day, candles, instrument=1):
    return Session(day, epoch(day - timedelta(days=1), 1080), epoch(day, eth_close(day)),
                   True, "NQZ6", instrument, seconds={c.first: c.bar for c in candles}, minutes=candles)


def ready(side=1):
    level = Level("OB", side, 96*P, 98*P, OPEN) if side > 0 else Level("OB", side, 102*P, 104*P, OPEN)
    return Setup(level, OPEN + 60, 45, Leg(OPEN, 90*P, 110*P, OPEN+900, "MSS"))


def targets(s):
    book = LevelBook(s)
    book.fresh = [Level("Swing", -1, 109*P, 109*P, OPEN), Level("FVG", -1, 106*P, 108*P, OPEN),
                  Level("Swing", 1, 91*P, 91*P, OPEN), Level("FVG", 1, 92*P, 94*P, OPEN)]
    return book


class PrecisionTests(unittest.TestCase):
    def test_registry_and_invalid_profiles(self):
        args = dict(strategy=HTF_ID, datasetId="0"*64, months=["2026-10"])
        req = HistoricalRunRequest(**args, settings=config())
        self.assertIs(select_runner(HistoricalRunRequest.model_validate_json(req.model_dump_json())), run_request)
        with self.assertRaises(DomainError):
            select_runner(req.model_copy(update={"engine": "lean"}))
        with self.assertRaises(ValidationError):
            HistoricalRunRequest(**args)
        for bad in (dict(useMss=False, useIfvg=False, useCisd=False),
                    dict(useOb=False, useFvg=False, useSwing=False),
                    dict(stopMode="ratio", targetMode="fixed_rr"),
                    dict(entryMinutes=3, structureMinutes=5)):
            with self.subTest(bad=bad), self.assertRaises(ValidationError):
                config(**bad)

    def test_full_eth_aggregation_and_dst(self):
        for day in (date(2026, 3, 9), date(2026, 11, 2)):
            d = session(day, [])
            d.seconds = {ts: Bar(P, 2*P, P, P) for ts in range(d.start+1, d.end, 60)}
            d.prepare()
            self.assertEqual(len(d.minutes), 1380)
            self.assertEqual([c.end-c.start for c in d.candles(240)], [14400]*5 + [10800])
            self.assertEqual(d.candles(1440)[0].first, d.start+1)
        self.assertFalse(eth_close(date(2026, 12, 25)))
        self.assertTrue(all(d.month == 10 for d, selected in calendar(["2026-10"]) if selected))

    def test_ob_gap_first_touch_consumption_and_gap_through(self):
        book = LevelBook(config())
        for c in [candle(0, 98, 99, 95, 96), candle(1, 96, 102, 95, 101), candle(2, 101, 104, 100, 103)]:
            book.close(c)
        self.assertEqual([(z.kind, z.low//P, z.high//P) for z in book.fresh], [("OB", 95, 99), ("FVG", 99, 100)])
        tap = candle(3, 101, 102, 100, 101)
        self.assertEqual([z.kind for z in book.consume(tap)], ["FVG"])
        self.assertFalse(book.consume(tap))
        self.assertFalse(book.consume(candle(4, 90, 92, 89, 90)))
        self.assertFalse(book.fresh)

    def test_pivot_confirmation_freezes_wicks_of_whole_shift_leg(self):
        st = Structure(config(strength=1, useCisd=False, useIfvg=False))
        for i, values in enumerate([(100, 103, 99, 102), (102, 105, 100, 103), (103, 104, 90, 98),
                                    (98, 104, 96, 102)]):
            self.assertFalse(st.close(candle(15*i, *values, width=15)))
        shift = st.close(candle(60, 102, 110, 101, 106, 15))[1]
        self.assertEqual(shift, Leg(OPEN+1800, 90*P, 110*P, OPEN+4500, "MSS"))
        st.close(candle(75, 106, 120, 101, 119, 15))
        self.assertEqual(shift.high, 110*P)

    def test_no_entry_from_shift_candle_or_earlier_confirmation(self):
        e = SignalEngine(config(strength=1, useMss=False, useIfvg=False))
        for i, values in enumerate([(106, 107, 102, 103), (103, 104, 95, 100)]):
            bar = candle(i*15, *values, width=15)
            e.advance(bar, bar, None)
        e.levels.fresh = [Level("Swing", 1, 98*P, 98*P, OPEN)]
        shift = candle(30, 100, 111, 97, 108, 15)
        self.assertFalse(e.advance(shift, shift, None))
        self.assertEqual(e.active[0].leg.kind, "CISD")
        triggers = e.advance(candle(45, 108, 109, 103, 104), None, None)
        self.assertEqual(triggers[0][1], 103*P)
        self.assertFalse(e.advance(candle(46, 104, 105, 103, 104), None, None))

    def test_absolute_quadrant_both_directions_and_post_shift_models(self):
        for side in (1, -1):
            self.assertEqual(ready(side).entry(candle(30, 95, 100, 91, 96), config(quadrant=25)), 95*P)
        gap = ready()
        for i, values in enumerate([(100, 101, 99, 100), (100, 104, 100, 103), (103, 105, 102, 104)]):
            self.assertIsNone(gap.entry(candle(31+i, *values), config(entryModel="fvg")))
        self.assertEqual(gap.entry(candle(34, 104, 104, 102, 103), config(entryModel="fvg")), 102*P)
        cisd = ready(-1)
        self.assertIsNone(cisd.entry(candle(31, 101, 104, 101, 103), config(entryModel="cisd")))
        self.assertEqual(cisd.entry(candle(32, 103, 104, 99, 100), config(entryModel="cisd")), 101*P)

    def test_entry_hours_apply_to_fill_and_never_use_fill_candle_high_low(self):
        for minute, allowed in ((119, False), (120, True), (1259, True), (1260, False)):
            e = SignalEngine(config(targetMode="fixed_rr"))
            e.active.append(ready())
            bars = [candle(minute-1, 101, 101, 100, 101), candle(minute, 102, 150, 90, 99)]
            pick, _ = plan_session(e, session(DAY, bars), True)
            self.assertEqual(pick is not None, allowed)
            if pick:
                self.assertEqual(pick.plan.entry_price, 102*P)

    def test_key_stop_and_target_derived_stop_in_both_directions(self):
        signal = candle(120, 100, 101, 99, 100)
        for side in (1, -1):
            for mode, distance in (("level", 4.25), ("ratio", 2)):
                s = config(stopMode=mode)
                trade = bracket(s, targets(s), ready(side), 100*P, signal, signal.end, 100*P)
                self.assertEqual(trade.plan.stop_price, (100-side*distance)*P)
                self.assertEqual(trade.plan.target_price, (100+side*6)*P)
                self.assertEqual(trade.targets["fixed_rr"], (100+side*distance*3)*P)
                self.assertEqual(trade.quantity, 10)
        with self.assertRaisesRegex(ValueError, "No fresh"):
            bracket(s, LevelBook(s), ready(), 100*P, signal, signal.end, 100*P)
        with self.assertRaisesRegex(ValueError, "budget"):
            bracket(config(contract="NQ", accountSizeUsd=1000), targets(s), ready(), 100*P, signal, signal.end, 100*P)

    def test_overnight_gap_record_round_trip_and_roll_boundary(self):
        s = config(sizingMode="fixed_contracts", contracts=2)
        signal = candle(120, 101, 101, 99, 100)
        first = session(DAY, [signal, candle(121, 100, 101, 99, 100), candle(1379, 101, 101, 99, 100)])
        pick = bracket(s, targets(s), ready(), 100*P, signal, signal.end, 100*P)
        next_day = DAY + timedelta(days=1)
        second = session(next_day, [candle(0, 93, 95, 92, 93, start=OPEN+86400),
                                    candle(1379, 93, 93, 92, 92, start=OPEN+86400)])
        trade = record(s, pick, [first, second])
        self.assertEqual(trade.accounting_day, next_day.isoformat())
        self.assertEqual(trade.closedAt[:10], DAY.isoformat())
        self.assertEqual((trade.replay.exitKind, trade.grossPnlCents, trade.netPnlCents), ("gap_stop", -2800, -3248))
        self.assertEqual(len(trade.replay.htf.comparisons), 3)
        bad = trade.replay.model_dump()
        bad["htf"]["structureAt"] = signal.end
        with self.assertRaises(ValidationError):
            TradeReplay.model_validate(bad)
        payload = BacktestCreate(strategy=StrategySnapshot(name="HTF", version=HTF_ID, rules="Test"),
                                 dataset="local", periodStart=next_day.isoformat(), periodEnd=next_day.isoformat(),
                                 executionNotes="Test", trades=[trade])
        with TemporaryDirectory() as tmp:
            store = DeskStore(Path(tmp)/"test.db")
            saved = store.save_backtest(payload)
            self.assertEqual(store.get_backtest_trade_replay(saved.summary.id, 0), trade.replay)
            self.assertEqual(store.get_backtest(saved.summary.id).trades[0], trade)
        second.instrument = 2
        self.assertEqual(outcome(pick.plan, [first, second])[1].second, first.minutes[-1].first)
        second.instrument, second.issue = 1, "missing"
        self.assertIsNone(outcome(pick.plan, [first, second]))

    def test_15s_entry_same_as_structure_and_structure_stop(self):
        # Validate 15s entry and entry == structure across 1H and 4H key levels.
        for kw in (
            dict(keyMinutes=60, structureMinutes=5, entryMinutes=0.25),
            dict(keyMinutes=60, structureMinutes=5, entryMinutes=5),
            dict(keyMinutes=60, structureMinutes=3, entryMinutes=3),
            dict(keyMinutes=60, structureMinutes=3, entryMinutes=0.25),
            dict(keyMinutes=240, structureMinutes=5, entryMinutes=5),
            dict(keyMinutes=240, structureMinutes=15, entryMinutes=15),
            dict(keyMinutes=240, structureMinutes=15, entryMinutes=0.25),
        ):
            s = HtfSettings(**kw)
            self.assertEqual(s.entry_seconds, int(round(kw["entryMinutes"] * 60)))

        # Structure high/low stop in both directions uses setup.leg.low / setup.leg.high + buffer.
        signal = candle(120, 100, 101, 99, 100)
        for side in (1, -1):
            s = config(stopMode="structure", stopBufferTicks=2)
            trade = bracket(s, targets(s), ready(side), 100*P, signal, signal.end, 100*P)
            expected_stop = (90 - 0.5) * P if side == 1 else (110 + 0.5) * P
            self.assertEqual(trade.plan.stop_price, expected_stop)
            self.assertEqual(trade.plan.stop_label, "structure")

        # 15-second candle aggregation and HTF multi-timeframe replay context (keyBars + structureBars).
        s15 = HtfSettings(keyMinutes=60, structureMinutes=5, entryMinutes=0.25, targetMode="fixed_rr",
                          stopMode="structure", excludeOpenMinutes=0, excludeCloseMinutes=0)
        e = SignalEngine(s15)
        e.active.append(Setup(Level("OB", 1, 96*P, 98*P, OPEN - 3600, OPEN - 7200), OPEN - 60, 200,
                              Leg(OPEN - 900, 90*P, 110*P, OPEN, "MSS")))
        d = session(DAY, [])
        for m in range(0, 1380, 20):
            d.seconds[OPEN + m * 60] = Bar(105*P, 106*P, 104*P, 105*P)
        for offset in range(0, 180, 15):
            ts = OPEN + 120 * 60 + offset
            o, h, low, c = (101, 102, 99, 100) if offset == 0 else (100, 103, 99, 102)
            d.seconds[ts] = Bar(o*P, h*P, low*P, c*P)
        d.seconds[d.end - 30] = Bar(102*P, 102*P, 102*P, 102*P)
        d.seconds = dict(sorted(d.seconds.items()))
        d.prepare()
        self.assertEqual(d.issue, "")
        bars_15 = d.candles_seconds(15)
        self.assertGreaterEqual(len(bars_15), 12)
        pick, _ = plan_session(e, d, True)
        self.assertIsNotNone(pick)
        trade = record(s15, pick, [d], [candle(0, 96, 100, 95, 99, width=60)], [candle(115, 98, 102, 97, 101, width=5)])
        self.assertIsNotNone(trade)
        self.assertEqual(trade.replay.barIntervalSeconds, 15)
        self.assertEqual(trade.replay.htf.keyMinutes, 60)
        self.assertEqual(trade.replay.htf.structureMinutes, 5)
        self.assertEqual(trade.replay.htf.entrySeconds, 15)
        self.assertTrue(len(trade.replay.keyBars) >= 1)
        self.assertTrue(len(trade.replay.structureBars) >= 1)

        # Verify compact_backtest strips bars, keyBars, and structureBars cleanly while full replay retains them.
        payload = BacktestCreate(strategy=StrategySnapshot(name="HTF 15s", version=HTF_ID, rules="Test"),
                                 dataset="local", periodStart=DAY.isoformat(), periodEnd=DAY.isoformat(),
                                 executionNotes="Test", trades=[trade])
        with TemporaryDirectory() as tmp:
            store = DeskStore(Path(tmp)/"test.db")
            saved = store.save_backtest(payload)
            compact = store.compact_backtest(saved.summary.id)
            self.assertEqual(compact["trades"][0]["replay"]["bars"], [])
            self.assertEqual(compact["trades"][0]["replay"]["keyBars"], [])
            self.assertEqual(compact["trades"][0]["replay"]["structureBars"], [])
            full = store.get_backtest_trade_replay(saved.summary.id, 0)
            self.assertEqual(len(full.bars), len(trade.replay.bars))
            self.assertEqual(len(full.keyBars), len(trade.replay.keyBars))
            self.assertEqual(len(full.structureBars), len(trade.replay.structureBars))

        # Regression: coarsened 1m replay for a 15s next-open trade where signal & entry share one 1m candle.
        coarsened_payload = trade.replay.model_dump()
        t_min = coarsened_payload["entryTime"] - (coarsened_payload["entryTime"] % 60)
        coarsened_payload.update({
            "barIntervalSeconds": 60,
            "signalTime": t_min,
            "signalConfirmedAt": t_min + 15,
            "modeledEntryAt": t_min + 15,
            "modeledExitAt": t_min + 120,
            "entryTime": t_min,
            "exitTime": t_min + 120,
            "bars": [
                {"time": t_min, "open": 100.0, "high": 102.0, "low": 99.0, "close": 101.0},
                {"time": t_min + 60, "open": 101.0, "high": 103.0, "low": 100.0, "close": 102.0},
                {"time": t_min + 120, "open": 102.0, "high": 104.0, "low": 101.0, "close": 103.0},
            ],
        })
        coarsened_payload["htf"]["comparisons"][coarsened_payload["htf"]["targetKind"]]["exitAt"] = t_min + 120
        for comp in coarsened_payload["htf"]["comparisons"].values():
            comp["exitAt"] = max(comp["exitAt"], t_min + 15)
        validated = TradeReplay.model_validate(coarsened_payload)
        self.assertEqual(validated.signalTime, validated.entryTime)
