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
.venv/bin/python -m unittest discover -s backend -t . -p "test_*.py" -v
pnpm --dir frontend build
node --experimental-strip-types --test frontend/test/*.test.mjs
```

## Backtests

Open **Backtests → New backtest** and select a strategy, contract and test months. New runs start with MNQ sizing and costs. When using NQ prices with MNQ sizing, the setup identifies both instruments. Open **Data source → Archive options** to change the archive, proxy setting or available engine. Results and Compare identify the price and sizing instruments on proxy runs.

The month picker estimates coverage from archive metadata. The daily replay report distinguishes missing data from a covered session without a trade. Results show the number of selected months and covered sessions, including when the tested months are spread across several years. Percentage-risk sizing uses the account balance and stop distance to calculate whole contracts. A contract cap can reduce the actual position below the risk budget. Fixed-contract sizing is also available. Fees and slippage are configured per contract per side.

With the paired Databento minute archive and the merged NQ seconds archive under `Primus-data`, Primus selects the combined NQ archive for new NQ-price setups. One-minute and longer entries can use a whole session of native minute bars when the corresponding NQ seconds session is missing or incomplete. Sub-minute entries use the seconds archive and its month coverage. **More analysis → Rules & data** records which resolution each session used. **ES** selects native Databento prices and ES contract sizing in the Python runner. Its current archive supports one-minute and longer entries. The NQ/ES SMT profile uses its paired minute dataset.

Primus lists the website's Dukascopy spot coverage in **Overview → Market data** when `spot-dukascopy/dukascopy-replay.db` is present in a data root. That archive contains one-minute bid OHLC for EURUSD, GBPUSD, and XAUUSD. Spot fills and sizing require a spot strategy runner.

The **Run history** sidebar searches by strategy, date, or settings. Select a run to see contract and data checks plus advanced metrics alongside the performance curve. Use **Edit settings** to restore that run’s setup. **Trades & replay** shows the saved candles and modeled timestamps. **Rules & data** records the assumptions and session decisions. Saved QQQ snapshots remain viewable with their original equity-share results.

**Results** keeps the active strategy, exit, dates, prices and sizing visible while you scroll. Use **Inspect day** under the curve for keyboard selection, then **Open replay** for the trade. **Setup** retains edits when you move between views. Refreshing the same tab resumes polling an accepted job. Jobs and unsaved drafts live in the backend process. Save any drafts you want to keep before restarting it.

**Diagnostics** ranks periods with trades and shows the observations behind each period and rolling 20-trade window. Use **Group by** to inspect the recorded reference range in points or the absolute move divided by that range. The display buckets have no effect on signals. A zero-width range has no defined ratio.

**Compare** accepts a draft or saved baseline and shows selected-minus-baseline deltas, including a negative delta for lower drawdown. Changed sessions are matched by New York date and link to either run's replay when candles are recorded. The changed-session count includes only shared covered dates. **Coverage gaps** shows unavailable and untested dates separately, including each one-sided contribution to the full-run difference. Compare, Robustness and Monte Carlo use the full run.

**Market data** shows archive coverage estimates, tick values and the replay calendar. The run's **Rules & data** view records the market roles, data and engine versions, actual missing sessions and their reasons.

**Robustness** reprices recorded fills and quantities with one or two extra ticks per contract per side. Open **Fill samples and costs by setup** to compare entry types or stop widths. Individual replays include a **Fill audit**. The available OHLC archives contain trade bars. To compare a small local quote sample, place a CSV with `timestamp,bid,ask` in `Primus-data/execution-quotes`, such as `NQH5-2025-03-10.csv`. Use the outright and UTC date in the filename and ISO timestamps with offsets in the file. Primus checks for an observation within five seconds at or before the modeled entry.

From a saved exploratory run, choose **More analysis → Robustness → Plan holdout**. Select later months and record a hypothesis, primary metric, threshold and minimum sample. **Lock experiment** saves the baseline, market scope, costs, settings, and data and engine versions. **Run locked test** starts the replay separately. Save its draft to record the outcome in **Portfolio & Lab → Research log**. Choose months you kept out of tuning. CSV imports can be labeled as forward paper results for separate review.

The portfolio simulator checks recorded entries and exits on one clock and uses completed replay bars as open-position marks. The optional shared open-risk cap counts modeled resting orders that eventually filled and initial stop risk on open positions, including modeled round-trip costs. The daily loss cap blocks new exposure after the recorded equity breaches the limit. Legacy close-only records contribute their recorded returns when the open-risk cap is off. Correlations use common covered dates for each pair and the portfolio bootstrap resamples common covered sessions jointly.

**Copy for AI review** in the run actions menu prepares a local Markdown brief from the full selected run and the baseline open in Compare, if any. It includes the largest per-session P&L contributions and excludes raw market data, archive paths, and free-form import notes.

**Backtest Settings → Indicators** offers independent chart and entry-filter controls for both reversal windows. Select a chart overlay or set its maximum signal-close distance to record indicator data. Blank distances turn filters off. VWAP starts at 09:30 New York and weights each one-second `(high + low + close) / 3` by its recorded volume. Each value is known at the trigger candle close. A wholly missing minute or missing volume makes later VWAP unavailable.

Prior-session levels use the previous scheduled regular session on the same outright, from 09:30 New York through the last trade before the scheduled close (normally 16:00, 13:00 on scheduled half days). The close is a trade price rather than the settlement. The engine records the prior high and low, classic pivot `(H + L + C) / 3`, and S1/R1 and S2/R2. A missing minute, degraded prior session, or change of outright at rollover makes the levels unavailable. Replay records the indicator values at the decision, and a required value that is unavailable blocks entry.

**Monte Carlo → Session blocks** resamples covered sessions, including zero-trade days, and preserves within-session trade order for drawdown. Blocks split at unavailable sessions and gaps between selected periods. **Trade shuffle** reshuffles the observed closed trades and keeps ending P&L fixed. The equity paths, percentiles, and drawdown histogram come from the same backend trials. Older simulations can be rerun to display equity paths.

Sharpe and Sortino use covered daily closed-trade P&L, a zero benchmark, and 252-session annualization. Covered no-trade sessions count as zero. The ratios are blank when coverage is unknown or the denominator is undefined.

### HTF Precision

Select **HTF Precision** under **Backtests → New backtest → Strategy**. Append `?view=htf` to the desk address to open the setup or `?view=backtests` to inspect results. Opening either link never submits a job. This research profile uses the Primus Python engine with local Databento data and TradingView Lightweight Charts for display.

New setups start with swing-only sweeps, two or more selected signals, displacement, a 50% limit and a five-minute weekend exit. Choose **Edit settings** to reproduce an earlier experiment. Requests created before these switches existed use no sweep, any one signal, no displacement filter, next-open execution and weekend holds. The original stop and target choices are retained.

1. **Key level** defaults to 4H. Select untouched three-candle FVGs, order blocks, strict swing highs or lows, or any combination. Pivot strength counts closed bars on each side. A first touch consumes the level even outside entry hours. A gap entirely through a zone consumes it without a tap. The order block is the last opposite candle before a directional close beyond its range. Optionally require a close through the last confirmed unbroken key swing, an imbalance during departure, or both. A revisit after departure disqualifies a block still waiting for proof.
2. **Liquidity and invalidation.** A swing sweep requires a breach of at least one tick and a reclaim by the structure close. With **All selected levels**, an OB or FVG also needs a sweep at or after its tap. Use the last unbroken structure low for support or high for resistance known before the tap. A missing reference cannot pass. **No sweep required** restores the original touch rule. Invalidate on a key or structure candle closing beyond the far edge. A wick alone cannot invalidate an unfilled setup. After entry the stop is a live simulated order on one-second prices.
3. **Structure** defaults to 15 minutes. Select any one, at least two or all enabled signals on the same close. For an exact pair, enable only that pair and choose **All selected**. MSS breaks the unbroken swing, IFVG inverts an opposing gap and CISD crosses the opposing sequence open. A directional close must hold the level. With **Displacement + FVG**, the shift body must be at least 60% of its range and 1.25 times the mean absolute body of the preceding ten structure candles by default. Set the multiple to zero to disable the average check. The shift is the middle candle of a directional three-candle gap, verified only at the next contiguous structure close. The entire wick-to-wick leg freezes from the last confirmed pivot through the shift. The extra candle never resizes it.
4. **Entry** defaults to one minute. Choose a percentage of the leg measured low to high in both directions, the near edge of a fresh entry FVG formed after confirmation, or a CISD close. Leg and FVG entries support a resting limit, a reaction close, or the next open after touch. A limit assumes a complete fill at its price on the first qualifying one-second touch. It assumes no queue delay, price improvement or partial fill. If the open precedes an intrasecond fill, the favorable extreme could have occurred before entry. Only the closing price can prove a same-second target in that case. Stops win ties. Reaction mode requires the tap candle or a later entry candle to have a directional body and close back past the tapped price, then fills on the next open. CISD enters on the open after its own close.
5. **Stop loss and take profit** work in either direction. For a known target, choose **Risk-to-reward** with an opposing swing, opposing FVG or the nearest of the two. With 1:3, divide target distance by three and round down to whole ticks for the stop. For a known stop, choose **4H key level** with **Fixed RR**. With 1:3, the target is three times the stop distance, rounded outward to a valid tick. A key-level stop can also use a structural target. In that case the R multiple under **Advanced settings** only supplies the comparison in Performance. Advanced settings also contains the tick buffer, minimum reward filter, direction, timing, session, sizing and costs. Zero affordable contracts or a missing required target prevents entry. The stop budget excludes fees, slippage and gaps.
6. **Session and weekends.** The regular electronic session runs from 18:00 to 17:00 New York time. Both entry exclusions default to 120 minutes. Hold for up to one, two or three sessions. **Close early** blocks new entries and closes positions at the first print at or after the configured weekly cutoff. This uses the final scheduled session of the week, including estimated holiday and shortened closes. **Allow holds** permits weekend exposure within the session cap. A gap through the stop exits at the next available open. A roll, the end of the selected block or the holding limit triggers a final-minute exit. P&L belongs to the exit session.
7. **Review.** Select rows in **Setup explorer** to see individual trades, drawdown and results excluding the biggest trade. These groups reuse recorded fills. **Test one change** copies the full run's months and settings and opens the editor with one change. Review the difference before submission. After completion, Compare opens against the source run if it is still available. Matched alternative targets retain the same entry, stop, size and costs. Rerun to model different trade availability. New records include conservative favorable and adverse excursions in initial R before costs. Unknown paths within fill seconds are excluded. **Setup activity** counts events, including checks while a position is open. Several checks can concern one setup.
8. **Tools.** Jump to a tap, shift, gap confirmation or fill on the chart and toggle key levels and frozen quadrants. Events outside the recorded candles remain in the timeline. **Price & risk preview** uses hypothetical prices and leaves the run untouched. **My setups** stores named rule sets in this browser for this site, excluding months, archive, contract, account, sizing, costs and replay length. Saving a setup and saving a run are separate actions.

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
