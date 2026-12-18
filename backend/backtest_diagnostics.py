"""Reference-window measurements and optional economic context for research reports."""

import re
from datetime import date
from typing import Literal, Optional, Sequence

from pydantic import ValidationError

from .backtests import BacktestDetail, BacktestModel, ReferenceContext, TradeReplay, minute_of_day
from .historical_bars import epoch
from .macro_context import CACHE_PATH, RateCache, SessionRate, match_rates
from .market_regime import (
    CACHE_PATH as REGIME_CACHE_PATH,
    SessionRegime,
    load_regime_cache,
    match_regimes,
)


class SessionReference(ReferenceContext):
    date: str
    source: Literal["session", "replay"]


class DiagnosticContext(BacktestModel):
    referenceWindow: Optional[str]
    references: list[SessionReference]
    rateStatus: Literal["ready", "missing", "invalid"]
    rates: list[SessionRate]
    regimeStatus: Literal["ready", "missing", "invalid"] = "missing"
    regimes: list[SessionRegime] = []


def measure_reference(first_open: float, last_close: float, high: float, low: float) -> ReferenceContext:
    width = high - low
    move = last_close - first_open
    return ReferenceContext(rangePoints=width, netMovePoints=move, moveToRange=abs(move) / width if width else 0)


def replay_reference(replay: TradeReplay, day: str, start: str, end: str) -> Optional[ReferenceContext]:
    session = date.fromisoformat(day)
    begin = epoch(session, minute_of_day(start))
    finish = epoch(session, minute_of_day(end))
    signal_close = replay.signalConfirmedAt
    if signal_close is None and replay.signalTime is not None:
        signal_close = replay.signalTime + replay.barIntervalSeconds
    if (signal_close or replay.modeledEntryAt or replay.entryTime) < finish:
        return None
    # Saved replay candles are bucketed at 5/15/30/60 seconds, all dividing one minute.
    bars = [bar for bar in replay.bars if begin <= bar.time < finish]
    present = {bar.time // 60 for bar in bars}
    if present != set(range(begin // 60, finish // 60)) or not bars:
        return None
    return measure_reference(bars[0].open, bars[-1].close, max(bar.high for bar in bars), min(bar.low for bar in bars))


def diagnostic_context(run: BacktestDetail) -> DiagnosticContext:
    value = run.strategy.parameters.get("openingWindow")
    clock = r"((?:[01]\d|2[0-3]):[0-5]\d)"
    match = re.fullmatch(rf"{clock}[–-]{clock}", value) if isinstance(value, str) else None
    references = {
        s.date: SessionReference(date=s.date, source="session", **s.referenceContext.model_dump())
        for s in run.sessions if s.outcome != "unavailable" and s.referenceContext is not None
    }
    if match and (run.historical or run.legacyQqq):
        start, end = match.groups()
        if minute_of_day(end) - minute_of_day(start) == 10:
            for trade in run.trades:
                day = trade.accounting_day
                if trade.replay is None or day in references:
                    continue
                context = replay_reference(trade.replay, day, start, end)
                if context is not None:
                    references[day] = SessionReference(date=day, source="replay", **context.model_dump())

    rate_status: Literal["ready", "missing", "invalid"] = "ready"
    rates: list[SessionRate] = []
    try:
        cache = RateCache.model_validate_json(CACHE_PATH.read_bytes())
        covered = [s.date for s in run.sessions if s.outcome != "unavailable"]
        # Imported runs have no known session clock or pre-trade dates.
        if covered and (run.historical or run.legacyQqq):
            rates = match_rates(covered, cache)
    except FileNotFoundError:
        rate_status = "missing"
    except (OSError, ValidationError):
        rate_status = "invalid"
    regime_status: Literal["ready", "missing", "invalid"] = "ready"
    regimes: list[SessionRegime] = []
    try:
        regime_cache = load_regime_cache(REGIME_CACHE_PATH)
        all_dates = sorted({
            *(s.date for s in run.sessions if s.outcome != "unavailable"),
            *(t.accounting_day for t in run.trades),
        })
        if all_dates:
            regimes = match_regimes(all_dates, regime_cache)
    except FileNotFoundError:
        regime_status = "missing"
    except (OSError, ValidationError):
        regime_status = "invalid"
    return DiagnosticContext(
        referenceWindow=value if match and isinstance(value, str) else None,
        references=sorted(references.values(), key=lambda row: row.date),
        rateStatus=rate_status,
        rates=rates,
        regimeStatus=regime_status,
        regimes=regimes,
    )
