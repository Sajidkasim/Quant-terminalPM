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
node --experimental-strip-types --test frontend/test/*.test.mjs
```

## Backtests

Open **Backtests → New backtest** and choose the opening or 11:20 reversal. New runs start with MNQ sizing and costs. When the selected archive only has NQ prices, **Use NQ prices with MNQ sizing and costs** starts checked. Select test months and set the New York entry window and time exit. Open **Data & engine** to change the local one-second Databento archive or runner. Results and Compare label the price and sizing instruments on proxy runs.

The month picker estimates coverage from archive metadata. The daily replay report distinguishes missing data from a covered session without a trade. Results show the number of selected months and covered sessions, including when the tested months are spread across several years. Percentage-risk sizing uses the account balance and stop distance to calculate whole contracts. A contract cap can reduce the actual position below the risk budget. Fixed-contract sizing is also available. Fees and slippage are configured per contract per side.

The **Run history** sidebar searches by strategy, date, or settings. Select a run to see contract and data checks plus advanced metrics alongside the performance curve. Use **Edit settings** to restore that run’s setup. **Trades & replay** shows the saved candles and modeled timestamps. **Rules & data** records the assumptions and session decisions. Saved QQQ snapshots remain viewable with their original equity-share results.

**Results** keeps the active strategy, exit, dates, prices and sizing visible while you scroll. Use **Inspect day** under the curve for keyboard selection, then **Open replay** for the trade. **Setup** retains edits when you move between views. Refreshing the same tab resumes polling an accepted job. Jobs and unsaved drafts live in the backend process. Save any drafts you want to keep before restarting it.

**Diagnostics** ranks periods with trades and shows the observations behind each period and rolling 20-trade window. Use **Group by** to inspect the recorded reference range in points or the absolute move divided by that range. The display buckets have no effect on signals. A zero-width range has no defined ratio.

**Compare** uses a saved baseline and shows selected-minus-baseline deltas, including a negative delta for lower drawdown. Changed sessions are matched by New York date and link to either run's replay when candles are recorded. The changed-session count includes only shared covered dates. **Coverage gaps** shows unavailable and untested dates separately, including each one-sided contribution to the full-run difference. Compare, Robustness and Monte Carlo use the full run.

**Robustness** reprices recorded NQ/MNQ fills and quantities at current costs and with one or two extra ticks per contract per side. From a saved tuning run, **Test later months** freezes its settings, engine and archive version and lets you choose later months. Save the test draft to keep both periods, the tuning result, and the exact replay settings. Choose months you have kept out of tuning.

**Copy for AI review** prepares a local Markdown brief from the full selected run and the baseline open in Compare, if any. It includes the largest per-session P&L contributions and excludes raw market data, archive paths, and free-form import notes.

**Backtest Settings → Indicators** offers independent chart and entry-filter controls for both reversal windows. Select a chart overlay or set its maximum signal-close distance to record indicator data. Blank distances turn filters off. VWAP starts at 09:30 New York and weights each one-second `(high + low + close) / 3` by its recorded volume. Each value is known at the trigger candle close. A wholly missing minute or missing volume makes later VWAP unavailable.

Prior-session levels use the previous scheduled regular session on the same outright, from 09:30 New York through the last trade before the scheduled close (normally 16:00, 13:00 on scheduled half days). The close is a trade price rather than the settlement. The engine records the prior high and low, classic pivot `(H + L + C) / 3`, and S1/R1 and S2/R2. A missing minute, degraded prior session, or change of outright at rollover makes the levels unavailable. Replay records the indicator values at the decision, and a required value that is unavailable blocks entry.

**Monte Carlo → Session blocks** resamples covered sessions, including zero-trade days, and preserves within-session trade order for drawdown. Blocks split at unavailable sessions and gaps between selected periods. **Trade shuffle** reshuffles the observed closed trades and keeps ending P&L fixed. The equity paths, percentiles, and drawdown histogram come from the same backend trials. Older simulations can be rerun to display equity paths.

Sharpe and Sortino use covered daily closed-trade P&L, a zero benchmark, and 252-session annualization. Covered no-trade sessions count as zero. The ratios are blank when coverage is unknown or the denominator is undefined.

### Research diagnostics

Both the 09:40 and 11:20 reversals offer **Entry triggers** in Backtest Settings. Tick market structure shift, CISD, or IFVG in any combination. When CISD and IFVG are both ticked, choose **Require both** or **Allow either**. CISD requires a close through the first candle’s open in the opposing candle sequence. IFVG requires a later close beyond the far edge of an opposing three-candle gap. These definitions use your selected trigger timeframe.

With structure shift ticked, it sets the signal close and any selected confirmations must be valid by then. With structure shift unticked, **Allow either** uses the first qualifying close, and **Require both** uses the later confirmation close while the earlier one is still valid. All qualifying signals occur inside the entry window. A close back to or beyond a confirmation level against the trade invalidates it. A missing trigger candle clears tracked confirmations. The trade uses the first print of the next candle when the stop, target, and other entry rules are met. Saved runs record the selected mode and replay shows each used confirmation’s price and close time.

Open **Backtests → Diagnostics** for best and worst years, months, and days, a rolling 20-trade P&L average, and breakdowns by season, weekday, long/short, and exit type. The year and month selectors scope the report. Compare total P&L with P&L per trade and check sample counts before interpreting differences.

**Market condition** uses absolute net price movement divided by the high–low range in the strategy’s completed pre-entry window. Up to 30% is balanced, at least 65% is directional, and the middle is mixed. Older historical runs can recover the measure on traded days from stored candles when the full reference window is available. New runs also record it for covered skipped sessions. The price-based measure can suggest accumulation. It cannot establish that buyers were accumulating a position.

**Trades & replay** reports favorable and adverse moves and giveback at exit using modeled fills and complete candles between them. The partial entry and exit candles are excluded, so observed extremes are lower bounds.

**Interest rates** optionally uses a local cache of the effective federal funds rate. Get a FRED API key, then run this from the repository root and refresh Diagnostics. The command prompts for the key privately or uses `QT_FRED_API_KEY`. The local cache is excluded from Git. [FRED API keys](https://fred.stlouisfed.org/docs/api/api_key.html)

```sh
.venv/bin/python -m backend.macro_context
```

The cache uses an ALFRED vintage that was valid by the previous calendar day. Sessions without an eligible observation in the prior 14 days stay unknown. Rate groups are research context and the backtest engine does not use them to generate signals. [Federal Funds Effective Rate](https://fred.stlouisfed.org/series/DFF) · [FRED and ALFRED](https://fred.stlouisfed.org/docs/api/fred/realtime_period.html)

### Run with LEAN

Install the .NET 10 SDK for your machine into `data/lean-runtime/dotnet` and run `sh backend/lean/build-runtime.sh` from the checkout. The helper builds the pinned engine. Initial setup requires GitHub and NuGet access. Set `QT_LEAN_RUNTIME` to use another absolute runtime directory.

Select **LEAN** in Backtest Settings to replay the same Primus strategy and risk settings using the LEAN adapter. The execution notes record the runtime revision. The trade replay displays modeled fill times and any native order-event times. LumiBot is unavailable in the desk for this sub-minute replay.

### Backtest API

- `GET /api/backtests/options` returns available engines, archive contract roots and month estimates, and the strategy catalog/defaults.
- `GET /api/backtests/blueprint` returns the [strategy architecture and implementation spec](docs/strategy-engine-log.md).
- `POST /api/backtests/jobs` accepts `datasetId`, `months`, `engine`, `strategy` (e.g. `nq-opening-structure-shift-v1`), and `settings`. By default, `settings.allowProxy` is false. FastAPI exposes the full schema at `/docs`.
- `POST /api/backtests/{run_id}/holdout` accepts only `months`. The server uses the saved tuning run's settings and archive version and requires each test month to be later than every tuning month. Results use the same jobs and draft-save endpoints.
- `GET /api/backtests/jobs/{id}` reports progress or a failure. Completed jobs create in-memory drafts. Click **Save run** or call `POST /api/backtests/drafts/{id}/save` to keep a draft in SQLite. A restart clears unsaved drafts.
- `GET /api/backtests` lists saved runs. `GET /api/backtests/{id}` returns the saved snapshot and trade log. The trade replay endpoint loads an individual trade’s candles.
- `POST /api/backtests/{id}/monte-carlo` saves the latest simulation. Send `method`, `trials` (100–1,000), `seed`, and `blockSessions` for session-block bootstrap.
- `POST /api/backtests/import` imports closed trades with `closed_at` (ISO 8601 with offset) and `net_pnl` (USD after costs). Optional fields include `symbol` and `reason`. `POST /api/backtests` accepts normalized trades with integer `netPnlCents`.

TradingView Lightweight Charts™
Copyright (с) 2025 TradingView, Inc. https://www.tradingview.com/
