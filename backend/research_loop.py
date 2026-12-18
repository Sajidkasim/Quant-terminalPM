"""Guardrailed AI research loop and persistent hypothesis audit log for Primus Bot Desk.

Enforces an institutional 5-gate firewall before any strategy or regime-specialist slice
can be promoted to the live portfolio desk:
  1. Simplicity: compact rule set (avoids multi-layer 20+ knob overfit machines)
  2. In-Sample Edge (<=2022): >= 30 trades, net > $0, PF >= 1.10
  3. Execution Cushion: survives >= +1.0 extra tick/side of slippage above modeled costs
  4. Sealed Out-of-Sample (>=2023): >= 15 trades, net > $0, PF >= 1.10
  5. Drawdown Bound: max closed-trade drawdown <= 30% of starting capital

Also persists every evaluated experiment in data/macro/research-log.json and generates
non-repeating, regime-coverage-driven next experiment proposals.
"""

import json
import uuid
from collections import defaultdict
from datetime import datetime, timezone
from pathlib import Path
from typing import Literal, Optional

from pydantic import Field

from .backtests import (
    ASIA_LONDON_ID,
    BacktestModel,
    CONTRACT_TICK_VALUES_CENTS,
    HTF_ID,
    HTF_PIVOT_ID,
    MACRO_ID,
    QUADRANT_ID,
    REGIME_CODES,
    REGIME_SHORT_LABELS,
    SMT_ID,
    normalize_allowed_regimes,
    tick_value_cents_for_multiplier,
)
from .db import DeskStore, DomainError, _decode_run_json
from .market_regime import ALL_REGIMES, CACHE_PATH as REGIME_CACHE_PATH, REGIME_LABELS, RegimeCode, load_regime_cache
from .portfolio import _drawdown, _profit_factor


DEFAULT_LOG_PATH = Path(__file__).resolve().parents[1] / "data" / "macro" / "research-log.json"

GATE_RULES = [
    "Gate 1 · Simplicity: compact rule budget (<= 14 active strategy knobs, no over-parameterized HTF stack)",
    "Gate 2 · In-Sample (<=2022): at least 30 trades, net P&L > $0, and Profit Factor >= 1.10",
    "Gate 3 · Execution Cushion: break-even extra slippage >= +1.00 tick/side above modeled costs",
    "Gate 4 · Sealed Out-of-Sample (>=2023): at least 15 trades, net P&L > $0, and Profit Factor >= 1.10",
    "Gate 5 · Drawdown Control: max closed-trade drawdown <= 30% of starting capital ($15,000 on $50k)",
]

# Metadata keys that describe account/cost/contract plumbing rather than strategy degrees of freedom
_PLUMBING_KEYS = {
    "timezone", "contextSeconds", "executionSeconds", "tickSize", "pointMultiplier",
    "rollRule", "maxTradesPerDay", "entryLookaheadChecks", "contract", "allowProxy",
    "postExitMinutes", "sizingMode", "accountSizeUsd", "maxContracts", "riskPercent",
    "contracts", "feeCentsPerContractPerSide", "slippageTicksPerSide", "allowedRegimes",
    "londonTimezone", "showSessionVwap", "showPriorPivots",
}


class ResearchGateCheck(BacktestModel):
    id: Literal["simplicity", "in_sample", "slippage", "out_of_sample", "drawdown"]
    label: str
    passed: bool
    measured: str
    threshold: str
    detail: str


class ResearchExperiment(BacktestModel):
    id: str
    createdAt: str
    runId: str
    runName: str
    strategyVersion: str
    hypothesis: str
    changedVariable: str
    allowedRegimes: Optional[str] = None
    verdict: Literal["promoted", "rejected"]
    passedGates: int
    totalGates: int = 5
    summary: str
    trades: int
    netPnlCents: int
    profitFactor: Optional[float] = None
    maxDrawdownCents: int
    isTrades: int
    isNetPnlCents: int
    isProfitFactor: Optional[float] = None
    oosTrades: int
    oosNetPnlCents: int
    oosProfitFactor: Optional[float] = None
    breakEvenExtraTicks: Optional[float] = None
    regimePnlCents: dict[str, int] = Field(default_factory=dict)
    gates: list[ResearchGateCheck]
    notes: Optional[str] = None


class ResearchProposal(BacktestModel):
    id: str
    priority: Literal["high", "medium", "low"]
    targetRegime: Optional[str] = None
    title: str
    hypothesis: str
    changedVariable: str
    rationale: str
    basedOnRunId: Optional[str] = None


class RegimeCoverageSlot(BacktestModel):
    code: RegimeCode
    label: str
    status: Literal["covered", "candidate", "uncovered", "cash"]
    promotedCount: int
    bestBotName: Optional[str] = None
    bestRunId: Optional[str] = None
    bestPf: Optional[float] = None
    bestNetPnlCents: Optional[int] = None


class ResearchEvaluateRequest(BacktestModel):
    runId: str = Field(min_length=1, max_length=120)
    hypothesis: str = Field(min_length=3, max_length=400)
    changedVariable: str = Field(min_length=1, max_length=160)
    allowedRegimes: Optional[list[RegimeCode]] = None
    notes: Optional[str] = Field(default=None, max_length=500)


class ResearchLogResponse(BacktestModel):
    experiments: list[ResearchExperiment]
    promotedCount: int
    rejectedCount: int
    coverage: list[RegimeCoverageSlot]
    proposals: list[ResearchProposal]
    gateRules: list[str]


def _utc_now() -> str:
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")


def _fmt_usd(cents: int) -> str:
    sign = "-" if cents < 0 else ""
    return f"{sign}${abs(cents) / 100:,.0f}"


def _fmt_pf(pf: Optional[float]) -> str:
    return "n/a" if pf is None else f"{pf:.2f}"


def _read_experiments(log_path: Optional[Path] = None) -> list[ResearchExperiment]:
    target = log_path or DEFAULT_LOG_PATH
    if not target.is_file():
        return []
    try:
        raw = json.loads(target.read_text(encoding="utf-8"))
        items = raw.get("experiments", []) if isinstance(raw, dict) else []
        out: list[ResearchExperiment] = []
        for item in items:
            try:
                out.append(ResearchExperiment.model_validate(item))
            except Exception:
                continue
        return out
    except Exception:
        return []


def _write_experiments(experiments: list[ResearchExperiment], log_path: Optional[Path] = None) -> None:
    target = log_path or DEFAULT_LOG_PATH
    target.parent.mkdir(parents=True, exist_ok=True)
    payload = {
        "schemaVersion": 1,
        "updatedAt": _utc_now(),
        "experiments": [exp.model_dump(mode="json") for exp in experiments],
    }
    tmp = target.with_suffix(".json.tmp")
    tmp.write_text(json.dumps(payload, indent=2), encoding="utf-8")
    tmp.replace(target)


_QUADRANT_OWN_KEYS = {
    "keyMinutes", "entryMinutes", "minWickPct", "minWickPoints", "quadrantTarget",
    "direction", "stopMode", "stopBufferTicks", "excludeOpenMinutes", "excludeCloseMinutes",
    "maxSessions", "weekendMode",
}

_OPENING_DEFAULT_INACTIVE = {
    "pivotLevel", "vwapMaxDistancePoints", "pivotMaxDistancePoints", "stopBufferTicks",
    "breakevenAtR", "minTargetPoints", "maxStopPoints", "maxStopRangeMultiple",
}


def _count_rule_knobs(run_data: dict) -> tuple[int, str]:
    """Count active strategy rule degrees of freedom from the saved snapshot."""
    version = str(run_data.get("strategyVersion") or "")
    hist = run_data.get("historical") or {}
    req = hist.get("request") if isinstance(hist, dict) else None
    settings = req.get("settings") if isinstance(req, dict) else None

    if version == HTF_ID:
        if isinstance(settings, dict):
            knobs = sum(1 for k, v in settings.items() if k not in _PLUMBING_KEYS and v is not None)
        else:
            knobs = 24
        return knobs, f"{knobs} active HTF/structure/confirmation knobs"

    if version == ASIA_LONDON_ID:
        # Compact 1m ICT Asia Sweep -> London Killzone rules (session windows, confirmation, TP mode, buffer, 1-trade toggle)
        return 8, "8 active Asia-London Killzone rule knobs"

    if version == HTF_PIVOT_ID:
        # Compact HTF structure -> Weekly Pivots -> Fib 62-79% -> M15 MSS -> Swing/Pivot SL -> Liquidity TP
        return 10, "10 active HTF Weekly Pivot · M15 MSS rule knobs"

    if version == QUADRANT_ID:
        if isinstance(settings, dict):
            knobs = sum(
                1 for k in _QUADRANT_OWN_KEYS
                if settings.get(k) not in (None, False, 0)
            )
        else:
            knobs = 8
        return knobs, f"{knobs} active Quadrant rule knobs"

    if isinstance(settings, dict):
        knobs = 0
        for k, v in settings.items():
            if k in _PLUMBING_KEYS or v in (None, False):
                continue
            if k in _OPENING_DEFAULT_INACTIVE and v in (0, 0.0, "pivot"):
                continue
            if k == "targetRangePercent" and settings.get("targetMode") == "fixed_rr":
                continue
            knobs += 1
        return knobs, f"{knobs} active rule knobs"

    strat = run_data.get("strategy") or {}
    params = strat.get("parameters") if isinstance(strat, dict) else None
    if isinstance(params, dict):
        knobs = sum(
            1 for k, v in params.items()
            if k not in _PLUMBING_KEYS and v not in (None, False, 0, "pivot")
        )
        return knobs, f"{knobs} active parameters"
    return 6, "6 estimated parameters"


def _effective_allowed_regimes(
    run_data: dict,
    override_regimes: Optional[list[RegimeCode]],
) -> Optional[str]:
    if override_regimes is not None:
        return normalize_allowed_regimes(override_regimes)
    hist = run_data.get("historical") or {}
    req = hist.get("request") if isinstance(hist, dict) else None
    settings = req.get("settings") if isinstance(req, dict) else None
    if isinstance(settings, dict) and settings.get("allowedRegimes"):
        return normalize_allowed_regimes(settings.get("allowedRegimes"))
    return None


def _run_starting_balance_cents(run_data: dict) -> int:
    hist = run_data.get("historical") or {}
    req = hist.get("request") if isinstance(hist, dict) else None
    settings = req.get("settings") if isinstance(req, dict) else None
    if isinstance(settings, dict) and settings.get("accountSizeUsd"):
        try:
            return max(100_000, int(settings["accountSizeUsd"]) * 100)
        except Exception:
            pass
    return 50_000 * 100


def _compute_tick_value_cents(run_data: dict) -> int:
    contract = str(run_data.get("contract") or "MNQ").upper()
    if contract in CONTRACT_TICK_VALUES_CENTS:
        return CONTRACT_TICK_VALUES_CENTS[contract]
    if contract == "MES":
        return 125
    return 50  # MNQ default: $0.50/tick


def _load_regime_map() -> dict[str, str]:
    try:
        cache = load_regime_cache(REGIME_CACHE_PATH)
        return {r.date: r.regime for r in cache.sessions}
    except (FileNotFoundError, OSError):
        return {}


def _load_run_for_audit(store: DeskStore, run_id: str) -> dict:
    """Fast compact loader for 5-gate evaluation without deserializing ReplayBar arrays."""
    row = store._backtest_row(run_id)
    summary = json.loads(row["summary_json"])
    raw = json.loads(_decode_run_json(row["run_json"]))
    if raw.get("forwardPaper"):
        raise DomainError(422, "paper_run_in_historical_audit", "Historical checks use backtests. Review paper results separately.")
    name = summary.get("strategyName") or (raw.get("strategy") or {}).get("name") or run_id
    version = summary.get("strategyVersion") or (raw.get("strategy") or {}).get("version") or "unknown"
    trades: list[dict] = []
    for t in raw.get("trades", []):
        rep = t.get("replay") or {}
        day = (t.get("sessionDate") or (t.get("closedAt") or "")[:10])[:10]
        trades.append({
            "sessionDate": day,
            "exitTime": t.get("closedAt") or f"{day}T23:59:59Z",
            "netPnlCents": int(t.get("netPnlCents") or 0),
            "quantity": int(rep["shares"]) if isinstance(rep.get("shares"), int) and rep["shares"] > 0 else 1,
            "pointMultiplier": int(rep["pointMultiplier"]) if isinstance(rep.get("pointMultiplier"), int) and rep["pointMultiplier"] > 0 else 2,
        })
    return {
        "id": run_id,
        "name": name,
        "strategyVersion": version,
        "strategy": raw.get("strategy") or {},
        "historical": raw.get("historical"),
        "trades": trades,
    }


def evaluate_run_against_gates(
    store: DeskStore,
    run_id: str,
    hypothesis: str,
    changed_variable: str,
    allowed_regimes: Optional[list[RegimeCode]] = None,
    notes: Optional[str] = None,
    regime_by_date: Optional[dict[str, str]] = None,
) -> ResearchExperiment:
    """Evaluate a saved backtest run (optionally regime-gated) against the 5 strict gates."""
    run = _load_run_for_audit(store, run_id)
    regime_map = regime_by_date if regime_by_date is not None else _load_regime_map()

    eff_allowed = _effective_allowed_regimes(run, allowed_regimes)
    allowed_set = set(eff_allowed.split(",")) if eff_allowed else None

    trades = run.get("trades", [])
    filtered: list[dict] = []
    for t in trades:
        day_iso = t["sessionDate"]
        if allowed_set is not None:
            code = regime_map.get(day_iso)
            if code not in allowed_set:
                continue
        filtered.append(t)

    filtered.sort(key=lambda x: (x["exitTime"], x["sessionDate"]))

    # Split strictly into In-Sample (<=2022) and Sealed Out-of-Sample (>=2023)
    is_pnls: list[int] = []
    oos_pnls: list[int] = []
    all_pnls: list[int] = []
    regime_pnl_cents: dict[str, int] = defaultdict(int)
    extra_cost_per_tick = 0

    for t in filtered:
        pnl = int(t["netPnlCents"])
        all_pnls.append(pnl)
        code = regime_map.get(t["sessionDate"])
        if code in REGIME_CODES:
            regime_pnl_cents[code] += pnl
        qty = max(1, int(t["quantity"]))
        mult = max(1, int(t["pointMultiplier"]))
        # 1 tick per contract/unit per side = 2 sides * tick_value_cents
        extra_cost_per_tick += int(round(qty * 2 * tick_value_cents_for_multiplier(mult)))
        if t["sessionDate"] <= "2022-12-31":
            is_pnls.append(pnl)
        else:
            oos_pnls.append(pnl)

    total_trades = len(all_pnls)
    net_pnl = sum(all_pnls)
    pf = _profit_factor(all_pnls)
    max_dd = _drawdown(all_pnls)
    start_bal = _run_starting_balance_cents(run)
    max_dd_pct = round((max_dd / start_bal) * 100.0, 2) if start_bal > 0 else 0.0

    is_trades = len(is_pnls)
    is_net = sum(is_pnls)
    is_pf = _profit_factor(is_pnls)

    oos_trades = len(oos_pnls)
    oos_net = sum(oos_pnls)
    oos_pf = _profit_factor(oos_pnls)

    be_ticks: Optional[float] = None
    if extra_cost_per_tick > 0 and net_pnl > 0:
        be_ticks = round(net_pnl / extra_cost_per_tick, 3)
    elif extra_cost_per_tick > 0:
        be_ticks = 0.0

    # --- Gate 1: Simplicity ---
    knobs, knob_detail = _count_rule_knobs(run)
    g1_pass = knobs <= 14 and run.get("strategyVersion") != HTF_ID
    g1 = ResearchGateCheck(
        id="simplicity",
        label="Simplicity",
        passed=g1_pass,
        measured=f"{knobs} knobs",
        threshold="<= 14 knobs",
        detail=(
            f"{knob_detail} — compact rule set suitable for live execution."
            if g1_pass
            else f"{knob_detail} — exceeds simplicity ceiling; high overfitting risk."
        ),
    )

    # --- Gate 2: In-Sample (<=2022) ---
    g2_pass = is_trades >= 30 and is_net > 0 and (is_pf is not None and is_pf >= 1.10)
    g2 = ResearchGateCheck(
        id="in_sample",
        label="In-Sample (<=2022)",
        passed=g2_pass,
        measured=f"{is_trades}t · {_fmt_usd(is_net)} · PF {_fmt_pf(is_pf)}",
        threshold=">=30t, net>$0, PF>=1.10",
        detail=(
            f"Positive In-Sample edge across {is_trades} trades ({_fmt_usd(is_net)}, PF {_fmt_pf(is_pf)})."
            if g2_pass
            else (
                "No In-Sample (<=2022) history — run 2010-2022 before promoting."
                if is_trades == 0
                else f"In-Sample failed ({is_trades}t, {_fmt_usd(is_net)}, PF {_fmt_pf(is_pf)})."
            )
        ),
    )

    # --- Gate 3: Execution Cushion (Slippage) ---
    g3_pass = be_ticks is not None and be_ticks >= 1.0
    g3 = ResearchGateCheck(
        id="slippage",
        label="Slippage Cushion",
        passed=g3_pass,
        measured="n/a" if be_ticks is None else f"+{be_ticks:.2f} ticks/side",
        threshold=">= +1.00 tick/side",
        detail=(
            f"Survives +{be_ticks:.2f} extra ticks/side beyond modeled slippage & fees."
            if g3_pass and be_ticks is not None
            else (
                "Not profitable at baseline costs (0.00 extra ticks cushion)."
                if be_ticks is None or be_ticks <= 0
                else f"Thin edge: wiped out at +{be_ticks:.2f} extra ticks/side (< +1.00 required)."
            )
        ),
    )

    # --- Gate 4: Sealed Out-of-Sample (>=2023) ---
    g4_pass = oos_trades >= 15 and oos_net > 0 and (oos_pf is not None and oos_pf >= 1.10)
    g4 = ResearchGateCheck(
        id="out_of_sample",
        label="Out-of-Sample (>=2023)",
        passed=g4_pass,
        measured=f"{oos_trades}t · {_fmt_usd(oos_net)} · PF {_fmt_pf(oos_pf)}",
        threshold=">=15t, net>$0, PF>=1.10",
        detail=(
            f"Confirmed on sealed >=2023 data ({oos_trades}t, {_fmt_usd(oos_net)}, PF {_fmt_pf(oos_pf)})."
            if g4_pass
            else (
                "No Out-of-Sample (>=2023) trades in this run."
                if oos_trades == 0
                else f"Sealed OOS failed ({oos_trades}t, {_fmt_usd(oos_net)}, PF {_fmt_pf(oos_pf)})."
            )
        ),
    )

    # --- Gate 5: Drawdown Control ---
    dd_limit_cents = int(round(start_bal * 0.30))
    g5_pass = total_trades > 0 and max_dd <= dd_limit_cents
    g5 = ResearchGateCheck(
        id="drawdown",
        label="Drawdown Control",
        passed=g5_pass,
        measured=f"{_fmt_usd(max_dd)} ({max_dd_pct:.1f}%)",
        threshold=f"<= {_fmt_usd(dd_limit_cents)} (30%)",
        detail=(
            f"Max drawdown {_fmt_usd(max_dd)} ({max_dd_pct:.1f}% of capital) stays within 30% limit."
            if g5_pass
            else (
                "No trades survived filter."
                if total_trades == 0
                else f"Drawdown {_fmt_usd(max_dd)} ({max_dd_pct:.1f}%) exceeds 30% ceiling."
            )
        ),
    )

    gates = [g1, g2, g3, g4, g5]
    passed_count = sum(1 for g in gates if g.passed)
    verdict: Literal["promoted", "rejected"] = "promoted" if passed_count == 5 else "rejected"

    failed_labels = [g.label for g in gates if not g.passed]
    regime_tag = (
        f" [{', '.join(REGIME_SHORT_LABELS[c] for c in eff_allowed.split(',') if c in REGIME_SHORT_LABELS)}]"
        if eff_allowed
        else " [All 4 regimes]"
    )
    if verdict == "promoted":
        summary = (
            f"PROMOTED{regime_tag} · {total_trades}t, {_fmt_usd(net_pnl)} net, PF {_fmt_pf(pf)}, "
            f"IS PF {_fmt_pf(is_pf)} -> OOS PF {_fmt_pf(oos_pf)}, DD {_fmt_usd(max_dd)}."
        )
    else:
        summary = (
            f"REJECTED ({passed_count}/5){regime_tag} · failed: {', '.join(failed_labels)}."
        )

    return ResearchExperiment(
        id=f"exp_{uuid.uuid4().hex[:8]}",
        createdAt=_utc_now(),
        runId=run_id,
        runName=run["name"],
        strategyVersion=str(run.get("strategyVersion") or "unknown"),
        hypothesis=hypothesis.strip(),
        changedVariable=changed_variable.strip(),
        allowedRegimes=eff_allowed,
        verdict=verdict,
        passedGates=passed_count,
        totalGates=5,
        summary=summary,
        trades=total_trades,
        netPnlCents=net_pnl,
        profitFactor=pf,
        maxDrawdownCents=max_dd,
        isTrades=is_trades,
        isNetPnlCents=is_net,
        isProfitFactor=is_pf,
        oosTrades=oos_trades,
        oosNetPnlCents=oos_net,
        oosProfitFactor=oos_pf,
        breakEvenExtraTicks=be_ticks,
        regimePnlCents=dict(regime_pnl_cents),
        gates=gates,
        notes=notes.strip() if notes else None,
    )


def _discover_is_specialist_regimes(
    run: dict,
    regime_map: dict[str, str],
) -> Optional[list[RegimeCode]]:
    """Select candidate regime boxes strictly from IN-SAMPLE (<=2022) data — zero OOS peeking."""
    by_box: dict[str, list[int]] = defaultdict(list)
    for t in run.get("trades", []):
        if t["sessionDate"] > "2022-12-31":
            continue
        code = regime_map.get(t["sessionDate"])
        if code in REGIME_CODES:
            by_box[code].append(int(t["netPnlCents"]))

    winners: list[RegimeCode] = []
    for code in ALL_REGIMES:
        pnls = by_box.get(code, [])
        if len(pnls) >= 15:
            pf = _profit_factor(pnls)
            if sum(pnls) > 0 and pf is not None and pf >= 1.12:
                winners.append(code)
    # Only return a specialist subset if it genuinely narrows the 4 boxes (1..3 boxes)
    if 1 <= len(winners) <= 3:
        return winners
    return None


def _build_regime_coverage(experiments: list[ResearchExperiment]) -> list[RegimeCoverageSlot]:
    slots: list[RegimeCoverageSlot] = []
    for code in ALL_REGIMES:
        promoted_covering: list[ResearchExperiment] = []
        candidate_covering: list[ResearchExperiment] = []
        for exp in experiments:
            boxes = set(exp.allowedRegimes.split(",")) if exp.allowedRegimes else set(ALL_REGIMES)
            if code not in boxes:
                continue
            # Only claim coverage of a regime box if the bot actually made > $0 in that box
            box_pnl = exp.regimePnlCents.get(code)
            if box_pnl is not None and box_pnl <= 0:
                continue
            if exp.verdict == "promoted":
                promoted_covering.append(exp)
            elif exp.passedGates >= 3 and exp.netPnlCents > 0:
                candidate_covering.append(exp)

        if promoted_covering:
            best = max(promoted_covering, key=lambda e: (e.oosProfitFactor or 0.0, e.netPnlCents))
            slots.append(RegimeCoverageSlot(
                code=code,
                label=REGIME_LABELS[code],
                status="covered",
                promotedCount=len(promoted_covering),
                bestBotName=best.runName,
                bestRunId=best.runId,
                bestPf=best.profitFactor,
                bestNetPnlCents=best.netPnlCents,
            ))
        elif code == "low_vol_chop":
            slots.append(RegimeCoverageSlot(
                code=code,
                label=REGIME_LABELS[code],
                status="cash",
                promotedCount=0,
                bestBotName="Stand aside (Cash)",
                bestRunId=None,
                bestPf=None,
                bestNetPnlCents=None,
            ))
        elif candidate_covering:
            best = max(candidate_covering, key=lambda e: (e.profitFactor or 0.0, e.netPnlCents))
            slots.append(RegimeCoverageSlot(
                code=code,
                label=REGIME_LABELS[code],
                status="candidate",
                promotedCount=0,
                bestBotName=best.runName,
                bestRunId=best.runId,
                bestPf=best.profitFactor,
                bestNetPnlCents=best.netPnlCents,
            ))
        else:
            slots.append(RegimeCoverageSlot(
                code=code,
                label=REGIME_LABELS[code],
                status="uncovered",
                promotedCount=0,
            ))
    return slots


def propose_next_experiments(
    store: DeskStore,
    experiments: list[ResearchExperiment],
) -> list[ResearchProposal]:
    """Generate prioritized, non-repeating single-variable experiments based on regime gaps & failed gates."""
    proposals: list[ResearchProposal] = []
    coverage = _build_regime_coverage(experiments)
    rejected_keys = {
        (e.runId, e.allowedRegimes or "all", e.changedVariable.lower())
        for e in experiments
        if e.verdict == "rejected"
    }

    # 1. Check for promising OOS-only runs that lack In-Sample (<=2022) history
    for exp in experiments:
        if exp.verdict == "rejected" and exp.isTrades == 0 and exp.oosTrades >= 20 and exp.oosNetPnlCents > 0:
            key = (exp.runId, "expand_history", "date range: add 2010-2022")
            if key not in rejected_keys:
                proposals.append(ResearchProposal(
                    id=f"prop_hist_{exp.runId}",
                    priority="high",
                    targetRegime="high_vol_chop",
                    title=f"Backfill 2010–2022 on {exp.runName}",
                    hypothesis=(
                        f"{exp.runName} showed positive OOS results ({_fmt_usd(exp.oosNetPnlCents)}, "
                        f"PF {_fmt_pf(exp.oosProfitFactor)}), but has zero <=2022 In-Sample trades. "
                        f"Verify durability across 2010–2024 with a High-Vol Chop regime gate."
                    ),
                    changedVariable="Date span: 2010–2024 (+ High-Vol Chop gate)",
                    rationale="Cannot promote an OOS-only run without In-Sample verification across earlier market cycles.",
                    basedOnRunId=exp.runId,
                ))

    # 2. Check for High-Vol Chop or Trending boxes without a promoted specialist yet
    for slot in coverage:
        if slot.status in ("uncovered", "candidate"):
            if slot.code in ("low_vol_trend", "high_vol_trend"):
                proposals.append(ResearchProposal(
                    id=f"prop_cov_{slot.code}",
                    priority="high",
                    targetRegime=slot.code,
                    title=f"Fill {slot.label} specialist slot",
                    hypothesis=(
                        f"Run NQ/ES SMT Macro (3R, SMT required) with Market Regime Gate locked to {slot.label} "
                        f"to test clean trend-continuation edge without chop drag."
                    ),
                    changedVariable=f"allowedRegimes = {slot.code}",
                    rationale=f"No promoted bot currently covers {slot.label} sessions.",
                    basedOnRunId=slot.bestRunId,
                ))
            elif slot.code == "high_vol_chop":
                proposals.append(ResearchProposal(
                    id=f"prop_cov_{slot.code}",
                    priority="high",
                    targetRegime=slot.code,
                    title="Test Quadrant Daily (opposite) or 11:20 Reversal in High-Vol Chop",
                    hypothesis=(
                        "Gate mean-reversion fade strategies strictly to High-Vol Chop (prior-day ATR >= median, "
                        "ADX < 25) to strip out trending-day stop-outs."
                    ),
                    changedVariable="allowedRegimes = high_vol_chop",
                    rationale="High-Vol Chop represents 37.2% of all NQ sessions and is the primary mean-reversion arena.",
                    basedOnRunId=slot.bestRunId,
                ))

    # 3. Check for promoted bots that could benefit from a single-variable risk/execution check
    promoted = [e for e in experiments if e.verdict == "promoted"]
    if promoted:
        best_p = max(promoted, key=lambda e: e.netPnlCents)
        proposals.append(ResearchProposal(
            id=f"prop_lean_{best_p.runId}",
            priority="medium",
            targetRegime=best_p.allowedRegimes or "all",
            title=f"Cross-verify {best_p.runName} on LEAN or native regime-gated run",
            hypothesis=(
                f"Re-run {best_p.runName} with its Market Regime Gate enabled natively inside Backtests "
                f"so the saved run itself carries the regime rule and verified daily replay report."
            ),
            changedVariable=f"Native allowedRegimes = {best_p.allowedRegimes or 'all'}",
            rationale="Turns a post-hoc regime slice into a native, reproducible strategy snapshot ready for paper trading.",
            basedOnRunId=best_p.runId,
        ))

    # 4. Always remind about Low-Vol Chop discipline
    proposals.append(ResearchProposal(
        id="prop_cash_lvc",
        priority="low",
        targetRegime="low_vol_chop",
        title="Preserve Low-Vol Chop as a Cash / Stand-Aside regime",
        hypothesis=(
            "Standing aside during Low-Vol Chop (28.9% of sessions) avoids negative expectancy across "
            "all tested intraday NQ breakout and reversal engines."
        ),
        changedVariable="Exclude low_vol_chop in Portfolio & Setup gate",
        rationale="Across 16 years of NQ data, Low-Vol Chop is a dead-zone where slippage and tight stops dominate.",
        basedOnRunId=None,
    ))

    # Deduplicate by id
    seen: set[str] = set()
    unique: list[ResearchProposal] = []
    for p in proposals:
        if p.id not in seen:
            seen.add(p.id)
            unique.append(p)
    return unique[:6]


def get_research_log(
    store: DeskStore,
    log_path: Optional[Path] = None,
) -> ResearchLogResponse:
    experiments = _read_experiments(log_path)
    experiments.sort(key=lambda e: (e.verdict != "promoted", -e.passedGates, -e.netPnlCents))
    promoted_count = sum(1 for e in experiments if e.verdict == "promoted")
    rejected_count = len(experiments) - promoted_count
    coverage = _build_regime_coverage(experiments)
    proposals = propose_next_experiments(store, experiments)
    return ResearchLogResponse(
        experiments=experiments,
        promotedCount=promoted_count,
        rejectedCount=rejected_count,
        coverage=coverage,
        proposals=proposals,
        gateRules=GATE_RULES,
    )


def evaluate_and_log(
    store: DeskStore,
    payload: ResearchEvaluateRequest,
    log_path: Optional[Path] = None,
) -> ResearchLogResponse:
    exp = evaluate_run_against_gates(
        store=store,
        run_id=payload.runId,
        hypothesis=payload.hypothesis,
        changed_variable=payload.changedVariable,
        allowed_regimes=payload.allowedRegimes,
        notes=payload.notes,
    )
    experiments = _read_experiments(log_path)
    # Replace an identical (runId, allowedRegimes) entry if re-evaluated, otherwise prepend
    experiments = [
        e for e in experiments
        if not (e.runId == exp.runId and e.allowedRegimes == exp.allowedRegimes and e.changedVariable == exp.changedVariable)
    ]
    experiments.insert(0, exp)
    _write_experiments(experiments, log_path)
    return get_research_log(store, log_path)


def audit_all_runs(
    store: DeskStore,
    log_path: Optional[Path] = None,
) -> ResearchLogResponse:
    """Audit every saved run in the database (plus zero-leakage IS-selected regime specialist slices)."""
    summaries = [summary for summary in store.list_backtests() if summary.evidence != "forward_paper"]
    if not summaries:
        return get_research_log(store, log_path)

    regime_map = _load_regime_map()
    existing = _read_experiments(log_path)
    by_key: dict[tuple[str, Optional[str], str], ResearchExperiment] = {
        (e.runId, e.allowedRegimes, e.changedVariable): e for e in existing
    }

    for summary in summaries:
        run_id = summary.id
        run_data = _load_run_for_audit(store, run_id)
        native_allowed = _effective_allowed_regimes(run_data, None)

        # 1. Baseline audit of the run as saved
        base_exp = evaluate_run_against_gates(
            store=store,
            run_id=run_id,
            hypothesis=f"Baseline full-run audit of {summary.strategyName}",
            changed_variable="Baseline (as saved)",
            allowed_regimes=None,
            regime_by_date=regime_map,
        )
        by_key[(run_id, base_exp.allowedRegimes, base_exp.changedVariable)] = base_exp

        # 2. If the run was NOT already regime-gated, test its IS-only (<=2022) winning regime specialist slice
        if native_allowed is None and regime_map:
            is_boxes = _discover_is_specialist_regimes(run_data, regime_map)
            if is_boxes:
                box_labels = ", ".join(REGIME_SHORT_LABELS[c] for c in is_boxes)
                spec_exp = evaluate_run_against_gates(
                    store=store,
                    run_id=run_id,
                    hypothesis=(
                        f"IS-only (<=2022) regime specialization: restrict {summary.strategyName} to {box_labels} "
                        f"and verify on sealed >=2023 Out-of-Sample."
                    ),
                    changed_variable=f"allowedRegimes = {','.join(is_boxes)} (chosen from <=2022 IS only)",
                    allowed_regimes=is_boxes,
                    regime_by_date=regime_map,
                )
                by_key[(run_id, spec_exp.allowedRegimes, spec_exp.changedVariable)] = spec_exp

    merged = list(by_key.values())
    _write_experiments(merged, log_path)
    return get_research_log(store, log_path)


def delete_experiment(
    store: DeskStore,
    exp_id: str,
    log_path: Optional[Path] = None,
) -> ResearchLogResponse:
    experiments = _read_experiments(log_path)
    remaining = [e for e in experiments if e.id != exp_id]
    if len(remaining) == len(experiments):
        raise DomainError(404, "experiment_not_found", f"Research log entry {exp_id} was not found.")
    _write_experiments(remaining, log_path)
    return get_research_log(store, log_path)
