"""Multi-bot regime-routed portfolio simulator for Primus Bot Desk.

Combines 1..8 saved backtest runs onto one shared capital account with:
  - Per-bot risk weights and optional zero-lookahead prior-day 4-box regime filters
  - Shared daily realized loss limit simulation
  - Diversification benefit (combined max DD vs. sum of standalone DDs)
  - Bot-to-bot daily Pearson correlation matrix
  - Strict In-Sample (<=2022) vs. Out-of-Sample (>=2023) split
  - Combined 4-box Market Regime X-Ray & Yearly breakdown
  - Combined gap-safe session-block Monte Carlo + Recommended Live Kill-Switch DD threshold
"""

import json
import random
from collections import OrderedDict, defaultdict
from datetime import date
from math import sqrt
from statistics import mean, stdev
from threading import Lock
from typing import Literal, Optional

from pydantic import Field

from .backtests import (
    BacktestModel, REGIME_CODES, REGIME_SHORT_LABELS, SMT_ID,
    normalize_allowed_regimes, tick_value_cents_for_multiplier,
)
from .db import DeskStore, DomainError, _decode_run_json
from .market_regime import CACHE_PATH as REGIME_CACHE_PATH, RegimeCode, load_regime_cache, match_regimes
from .portfolio_risk import OpenRiskSummary, recorded_position, replay_positions, session_date


class PortfolioBotInput(BacktestModel):
    runId: str = Field(min_length=1, max_length=120)
    weight: float = Field(default=1.0, gt=0.0, le=5.0)
    allowedRegimes: Optional[list[RegimeCode]] = None
    enabled: bool = True


class PortfolioSimulateRequest(BacktestModel):
    bots: list[PortfolioBotInput] = Field(min_length=1, max_length=8)
    startingBalanceUsd: int = Field(default=50_000, ge=1_000, le=100_000_000)
    dailyLossLimitUsd: Optional[float] = Field(default=None, gt=0.0, le=10_000_000.0)
    maxOpenRiskUsd: Optional[float] = Field(default=None, gt=0.0, le=10_000_000.0)
    dateFrom: Optional[str] = Field(default=None, min_length=10, max_length=10)
    dateTo: Optional[str] = Field(default=None, min_length=10, max_length=10)
    monteCarloTrials: int = Field(default=1000, ge=100, le=1000)
    seed: int = Field(default=42, ge=0, le=2**32 - 1)


class PortfolioSplitMetrics(BacktestModel):
    trades: int
    wins: int
    winRatePct: float
    netPnlCents: int
    profitFactor: Optional[float]
    maxDrawdownCents: int


class PortfolioEquityPoint(BacktestModel):
    date: str
    balanceCents: int
    cumulativePnlCents: int
    dayPnlCents: int
    drawdownCents: int
    tradeCount: int


class PortfolioBotContribution(BacktestModel):
    runId: str
    name: str
    weight: float
    allowedRegimes: Optional[str]
    trades: int
    wins: int
    winRatePct: float
    netPnlCents: int
    grossPnlCents: int
    profitFactor: Optional[float]
    standaloneDrawdownCents: int
    avgTradeCents: float


class PortfolioCorrelationMatrix(BacktestModel):
    runIds: list[str]
    labels: list[str]
    values: list[list[Optional[float]]]
    sampleSessions: list[list[int]]


class PortfolioRegimeRow(BacktestModel):
    code: RegimeCode
    label: str
    trades: int
    wins: int
    winRatePct: float
    netPnlCents: int
    profitFactor: Optional[float]
    maxDrawdownCents: int


class PortfolioYearRow(BacktestModel):
    year: str
    trades: int
    wins: int
    winRatePct: float
    netPnlCents: int
    grossPnlCents: int


class PortfolioMonteCarlo(BacktestModel):
    trials: int
    seed: int
    blockSessions: int
    p05EndingPnlCents: int
    medianEndingPnlCents: int
    p95EndingPnlCents: int
    medianDrawdownCents: int
    p95DrawdownCents: int
    worstDrawdownCents: int
    recommendedKillSwitchCents: int


class PortfolioDayExtreme(BacktestModel):
    date: str
    pnlCents: int
    trades: int


class PortfolioSimulateResponse(BacktestModel):
    startingBalanceUsd: int
    endingBalanceCents: int
    netPnlCents: int
    grossPnlCents: int
    totalFrictionCents: int
    tradeCount: int
    blockedByDailyLimit: int
    wins: int
    losses: int
    winRatePct: float
    profitFactor: Optional[float]
    grossProfitFactor: Optional[float]
    maxDrawdownCents: int
    maxDrawdownPct: float
    sumStandaloneDrawdownCents: int
    drawdownReductionPct: float
    sharpe: Optional[float]
    sortino: Optional[float]
    breakEvenExtraTicks: Optional[float]
    tradesPerMonth: float
    bestDay: Optional[PortfolioDayExtreme]
    worstDay: Optional[PortfolioDayExtreme]
    inSample: PortfolioSplitMetrics
    outOfSample: PortfolioSplitMetrics
    equityCurve: list[PortfolioEquityPoint]
    botContributions: list[PortfolioBotContribution]
    correlationMatrix: PortfolioCorrelationMatrix
    regimes: list[PortfolioRegimeRow]
    yearly: list[PortfolioYearRow]
    monteCarlo: Optional[PortfolioMonteCarlo]
    openRisk: OpenRiskSummary
    commonCoveredSessions: int


def _percentile(sorted_vals: list[int], pct: float) -> int:
    if not sorted_vals:
        return 0
    idx = min(len(sorted_vals) - 1, max(0, int(round((len(sorted_vals) - 1) * pct))))
    return sorted_vals[idx]


def _drawdown(pnls: list[int]) -> int:
    eq = peak = dd = 0
    for v in pnls:
        eq += v
        if eq > peak:
            peak = eq
        if peak - eq > dd:
            dd = peak - eq
    return dd


def _profit_factor(pnls: list[int]) -> Optional[float]:
    win_sum = sum(v for v in pnls if v > 0)
    loss_sum = -sum(v for v in pnls if v < 0)
    if loss_sum > 0:
        return round(win_sum / loss_sum, 3)
    return None if win_sum == 0 else 99.0


def _split_metrics(pnls: list[int]) -> PortfolioSplitMetrics:
    n = len(pnls)
    wins = sum(1 for v in pnls if v > 0)
    return PortfolioSplitMetrics(
        trades=n,
        wins=wins,
        winRatePct=round(100.0 * wins / n, 1) if n else 0.0,
        netPnlCents=sum(pnls),
        profitFactor=_profit_factor(pnls),
        maxDrawdownCents=_drawdown(pnls),
    )


def _pearson(xs: list[float], ys: list[float]) -> Optional[float]:
    n = len(xs)
    if n < 5:
        return None
    mx = sum(xs) / n
    my = sum(ys) / n
    vx = sum((x - mx) ** 2 for x in xs)
    vy = sum((y - my) ** 2 for y in ys)
    if vx <= 0 or vy <= 0:
        return None
    cov = sum((x - mx) * (y - my) for x, y in zip(xs, ys))
    return round(cov / sqrt(vx * vy), 3)


def _session_block_monte_carlo(
    ordered_days: list[tuple[str, Optional[int]]],
    trials: int,
    seed: int,
    block_sessions: int = 3,
) -> Optional[PortfolioMonteCarlo]:
    target_len = sum(pnl is not None for _, pnl in ordered_days)
    if target_len < 5:
        return None
    # Split contiguous blocks at gaps > 5 calendar days so archive gaps never join artificial blocks.
    runs: list[list[int]] = []
    cur: list[int] = []
    prev_d: Optional[date] = None
    for day_str, pnl in ordered_days:
        d = date.fromisoformat(day_str)
        if pnl is None or (prev_d is not None and (d - prev_d).days > 5):
            if cur:
                runs.append(cur)
            cur = []
        if pnl is not None:
            cur.append(pnl)
        prev_d = d
    if cur:
        runs.append(cur)

    blocks: list[list[int]] = []
    for run in runs:
        if len(run) <= block_sessions:
            blocks.append(run)
        else:
            for i in range(len(run) - block_sessions + 1):
                blocks.append(run[i : i + block_sessions])
    if not blocks:
        return None

    rng = random.Random(seed)
    endings: list[int] = []
    drawdowns: list[int] = []
    for _ in range(trials):
        seq: list[int] = []
        while len(seq) < target_len:
            seq.extend(rng.choice(blocks))
        seq = seq[:target_len]
        eq = pk = dd = 0
        for v in seq:
            eq += v
            if eq > pk:
                pk = eq
            if pk - eq > dd:
                dd = pk - eq
        endings.append(eq)
        drawdowns.append(dd)

    endings.sort()
    drawdowns.sort()
    p95_dd = _percentile(drawdowns, 0.95)
    return PortfolioMonteCarlo(
        trials=trials,
        seed=seed,
        blockSessions=block_sessions,
        p05EndingPnlCents=_percentile(endings, 0.05),
        medianEndingPnlCents=_percentile(endings, 0.50),
        p95EndingPnlCents=_percentile(endings, 0.95),
        medianDrawdownCents=_percentile(drawdowns, 0.50),
        p95DrawdownCents=p95_dd,
        worstDrawdownCents=drawdowns[-1],
        recommendedKillSwitchCents=p95_dd,
    )


_LIGHT_CACHE_LOCK = Lock()
_LIGHT_CACHE: OrderedDict[tuple[str, str, int], tuple[str, list[dict], list[str], list[str]]] = OrderedDict()


def load_run_lightweight(store: DeskStore, run_id: str) -> tuple[str, list[dict], list[str], list[str]]:
    """Fast read of strategy name, lightweight trade dicts, and covered session dates."""
    row = store._backtest_row(run_id)
    blob = row["run_json"]
    cache_key = (str(store.db_path), run_id, len(blob))
    with _LIGHT_CACHE_LOCK:
        cached = _LIGHT_CACHE.get(cache_key)
        if cached is not None:
            _LIGHT_CACHE.move_to_end(cache_key)
            return cached
    summary = json.loads(row["summary_json"])
    decoded = _decode_run_json(blob)
    raw = json.loads(decoded)
    if raw.get("forwardPaper"):
        raise DomainError(422, "paper_run_in_portfolio", "Use historical backtests for this portfolio simulation.")
    name = summary.get("strategyName") or (raw.get("strategy") or {}).get("name") or run_id
    covered_dates = [
        s["date"] for s in raw.get("sessions", [])
        if s.get("outcome") != "unavailable" and isinstance(s.get("date"), str)
    ]
    unavailable_dates = [s["date"] for s in raw.get("sessions", []) if s.get("outcome") == "unavailable"]
    intervals = {s.get("date"): s.get("sourceBarSeconds") for s in raw.get("sessions", [])}
    historical = raw.get("historical") or {}
    params = (raw.get("strategy") or {}).get("parameters", {})
    default_resolution = 60 if (historical.get("request") or {}).get("strategy") == SMT_ID else params.get("executionSeconds", 1)
    light_trades: list[dict] = []
    for t in raw.get("trades", []):
        rep = t.get("replay") or {}
        day = (t.get("sessionDate") or (t.get("closedAt") or "")[:10])[:10]
        light_trades.append({
            "day": day,
            "closedAt": t.get("closedAt") or f"{day}T23:59:59Z",
            "netPnlCents": int(t.get("netPnlCents") or 0),
            "grossPnlCents": int(t["grossPnlCents"]) if t.get("grossPnlCents") is not None else int(t.get("netPnlCents") or 0),
            "shares": int(rep["shares"]) if isinstance(rep.get("shares"), int) else 0,
            "pointMultiplier": int(rep["pointMultiplier"]) if isinstance(rep.get("pointMultiplier"), int) else 2,
            "position": recorded_position(rep, t.get("symbol") or historical.get("dataContract") or "",
                                          intervals.get(day) or (60 if default_resolution == 60 else 1)),
        })
    result = (name, light_trades, covered_dates, unavailable_dates)
    with _LIGHT_CACHE_LOCK:
        _LIGHT_CACHE[cache_key] = result
        _LIGHT_CACHE.move_to_end(cache_key)
        while len(_LIGHT_CACHE) > 8:
            _LIGHT_CACHE.popitem(last=False)
    return result


def simulate_portfolio(store: DeskStore, req: PortfolioSimulateRequest) -> PortfolioSimulateResponse:
    active_bots = [b for b in req.bots if b.enabled]
    if not active_bots:
        raise DomainError(422, "empty_portfolio", "Enable at least one bot run to simulate a portfolio.")

    regime_by_date: dict[str, str] = {}
    try:
        cache = load_regime_cache(REGIME_CACHE_PATH)
        regime_by_date = {r.date: r.regime for r in cache.sessions}
    except (FileNotFoundError, OSError):
        regime_by_date = {}

    combined_events: list[dict] = []
    bot_meta: dict[str, tuple[str, float, Optional[str]]] = {}
    bot_daily_pnl: dict[str, dict[str, int]] = {}
    bot_coverage: dict[str, set[str]] = {}
    all_covered_dates: set[str] = set()
    unavailable_dates: set[str] = set()

    for idx, bot in enumerate(active_bots):
        name, trades, covered, unavailable = load_run_lightweight(store, bot.runId)
        bot_key = f"{bot.runId}#{idx}"
        reg_csv = normalize_allowed_regimes(bot.allowedRegimes)
        allowed_set = set(reg_csv.split(",")) if reg_csv else None
        bot_meta[bot_key] = (name, bot.weight, reg_csv)
        bot_daily_pnl[bot_key] = defaultdict(int)
        bot_coverage[bot_key] = set()
        unavailable_dates.update(d for d in unavailable if (not req.dateFrom or d >= req.dateFrom)
                                 and (not req.dateTo or d <= req.dateTo))

        for d in covered:
            if req.dateFrom and d < req.dateFrom:
                continue
            if req.dateTo and d > req.dateTo:
                continue
            all_covered_dates.add(d)
            if allowed_set is None or d in regime_by_date:
                bot_coverage[bot_key].add(d)

        for t in trades:
            day = t["day"]
            if req.dateFrom and day < req.dateFrom:
                continue
            if req.dateTo and day > req.dateTo:
                continue
            position = t.get("position")
            day_regime = regime_by_date.get(session_date(position["entryAt"]) if position else day)
            if allowed_set is not None:
                if day_regime is None or day_regime not in allowed_set:
                    continue
            w = bot.weight
            net = int(round(t["netPnlCents"] * w))
            gross = int(round(t["grossPnlCents"] * w))
            extra_tick_cents = int(round(2 * t["shares"] * tick_value_cents_for_multiplier(t["pointMultiplier"]) * w))
            if position:
                cost = max(0, gross - net)
                position = {**position, "cost": cost, "risk": round(position["initialRisk"] * w) + cost,
                            "marks": [(ts, round(mark * w) - cost) for ts, mark in position["marks"]]}
            bot_coverage[bot_key].add(day)
            all_covered_dates.add(day)
            combined_events.append({
                "botKey": bot_key,
                "runId": bot.runId,
                "day": day,
                "closedAt": t["closedAt"],
                "regime": day_regime,
                "net": net,
                "gross": gross,
                "extraTick": extra_tick_cents,
                "position": position,
                "priority": idx,
            })

    # Simultaneous entries use configured bot order, never the later exit time.
    combined_events.sort(key=lambda e: (e["priority"], *(e["position"] or {}).get("entrySequence", ())))

    daily_limit_cents = int(round(req.dailyLossLimitUsd * 100)) if req.dailyLossLimitUsd is not None else None
    risk_cap = round(req.maxOpenRiskUsd * 100) if req.maxOpenRiskUsd is not None else None
    executed, blocked_by_limit, open_risk = replay_positions(combined_events, daily_limit_cents, risk_cap)

    # Aggregate daily portfolio curve, per-bot stats, regime stats, yearly stats
    day_pnl: dict[str, int] = defaultdict(int)
    day_count: dict[str, int] = defaultdict(int)
    bot_trades: dict[str, list[dict]] = defaultdict(list)
    reg_trades: dict[str, list[int]] = defaultdict(list)
    year_trades: dict[str, list[tuple[int, int]]] = defaultdict(list)

    for ev in executed:
        day_pnl[ev["day"]] += ev["net"]
        bot_daily_pnl[ev["botKey"]][ev["day"]] += ev["net"]
        day_count[ev["day"]] += 1
        bot_trades[ev["botKey"]].append(ev)
        if ev["regime"] in REGIME_CODES:
            reg_trades[ev["regime"]].append(ev["net"])
        year_trades[ev["day"][:4]].append((ev["net"], ev["gross"]))

    ordered_active_days = sorted(day_pnl.keys())
    starting_cents = req.startingBalanceUsd * 100
    equity_curve: list[PortfolioEquityPoint] = []
    cum = peak = max_dd = 0
    for d in ordered_active_days:
        dp = day_pnl[d]
        cum += dp
        if cum > peak:
            peak = cum
        dd = peak - cum
        if dd > max_dd:
            max_dd = dd
        equity_curve.append(PortfolioEquityPoint(
            date=d,
            balanceCents=starting_cents + cum,
            cumulativePnlCents=cum,
            dayPnlCents=dp,
            drawdownCents=dd,
            tradeCount=day_count[d],
        ))

    ordered_covered = sorted(all_covered_dates)
    common_covered = set.intersection(*bot_coverage.values())
    daily_series = [day_pnl.get(d, 0) for d in ordered_covered if d in common_covered]
    sharpe = sortino = None
    if len(daily_series) >= 2:
        avg_d = mean(daily_series)
        sd = stdev(daily_series)
        downside = sqrt(mean(min(0, v) ** 2 for v in daily_series))
        if sd > 0:
            sharpe = round(sqrt(252) * avg_d / sd, 2)
        if downside > 0:
            sortino = round(sqrt(252) * avg_d / downside, 2)

    all_nets = [e["net"] for e in executed]
    all_gross = [e["gross"] for e in executed]
    tc = len(executed)
    wins = sum(1 for v in all_nets if v > 0)
    losses = sum(1 for v in all_nets if v < 0)
    win_sum = sum(v for v in all_nets if v > 0)
    loss_sum = -sum(v for v in all_nets if v < 0)
    g_win = sum(v for v in all_gross if v > 0)
    g_loss = -sum(v for v in all_gross if v < 0)
    net_total = sum(all_nets)
    gross_total = sum(all_gross)
    total_extra_tick = sum(e["extraTick"] for e in executed)
    be_ticks = round(net_total / total_extra_tick, 2) if total_extra_tick > 0 and net_total >= 0 else None

    distinct_months = len({d[:7] for d in ordered_covered}) or 1
    trades_per_month = round(tc / distinct_months, 1)

    best_day = worst_day = None
    if ordered_active_days:
        bd = max(ordered_active_days, key=lambda d: day_pnl[d])
        wd = min(ordered_active_days, key=lambda d: day_pnl[d])
        best_day = PortfolioDayExtreme(date=bd, pnlCents=day_pnl[bd], trades=day_count[bd])
        worst_day = PortfolioDayExtreme(date=wd, pnlCents=day_pnl[wd], trades=day_count[wd])

    # Per-bot contributions & diversification benefit
    bot_keys = list(bot_meta.keys())
    contributions: list[PortfolioBotContribution] = []
    sum_standalone_dd = 0
    for bk in bot_keys:
        name, weight, reg_csv = bot_meta[bk]
        btr = bot_trades.get(bk, [])
        bnets = [e["net"] for e in btr]
        bgross = sum(e["gross"] for e in btr)
        bw = sum(1 for v in bnets if v > 0)
        bws = sum(v for v in bnets if v > 0)
        bls = -sum(v for v in bnets if v < 0)
        s_dd = _drawdown(bnets)
        sum_standalone_dd += s_dd
        contributions.append(PortfolioBotContribution(
            runId=bk.split("#")[0],
            name=name,
            weight=weight,
            allowedRegimes=reg_csv,
            trades=len(btr),
            wins=bw,
            winRatePct=round(100.0 * bw / len(btr), 1) if btr else 0.0,
            netPnlCents=sum(bnets),
            grossPnlCents=bgross,
            profitFactor=round(bws / bls, 2) if bls > 0 else (None if bws == 0 else 99.0),
            standaloneDrawdownCents=s_dd,
            avgTradeCents=round(sum(bnets) / len(btr), 1) if btr else 0.0,
        ))

    dd_reduction = (
        round(100.0 * (sum_standalone_dd - max_dd) / sum_standalone_dd, 1)
        if sum_standalone_dd > 0
        else 0.0
    )

    # Compare only when both runs have coverage. A known no-trade day has zero P&L.
    corr_labels = [bot_meta[bk][0][:34] for bk in bot_keys]
    corr_run_ids = [bk.split("#")[0] for bk in bot_keys]
    corr_vals: list[list[Optional[float]]] = []
    corr_sessions: list[list[int]] = []
    for i, bki in enumerate(bot_keys):
        row_vals: list[Optional[float]] = []
        counts: list[int] = []
        for j, bkj in enumerate(bot_keys):
            common_days = sorted(bot_coverage[bki] & bot_coverage[bkj])
            counts.append(len(common_days))
            if i == j:
                row_vals.append(1.0 if common_days else None)
            else:
                xs = [float(bot_daily_pnl[bki].get(d, 0)) for d in common_days]
                ys = [float(bot_daily_pnl[bkj].get(d, 0)) for d in common_days]
                row_vals.append(_pearson(xs, ys))
        corr_vals.append(row_vals)
        corr_sessions.append(counts)

    # 4-box Regime X-Ray
    regime_rows: list[PortfolioRegimeRow] = []
    for code in REGIME_CODES:
        rnets = reg_trades.get(code, [])
        rw = sum(1 for v in rnets if v > 0)
        rws = sum(v for v in rnets if v > 0)
        rls = -sum(v for v in rnets if v < 0)
        regime_rows.append(PortfolioRegimeRow(
            code=code,  # type: ignore[arg-type]
            label=REGIME_SHORT_LABELS[code],
            trades=len(rnets),
            wins=rw,
            winRatePct=round(100.0 * rw / len(rnets), 1) if rnets else 0.0,
            netPnlCents=sum(rnets),
            profitFactor=round(rws / rls, 2) if rls > 0 else (None if rws == 0 else 99.0),
            maxDrawdownCents=_drawdown(rnets),
        ))

    # Yearly breakdown
    yearly_rows: list[PortfolioYearRow] = []
    for yr in sorted(year_trades.keys()):
        pairs = year_trades[yr]
        yn = len(pairs)
        yw = sum(1 for n, _ in pairs if n > 0)
        yearly_rows.append(PortfolioYearRow(
            year=yr,
            trades=yn,
            wins=yw,
            winRatePct=round(100.0 * yw / yn, 1) if yn else 0.0,
            netPnlCents=sum(n for n, _ in pairs),
            grossPnlCents=sum(g for _, g in pairs),
        ))

    is_pnls = [e["net"] for e in executed if e["day"] < "2023-01-01"]
    oos_pnls = [e["net"] for e in executed if e["day"] >= "2023-01-01"]

    mc = _session_block_monte_carlo(
        [(d, day_pnl.get(d, 0) if d in common_covered else None) for d in sorted(all_covered_dates | unavailable_dates)],
        trials=req.monteCarloTrials,
        seed=req.seed,
    )

    return PortfolioSimulateResponse(
        startingBalanceUsd=req.startingBalanceUsd,
        endingBalanceCents=starting_cents + net_total,
        netPnlCents=net_total,
        grossPnlCents=gross_total,
        totalFrictionCents=gross_total - net_total,
        tradeCount=tc,
        blockedByDailyLimit=blocked_by_limit,
        wins=wins,
        losses=losses,
        winRatePct=round(100.0 * wins / tc, 1) if tc else 0.0,
        profitFactor=round(win_sum / loss_sum, 2) if loss_sum > 0 else (None if win_sum == 0 else 99.0),
        grossProfitFactor=round(g_win / g_loss, 2) if g_loss > 0 else (None if g_win == 0 else 99.0),
        maxDrawdownCents=max_dd,
        maxDrawdownPct=round(100.0 * max_dd / starting_cents, 2) if starting_cents else 0.0,
        sumStandaloneDrawdownCents=sum_standalone_dd,
        drawdownReductionPct=dd_reduction,
        sharpe=sharpe,
        sortino=sortino,
        breakEvenExtraTicks=be_ticks,
        tradesPerMonth=trades_per_month,
        bestDay=best_day,
        worstDay=worst_day,
        inSample=_split_metrics(is_pnls),
        outOfSample=_split_metrics(oos_pnls),
        equityCurve=equity_curve,
        botContributions=contributions,
        correlationMatrix=PortfolioCorrelationMatrix(runIds=corr_run_ids, labels=corr_labels, values=corr_vals, sampleSessions=corr_sessions),
        regimes=regime_rows,
        yearly=yearly_rows,
        monteCarlo=mc,
        openRisk=open_risk,
        commonCoveredSessions=len(common_covered),
    )
