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

Open **Backtests → Run backtest** and choose the NQ / MNQ Opening Reversal. Select a local Databento GLBX.MDP3 one-second OHLCV archive, choose months, and set the New York entry window, stop, target, time exit, sizing, and costs. The settings panel defaults to the archive's native contract on single-contract archives. Using NQ data with MNQ sizing and costs requires explicit proxy approval. The result records both instruments and labels proxy pricing in the results and comparison.

The month picker estimates coverage from archive metadata. The daily replay report distinguishes missing data from a covered session without a trade. Results show the number of selected months and covered sessions, including when the tested months are spread across several years. Percentage-risk sizing uses the account balance and stop distance to calculate whole contracts. A contract cap can reduce the actual position below the risk budget. Fixed-contract sizing is also available. Fees and slippage are configured per contract per side.

**Performance** shows cumulative closed-trade P&L and drawdown. **Trades & replay** shows the saved candles, historical signal, entry, stop, target, and exit, with modeled timestamps. **Rules & data** records the assumptions and session decisions. Use **Run history → Edit** to restore a runnable historical run. Saved QQQ snapshots remain viewable with their original equity-share results.

**Compare** uses a saved baseline and shows selected-minus-baseline deltas, including a negative delta for lower drawdown. Check price instrument, sizing, costs, P&L basis, archive, and covered session dates before interpreting the comparison.

**Monte Carlo → Session blocks** resamples covered sessions, including zero-trade days, and preserves within-session trade order for drawdown. Blocks split at unavailable sessions and gaps between selected periods. **Trade shuffle** reshuffles the observed closed trades and keeps ending P&L fixed. The equity paths, percentiles, and drawdown histogram come from the same backend trials. Older simulations can be rerun to display equity paths.

Sharpe and Sortino use covered daily closed-trade P&L, a zero benchmark, and 252-session annualization. Covered no-trade sessions count as zero. The ratios are blank when coverage is unknown or the denominator is undefined.

### Run with LEAN

Install the .NET 10 SDK for your machine into `data/lean-runtime/dotnet` and run `sh backend/lean/build-runtime.sh` from the checkout. The helper builds the pinned engine. Initial setup requires GitHub and NuGet access. Set `QT_LEAN_RUNTIME` to use another absolute runtime directory.

Select **LEAN** in Backtest Settings to replay the same Primus strategy and risk settings using the LEAN adapter. The execution notes record the runtime revision. The trade replay displays modeled fill times and any native order-event times. LumiBot is unavailable in the desk for this sub-minute replay.

### Backtest API

- `GET /api/backtests/options` returns available engines, archive contract roots and month estimates, and the strategy catalog/defaults.
- `GET /api/backtests/blueprint` returns the [strategy architecture and implementation spec](docs/strategy-engine-log.md).
- `POST /api/backtests/jobs` accepts `datasetId`, `months`, `engine`, `strategy` (e.g. `nq-opening-structure-shift-v1`), and `settings`. By default, `settings.allowProxy` is false. FastAPI exposes the full schema at `/docs`.
- `GET /api/backtests/jobs/{id}` reports progress or a failure. Completed jobs create in-memory drafts. Click **Save run** or call `POST /api/backtests/drafts/{id}/save` to keep a draft in SQLite. A restart clears unsaved drafts.
- `GET /api/backtests` lists saved runs. `GET /api/backtests/{id}` returns the saved snapshot and trade log. The trade replay endpoint loads an individual trade’s candles.
- `POST /api/backtests/{id}/monte-carlo` saves the latest simulation. Send `method`, `trials` (100–1,000), `seed`, and `blockSessions` for session-block bootstrap.
- `POST /api/backtests/import` imports closed trades with `closed_at` (ISO 8601 with offset) and `net_pnl` (USD after costs). Optional fields include `symbol` and `reason`. `POST /api/backtests` accepts normalized trades with integer `netPnlCents`.

TradingView Lightweight Charts™
Copyright (с) 2025 TradingView, Inc. https://www.tradingview.com/
