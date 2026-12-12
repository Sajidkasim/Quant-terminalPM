"""Focused HTF research controls, closed-candle causality and execution tests."""

import asyncio
from datetime import date, timedelta
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch
from unittest import TestCase

from pydantic import ValidationError

from backend.backtests import HTF_ID, HtfSettings, TradeReplay
from backend.backtest_jobs import BacktestJobs, DatasetOption, LocalArchive, MonthCoverage
from backend.db import DeskStore
from backend.main import app
from backend.test_api import call_asgi
from backend.eth_sessions import Candle, eth_close
from backend.historical_bars import Bar, PRICE_SCALE as P, epoch
from backend.htf_precision import plan_session, record, weekend_cutoff
from backend.htf_signals import Leg, Level, LevelBook, Setup, SignalEngine, Structure
from backend.strategy_registry import STRATEGIES
from backend.test_htf_precision import DAY, OPEN, candle, config, ready, session, targets


def mirror(c):
    b = c.bar
    return Candle(c.start, c.end, Bar(200*P-b.open, 200*P-b.low, 200*P-b.high, 200*P-b.close), c.first)


class ConfirmationTests(TestCase):
    def test_catalog_does_not_change_old_profiles(self):
        old = HtfSettings.model_validate({"keyMinutes": 240})
        new = next(x.entry.defaultHtf for x in STRATEGIES if x.entry.defaultHtf)
        self.assertEqual((old.sweepMode, old.fillMode, old.confirmationMode,
                          old.requireDisplacement, old.weekendMode), ("off", "next", "any", False, "hold"))
        self.assertEqual((new.sweepMode, new.fillMode, new.confirmationMode,
                          new.requireDisplacement, new.weekendMode), ("swings", "limit", "two", True, "flat"))
        for changes in [dict(useCisd=False, useMss=False, confirmationMode="two"),
                        dict(entryModel="cisd", fillMode="limit"), dict(weekendBufferMinutes=0),
                        dict(displacementBodyPct=101), dict(sweepMode="always")]:
            with self.subTest(changes=changes), self.assertRaises(ValidationError):
                config(**changes)

    def test_all_is_specific_to_the_selected_set(self):
        for mode, use_cisd, need in [("any", True, 1), ("two", True, 2), ("all", True, 3), ("all", False, 2)]:
            st = Structure(config(confirmationMode=mode, useCisd=use_cisd))
            for count, name in enumerate(["MSS", "MSS + IFVG", "MSS + CISD + IFVG"], 1):
                self.assertEqual(st.qualifies(Leg(0, 1, 2, 9, name)), count >= need)

    def test_signals_on_different_closes_do_not_accumulate(self):
        e = SignalEngine(config(confirmationMode="two"))
        e.active = [Setup(Level("OB", 1, 95*P, 96*P, OPEN), OPEN, 8)]
        for i, kind in enumerate(("MSS", "IFVG", "MSS + IFVG")):
            c = candle(15*i, 98, 112, 97, 111, 15)
            e.structure.close = lambda bar: {1: Leg(OPEN, 95*P, 112*P, bar.end, kind)}
            e.advance(c, c, None)
            self.assertEqual(e.active[0].leg is not None, i == 2)
        self.assertEqual(e.stats["tooFew"], 2)

    def test_swing_needs_one_tick_and_reclaim_in_both_directions(self):
        for side in (1, -1):
            e = SignalEngine(config(sweepMode="swings"))
            e.levels.fresh = [Level("Swing", side, 100*P, 100*P, OPEN)]
            e.structure.close = lambda bar: {side: Leg(OPEN, 95*P, 105*P, bar.end, "CISD")}
            for i, (low, close) in enumerate([(100, 101), (99.75, 100), (100, 102)]):
                c = candle(i*15, 101, 103, low, close, 15)
                if side == -1:
                    c = mirror(c)
                e.advance(c, c, None)
                self.assertEqual(e.active[0].leg is not None, i == 2)
            self.assertEqual(e.active[0].swept_at, OPEN+900)

    def test_non_swing_sweep_reference_frozen_before_tap(self):
        for mode in ("swings", "all"):
            e = SignalEngine(config(sweepMode=mode))
            e.structure.unbroken[-1] = 99*P
            e.levels.fresh = [Level("FVG", 1, 98*P, 100*P, OPEN)]
            e.structure.close = lambda bar: {1: Leg(OPEN, 90*P, 110*P, bar.end, "MSS")}
            first = candle(0, 101, 104, 99, 103, 15)
            e.advance(first, first, None)
            a = e.active[0]
            self.assertEqual(a.leg is not None, mode == "swings")
            if mode == "all":
                e.structure.unbroken[-1] = 95*P
                second = candle(15, 103, 104, 98, 103, 15)
                e.advance(second, second, None)
                self.assertEqual(a.sweep_price, 99*P)
                self.assertIsNotNone(a.leg)

    def test_invalidation_uses_closed_candle_not_wick(self):
        for mode in ("key", "structure"):
            e = SignalEngine(config(invalidation=mode))
            a = ready()
            e.active.append(a)
            for i, close in enumerate((97, 96, 95)):
                c = candle(30+i, 98, 99, 94, close)
                e.advance(c, c, None)
                if mode == "key":
                    self.assertIn(a, e.active)
                    e.advance(c, None, c)
                self.assertEqual(a in e.active, i < 2)

    def test_ob_filters_require_evidence_in_the_departure(self):
        for side in (1, -1):
            for mode in ("basic", "break", "fvg", "both"):
                for broken in (False, True):
                    for gap in (False, True):
                        book = LevelBook(config(obMode=mode))
                        bars = [candle(0, 98, 99, 95, 96), candle(1, 96, 102, 95, 101),
                                candle(2, 101, 104, 100 if gap else 99, 103)]
                        book.unbroken[side] = (100 if broken else 100+side*10)*P
                        for c in bars:
                            book.close(c if side == 1 else mirror(c))
                        found = [z for z in book.fresh if z.kind == "OB" and z.side == side]
                        expect = {"basic": True, "break": broken, "fvg": gap, "both": gap and broken}[mode]
                        self.assertEqual(bool(found), expect, (mode, side, broken, gap))

    def test_strong_shift_waits_for_third_candle_without_extending_leg(self):
        for side in (1, -1):
            for gap in (True, False):
                e = SignalEngine(config(strength=1, requireDisplacement=True, useCisd=False, useIfvg=False))
                bars = [candle(i*15, 101, 102, 100, 101.5, 15) for i in range(6)]
                bars += [candle(90+15*i, *v, width=15) for i, v in enumerate(
                    [(100, 103, 99, 102), (102, 105, 100, 103), (103, 104, 90, 98),
                     (98, 104, 96, 102), (102, 110, 101, 109), (109, 121, 105 if gap else 104, 115)])]
                if side < 0:
                    bars = list(map(mirror, bars))
                for c in bars[:-2]:
                    e.advance(c, c, None)
                a = Setup(Level("Swing", side, 100*P, 100*P, OPEN), bars[-3].start, 1)
                e.active.append(a)
                e.advance(bars[-2], bars[-2], None)
                self.assertIsNotNone(a.pending)
                self.assertIsNone(a.leg)
                self.assertFalse(e.advance(bars[-1], bars[-1], None))
                self.assertEqual(bool(a.leg), gap)
                if gap:
                    self.assertEqual((a.leg.low, a.leg.high), (90*P, 110*P))
                    self.assertEqual(a.ready_at, bars[-1].end)
                    self.assertEqual(a.remaining, 45)
                else:
                    self.assertEqual(e.stats["noGap"], 1)

    def test_gap_confirmation_can_be_opposite_colour_but_cannot_revive_a_retest(self):
        book = LevelBook(config(obMode="fvg"))
        for c in (candle(0, 98, 99, 95, 96), candle(1, 96, 104, 95, 103),
                  candle(2, 103, 104, 100, 101)):
            book.close(c)
        self.assertEqual([z.low for z in book.fresh if z.kind == "OB"], [95*P])
        book = LevelBook(config(obMode="break"))
        book.unbroken[1] = 107*P
        for c in (candle(0, 98, 99, 95, 96), candle(1, 96, 104, 95, 103),
                  candle(2, 103, 106, 98, 105), candle(3, 105, 109, 105, 108)):
            book.close(c)
        self.assertFalse([z for z in book.fresh if z.kind == "OB" and z.side == 1])

    def test_impulse_both_size_and_direction(self):
        st = Structure(config())
        st.history = [candle(i, 100, 105, 99, 104) for i in range(10)]
        for body, span, expected in [(4, 5, False), (5, 10, False), (5, 8, True)]:
            st.history.append(candle(11, 100, 100+span, 100, 100+body))
            self.assertEqual(st.impulse(1), expected)
            self.assertFalse(st.impulse(-1))
            st.history.pop()


class ExecutionTests(TestCase):
    def test_limit_first_touch_and_same_second_ordering(self):
        for side in (1, -1):
            e = SignalEngine(config(fillMode="limit"))
            e.levels = targets(e.s)
            e.active = [ready(side)]
            bars = [candle(120, 102, 108, 99, 101), candle(121, 101, 101, 94, 96),
                    candle(1379, 100, 101, 99, 100)]
            if side < 0:
                bars = list(map(mirror, bars))
            d = session(DAY, bars)
            touch = bars[0].first + 17
            first = candle(120, 102, 103, 101, 102)
            d.seconds = {first.first: (first if side > 0 else mirror(first)).bar,
                         touch: bars[0].bar, bars[1].first: bars[1].bar, bars[2].first: bars[2].bar}
            pick, _ = plan_session(e, d, True)
            self.assertEqual((pick.plan.entry_price, pick.plan.entry_second), (100*P, touch))
            r = record(e.s, pick, [d]).replay
            self.assertEqual(r.exitKind, "stop")
            self.assertEqual(r.htf.adverseR, 1)
            self.assertLess(r.htf.favorableR, 1)
            self.assertEqual(r.signalConfirmedAt, touch)
            broken = r.model_dump()
            broken["htf"]["readyAt"] = touch + 1
            with self.assertRaises(ValidationError):
                TradeReplay.model_validate(broken)

    def test_limit_first_print_and_gap_through_stop(self):
        e = SignalEngine(config(fillMode="limit", targetMode="fixed_rr"))
        e.active = [ready()]
        d = session(DAY, [candle(120, 90, 93, 88, 91), candle(1379, 91, 92, 89, 90)])
        pick, _ = plan_session(e, d, True)
        r = record(e.s, pick, [d]).replay
        self.assertEqual((r.entryPrice, r.exitPrice, r.exitKind), (100, 90, "gap_stop"))
        self.assertEqual(r.signalTime, r.signalConfirmedAt)
        self.assertEqual(r.modeledEntryAt, r.modeledExitAt)

    def test_limit_cannot_use_same_bar_gap_or_new_key_target(self):
        e = SignalEngine(config(fillMode="limit", entryModel="fvg", targetMode="fixed_rr"))
        e.active = [ready()]
        d = session(DAY, [candle(120, 100, 101, 99, 100), candle(121, 100, 104, 100, 103),
                          candle(122, 103, 105, 102, 104), candle(123, 104, 105, 101, 103),
                          candle(1379, 103, 103, 103, 103)])
        pick, _ = plan_session(e, d, True)
        r = record(e.s, pick, [d]).replay
        self.assertEqual((r.entryPrice, r.modeledEntryAt), (102, d.minutes[3].start))
        self.assertEqual(r.htf.readyAt, d.minutes[2].end)

    def test_reaction_can_arrive_later_and_must_close_back_beyond_price(self):
        for side in (1, -1):
            e = SignalEngine(config(fillMode="reaction", targetMode="fixed_rr"))
            e.active = [ready(side)]
            bars = [candle(120, 102, 103, 99, 99), candle(121, 99, 100, 98, 100),
                    candle(122, 100, 104, 100, 103), candle(123, 104, 105, 99, 103)]
            d = session(DAY, bars if side > 0 else list(map(mirror, bars)))
            pick, _ = plan_session(e, d, True)
            self.assertEqual(pick.plan.entry_second, bars[3].first)
            self.assertEqual(pick.trigger, 100*P)

    def test_weekly_cutoff_on_shortened_friday_and_thursday_holiday_week(self):
        s = config(weekendMode="flat", weekendBufferMinutes=15)
        for day in (date(2026, 11, 27), date(2026, 12, 24)):
            d = session(day, [])
            self.assertEqual(weekend_cutoff(d, s), epoch(day, eth_close(day)-15))
            self.assertIsNone(weekend_cutoff(d, config()))
            self.assertIsNone(weekend_cutoff(session(day-timedelta(days=1), []), s))

    def test_flat_applies_to_all_comparisons_and_prevents_late_entries(self):
        friday = date(2026, 10, 9)
        start = epoch(friday-timedelta(days=1), 18*60)
        s = config(weekendMode="flat", fillMode="limit", excludeCloseMinutes=0)
        for fill in (1374, 1375):
            e = SignalEngine(s)
            e.levels = targets(s)
            e.active = [ready()]
            d = session(friday, [candle(fill, 101, 102, 100, 101, start=start),
                                 candle(1375 + (fill == 1375), 101, 102, 99, 101, start=start),
                                 candle(1379, 101, 111, 94, 100, start=start)])
            pick, _ = plan_session(e, d, True)
            if fill == 1375:
                self.assertIsNone(pick)
            else:
                r = record(s, pick, [d]).replay
                self.assertTrue(r.htf.weekendExit)
                self.assertTrue(all(x.exitAt == d.end-300 for x in r.htf.comparisons.values()))



class ResearchAPITests(TestCase):
    def test_submit_preview_save_and_reload_limit_trace(self):
        settings = config(allowProxy=True, targetMode="fixed_rr", fillMode="limit", weekendMode="flat",
                          confirmationMode="two")
        engine = SignalEngine(settings)
        setup = ready()
        setup.leg = Leg(OPEN, 90*P, 110*P, OPEN+900, "MSS + IFVG")
        engine.active = [setup]
        day = session(DAY, [candle(120, 100, 102, 99, 100), candle(121, 100, 114, 99, 113),
                            candle(1379, 92, 94, 90, 91)])
        payload = dict(settings=settings.model_dump(), strategy=HTF_ID, months=["2026-10"], datasetId="7"*64)
        with TemporaryDirectory() as folder:
            root = Path(folder)
            store = DeskStore(root / "desk.db", data_roots=(root,))
            path = root / "fixture.zst"
            path.touch()
            archive = LocalArchive(path, DatasetOption(id=payload["datasetId"], label=path.name, dataContracts=["NQ"],
                archiveSizeBytes=0, archiveModifiedAt=str(path.stat().st_mtime_ns),
                months=[MonthCoverage(month="2026-10", coverage="in-range")]))
            def call(method, resource, body=None, query="", status=200):
                code, data = asyncio.run(call_asgi(method, "/api/backtests/" + resource, body, query))
                self.assertEqual(code, status, data if code != status else "")
                return data
            with patch.object(app.state, "store", store, create=True), \
                 patch("backend.main.BACKTEST_JOBS", BacktestJobs()), \
                 patch("backend.main.pick_archive", return_value=archive), \
                 patch("backend.htf_precision.archive_header"), \
                 patch("backend.htf_precision.archive_contracts", return_value=["NQ"]), \
                 patch("backend.htf_precision.calendar", return_value=[(DAY, True)]), \
                 patch("backend.htf_precision.sessions", return_value=iter([day])), \
                 patch("backend.htf_precision.SignalEngine", return_value=engine):
                invalid = dict(payload, settings=dict(payload["settings"], useIfvg=False, useCisd=False))
                call("POST", "jobs", invalid, status=422)
                accepted = call("POST", "jobs", payload, status=202)
                job = call("GET", "jobs/" + accepted["id"])
                self.assertEqual(job["status"], "completed", job["message"])
                draft = "drafts/" + job["results"][0]["id"]
                result = call("GET", draft, query="includeReplay=false")
                self.assertEqual(result["historical"]["request"]["settings"], settings.model_dump())
                trace = result["trades"][0]["replay"]
                self.assertEqual(trace["bars"], [])
                self.assertEqual(trace["htf"]["fillMode"], "limit")
                self.assertEqual(trace["htf"]["favorableR"], 3)
                self.assertEqual(trace["exitKind"], "target")
                saved = call("POST", draft + "/save", query="includeReplay=false", status=201)
                ident = saved["summary"]["id"]
                self.assertEqual(call("GET", ident, query="includeReplay=false")["trades"], result["trades"])
                candles = call("GET", ident + "/trades/0/replay")
                self.assertEqual(candles["htf"], trace["htf"])
                self.assertTrue(candles["bars"])
