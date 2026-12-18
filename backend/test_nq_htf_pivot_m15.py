"""Comprehensive unit tests for HTF Structure · Weekly Pivots · M15 MSS & Multi-Asset Spot replay."""

import sqlite3
import tempfile
import unittest
from datetime import date, timedelta
from pathlib import Path

from .backtests import (
    ASIA_LONDON_ID,
    CONTRACT_MULTIPLIERS,
    CONTRACT_TICK_SCALES,
    CONTRACT_TICK_VALUES_CENTS,
    HTF_PIVOT_ID,
    AsiaLondonSettings,
    HistoricalRunRequest,
    HtfPivotSettings,
    OpeningSettings,
    tick_value_cents_for_multiplier,
)
from .eth_sessions import Candle, Session, eth_close, spot_sessions
from .execution_model import NQ_TICK_SCALE
from .historical_bars import Bar, PRICE_SCALE, epoch
from .nq_htf_pivot_m15 import (
    HtfPivotEngine,
    SwingPoint,
    compute_fib_zone,
    compute_weekly_pivots,
    resolve_stop_loss,
    select_target,
    simulate,
)


def _nano(val: float) -> int:
    return int(round(val * PRICE_SCALE))


def _make_session(
    day: date,
    m15_ohlc: list[tuple[float, float, float, float]],
    *,
    selected: bool = True,
    symbol: str = "NQZ6",
    instrument: int = 101,
) -> Session:
    """Build a valid synthetic 1-minute ETH Session from a list of 15-minute OHLC bars."""
    start = epoch(day - timedelta(days=1), 18 * 60)
    end = epoch(day, eth_close(day))
    sess = Session(day=day, start=start, end=end, selected=selected, symbol=symbol, instrument=instrument, bar_seconds=60)
    total_mins = (end - start) // 60
    num_m15 = total_mins // 15
    assert len(m15_ohlc) > 0
    for b_idx in range(num_m15):
        o, h, l_val, c = m15_ohlc[b_idx] if b_idx < len(m15_ohlc) else (m15_ohlc[-1][3], m15_ohlc[-1][3], m15_ohlc[-1][3], m15_ohlc[-1][3])
        base_ts = start + b_idx * 900
        # Populate 15 real 1-minute bars matching the M15 OHLC exactly:
        # min 0 opens at o and touches h; min 1 touches l_val; min 14 closes at c.
        for m in range(15):
            ts = base_ts + m * 60
            if ts >= end:
                break
            if m == 0:
                mo, mh, ml, mc = o, max(o, h), min(o, c), o
            elif m == 1:
                mo, mh, ml, mc = o, max(o, c), min(o, l_val), c
            else:
                mo, mh, ml, mc = c, max(c, o if m == 2 else c), min(c, o if m == 2 else c), c
            sess.seconds[ts] = Bar(_nano(mo), _nano(mh), _nano(ml), _nano(mc))
    sess.prepare()
    assert not sess.issue, f"Unexpected synthetic session issue: {sess.issue}"
    return sess


class HtfPivotUnitTests(unittest.TestCase):
    def test_classic_weekly_pivots_futures_and_fx(self) -> None:
        # Futures NQ: H=20200, L=19800, C=20100 -> P=20033.25 (nearest 0.25)
        pivs = compute_weekly_pivots(_nano(20200), _nano(19800), _nano(20100), NQ_TICK_SCALE)
        self.assertEqual(pivs["P"], _nano(20033.25))
        self.assertEqual(pivs["R1"], _nano(20266.75))
        self.assertEqual(pivs["S1"], _nano(19866.75))
        self.assertEqual(pivs["R2"], _nano(20433.25))
        self.assertEqual(pivs["S2"], _nano(19633.25))

        # FX EURUSD: H=1.12000, L=1.10000, C=1.11000 -> P=1.11000, R1=1.12000, S1=1.10000
        fx_pivs = compute_weekly_pivots(
            _nano(1.12000), _nano(1.10000), _nano(1.11000), CONTRACT_TICK_SCALES["EURUSD"]
        )
        self.assertEqual(fx_pivs["P"], _nano(1.11000))
        self.assertEqual(fx_pivs["R1"], _nano(1.12000))
        self.assertEqual(fx_pivs["S1"], _nano(1.10000))
        self.assertEqual(fx_pivs["R2"], _nano(1.13000))
        self.assertEqual(fx_pivs["S2"], _nano(1.09000))

    def test_fib_zone_bullish_and_bearish(self) -> None:
        # Bullish leg 100 -> 200: 62% pullback = 138, 79% pullback = 121
        lo, hi = compute_fib_zone(_nano(100), _nano(200), 1, 62.0, 79.0)
        self.assertEqual(lo, _nano(121))
        self.assertEqual(hi, _nano(138))

        # Bearish leg 200 -> 100: 62% pullback = 162, 79% pullback = 179
        lo_b, hi_b = compute_fib_zone(_nano(100), _nano(200), -1, 62.0, 79.0)
        self.assertEqual(lo_b, _nano(162))
        self.assertEqual(hi_b, _nano(179))

    def test_stop_loss_pivot_snap_zero_buffer_vs_m15_swing(self) -> None:
        pivots = {"P": _nano(20000.0), "S1": _nano(19982.0), "R1": _nano(20100.0)}
        # Long entry 20000, M15 swing 19984 -> raw_dist = 16 pts. 25% of 16 = 4 pts.
        # S1 at 19982 sits 2 pts below M15 swing (<= 4 pts) -> MUST snap to exact 19982 with ZERO extra buffer!
        sl, src = resolve_stop_loss(
            side=1,
            entry_price=_nano(20000.0),
            m15_swing=_nano(19984.0),
            weekly_pivots=pivots,
            pivot_snap_pct=25,
            stop_buffer_ticks=4,  # must be ignored when snapped to pivot!
            tick_scale=NQ_TICK_SCALE,
        )
        self.assertEqual(sl, _nano(19982.0))
        self.assertEqual(src, "Weekly S1 pivot")

        # If S1 is 10 pts below M15 swing (19974 > 4 pts away), must fall back to M15 swing + 4 ticks (1.00 pt)
        far_pivots = {"S1": _nano(19974.0)}
        sl2, src2 = resolve_stop_loss(
            side=1,
            entry_price=_nano(20000.0),
            m15_swing=_nano(19984.0),
            weekly_pivots=far_pivots,
            pivot_snap_pct=25,
            stop_buffer_ticks=4,
            tick_scale=NQ_TICK_SCALE,
        )
        self.assertEqual(sl2, _nano(19983.0))
        self.assertEqual(src2, "M15 swing")

        # Pivot sitting INSIDE the swing (19990, tighter than 19984) must NOT tighten stop inside swing!
        inside_pivots = {"S1": _nano(19990.0)}
        sl3, src3 = resolve_stop_loss(
            side=1,
            entry_price=_nano(20000.0),
            m15_swing=_nano(19984.0),
            weekly_pivots=inside_pivots,
            pivot_snap_pct=25,
            stop_buffer_ticks=1,
            tick_scale=NQ_TICK_SCALE,
        )
        self.assertEqual(sl3, _nano(19983.75))
        self.assertEqual(src3, "M15 swing")

    def test_target_selection_nearest_qualifying_min_rr(self) -> None:
        # Long entry 20000, risk = 20 pts -> 1.5R requires target >= 20030
        swings = [SwingPoint(1, 1000, 2000, _nano(20060), 1)]
        pivots = {"P": _nano(20015), "R1": _nano(20045), "R2": _nano(20120)}
        # PDH at 20020 is < 1.5R (skipped); R1 at 20045 is 2.25R; H4 swing at 20060 is 3.0R; PWH at 20080 is 4.0R.
        # Nearest qualifying >= 1.5R MUST be Weekly R1 (20045)!
        picked = select_target(
            side=1,
            entry_price=_nano(20000),
            risk=_nano(20),
            target_mode="nearest",
            min_rr=1.5,
            pdh=_nano(20020),
            pdl=_nano(19900),
            pwh=_nano(20080),
            pwl=_nano(19800),
            htf_swings=swings,
            htf_label="H4",
            weekly_pivots=pivots,
        )
        self.assertEqual(picked, (_nano(20045), "Weekly R1"))

        # With target_mode="prior_week", picks PWH (20080)
        picked_pw = select_target(
            side=1,
            entry_price=_nano(20000),
            risk=_nano(20),
            target_mode="prior_week",
            min_rr=1.5,
            pdh=_nano(20020),
            pdl=_nano(19900),
            pwh=_nano(20080),
            pwl=_nano(19800),
            htf_swings=swings,
            htf_label="H4",
            weekly_pivots=pivots,
        )
        self.assertEqual(picked_pw, (_nano(20080), "PWH"))

        # If min_rr=5.0 and only targets <= 4.0R exist (except R2 at 20120 = 6R), picks Weekly R2;
        # if target_mode="prior_day" with PDH at 20020 (< 1.5R), returns None!
        none_picked = select_target(
            side=1,
            entry_price=_nano(20000),
            risk=_nano(20),
            target_mode="prior_day",
            min_rr=1.5,
            pdh=_nano(20020),
            pdl=_nano(19900),
            pwh=_nano(20080),
            pwl=_nano(19800),
            htf_swings=swings,
            htf_label="H4",
            weekly_pivots=pivots,
        )
        self.assertIsNone(none_picked)

    def test_synthetic_end_to_end_rejection_zero_lookahead_and_overnight_be(self) -> None:
        """Full multi-week synthetic simulation proving:
        1. Weekly pivots come strictly from prior week
        2. Bullish H4 BOS + 62-79% Fib pullback + Weekly Pivot Rejection + M15 MSS triggers Long
        3. Mutating future bars after signal close leaves entry/stop/target bit-for-bit identical (zero lookahead!)
        4. Overnight breakevenAtR=1.0 arms on Day 1 and stops at entry on Day 2!
        """
        # Week 1 (2026-10-05 Mon .. 2026-10-09 Fri): establishes H=20400, L=19800, C=20100 -> P=20100, R1=20400, S1=19800
        # Also create an H4 swing high around 20180 and swing low around 20000, then H4 BOS above 20180 up to 20400!
        # Wait: make an easy bullish H4 leg [20000, 20400] (span = 400):
        # 62% pullback = 20400 - 248 = 20152; 79% pullback = 20400 - 316 = 20084.
        # Notice Weekly P = 20100 sits RIGHT INSIDE the 62%-79% Fib zone [20084, 20152]!!
        w1_mon = _make_session(date(2026, 10, 5), [(20050, 20100, 19800, 20050)] * 92, selected=False)
        # Tue-Thu form H4 swing high at 20180, then pull back to 20000 (swing low), then rally
        w1_tue = _make_session(
            date(2026, 10, 6),
            [(20080, 20120, 20060, 20100)] * 16
            + [(20100, 20180, 20090, 20160)] * 16  # H4 swing high = 20180
            + [(20160, 20170, 20090, 20100)] * 16
            + [(20100, 20110, 20050, 20060)] * 16
            + [(20060, 20070, 20000, 20020)] * 28,  # H4 swing low = 20000
            selected=False,
        )
        w1_wed = _make_session(
            date(2026, 10, 7),
            [(20020, 20080, 20010, 20060)] * 32
            + [(20060, 20150, 20050, 20140)] * 32
            + [(20140, 20400, 20130, 20380)] * 28,  # Bullish H4 BOS closes > 20180, leg = [20000, 20400]!
            selected=False,
        )
        # Thu-Fri drift gently near 20250 and close week at 20100 (without closing below 20000!)
        # Wait: ensure Week 1 H=20400, L=19800, C=20100 -> Weekly P = (20400+19800+20100)/3 = 20100.00!
        w1_thu = _make_session(date(2026, 10, 8), [(20360, 20370, 20220, 20250)] * 92, selected=False)
        w1_fri = _make_session(date(2026, 10, 9), [(20250, 20260, 20100, 20100)] * 92, selected=False)

        # Week 2 Mon (2026-10-12): Pullback into Fib 62-79% [20084, 20152] + Weekly P (20100) Rejection + M15 MSS!
        # Let's craft exact M15 candles on Mon 2026-10-12:
        # Bars 0..1: 20160..20170
        # Bar 2: M15 swing high at 20145 (strictly above bars 0,1 and 3,4 with m15PivotLength=2)
        # Bars 3..4: pullback down toward 20115
        # Bar 5: dips to 20098 (tests Weekly P = 20100 inside Fib [20084, 20152]!), closes bullish at 20125 -> REJECTION!
        # Bar 6: closes strongly ABOVE 20145 (at 20155) -> MANDATORY M15 MSS!
        # Bar 7: enters LONG at open 20155! SL snaps to Weekly P (20100) if within 25% of raw swing (20098 -> 57pt; P=20100 is inside, wait: 20098 is below 20100, so M15 swing SL = 20097.75; risk=57.25pt).
        # Target = PDH (Fri high 20260 = +105pt = 1.83R >= 1.5R!)
        # During bars 8..91 on Mon: rally to 20220 (> +1R = 20212.25, arming breakeven!) without hitting 20260 target!
        mon_bars = [
            (20165, 20170, 20150, 20155),  # 0
            (20155, 20160, 20135, 20138),  # 1
            (20138, 20145, 20130, 20132),  # 2 (wait: high 20145 < bar 1 high 20160 -> let's make bar 4 the swing high!)
            (20132, 20136, 20122, 20128),  # 3
            (20128, 20142, 20125, 20134),  # 4 -> M15 SWING HIGH = 20142 (strictly > bars 2(20135),3(20136) and 5,6!)
            (20134, 20136, 20118, 20120),  # 5
            (20120, 20124, 20098, 20122),  # 6 -> confirms swing high 20142 + dips into Fib [20084,20152] + Weekly P (20100) REJECTION!
            (20122, 20160, 20120, 20155),  # 7 -> M15 MSS closes 20155 > 20142!
            (20155, 20190, 20155, 20185),  # 8 -> LONG ENTRY @ 20155 (rises to 20190, below 1R=20212.25)
            (20185, 20225, 20180, 20215),  # 9 -> touches 20225 (> 1R -> arms BE at 20155!) and stays >= 20180 all Mon
        ]
        # Fix bar 2 high so bar 4 (20142) is strictly higher than bars 2 & 3 & 5 & 6
        mon_bars[2] = (20138, 20139, 20126, 20130)
        mon_bars += [(20215, 20220, 20190, 20200)] * (92 - len(mon_bars))

        # Week 2 Tue (2026-10-13): drops back through 20155 -> should exit at BREAKEVEN (20155) if breakevenAtR=1.0,
        # OR rally to PDH (20260) if breakevenAtR=None!
        tue_be_bars = [(20200, 20205, 20140, 20150)] * 92
        tue_tgt_bars = [(20200, 20270, 20195, 20265)] * 92

        settings_be = HtfPivotSettings(
            htfMinutes=240,
            htfSwingStrength=2,
            m15PivotLength=2,
            fibMinPct=62.0,
            fibMaxPct=79.0,
            pivotReaction="rejection",
            pivotSnapPct=25,
            stopBufferTicks=1,
            targetMode="nearest",
            minRewardRisk=1.5,
            breakevenAtR=1.0,
            holdMode="overnight_flat_weekend",
            maxSessions=5,
            contract="MNQ",
            maxContracts=None,
        )

        # Run 1: With breakevenAtR=1.0 -> armed on Mon, exits at breakeven on Tue!
        stream_be = iter([
            w1_mon, w1_tue, w1_wed, w1_thu, w1_fri,
            _make_session(date(2026, 10, 12), mon_bars, selected=True),
            _make_session(date(2026, 10, 13), tue_be_bars, selected=True),
        ])
        trades_be, cov_be = simulate(settings_be, stream_be, 2, lambda d, t: None)
        self.assertEqual(len(trades_be), 1)
        t_be = trades_be[0]
        self.assertEqual(t_be.sessionDate, "2026-10-13")  # closed on Day 2!
        self.assertEqual(t_be.replay.exitKind, "breakeven")
        self.assertEqual(t_be.replay.entryPrice, 20155.0)
        self.assertEqual(t_be.replay.exitPrice, 20155.0)
        self.assertEqual(t_be.replay.htfPivot.reactionKind, "Rejection")
        self.assertEqual(t_be.replay.htfPivot.pivotName, "P")
        self.assertEqual(t_be.replay.htfPivot.targetName, "PDH")
        self.assertEqual(cov_be[0].outcome, "skipped")  # carried into 2026-10-13
        self.assertEqual(cov_be[1].outcome, "traded")   # recorded on exit day

        # Run 2 (ZERO LOOKAHEAD PROOF): Dramatically mutate Tuesday bars to rally to 20270 (target hit)
        # AND turn off breakeven: entry time, entry price, stop price, target price, and quantity MUST be 100% IDENTICAL!
        settings_no_be = settings_be.model_copy(update={"breakevenAtR": None})
        stream_tgt = iter([
            w1_mon, w1_tue, w1_wed, w1_thu, w1_fri,
            _make_session(date(2026, 10, 12), mon_bars, selected=True),
            _make_session(date(2026, 10, 13), tue_tgt_bars, selected=True),
        ])
        trades_tgt, _ = simulate(settings_no_be, stream_tgt, 2, lambda d, t: None)
        self.assertEqual(len(trades_tgt), 1)
        t_tgt = trades_tgt[0]
        self.assertEqual(t_tgt.replay.entryTime, t_be.replay.entryTime)
        self.assertEqual(t_tgt.replay.entryPrice, t_be.replay.entryPrice)
        self.assertEqual(t_tgt.replay.stopPrice, t_be.replay.stopPrice)
        self.assertEqual(t_tgt.replay.targetPrice, t_be.replay.targetPrice)
        self.assertEqual(t_tgt.replay.shares, t_be.replay.shares)
        self.assertEqual(t_tgt.replay.exitKind, "target")
        self.assertEqual(t_tgt.replay.exitPrice, 20260.0)
        self.assertGreater(t_tgt.netPnlCents, 0)

    def test_acceptance_and_friday_pre_weekend_flat(self) -> None:
        """Verify Acceptance (2 consecutive M15 closes above broken weekly pivot) & Friday flat cutoff."""
        # Week 1 sets H=20400, L=19800, C=20100 -> Weekly P = 20100, H4 bullish leg [20000, 20400], Fib 62-79% = [20084, 20152]
        w1_mon = _make_session(date(2026, 10, 5), [(20050, 20100, 19800, 20050)] * 92, selected=False)
        w1_tue = _make_session(
            date(2026, 10, 6),
            [(20080, 20120, 20060, 20100)] * 16
            + [(20100, 20180, 20090, 20160)] * 16
            + [(20160, 20170, 20090, 20100)] * 16
            + [(20100, 20110, 20050, 20060)] * 16
            + [(20060, 20070, 20000, 20020)] * 28,
            selected=False,
        )
        w1_wed = _make_session(
            date(2026, 10, 7),
            [(20020, 20080, 20010, 20060)] * 32
            + [(20060, 20150, 20050, 20140)] * 32
            + [(20140, 20400, 20130, 20380)] * 28,
            selected=False,
        )
        w1_thu = _make_session(date(2026, 10, 8), [(20360, 20370, 20220, 20250)] * 92, selected=False)
        w1_fri = _make_session(date(2026, 10, 9), [(20250, 20260, 20100, 20100)] * 92, selected=False)

        # Friday 2026-10-16: breaks below Weekly P (20100), then prints TWO consecutive M15 closes ABOVE 20100 (Acceptance!),
        # followed by M15 MSS above 20125 -> enters Long, never hits stop/target -> MUST flatten pre-weekend on Friday!
        fri_bars = [
            (20110, 20115, 20085, 20090),  # 0: closes below Weekly P (20100) inside Fib [20084, 20152]
            (20090, 20105, 20086, 20092),  # 1: stays below Weekly P
            (20092, 20125, 20090, 20096),  # 2: M15 SWING HIGH = 20125 (strictly > bars 0,1 and 3,4)
            (20096, 20108, 20090, 20095),  # 3: below P
            (20095, 20118, 20092, 20112),  # 4: confirms swing high 20125; 1st close ABOVE Weekly P (20100)
            (20112, 20122, 20108, 20118),  # 5: 2nd consecutive close ABOVE Weekly P -> ACCEPTANCE!
            (20118, 20140, 20115, 20135),  # 6: M15 MSS closes 20135 > 20125!
            (20135, 20160, 20130, 20150),  # 7: enters LONG @ 20135, drifts peacefully without hitting SL (~20090) or TP (PDH=20260)
        ]
        fri_bars += [(20150, 20165, 20140, 20155)] * (92 - len(fri_bars))

        settings_acc = HtfPivotSettings(
            htfMinutes=240,
            htfSwingStrength=2,
            m15PivotLength=2,
            fibMinPct=62.0,
            fibMaxPct=79.0,
            pivotReaction="acceptance",
            pivotSnapPct=0,
            stopBufferTicks=1,
            targetMode="nearest",
            minRewardRisk=1.5,
            holdMode="overnight_flat_weekend",
            maxSessions=5,
            weekendBufferMinutes=5,
            contract="MNQ",
            maxContracts=None,
        )
        # Continuous Week 2 Mon-Thu drift inside upper leg before Fri 2026-10-16 pullback + Acceptance + Friday flat cutoff
        w2_mid = [
            _make_session(date(2026, 10, d), [(20250, 20260, 20220, 20240)] * 92, selected=False)
            for d in (12, 13, 14, 15)
        ]
        stream = iter([
            w1_mon, w1_tue, w1_wed, w1_thu, w1_fri,
            *w2_mid,
            _make_session(date(2026, 10, 16), fri_bars, selected=True),
        ])
        trades, _ = simulate(settings_acc, stream, 1, lambda d, t: None)
        self.assertEqual(len(trades), 1)
        t = trades[0]
        self.assertEqual(t.replay.htfPivot.reactionKind, "Acceptance")
        self.assertEqual(t.replay.htfPivot.pivotName, "P")
        self.assertEqual(t.replay.exitKind, "timed")
        self.assertIn("pre-weekend flat", t.reason)

    def test_mss_rejects_stale_swept_swing_and_rejection_pin_bar(self) -> None:
        """Regression test for 2013-01-18 screenshot:
        1) A candle closing above a stale swing high while STILL below a higher intervening wick must NOT trigger MSS.
        2) A rejection pin bar with a large upper wick (> 35% of range / >= body) must NOT trigger MSS.
        3) A subsequent clean body closure strictly above the true structural high DOES trigger MSS.
        """
        w1_mon = _make_session(date(2026, 10, 5), [(20050, 20100, 19800, 20050)] * 92, selected=False)
        w1_tue = _make_session(
            date(2026, 10, 6),
            [(20080, 20120, 20060, 20100)] * 16
            + [(20100, 20180, 20090, 20160)] * 16
            + [(20160, 20170, 20090, 20100)] * 16
            + [(20100, 20110, 20050, 20060)] * 16
            + [(20060, 20070, 20000, 20020)] * 28,
            selected=False,
        )
        w1_wed = _make_session(
            date(2026, 10, 7),
            [(20020, 20080, 20010, 20060)] * 32
            + [(20060, 20150, 20050, 20140)] * 32
            + [(20140, 20400, 20130, 20380)] * 28,
            selected=False,
        )
        w1_thu = _make_session(date(2026, 10, 8), [(20360, 20370, 20220, 20250)] * 92, selected=False)
        w1_fri = _make_session(date(2026, 10, 9), [(20250, 20260, 20100, 20100)] * 92, selected=False)

        # Case A: Reproduces exact screenshot — bar 4 confirms swing high 20142 (bars 5,6 < 20142),
        # then bar 7 wicks ABOVE to 20156 (sweeping 20142 while rejecting Weekly P=20100),
        # then bar 8 closes 20150 with huge upper rejection wick to 20175!
        bad_mon_bars = [
            (20165, 20170, 20150, 20155),
            (20155, 20160, 20135, 20138),
            (20138, 20139, 20126, 20130),
            (20130, 20136, 20122, 20128),
            (20128, 20142, 20125, 20134),  # 4: confirmed swing high = 20142 (strictly > bars 2,3 and 5,6)
            (20134, 20136, 20118, 20120),  # 5
            (20120, 20135, 20115, 20122),  # 6: confirms bar 4 as swing high 20142!
            (20122, 20156, 20098, 20130),  # 7: Weekly P Rejection AND sweeps higher to 20156!
            (20130, 20175, 20128, 20150),  # 8: closes 20150 (< 20156 AND huge 25pt upper rejection wick!) -> MUST NOT FIRE!
            (20150, 20185, 20148, 20158),  # 9: closes 20158 (> 20156) BUT huge 27pt upper rejection wick (>35% & > body) -> MUST NOT FIRE!
        ]
        bad_mon_bars += [(20145, 20150, 20130, 20140)] * (92 - len(bad_mon_bars))

        settings = HtfPivotSettings(
            htfMinutes=240, htfSwingStrength=2, m15PivotLength=2,
            fibMinPct=62.0, fibMaxPct=79.0, pivotReaction="rejection",
            pivotSnapPct=25, stopBufferTicks=1, targetMode="nearest",
            minRewardRisk=1.5, holdMode="intraday_cash", contract="MNQ", maxContracts=None,
        )
        trades_bad, _ = simulate(
            settings,
            iter([w1_mon, w1_tue, w1_wed, w1_thu, w1_fri, _make_session(date(2026, 10, 12), bad_mon_bars, selected=True)]),
            1, lambda d, t: None,
        )
        self.assertEqual(len(trades_bad), 0)

        # Case B: Replace bar 8 with a clean bullish body closure strictly above 20156 (O=20130, H=20168, L=20128, C=20165)
        good_mon_bars = list(bad_mon_bars)
        good_mon_bars[8] = (20130, 20168, 20128, 20165)  # body=35, uwick=3 (7.5% <= 35%), closes > 20156!
        good_mon_bars[9] = (20165, 20190, 20160, 20185)  # entry @ 20165 (stop 20097.75 -> 67.25pt, PWH=20400 -> 3.5R >= 1.5R!)
        trades_good, _ = simulate(
            settings,
            iter([w1_mon, w1_tue, w1_wed, w1_thu, w1_fri, _make_session(date(2026, 10, 12), good_mon_bars, selected=True)]),
            1, lambda d, t: None,
        )
        self.assertEqual(len(trades_good), 1)
        self.assertEqual(trades_good[0].replay.htfPivot.mssLevel, 20156.0)  # broke the TRUE structural high, not stale 20142!

    def test_require_fib_toggle_default_off_vs_on(self) -> None:
        """Verify requireFib defaults to False (Weekly Pivot + M15 MSS without Fib), and blocks outside-Fib setups when True."""
        self.assertFalse(HtfPivotSettings().requireFib)
        # Week 1 sets H=20400, L=19800, C=20300 -> Weekly P = 20166.75, R1 = 20533.25.
        # H4 bullish leg [20000, 20400] -> Fib 62-79% = [20084, 20152].
        # Notice Weekly P (20166.75) sits ABOVE the 62-79% Fib zone [20084, 20152]!
        w1_mon = _make_session(date(2026, 10, 5), [(20050, 20100, 19800, 20050)] * 92, selected=False)
        w1_tue = _make_session(
            date(2026, 10, 6),
            [(20080, 20120, 20060, 20100)] * 16
            + [(20100, 20180, 20090, 20160)] * 16
            + [(20160, 20170, 20090, 20100)] * 16
            + [(20100, 20110, 20050, 20060)] * 16
            + [(20060, 20070, 20000, 20020)] * 28,
            selected=False,
        )
        w1_wed = _make_session(
            date(2026, 10, 7),
            [(20020, 20080, 20010, 20060)] * 32
            + [(20060, 20150, 20050, 20140)] * 32
            + [(20140, 20400, 20130, 20380)] * 28,
            selected=False,
        )
        w1_thu = _make_session(date(2026, 10, 8), [(20360, 20370, 20220, 20250)] * 92, selected=False)
        w1_fri = _make_session(date(2026, 10, 9), [(20250, 20320, 20240, 20300)] * 92, selected=False)

        # Mon pulls down ONLY to 20165 (tests Weekly P = 20166.75, stays strictly ABOVE Fib 62% = 20152!), then clean M15 MSS!
        mon_bars = [
            (20240, 20250, 20220, 20225),
            (20225, 20230, 20200, 20205),
            (20205, 20208, 20195, 20198),
            (20198, 20205, 20190, 20195),
            (20195, 20210, 20192, 20200),  # 4: confirmed M15 swing high = 20210
            (20200, 20204, 20180, 20185),  # 5
            (20185, 20190, 20165, 20188),  # 6: confirms swing 20210 + Weekly P (20166.75) REJECTION (never enters Fib <= 20152!)
            (20188, 20228, 20186, 20225),  # 7: clean M15 MSS closes 20225 > 20210!
            (20225, 20260, 20220, 20250),  # 8: LONG ENTRY @ 20225
        ]
        mon_bars += [(20250, 20265, 20240, 20255)] * (92 - len(mon_bars))

        base_cfg = HtfPivotSettings(
            htfMinutes=240, htfSwingStrength=2, m15PivotLength=2,
            requireFib=False, pivotReaction="rejection", pivotSnapPct=25,
            stopBufferTicks=1, targetMode="nearest", minRewardRisk=1.5,
            holdMode="intraday_cash", contract="MNQ", maxContracts=None,
        )
        trades_off, _ = simulate(
            base_cfg,
            iter([w1_mon, w1_tue, w1_wed, w1_thu, w1_fri, _make_session(date(2026, 10, 12), mon_bars, selected=True)]),
            1, lambda d, t: None,
        )
        self.assertEqual(len(trades_off), 1)
        self.assertFalse(trades_off[0].replay.htfPivot.fibUsed)
        self.assertEqual(trades_off[0].replay.htfPivot.pivotName, "P")

        trades_on, _ = simulate(
            base_cfg.model_copy(update={"requireFib": True}),
            iter([w1_mon, w1_tue, w1_wed, w1_thu, w1_fri, _make_session(date(2026, 10, 12), mon_bars, selected=True)]),
            1, lambda d, t: None,
        )
        self.assertEqual(len(trades_on), 0)

    def test_mss_retrace_limit_entry_and_cancel_if_missed(self) -> None:
        """Verify 25%-50% MSS structure retracement limit fills at exact pullback level and cancels if never touched."""
        w1_mon = _make_session(date(2026, 10, 5), [(20050, 20100, 19800, 20050)] * 92, selected=False)
        w1_tue = _make_session(
            date(2026, 10, 6),
            [(20080, 20120, 20060, 20100)] * 16
            + [(20100, 20180, 20090, 20160)] * 16
            + [(20160, 20170, 20090, 20100)] * 16
            + [(20100, 20110, 20050, 20060)] * 16
            + [(20060, 20070, 20000, 20020)] * 28,
            selected=False,
        )
        w1_wed = _make_session(
            date(2026, 10, 7),
            [(20020, 20080, 20010, 20060)] * 32
            + [(20060, 20150, 20050, 20140)] * 32
            + [(20140, 20400, 20130, 20380)] * 28,
            selected=False,
        )
        w1_thu = _make_session(date(2026, 10, 8), [(20360, 20370, 20220, 20250)] * 92, selected=False)
        w1_fri = _make_session(date(2026, 10, 9), [(20250, 20260, 20100, 20100)] * 92, selected=False)

        # MSS leg: m15_swing = 20098 (bar 6 low), MSS bar 7 high = 20158 -> span = 60 pts.
        # At 50% retrace -> limit_price = 20158 - 30 = 20128.00!
        base_mon = [
            (20165, 20170, 20150, 20155),
            (20155, 20160, 20135, 20138),
            (20138, 20139, 20126, 20130),
            (20130, 20136, 20122, 20128),
            (20128, 20142, 20125, 20134),  # 4: confirmed swing high = 20142
            (20134, 20136, 20118, 20120),  # 5
            (20120, 20124, 20098, 20122),  # 6: Weekly P (20100) Rejection; swing low = 20098
            (20122, 20158, 20120, 20154),  # 7: clean M15 MSS (high = 20158, span = 60, 50% limit = 20128.00!)
            (20154, 20160, 20135, 20140),  # 8: pulls back to 20135 (not yet at 20128)
            (20140, 20142, 20126, 20138),  # 9: touches 20126 <= 20128 -> FILLS LIMIT @ 20128.00!
            (20138, 20270, 20135, 20265),  # 10: hits PDH target (20260)!
        ]
        base_mon += [(20265, 20270, 20255, 20260)] * (92 - len(base_mon))

        cfg = HtfPivotSettings(
            htfMinutes=240, htfSwingStrength=2, m15PivotLength=2,
            entryMode="retrace_limit", retracePct=50.0, retraceMaxBars=8,
            requireFib=False, pivotReaction="rejection", pivotSnapPct=25,
            stopBufferTicks=1, targetMode="nearest", minRewardRisk=1.5,
            holdMode="intraday_cash", contract="MNQ", maxContracts=None,
        )
        trades, _ = simulate(
            cfg,
            iter([w1_mon, w1_tue, w1_wed, w1_thu, w1_fri, _make_session(date(2026, 10, 12), base_mon, selected=True)]),
            1, lambda d, t: None,
        )
        self.assertEqual(len(trades), 1)
        t = trades[0]
        self.assertEqual(t.replay.entryOrder, "resting_limit")
        self.assertEqual(t.replay.entryPrice, 20128.0)
        self.assertEqual(t.replay.exitKind, "target")
        self.assertEqual(t.replay.exitPrice, 20260.0)

        # Case B: Price runs straight to PDH (20260) on bar 8 without retracing -> limit MUST cancel (0 trades!)
        runaway_mon = list(base_mon)
        runaway_mon[8] = (20154, 20270, 20150, 20265)
        runaway_mon[9] = (20265, 20270, 20120, 20250)  # later pullback AFTER target already hit must NOT fill!
        trades_missed, _ = simulate(
            cfg,
            iter([w1_mon, w1_tue, w1_wed, w1_thu, w1_fri, _make_session(date(2026, 10, 12), runaway_mon, selected=True)]),
            1, lambda d, t: None,
        )
        self.assertEqual(len(trades_missed), 0)

    def test_spot_sqlite_streaming_and_fx_economics(self) -> None:
        """Verify spot_sessions reads Dukascopy-schema SQLite ms timestamps accurately for EURUSD."""
        with tempfile.TemporaryDirectory() as tmp:
            db_path = Path(tmp) / "dukascopy-replay.db"
            with sqlite3.connect(db_path) as db:
                db.execute(
                    "CREATE TABLE spot_bars ("
                    "symbol TEXT NOT NULL, time INTEGER NOT NULL, "
                    "open REAL NOT NULL, high REAL NOT NULL, low REAL NOT NULL, close REAL NOT NULL, volume REAL NOT NULL, "
                    "PRIMARY KEY(symbol, time)) WITHOUT ROWID"
                )
                day = date(2026, 10, 12)
                start = epoch(day - timedelta(days=1), 18 * 60)
                end = epoch(day, eth_close(day))
                rows = []
                for ts in range(start, end, 60):
                    rows.append(("EURUSD", ts * 1000, 1.12345, 1.12365, 1.12325, 1.12355, 10.0))
                db.executemany("INSERT INTO spot_bars VALUES (?,?,?,?,?,?,?)", rows)
                db.commit()

            loaded = list(spot_sessions(db_path, "EURUSD", [(day, True)]))
            self.assertEqual(len(loaded), 1)
            sess = loaded[0]
            self.assertEqual(sess.issue, "")
            self.assertEqual(sess.bar_seconds, 60)
            self.assertEqual(sess.symbol, "EURUSD")
            self.assertEqual(len(sess.minutes), (end - start) // 60)
            self.assertEqual(sess.minutes[0].bar.open, _nano(1.12345))
            self.assertEqual(sess.minutes[0].bar.close, _nano(1.12355))

        # Verify tick-value mapping across all 6 contract multipliers
        self.assertEqual(tick_value_cents_for_multiplier(CONTRACT_MULTIPLIERS["MNQ"]), CONTRACT_TICK_VALUES_CENTS["MNQ"])
        self.assertEqual(tick_value_cents_for_multiplier(CONTRACT_MULTIPLIERS["NQ"]), CONTRACT_TICK_VALUES_CENTS["NQ"])
        self.assertEqual(tick_value_cents_for_multiplier(CONTRACT_MULTIPLIERS["ES"]), CONTRACT_TICK_VALUES_CENTS["ES"])
        self.assertEqual(tick_value_cents_for_multiplier(CONTRACT_MULTIPLIERS["XAUUSD"]), CONTRACT_TICK_VALUES_CENTS["XAUUSD"])
        self.assertEqual(tick_value_cents_for_multiplier(CONTRACT_MULTIPLIERS["EURUSD"]), CONTRACT_TICK_VALUES_CENTS["EURUSD"])
        self.assertEqual(tick_value_cents_for_multiplier(CONTRACT_MULTIPLIERS["GBPUSD"]), CONTRACT_TICK_VALUES_CENTS["GBPUSD"])

    def test_settings_validation(self) -> None:
        with self.assertRaises(ValueError):
            HtfPivotSettings(fibMinPct=80.0, fibMaxPct=75.0)
        with self.assertRaises(ValueError):
            HistoricalRunRequest(
                engine="primus-python",
                strategy=HTF_PIVOT_ID,
                datasetId="0" * 64,
                months=["2026-10"],
                settings=OpeningSettings(),
            )
        # Valid Spot request passes Pydantic validation cleanly
        valid_req = HistoricalRunRequest(
            engine="primus-python",
            strategy=HTF_PIVOT_ID,
            datasetId="a" * 64,
            months=["2026-10"],
            settings=HtfPivotSettings(contract="EURUSD", allowProxy=False, feeCentsPerContractPerSide=4),
        )
        self.assertTrue(valid_req.permits_minute_bars)
        valid_al = HistoricalRunRequest(
            engine="primus-python",
            strategy=ASIA_LONDON_ID,
            datasetId="b" * 64,
            months=["2026-10"],
            settings=AsiaLondonSettings(contract="XAUUSD", allowProxy=False, feeCentsPerContractPerSide=4),
        )
        self.assertTrue(valid_al.permits_minute_bars)


if __name__ == "__main__":
    unittest.main()
