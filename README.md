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
