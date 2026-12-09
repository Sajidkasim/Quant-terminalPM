# Quant Terminal PM

A local React, TypeScript, FastAPI and SQLite desk for registering futures strategies, account profiles, bot configurations, and historical data. Market data lives outside Git. The database starts empty.

## Run on macOS

Use Python 3.9+ and Node.js 22.13+ with pnpm 11. From the repository root:

```sh
python3 -m venv .venv
.venv/bin/python -m pip install -r backend/requirements.txt
pnpm --dir frontend install --frozen-lockfile
pnpm --dir frontend build
.venv/bin/python -m uvicorn backend.main:app --host 127.0.0.1 --port 8010
```

Open [the desk](http://127.0.0.1:8010) or the [API docs](http://127.0.0.1:8010/docs). FastAPI serves the React build in `frontend/dist`. For development, use `pnpm --dir frontend dev`. Vite proxies to port 8010 by default and supports `QT_API_ORIGIN` if the backend address changes.

`QT_DB_PATH` overrides the default `data/quant_terminal.db`. Schema migrations run on startup. Keep this unauthenticated local desk bound to loopback.

## Local datasets

The default data root is `~/Documents/Primus-data`. To override it, set `QT_DATA_ROOTS` to one or more server-local directories separated by the operating system’s path separator. Choose **Add Data** to see Databento downloads detected under those roots. Add the NQ/ES minute bars and contract definitions separately. For other sources, paste a local CSV or Parquet file or folder path. For a manually linked DBN file or folder, the desk reads the schema and symbols from the headers.

Scan results distinguish discovered files, verified DBN headers, invalid inputs, empty directories, missing paths, and incomplete scans. A verified header establishes the archive schema and query symbols. A backtest still needs to resolve instrument IDs and check actual aligned bar coverage. CSV and Parquet are inventoried and await record validation. Rescan any older records to refresh their classification.

## Accounts and bots

An account profile can own several bot configurations. Create or edit account profiles from Accounts and clone a bot from Bot Fleet to set up a separate code and account assignment. Arming records that a configuration is enabled for research. The desk locks and halts configurations locally. Paper and live activation require a broker runner. Clearing the audit view retains its SQLite records.

## Next milestone

Run one real NQ/ES London session and save enough information to reproduce and explain every decision. A saved run should link immutable strategy and rule versions to data fingerprints, contract mapping, session clock, execution costs, trades, and equity. Add concurrent paper execution after the historical baseline and after the broker-facing safety contract is implemented. See `docs/api-contract.json` for the separate broker draft.

## Verification

```sh
.venv/bin/python -m unittest discover -s backend -p "test_*.py" -v
pnpm --dir frontend build
```

## Backtests

Open **Backtests → Backtest Settings** to run the QQQ Opening Reversal locally. Choose an auto-detected or registered Databento XNAS.ITCH QQQ `.dbn.zst` archive with 1-second bars, select up to 12 months, and edit the entry window, stop reference, time exit, share count, and costs. Session times use New York time. By default, percent-risk sizing targets the configured stop-risk budget with whole shares. Set **Buying power** to apply a separate limit to the opening position value. The cap applies to longs, shorts and fixed-share sizing. It models entry notional. Fees, slippage and stop gaps can increase the realized loss.

The month picker estimates coverage from the archive header. The replay reports missing required market windows or cutoffs as unavailable and records covered sessions with no trade as skipped. Open a row in **Monthly comparison**, then use **Trades & replay** or **Rules & data** to inspect that month. Fees are charged per order and slippage per share per side. Both are deducted from gross P&L without changing the signal or displayed fill prices.

- `GET /api/backtests/options` returns engine availability, available archives, nominal month coverage, registered strategies, and strategy defaults. Primus Python and a configured LEAN runtime can run the QQQ strategy. LumiBot is reserved for strategies using minute or daily bars.
- `GET /api/backtests/blueprint` returns the strategy architecture log and copy-paste spec from [docs/strategy-engine-log.md](docs/strategy-engine-log.md). Read that file before adding any new strategy so each strategy stays in its own isolated module and reuses `backend/execution_model.py`.
- `POST /api/backtests/jobs` takes `datasetId`, `months` (such as `["2025-01", "2025-02"]`), `engine` (`primus-python` or `lean` when configured), `strategy` (e.g. `qqq-opening-structure-shift-v1`), and optional `settings`. It returns a job with status `queued`. If `settings.buyingPowerUsd` is omitted or null, no position-value cap is applied. Older saved runs retain their original sizing assumptions. See `/docs` for the settings schema and units.
- `GET /api/backtests/jobs/{id}` returns job progress, a failure message, or completed **unsaved draft** summaries. Runs are held in memory under `/api/backtests/drafts` until you explicitly click **Save run** (`POST /api/backtests/drafts/{id}/save`) or **Save all** (`POST /api/backtests/drafts/batch/{batchId}/save`). The local server runs one job at a time. Job status and unsaved drafts stay in memory, so a server restart clears unsaved runs.

### Run the QQQ strategy in LEAN

Install the .NET 10 SDK for your machine into `data/lean-runtime/dotnet` and run `sh backend/lean/build-runtime.sh` from the checkout. The helper builds the pinned upstream engine with the desk's C# algorithm. Initial setup requires GitHub and NuGet access. The backtest uses local data with no QuantConnect credentials. Set `QT_LEAN_RUNTIME` to use a different absolute runtime directory.

Choose **LEAN** in **Backtest Settings** once the runtime is available. The adapter reuses Primus's signal and sizing rules. LEAN replays the local one-second bars and fills orders using the same custom bracket assumptions. Compare this run with Primus Python using the same dates and settings. The execution notes record the LEAN revision. LumiBot's documented local Pandas feed accepts minute and daily bars, so it stays unavailable for this strategy.

### Import or rerun the original baseline

Open **Backtests → Import results** to save the output of a historical run. Select a closed-trade CSV, then enter the exact strategy version, rules, parameters, tested UTC dates, dataset/contracts, and fill and cost assumptions. A registered strategy can prefill its name, description, and parameters. Check those against the settings actually used for the run.

The CSV needs `closed_at` (ISO 8601 with a UTC offset or `Z`) and `net_pnl` (USD after costs, up to two decimals). It can also include `symbol` and `reason`. Imports support up to 5,000 rows and the dashboard accepts files up to 1 MB. A row represents one closed trade. The desk orders rows by close time and preserves input order for ties. Drawdown is peak-to-trough in dollars on **closed trades**, starting from zero cumulative P&L.

- `POST /api/backtests/import` validates a CSV and saves the run.
- `POST /api/backtests` accepts the same metadata and normalized trades with integer `netPnlCents`. A future historical runner can use this contract.
- `GET /api/backtests` lists summaries. `GET /api/backtests/{id}` returns the snapshot and trade log.
- `POST /api/backtests/{id}/monte-carlo` takes `trials` (100–1,000) and `seed` and saves the latest result. It shuffles the observed net P&Ls without replacement. Ending P&L is fixed and the drawdown distribution reflects alternative trade sequences. This approach does not preserve loss clustering, recompute position sizes, or measure intratrade drawdown.

The page lists runs saved to the local database. The January 2025 QQQ runner reads a local Databento XNAS.ITCH download of 1-second OHLCV bars and saves a new run each time you execute it:

```sh
.venv/bin/python -m backend.qqq_structure_shift "/path/to/qqq-ohlcv-1s.dbn.zst"
```

Select **QQQ Opening Reversal · 5s Structure Shift** in Backtests. Its snapshot records the one-minute opening range, five-second close trigger, swing confirmation and target, and 09:35 stop or 09:45 exit. The report uses gross USD per share. Any later bot configuration should reference a reviewed strategy version.

### Compare a baseline and stress run

Save the baseline and choose **Load saved settings** to reuse its rules, dataset and engine. Change the slippage for a stress test or select dates you reserved before tuning. Open the new run, choose **Compare runs**, and pick the saved baseline. A separate date range alone does not establish that it was held out. The daily replay report in **Rules & data** lists coverage, decisions and simulated P&L. New QQQ runs re-evaluate each traded entry with data through the fill open only and fail if the planned entry or size changes.

**Monte Carlo → Session blocks** resamples consecutive covered sessions, including days without trades. Blocks do not cross sessions marked unavailable. The result includes drawdown and ending P&L percentiles. **Trade shuffle** retains the original method. Both simulate the observed results without rerunning fills or position sizing.

### Review a historical run

**Load saved settings** restores the original values and warns when the archive has changed or the saved months are unavailable. **Compare runs** shows selected-minus-baseline deltas, including lower drawdown as a negative delta. Check the P&L basis, archive, and covered session dates before reading the comparison.

QQQ replay marks the containing candles and reports the exact signal confirmation and modeled fill times separately. LEAN runs also show native order-event times. The QQQ entry guard compares chronological replay and full-session decisions, including skipped sessions. QQQ results use equity shares and are a research proxy for NQ.

**Performance** shows cumulative closed-trade P&L and drawdown in USD. **Trades & replay** shows the saved candle interval and plots entry, stop, exit, and any saved structure signal or target. Step through a trade or play it from the first candle. CSV-only runs have a trade log and performance curve. **Monte Carlo** shows order-shuffle drawdowns, and **Rules & data** records the session decisions and cost assumptions.

Sharpe and Sortino use daily closed-trade P&L on a fixed capital basis, a zero benchmark, and 252-session annualization. Valid no-trade sessions count as zero; unavailable sessions are excluded. A coverage log is required, and each ratio is left blank when its denominator is undefined. The January 2025 opening-reversal run is a gross baseline before fees and slippage.

TradingView Lightweight Charts™
Copyright (с) 2025 TradingView, Inc. https://www.tradingview.com/
