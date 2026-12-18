"""Use the LEAN launcher to replay the shared NQ / MNQ order plans on local second bars."""

import json
import os
import subprocess
from datetime import date
from decimal import Decimal
from hashlib import sha256
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import Callable, Optional

from .backtests import BacktestCreate, BacktestSession, ClosedTrade, HistoricalRunRequest, HistoricalRunSnapshot
from .execution_model import NQ_TICK_SCALE, round_tick_away
from .historical_bars import PRICE_SCALE
from .market_regime import session_regime_gate
from .nq_structure_shift import (
    Exit, PlannedTrade, archive_fingerprint, archive_header, build_run,
    plan_session, read_sessions, record_trade, scheduled_days, archive_contracts, choose_data_contract,
)

DEFAULT_RUNTIME = Path(__file__).resolve().parents[1] / "data" / "lean-runtime"
ASSEMBLY = "QuantConnect.Algorithm.CSharp.dll"
LAUNCHER = "QuantConnect.Lean.Launcher.dll"
EXIT_REASONS = {
    "timed": "LEAN filled the time exit.",
    "stop": "LEAN filled the protective stop.",
    "gap_stop": "LEAN filled at the opening price beyond the active stop.",
    "target": "LEAN filled the profit target.",
    "breakeven": "LEAN filled the breakeven stop.",
}


def runtime_path() -> Path:
    return Path(os.environ.get("QT_LEAN_RUNTIME", str(DEFAULT_RUNTIME))).expanduser().resolve()


def lean_available() -> bool:
    runtime = runtime_path()
    required = (
        "dotnet/dotnet", f"launcher/{LAUNCHER}", f"launcher/{ASSEMBLY}", "launcher/config.json", "version",
        "market-data/market-hours/market-hours-database.json", "market-data/symbol-properties/symbol-properties-database.csv",
        "adapter-sha256",
    )
    if not all((runtime / name).is_file() for name in required):
        return False
    try:
        source = Path(__file__).with_name("lean") / "PrimusReplay.cs"
        return (runtime / "adapter-sha256").read_text().strip() == sha256(source.read_bytes()).hexdigest()
    except OSError:
        return False


def launch(runtime: Path, work: Path) -> list[dict]:
    launcher = runtime / "launcher"
    outputs = work / "results"
    outputs.mkdir()
    env = dict(os.environ, PRIMUS_LEAN_INPUT=str(work), DOTNET_ROOT=str(runtime / "dotnet"),
               DOTNET_CLI_HOME=str(work), DOTNET_NOLOGO="1", DOTNET_CLI_TELEMETRY_OPTOUT="1")
    command = [
        str(runtime / "dotnet" / "dotnet"), str(launcher / LAUNCHER),
        "--config", str(launcher / "config.json"),
        "--environment", "backtesting", "--algorithm-language", "CSharp",
        "--algorithm-type-name", "PrimusReplay", "--algorithm-location", str(launcher / ASSEMBLY),
        "--data-folder", str(runtime / "market-data"), "--close-automatically", "true",
        "--results-destination-folder", str(outputs),
    ]
    log_path = work / "launcher.log"
    try:
        with log_path.open("w") as log:
            result = subprocess.run(command, cwd=work, env=env, stdout=log, stderr=subprocess.STDOUT,
                                    timeout=300, check=False)
    except subprocess.TimeoutExpired as exc:
        raise ValueError("The LEAN launcher timed out while replaying the selected sessions.") from exc
    except OSError as exc:
        raise ValueError("The LEAN launcher could not start. Check the local runtime installation.") from exc
    fills = work / "fills.json"
    if result.returncode or not fills.is_file():
        with log_path.open("rb") as log:
            log.seek(max(0, log_path.stat().st_size - 4096))
            tail = log.read().decode(errors="replace").splitlines()
        details = [line for line in tail if "ERROR" in line or "Exception" in line]
        raise ValueError("LEAN failed before returning a complete fill report. " +
                         (details[-1][:300] if details else "Check the installed runtime."))
    modeled = json.loads(fills.read_text(), parse_float=Decimal)
    event_files = list(outputs.glob("*-order-events.json"))
    if len(event_files) != 1:
        raise ValueError("LEAN did not return its native order events.")
    events = json.loads(event_files[0].read_text(), parse_float=Decimal)
    native = [event for event in events if event["status"] == "filled"]
    if len(modeled) != len(native):
        raise ValueError("LEAN native order events do not match its replay fills.")
    for fill, event in zip(modeled, native):
        if (fill["Price"], fill["Quantity"]) != (event["fillPrice"], event["fillQuantity"]):
            raise ValueError("LEAN native order event price or quantity differs from its replay fill.")
        fill["NativeTime"] = float(event["time"])
    return modeled


def _format_decimal_nano(value: int) -> str:
    """Format fixed-point nanodollars as an exact, unquoted JSON decimal token."""
    return format((Decimal(value) / PRICE_SCALE).normalize(), "f")


def _encode_orders_json(start: str, end: str, account_size: int, manifests: dict[str, dict]) -> str:
    """Serialize LEAN orders.json with exact Decimal prices (avoiding binary float rounding)."""
    plan_entries = []
    for key, plan in manifests.items():
        be = "null" if plan["BreakevenTrigger"] is None else _format_decimal_nano(plan["BreakevenTrigger"])
        plan_json = (
            f'{json.dumps(key)}: {{'
            f'"Entry": {int(plan["Entry"])}, '
            f'"Cutoff": {int(plan["Cutoff"])}, '
            f'"Shares": {int(plan["Shares"])}, '
            f'"Side": {int(plan["Side"])}, '
            f'"Price": {_format_decimal_nano(plan["Price"])}, '
            f'"Stop": {_format_decimal_nano(plan["Stop"])}, '
            f'"Target": {_format_decimal_nano(plan["Target"])}, '
            f'"BreakevenTrigger": {be}'
            f'}}'
        )
        plan_entries.append(plan_json)
    return (
        f'{{"Start": {json.dumps(start)}, "End": {json.dumps(end)}, '
        f'"AccountSize": {int(account_size)}, "Plans": {{{", ".join(plan_entries)}}}}}'
    )


def run_lean(path: Path, request: HistoricalRunRequest, batch_id: str,
             progress: Callable[[int, int], None],
             on_status: Optional[Callable[[str], None]] = None) -> list[BacktestCreate]:
    runtime = runtime_path()
    settings = request.settings
    window = request.reversal_window
    before = path.stat()
    header = archive_header(path)
    days = [day for month in request.months for day in scheduled_days(month)]
    coverage: dict[date, BacktestSession] = {}
    planned: dict[str, tuple[date, PlannedTrade]] = {}
    manifests: dict[str, dict] = {}
    all_trades: list[ClosedTrade] = []
    with TemporaryDirectory(prefix="primus-lean-") as folder:
        root_work = Path(folder)
        csv_dir = root_work / "bars"
        csv_dir.mkdir()
        # The archive stays in its original location. Only the replay windows for planned trades are exported.
        progress(0, len(days))
        for done, (day, bars, unavailable, contract_symbol, prior, prior_issue) in enumerate(read_sessions(path, days, settings, header, window=window), 1):
            blocked = None if unavailable else session_regime_gate(settings.allowedRegimes, day.isoformat())
            plan = (BacktestSession(date=day.isoformat(), outcome="unavailable", reason=unavailable)
                    if unavailable else
                    BacktestSession(date=day.isoformat(), outcome="skipped", reason=blocked)
                    if blocked is not None else
                    plan_session(day, bars, settings, contract_symbol=contract_symbol, prior=prior, prior_issue=prior_issue, window=window))
            if isinstance(plan, BacktestSession):
                coverage[day] = plan
            else:
                key = day.strftime("%Y%m%d")
                day_cutoff = plan.cutoff_second
                planned[key] = (day, plan)
                entry = plan.entry
                trigger = None
                if settings.breakevenAtR is not None:
                    span = (entry.price - entry.stop) * entry.side
                    trigger = round_tick_away(
                        Decimal(entry.price) + entry.side * span * Decimal(str(settings.breakevenAtR)),
                        entry.side,
                        NQ_TICK_SCALE,
                    )
                manifests[key] = {
                    "Entry": entry.second, "Cutoff": day_cutoff, "Shares": plan.contracts, "Side": entry.side,
                    "Price": entry.price, "Stop": entry.stop,
                    "Target": entry.target, "BreakevenTrigger": trigger,
                }
                with (csv_dir / f"{key}.csv").open("w") as csv_file:
                    for offset, bar in sorted(bars.items()):
                        if entry.second <= offset <= day_cutoff:
                            prices = (f"{Decimal(value) / PRICE_SCALE:f}" for value in (bar.open, bar.high, bar.low, bar.close))
                            csv_file.write(f"{offset}," + ",".join(prices) + "\n")
            progress(done, len(days))

        if planned:
            # Partition strictly intraday planned days by calendar year so multi-year (12–25 yr) runs
            # stay fast, bounded-memory, timeout-proof, and identical to single-pass LEAN replay.
            by_year: dict[str, list[str]] = {}
            for key in planned:
                by_year.setdefault(key[:4], []).append(key)
            ordered_years = sorted(by_year.keys())
            total_years = len(ordered_years)
            for yr_idx, year in enumerate(ordered_years, 1):
                year_keys = by_year[year]
                if on_status is not None:
                    on_status(
                        f"Running LEAN order replay · {year} ({yr_idx}/{total_years})…"
                        if total_years > 1
                        else "Running LEAN order replay…"
                    )
                year_work = root_work / f"lean-{year}"
                year_work.mkdir()
                for key in year_keys:
                    os.link(csv_dir / f"{key}.csv", year_work / f"{key}.csv")
                year_manifests = {key: manifests[key] for key in year_keys}
                (year_work / "orders.json").write_text(
                    _encode_orders_json(min(year_keys), max(year_keys), settings.accountSizeUsd, year_manifests),
                )
                fills = launch(runtime, year_work)
                if len(fills) != 2 * len(year_keys):
                    raise ValueError(f"LEAN returned an incomplete fill report for {year}.")
                for idx, key in enumerate(year_keys):
                    day, plan = planned[key]
                    day_cutoff = plan.cutoff_second
                    opened, closed = fills[2 * idx:2 * idx + 2]
                    quantity = plan.contracts * plan.entry.side
                    if (opened["Date"], closed["Date"], opened["Kind"], opened["Second"],
                        opened["Price"] * PRICE_SCALE, opened["Quantity"], closed["Quantity"]) != (
                        key, key, "entry", plan.entry.second, plan.entry.price, quantity, -quantity
                    ):
                        raise ValueError(f"LEAN fill report did not match the planned entry and quantity on {day}.")
                    kind = closed["Kind"]
                    second = closed["Second"]
                    if kind not in EXIT_REASONS or not plan.entry.second <= second <= day_cutoff:
                        raise ValueError(f"LEAN returned an invalid exit on {day}.")
                    close = Exit(second, int(closed["Price"] * PRICE_SCALE), kind, EXIT_REASONS[kind])
                    trade, coverage[day] = record_trade(
                        day, plan, close, settings,
                        native_entry_at=opened.get("NativeTime"), native_exit_at=closed.get("NativeTime"),
                    )
                    all_trades.append(trade)

    if archive_fingerprint(before) != archive_fingerprint(path.stat()):
        raise ValueError("The dataset changed during replay. Run it again after the archive is stable.")
    try:
        version = (runtime / "version").read_text().strip()
    except OSError as exc:
        raise ValueError("The local LEAN runtime version file could not be read.") from exc
    snapshot = HistoricalRunSnapshot(
        batchId=batch_id, month=request.months[0], request=request,
        archiveSizeBytes=before.st_size, archiveModifiedAt=str(before.st_mtime_ns),
        dataContract=choose_data_contract(archive_contracts(header), settings.contract, settings.allowProxy),
    )
    run = build_run(path, request.months, settings, all_trades, [coverage[day] for day in days], snapshot)
    return [run.model_copy(update={
        "executionNotes": f"LEAN {version} processed the second bars and simulated orders using the Primus bracket model. "
                          f"Primus supplied signals and sizing. {run.executionNotes}",
    })]
