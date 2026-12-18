import unittest
from datetime import date, datetime, timedelta
from zoneinfo import ZoneInfo

from pydantic import ValidationError

from .backtests import (
    ASIA_LONDON_ID,
    AsiaLondonSettings,
    HistoricalRunRequest,
    summarize_run_settings,
)
from .historical_bars import Bar, PRICE_SCALE, epoch
from .nq_asia_london import compute_session_windows, evaluate_session
from .nq_structure_shift import OPEN_MINUTE
from .strategy_registry import get_registration, list_catalog


def _p(value: float) -> int:
    return int(round(value * PRICE_SCALE))


def _make_bars(
    day: date,
    minute_specs: list[tuple[int, float, float, float, float]],
    tz_name: str = "America/New_York",
) -> dict[int, Bar]:
    """Build offset-keyed bars (relative to 09:30 NY open) from (minute_offset_from_asia_start, o, h, l, c)."""
    tz = ZoneInfo(tz_name)
    asia_start = int(datetime(day.year, day.month, day.day, 20, 0, tzinfo=tz).timestamp()) - 86400
    # Use exact date math for DST safety
    asia_start = int(datetime.combine(day - timedelta(days=1), datetime.strptime("20:00", "%H:%M").time(), tz).timestamp())
    opening_utc = epoch(day, OPEN_MINUTE)
    bars: dict[int, Bar] = {}
    for m_off, o, h, l, c in minute_specs:
        utc_ts = asia_start + m_off * 60
        bars[utc_ts - opening_utc] = Bar(_p(o), _p(h), _p(l), _p(c), 10)
    return bars


class AsiaLondonStrategyTests(unittest.TestCase):
    def test_settings_validation_and_registry(self):
        reg = get_registration(ASIA_LONDON_ID)
        self.assertIsNotNone(reg)
        assert reg is not None
        self.assertEqual(reg.entry.runnerKind, "asia_london")
        self.assertIn(ASIA_LONDON_ID, [item.id for item in list_catalog()])

        settings = AsiaLondonSettings(
            entryConfirmation="mss",
            pivotLength=3,
            tpMode="both_50_50",
            stopBufferTicks=2,
            oneTradePerSession=True,
            allowedRegimes=["high_vol_chop"],
        )
        req = HistoricalRunRequest(
            strategy=ASIA_LONDON_ID,
            datasetId="a" * 64,
            months=["2026-01"],
            settings=settings,
        )
        self.assertTrue(req.permits_minute_bars)
        label = summarize_run_settings(settings.model_dump(exclude_none=True)) or ""
        self.assertIn("Asia 20:00–02:00", label)
        self.assertIn("London 02:00–05:00", label)
        self.assertIn("1m MSS (L=3)", label)
        self.assertIn("50/50 (1:2 + 1:3)", label)
        self.assertIn("Regime: High-Vol Chop", label)

        # DST-safe session windows on spring-forward Monday (2026-03-09)
        w = compute_session_windows(date(2026, 3, 9), settings)
        self.assertEqual(w.asia_end - w.asia_start, 6 * 3600)
        self.assertEqual(w.london_end - w.london_start, 3 * 3600)

        # Custom timezone works
        uk_settings = AsiaLondonSettings(
            sessionTimezone="Europe/London",
            asiaStart="00:00",
            asiaEnd="06:00",
            londonStart="07:00",
            londonEnd="10:00",
            timedExit="16:00",
        )
        w_uk = compute_session_windows(date(2026, 3, 10), uk_settings)
        self.assertEqual(w_uk.asia_end - w_uk.asia_start, 6 * 3600)
        self.assertEqual(w_uk.london_end - w_uk.london_start, 3 * 3600)

        with self.assertRaises(ValidationError):
            AsiaLondonSettings(sessionTimezone="Not/A_Zone")
        with self.assertRaises(ValidationError):
            AsiaLondonSettings(londonStart="05:00", londonEnd="02:00")

    def test_mss_bearish_sweep_requires_candle_close_and_tracks_continuous_extreme(self):
        day = date(2026, 1, 15)
        # Asia (m=0..359 = 20:00..01:59): high=20100, low=20000
        specs: list[tuple[int, float, float, float, float]] = [
            (0, 20050, 20100, 20000, 20050),
            (60, 20050, 20090, 20010, 20060),
            (120, 20060, 20095, 20020, 20070),
            (180, 20070, 20090, 20030, 20080),
            (240, 20080, 20095, 20040, 20085),
            (355, 20085, 20095, 20060, 20090),
        ]
        # London opens at m=360 (02:00 NY)
        # Sweep Asia High (20100) at m=360 to 20110, form a pivot low at m=363 (L=2 -> confirmed at m=365)
        # Meanwhile wick higher at m=365 to 20120 (continuous extreme tracking!)
        specs.extend([
            (360, 20090, 20110, 20088, 20105),  # Sweeps Asia High -> bearish bias locked, extreme=20110
            (361, 20105, 20108, 20095, 20100),  # Left 1 of pivot low
            (362, 20100, 20102, 20092, 20096),  # Left 2 of pivot low
            (363, 20096, 20098, 20080, 20088),  # Pivot low = 20080
            (364, 20088, 20105, 20086, 20102),  # Right 1 of pivot low
            (365, 20102, 20120, 20090, 20095),  # Right 2 -> pivot low 20080 NOW CONFIRMED! Also new extreme = 20120!
            # m=366: WICK below 20080 (low=20075) but CLOSES above 20080 (close=20082) -> MUST NOT trigger MSS!
            (366, 20095, 20098, 20075, 20082),
            # m=367: 1m CANDLE CLOSE strictly below 20080 (close=20076) -> TRIGGERS MSS!
            (367, 20082, 20085, 20074, 20076),
            # m=368: Entry at next 1m candle open = 20075.00
            # Stop = 20120 + 2 ticks (0.50) = 20120.50 -> Risk = 45.50 pts -> 1:2 TP = 20075 - 91.00 = 19984.00
            (368, 20075, 20090, 20040, 20050),
            (369, 20050, 20055, 19980, 19985),  # Hits 1:2 target (19984.00)!
            (370, 19985, 19995, 19980, 19990),
        ])

        settings = AsiaLondonSettings(
            entryConfirmation="mss",
            pivotLength=2,
            tpMode="1:2",
            stopBufferTicks=2,
            sizingMode="fixed_contracts",
            contracts=2,
            feeCentsPerContractPerSide=62,
            slippageTicksPerSide=1,
            oneTradePerSession=True,
        )
        bars = _make_bars(day, specs)
        trades, session = evaluate_session(day, bars, settings, contract_symbol="NQH6")
        self.assertEqual(session.outcome, "traded")
        self.assertEqual(len(trades), 1)
        t = trades[0]
        assert t.replay is not None and t.replay.asiaLondon is not None
        self.assertEqual(t.replay.side, "short")
        self.assertEqual(t.replay.asiaLondon.sweptSide, "high")
        self.assertEqual(t.replay.asiaLondon.confirmationKind, "MSS")
        self.assertEqual(t.replay.asiaLondon.confirmationLevel, 20080.0)
        # Confirmed on m=367 (NOT wick-only m=366), entered on m=368 open (20075.00)
        self.assertEqual(t.replay.entryPrice, 20075.0)
        # Continuously tracked sweep extreme = 20120.0 + 2 ticks (0.50) = 20120.50
        self.assertEqual(t.replay.asiaLondon.sweepExtreme, 20120.0)
        self.assertEqual(t.replay.stopPrice, 20120.5)
        self.assertEqual(t.replay.targetPrice, 19984.0)
        self.assertEqual(t.replay.exitKind, "target")
        # Gross = 91.0 pts * $2/pt * 2 ct = $364.00 = 36400 cents
        # Costs = 2 ct * (2*$0.62 fees + 2*$0.50 slip) = 2 * $2.24 = $4.48 = 448 cents -> Net = 35952 cents
        self.assertEqual(t.grossPnlCents, 36400)
        self.assertEqual(t.netPnlCents, 35952)

        # ZERO LOOKAHEAD PROOF: wildly mutate all bars strictly AFTER confirmation (m >= 369)
        mutated_specs = [
            (m, o, h, l, c) if m <= 368 else (m, 20075, 25000, 15000, 22000)
            for m, o, h, l, c in specs
        ]
        trades_mut, _ = evaluate_session(day, _make_bars(day, mutated_specs), settings, contract_symbol="NQH6")
        self.assertEqual(len(trades_mut), 1)
        assert trades_mut[0].replay is not None and trades_mut[0].replay.asiaLondon is not None
        self.assertEqual(trades_mut[0].replay.signalTime, t.replay.signalTime)
        self.assertEqual(trades_mut[0].replay.entryTime, t.replay.entryTime)
        self.assertEqual(trades_mut[0].replay.entryPrice, t.replay.entryPrice)
        self.assertEqual(trades_mut[0].replay.stopPrice, t.replay.stopPrice)
        self.assertEqual(trades_mut[0].replay.targetPrice, t.replay.targetPrice)
        self.assertEqual(trades_mut[0].replay.asiaLondon.confirmationLevel, t.replay.asiaLondon.confirmationLevel)

    def test_ifvg_bullish_sweep_and_50_50_split_tp(self):
        day = date(2026, 1, 16)
        # Asia range: High=20100, Low=20000
        specs: list[tuple[int, float, float, float, float]] = [
            (0, 20050, 20100, 20000, 20040),
            (60, 20040, 20080, 20010, 20030),
            (120, 20030, 20070, 20015, 20025),
            (180, 20025, 20060, 20010, 20020),
            (240, 20020, 20050, 20005, 20010),
        ]
        # London (m=360): sweeps Asia Low (20000) with a bearish FVG formed at m=360..362
        # m=360 low=19995; m=361 big red; m=362 high=19980 -> Bearish FVG [19980, 19995] confirmed at m=362!
        specs.extend([
            (360, 20010, 20012, 19995, 19998),  # Sweeps Asia Low -> bullish bias locked, extreme=19995
            (361, 19998, 20000, 19975, 19978),  # New extreme=19975
            (362, 19978, 19980, 19960, 19965),  # Bearish FVG [19980, 19995], extreme=19960
            # m=363: closes above bearish FVG upper edge (19995) -> IFVG confirmation!
            (363, 19965, 20002, 19964, 20000),
            # m=364: Entry at next 1m open = 20000.00
            # Stop = 19960.00 - 0 ticks = 19960.00 -> Risk = 40.00 pts
            # TP1 (1:2) = 20080.00 (2 ct), TP2 (1:3) = 20120.00 (2 ct)
            (364, 20000, 20085, 19995, 20070),  # Hits TP1 (20080) on 2 ct! Does NOT reach 20120
            (365, 20070, 20075, 19955, 19960),  # Reverses and stops out Leg 2 (2 ct) at 19960!
            (366, 19960, 19970, 19955, 19965),
        ])
        settings = AsiaLondonSettings(
            entryConfirmation="ifvg",
            ifvgLookback=10,
            tpMode="both_50_50",
            stopBufferTicks=0,
            sizingMode="fixed_contracts",
            contracts=4,
            feeCentsPerContractPerSide=62,
            slippageTicksPerSide=1,
            oneTradePerSession=True,
        )
        trades, session = evaluate_session(day, _make_bars(day, specs), settings, contract_symbol="NQH6")
        self.assertEqual(session.outcome, "traded")
        self.assertEqual(len(trades), 1)
        t = trades[0]
        assert t.replay is not None and t.replay.asiaLondon is not None
        self.assertEqual(t.replay.side, "long")
        self.assertEqual(t.replay.asiaLondon.confirmationKind, "IFVG")
        self.assertEqual(t.replay.asiaLondon.confirmationLevel, 19995.0)
        self.assertEqual(t.replay.asiaLondon.tp1Price, 20080.0)
        self.assertEqual(t.replay.asiaLondon.tp2Price, 20120.0)
        self.assertEqual(t.replay.asiaLondon.tp1Qty, 2)
        self.assertEqual(t.replay.asiaLondon.tp2Qty, 2)
        # Leg 1: +80 pts * $2 * 2 = +$320 (32000c); Leg 2: -40 pts * $2 * 2 = -$160 (-16000c) -> Gross = +$160 (16000c)
        # Costs: 4 ct * $2.24 = $8.96 (896c) -> Net = 15104 cents
        self.assertEqual(t.grossPnlCents, 16000)
        self.assertEqual(t.netPnlCents, 15104)
        self.assertIn("50/50 split", t.reason)

    def test_cisd_expansion_open_and_multi_trade_toggle(self):
        day = date(2026, 1, 20)
        specs: list[tuple[int, float, float, float, float]] = [
            (0, 20050, 20100, 20000, 20050),
            (60, 20050, 20090, 20010, 20055),
            (120, 20055, 20095, 20015, 20060),
            (180, 20060, 20095, 20020, 20070),
            (240, 20070, 20095, 20030, 20080),
        ]
        # 2-bar bullish expansion series sweeping Asia High (20100):
        # m=360 open=20080 -> close=20095 (up candle 1, series open = 20080!)
        # m=361 open=20095 -> high=20110, close=20105 (up candle 2, sweeps Asia High!)
        # m=362 closes at 20075 (< 20080) -> CISD triggered!
        # m=363 entry at 20075, stop 20110.25 (35.25 pts), 1:3 target = 19969.25 -> hits target at m=364!
        # Then m=366..367 makes a new expansion series up to 20120 -> CISD at m=368 -> 2nd trade at m=369 when oneTradePerSession=False!
        specs.extend([
            (360, 20080, 20096, 20078, 20095),
            (361, 20095, 20110, 20094, 20105),
            (362, 20105, 20106, 20070, 20075),  # CISD 1 closes below 20080
            (363, 20075, 20080, 20050, 20055),  # Trade 1 entry at 20075
            (364, 20055, 20060, 19960, 19970),  # Trade 1 hits 1:3 target (19969.25)!
            (365, 19970, 20050, 19968, 20045),  # Up candle 1 of new expansion
            (366, 20045, 20120, 20040, 20115),  # New sweep extreme = 20120 (series open = 19970!)
            (367, 20115, 20118, 19965, 19968),  # CISD 2 closes below 19970!
            (368, 19968, 19975, 19960, 19965),  # Trade 2 entry (only if oneTradePerSession=False)
            (369, 19965, 20125, 19960, 20122),  # Trade 2 stops out
        ])
        bars = _make_bars(day, specs)

        # 1. oneTradePerSession=True -> exactly 1 trade
        s_one = AsiaLondonSettings(
            entryConfirmation="cisd",
            tpMode="1:3",
            stopBufferTicks=1,
            sizingMode="fixed_contracts",
            contracts=1,
            oneTradePerSession=True,
        )
        t_one, _ = evaluate_session(day, bars, s_one, contract_symbol="NQH6")
        self.assertEqual(len(t_one), 1)
        assert t_one[0].replay is not None and t_one[0].replay.asiaLondon is not None
        self.assertEqual(t_one[0].replay.asiaLondon.confirmationKind, "CISD")
        self.assertEqual(t_one[0].replay.asiaLondon.confirmationLevel, 20080.0)
        self.assertEqual(t_one[0].replay.exitKind, "target")

        # 2. oneTradePerSession=False -> 2 non-overlapping trades in the same London Killzone
        s_multi = s_one.model_copy(update={"oneTradePerSession": False})
        t_multi, _ = evaluate_session(day, bars, s_multi, contract_symbol="NQH6")
        self.assertEqual(len(t_multi), 2)
        self.assertEqual(t_multi[0].replay.exitKind, "target")  # type: ignore[union-attr]
        self.assertEqual(t_multi[1].replay.exitKind, "stop")  # type: ignore[union-attr]

    def test_breakeven_at_r_single_and_50_50_split_runner(self):
        # Validation: BE must be strictly below final target R
        with self.assertRaises(ValidationError):
            AsiaLondonSettings(tpMode="1:2", breakevenAtR=2.0)
        with self.assertRaises(ValidationError):
            AsiaLondonSettings(tpMode="1:3", breakevenAtR=3.0)
        with self.assertRaises(ValidationError):
            AsiaLondonSettings(tpMode="both_50_50", breakevenAtR=3.0)

        day = date(2026, 1, 16)
        specs: list[tuple[int, float, float, float, float]] = [
            (0, 20050, 20100, 20000, 20040),
            (60, 20040, 20080, 20010, 20030),
            (120, 20030, 20070, 20015, 20025),
            (180, 20025, 20060, 20010, 20020),
            (240, 20020, 20050, 20005, 20010),
            # Bullish sweep + IFVG [19980, 19995]
            (360, 20010, 20012, 19995, 19998),
            (361, 19998, 20000, 19975, 19978),
            (362, 19978, 19980, 19960, 19965),
            (363, 19965, 20002, 19964, 20000),  # IFVG close > 19995
            # m=364: Entry at 20000, stop 19960 (R=40 pts). 1R=20040, 2R=20080, 3R=20120
            (364, 20000, 20050, 19995, 20045),  # Touches 1R (20040) -> arms BE@1R!
            (365, 20045, 20085, 20040, 20070),  # Touches 2R (20080) -> hits TP1 (2R) & arms BE@2R!
            (366, 20070, 20075, 19955, 19960),  # Reverses all the way down through entry (20000) & original stop!
            (367, 19960, 19970, 19955, 19965),
        ]
        bars = _make_bars(day, specs)

        # Case A: 50/50 Split with breakevenAtR = 2.0 -> Leg 1 closes at +2R (20080), Leg 2 exits at BE (20000) instead of -1R!
        s_split_be2 = AsiaLondonSettings(
            entryConfirmation="ifvg",
            ifvgLookback=10,
            tpMode="both_50_50",
            breakevenAtR=2.0,
            stopBufferTicks=0,
            sizingMode="fixed_contracts",
            contracts=4,
            feeCentsPerContractPerSide=62,
            slippageTicksPerSide=1,
        )
        t_split, _ = evaluate_session(day, bars, s_split_be2, contract_symbol="NQH6")
        self.assertEqual(len(t_split), 1)
        # Leg 1: +80 pts * $2 * 2 ct = +$320 (32000c); Leg 2: 0 pts (BE at 20000) = 0c -> Gross = +$320 (32000c)!
        # Compare with non-BE test above where Gross was +$160 because Leg 2 stopped out at -$160!
        self.assertEqual(t_split[0].grossPnlCents, 32000)
        self.assertEqual(t_split[0].netPnlCents, 32000 - 896)
        self.assertIn("breakeven", t_split[0].reason)

        # Case B: Single 1:3 target with breakevenAtR = 1.0 -> price hits 1R on m=364, then drops to entry on m=365
        specs_be1 = specs[:10] + [
            (365, 20045, 20050, 19990, 19995),  # Drops back through entry (20000) after 1R armed on m=364
            (366, 19995, 20000, 19980, 19985),
        ]
        s_be1 = s_split_be2.model_copy(update={"tpMode": "1:3", "breakevenAtR": 1.0, "contracts": 2})
        t_be1, _ = evaluate_session(day, _make_bars(day, specs_be1), s_be1, contract_symbol="NQH6")
        self.assertEqual(len(t_be1), 1)
        assert t_be1[0].replay is not None
        self.assertEqual(t_be1[0].replay.exitKind, "breakeven")
        self.assertEqual(t_be1[0].replay.exitPrice, 20000.0)
        self.assertEqual(t_be1[0].grossPnlCents, 0)
        self.assertEqual(t_be1[0].netPnlCents, -448)  # 2 ct * $2.24 fees + slip

    def test_multi_confirmations_and_es_smt_simultaneous_mss(self):
        day = date(2026, 1, 15)
        tz = ZoneInfo("America/New_York")
        asia_start = int(datetime.combine(day - timedelta(days=1), datetime.strptime("20:00", "%H:%M").time(), tz).timestamp())

        # NQ sweeps Asia High (20100) at m=360, forms pivot low at m=363 (L=2 -> confirmed at m=365),
        # AND forms an up-close expansion bar at m=365 (open=20092) + bullish FVG at m=364..366?
        # Even simpler: m=365 up candle open=20092 -> close=20115 (new sweep extreme=20120!)
        # At m=366: NQ closes at 20075 -> breaks BOTH pivot low (20080 -> MSS) AND expansion open (20092 -> CISD)!
        nq_specs: list[tuple[int, float, float, float, float]] = [
            (0, 20050, 20100, 20000, 20050),
            (60, 20050, 20090, 20010, 20060),
            (120, 20060, 20095, 20020, 20070),
            (180, 20070, 20090, 20030, 20080),
            (240, 20080, 20095, 20040, 20085),
            (360, 20090, 20110, 20088, 20105),
            (361, 20105, 20108, 20095, 20100),
            (362, 20100, 20102, 20092, 20096),
            (363, 20096, 20098, 20080, 20088),  # Pivot low = 20080
            (364, 20088, 20094, 20086, 20092),  # Right 1
            (365, 20092, 20120, 20091, 20115),  # Right 2 -> pivot low 20080 confirmed! Up expansion open = 20092, extreme=20120
            (366, 20115, 20116, 20072, 20075),  # Closes below BOTH 20080 (MSS) AND 20092 (CISD)!
            (367, 20075, 20080, 19980, 19985),  # Entry at 20075, hits 1:2 target (19984.50)!
            (368, 19985, 19995, 19980, 19990),
        ]
        nq_bars = _make_bars(day, nq_specs)

        # 1. Multi-select (MSS + CISD + IFVG, mode="two"): fires "MSS + CISD" on m=366!
        s_multi = AsiaLondonSettings(
            useMss=True,
            useIfvg=True,
            useCisd=True,
            confirmationMode="two",
            pivotLength=2,
            tpMode="1:2",
            stopBufferTicks=1,
            sizingMode="fixed_contracts",
            contracts=1,
        )
        t_multi, sess_multi = evaluate_session(day, nq_bars, s_multi, contract_symbol="NQH6")
        self.assertEqual(sess_multi.outcome, "traded")
        self.assertEqual(len(t_multi), 1)
        assert t_multi[0].replay is not None and t_multi[0].replay.asiaLondon is not None
        self.assertEqual(t_multi[0].replay.asiaLondon.confirmationKind, "MSS + CISD")

        # 2. ES SMT ON — ES does NOT break its pivot low on m=366 -> trade MUST be blocked!
        def _es_utc(specs: list[tuple[int, float, float, float, float]]) -> dict[int, Bar]:
            return {asia_start + m * 60: Bar(_p(o), _p(h), _p(l), _p(c), 10) for m, o, h, l, c in specs}

        es_no_mss = _es_utc([
            (360, 6000, 6010, 5998, 6008),
            (361, 6008, 6009, 6002, 6005),
            (362, 6005, 6006, 6000, 6002),
            (363, 6002, 6004, 5990, 5996),  # ES pivot low = 5990
            (364, 5996, 6002, 5995, 6000),  # Right 1
            (365, 6000, 6012, 5999, 6010),  # Right 2 -> ES pivot low 5990 confirmed
            (366, 6010, 6011, 5995, 5998),  # ES stays ABOVE 5990 -> NO ES MSS!
            (367, 5998, 6000, 5992, 5995),
        ])
        s_smt = s_multi.model_copy(update={"esSmtConfirm": True})
        t_blocked, sess_blocked = evaluate_session(day, nq_bars, s_smt, contract_symbol="NQH6", es_utc_bars=es_no_mss)
        self.assertEqual(sess_blocked.outcome, "skipped")
        self.assertEqual(len(t_blocked), 0)

        # 3. ES SMT ON — ES ALSO closes below its confirmed pivot low (5990) on m=366 -> trade TRIGGERS!
        es_with_mss = _es_utc([
            (360, 6000, 6010, 5998, 6008),
            (361, 6008, 6009, 6002, 6005),
            (362, 6005, 6006, 6000, 6002),
            (363, 6002, 6004, 5990, 5996),  # ES pivot low = 5990
            (364, 5996, 6002, 5995, 6000),
            (365, 6000, 6012, 5999, 6010),
            (366, 6010, 6011, 5985, 5988),  # ES closes BELOW 5990 on exact same m=366!
            (367, 5988, 5990, 5975, 5978),
        ])
        t_smt, sess_smt = evaluate_session(day, nq_bars, s_smt, contract_symbol="NQH6", es_utc_bars=es_with_mss)
        self.assertEqual(sess_smt.outcome, "traded")
        self.assertEqual(len(t_smt), 1)
        assert t_smt[0].replay is not None and t_smt[0].replay.asiaLondon is not None
        self.assertTrue(t_smt[0].replay.asiaLondon.esSmtConfirmed)
        self.assertEqual(t_smt[0].replay.asiaLondon.esMssLevel, 5990.0)
        self.assertIn("ES SMT confirmed", t_smt[0].reason)


if __name__ == "__main__":
    unittest.main()
