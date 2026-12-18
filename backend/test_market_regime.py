"""Zero-lookahead, roll-safe classification and API tests for 4-box market regimes."""

import unittest
from datetime import date, timedelta
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

from backend.backtest_diagnostics import diagnostic_context
from backend.backtests import BacktestCreate, BacktestSession, ClosedTrade, StrategySnapshot, build_backtest_detail
from backend.market_regime import DailyOhlc, RegimeCache, classify_daily_bars, match_regimes


def make_series(prices: list[float], spread_pct: float = 0.006, symbol_at=None) -> list[DailyOhlc]:
    start = date(2024, 1, 2)
    bars: list[DailyOhlc] = []
    cur = start
    for i, close in enumerate(prices):
        while cur.weekday() >= 5:
            cur += timedelta(days=1)
        prev = prices[i - 1] if i > 0 else close
        sym = symbol_at(i) if symbol_at else "NQH4"
        half = close * spread_pct / 2.0
        o = prev
        h = max(o, close) + half
        low = min(o, close) - half
        bars.append(DailyOhlc(date=cur.isoformat(), symbol=sym, open=o, high=h, low=low, close=close))
        cur += timedelta(days=1)
    return bars


class MarketRegimeTests(unittest.TestCase):
    def test_strict_zero_lookahead_and_as_of_date(self):
        # 40 calm upward trending days followed by a huge shock on day 40.
        prices = [10000.0 + i * 25.0 for i in range(45)]
        base_bars = make_series(prices, spread_pct=0.005)
        shocked = list(base_bars)
        target_idx = 40
        shocked[target_idx] = shocked[target_idx].model_copy(update={"high": 14000.0, "low": 7000.0, "close": 7500.0})

        base_regimes = {r.date: r for r in classify_daily_bars(base_bars)}
        shock_regimes = {r.date: r for r in classify_daily_bars(shocked)}

        day = base_bars[target_idx].date
        # Day `target_idx` must be 100% identical despite the shock occurring ON day `target_idx`.
        self.assertEqual(base_regimes[day], shock_regimes[day])
        self.assertEqual(base_regimes[day].asOfDate, base_bars[target_idx - 1].date)
        # The *next* day (`target_idx + 1`) MUST reflect the shock (higher ATR20).
        next_day = base_bars[target_idx + 1].date
        self.assertGreater(shock_regimes[next_day].atr20Pct, base_regimes[next_day].atr20Pct)

    def test_four_boxes_and_bias_classification(self):
        # 60 steady low-vol uptrend days -> low_vol_trend (bull)
        low_trend_prices = [10000.0 + i * 20.0 for i in range(60)]
        r_lt = classify_daily_bars(make_series(low_trend_prices, spread_pct=0.004))
        self.assertEqual(r_lt[-1].regime, "low_vol_trend")
        self.assertEqual(r_lt[-1].bias, "bull")

        # 35 normal-vol days followed by 25 quiet low-vol alternating chop days -> low_vol_chop
        low_chop_prices = [10000.0 + (120.0 if i % 2 == 0 else -120.0) for i in range(35)] + [
            10000.0 + (15.0 if i % 2 == 0 else -15.0) for i in range(25)
        ]
        r_lc = classify_daily_bars(make_series(low_chop_prices, spread_pct=0.004))
        self.assertEqual(r_lc[-1].regime, "low_vol_chop")

        # 40 calm days followed by 25 high-vol strong selloff days -> high_vol_trend (bear)
        hv_trend_prices = [10000.0] * 40 + [10000.0 - i * 140.0 for i in range(1, 26)]
        hv_trend_bars = make_series(hv_trend_prices, spread_pct=0.005)
        for i in range(40, len(hv_trend_bars)):
            b = hv_trend_bars[i]
            hv_trend_bars[i] = b.model_copy(update={"high": b.high + 120.0, "low": b.low - 120.0})
        r_ht = classify_daily_bars(hv_trend_bars)
        self.assertEqual(r_ht[-1].regime, "high_vol_trend")
        self.assertEqual(r_ht[-1].bias, "bear")

        # 40 calm days followed by 25 high-vol violent alternating chop days -> high_vol_chop
        hv_chop_prices = [10000.0] * 40 + [10000.0 + (260.0 if i % 2 == 0 else -260.0) for i in range(25)]
        r_hc = classify_daily_bars(make_series(hv_chop_prices, spread_pct=0.005))
        self.assertEqual(r_hc[-1].regime, "high_vol_chop")

    def test_quarterly_contract_roll_does_not_spike_volatility(self):
        # Simulate a +400 pt quarterly contango jump on day 30 when rolling NQH4 -> NQM4.
        prices = [10000.0 + (400.0 if i >= 30 else 0.0) for i in range(55)]
        bars = make_series(prices, spread_pct=0.006, symbol_at=lambda i: "NQH4" if i < 30 else "NQM4")
        # Reset roll-day open to the new contract's price (real CME roll behavior).
        bars[30] = bars[30].model_copy(update={"open": 10400.0, "high": 10431.2, "low": 10368.8, "close": 10400.0})
        regimes = classify_daily_bars(bars)
        # After roll, ATR20% should remain ~0.6%, NOT jump to ~4%!
        self.assertLess(max(r.atr20Pct for r in regimes), 1.0)

    def test_match_regimes_never_uses_future_dates_and_diagnostic_context_integrates(self):
        bars = make_series([10000.0 + i * 20.0 for i in range(30)], spread_pct=0.004)
        classified = classify_daily_bars(bars)
        cache = RegimeCache(through=date.fromisoformat(bars[-1].date), sessions=classified)

        # Requesting a date earlier than any classified day returns no match (never looks forward).
        early = match_regimes([bars[0].date], cache)
        self.assertEqual(early, [])

        # Requesting an exact date matches cleanly.
        target = classified[-1].date
        matched = match_regimes([target], cache)
        self.assertEqual(len(matched), 1)
        self.assertEqual(matched[0].regime, "low_vol_trend")

        payload = BacktestCreate(
            strategy=StrategySnapshot(name="Test", version="nq-opening-structure-shift-v1", rules="Test"),
            dataset="local", periodStart=target, periodEnd=target, executionNotes="Test",
            sessions=[BacktestSession(date=target, outcome="traded", reason="Test")],
            trades=[ClosedTrade(sessionDate=target, closedAt=f"{target}T14:45:00Z", netPnlCents=50000,
                                grossPnlCents=52000, symbol="MNQ", reason="Test")],
        )
        _, detail = build_backtest_detail(payload, "run_test", f"{target}T15:00:00Z")
        with TemporaryDirectory() as tmp:
            p = Path(tmp) / "regimes.json"
            p.write_text(cache.model_dump_json())
            with patch("backend.backtest_diagnostics.REGIME_CACHE_PATH", p):
                ctx = diagnostic_context(detail)
                self.assertEqual(ctx.regimeStatus, "ready")
                self.assertEqual(len(ctx.regimes), 1)
                self.assertEqual(ctx.regimes[0].regime, "low_vol_trend")


if __name__ == "__main__":
    unittest.main()
