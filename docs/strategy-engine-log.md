# Primus Strategy & Backtest Engine Log

This file is the **source-of-truth architectural log** for adding new trading strategies to **Primus Bot Desk** (`Quant-terminalPM`). Paste the blueprint section below into ChatGPT, Codex, or Gemini whenever building a new strategy so every algo uses its own isolated module instead of mutating or breaking existing strategies.

---

## 1. Architecture Decision Log

### Quadrant rejection-wick strategy

Use a completed Daily ETH or 4-hour candle. Anchor Fibonacci 0 where the wick begins at the candle body and 1 at the wick tip. The bands are 0.21–0.38 and 0.62–0.79. Lower wicks provide long setups and upper wicks provide short setups. Defaults require the wick to span at least 50% of the candle and 10 points. The levels expire after 30 calendar days or a close through the wick tip, and reset on a contract roll or a coverage gap.

Within 09:30–11:30 New York, wait for a band touch followed by selected MSS, CISD, or IFVG confirmation on a 15-second, 30-second, or one-minute close. One minute is the default. Any selected, at least two, and all three modes evaluate that same close. Defaults require a directional candle body of at least 60% of its range and 1.25 times the average body of the previous ten candles on the selected timeframe. Enter on the next candle's first print and place the stop one tick beyond the local confirmation swing. Choose 2R, 3R, or the near edge of the opposite band in the profitable direction. Use one entry per cash session and exit by its scheduled close.

### NQ / ES New York reversal with optional SMT

The setup uses one-minute NQ and ES outrights from the same Databento archive. A sweep takes the corresponding high or low of its own market. **Require SMT** accepts an NQ-led or ES-led sweep when exactly one takes that side in the synchronized minute. **SMT off** also allows both markets to take the same side in that minute. Both modes evaluate the same selected MSS and FVG retest rules. The trade is priced on NQ, with NQ or MNQ sizing and costs, and the fill engine uses conservative one-minute OHLC ordering. Missing paired comparison minutes are shown as unavailable.

New setups default to both macros and **Displacement MSS**. After the sweep minute completes, the one-minute signal candle must open on or inside the last confirmed swing wick and close beyond it. That candle must be the middle of the three-candle FVG. Enter on the first later tap. Classic MSS and Pullback MSS remain selectable for earlier setups. The sweep and entry must occur inside the same selected window, with at most one entry per window. The 09:30–14:00 window remains selectable. The target is 2R or 3R, with optional break-even and a 16:00 time exit. All times are New York.

New paired setups use a midnight New York range and the 09:45–10:15 and 10:45–11:15 macros. Previously recorded setups retain their anchor and window settings. The stop is fixed one tick beyond the NQ wick in the sweep minute, including when ES leads. A pre-entry breach invalidates the setup. The 1% budget changes whole-contract quantity after modeled costs.

### New York macro reversal research runner

New Desk setups use the v3 entry rules. After a sweep, a pullback must confirm a new swing on the selected MSS timeframe. The swing uses the pivot wick, with one completed candle on either side. A candle body must open on or inside that level and close at least one tick beyond it. The break candle is the middle or third candle of a same-direction FVG that spans the broken price. Enter at the near edge on the first later retest before the macro closes.

The running trading-day high and low start at 20:00 New York on the previous evening and include overnight prices. A sweep requires a new running extreme during the 09:50–10:10 or 10:50–11:10 macro. A price gap through the whole FVG cancels the entry. Size whole contracts so the modeled stop and round-trip costs fit within 1% of the configured account size. The stop sits one tick beyond the sweep leg extreme known when the FVG confirms. The target is 2R or 3R with a 16:00 New York time exit. Earlier snapshots can reproduce their original entry and sizing rules.

In **Backtests → New backtest → New York Macro Reversal**, select a one-second archive, months, a macro, an MSS timeframe and a target. Run 2R and 3R separately on the same settings to compare the saved drafts. The desk uses Databento DBN and saves the strategy settings and source archive in each run. The command-line runner also accepts the exported Primus Trader day shards in the directory containing `manifest.json`:

```sh
.venv/bin/python -m backend.nq_macro_reversal /path/to/nq-1s \
  --start 2025-01-06 --end 2025-01-06 --contract MNQ \
  --fee-cents 62 --slip-ticks 1 --output /path/to/new-output-directory
```

The optional break-even trigger moves the stop to the entry price once the trade reaches the configured R multiple. The change takes effect after that one-second bar. For a 3R target, 2R can be used as the trigger. Clearing the setting keeps the initial stop active. Modeled fees and slippage apply to break-even exits.

The command-line runner reproduces the original cash-anchor study. Supply `--london-start`, `--london-end`, and `--london-timezone` to include a separate London reference in that study.

Use identical settings for matched 2R and 3R entries. Net P&L applies the configured contract multiplier and costs. MNQ sizing and costs on NQ prices use a proxy. A time exit models a fill at the last traded second's close during the 15:59 minute. The coverage report identifies early closes and incomplete sessions. Positions for the two macros can overlap.

The command-line exports include trade detail, session coverage, and win rates by reference and target. The final cash-session extreme is an after-close classification and has no role in selecting entries. Verify with `.venv/bin/python -m unittest backend.test_nq_macro_sweeps backend.test_nq_macro_reversal`.

### 2026-12-12 — HTF Precision controls and research

New-run defaults live in the registry. The schema keeps legacy behavior for earlier requests and frozen holdouts. The key book can require a confirmed structural break and/or an imbalance for a block. Sweep references freeze before the touch. Signal counts apply to enabled events on one structure close. Displacement freezes the leg at the shift and defers eligibility until the third candle proves the gap.

Resting orders use the state before the entry bar. A one-second touch may share the fill timestamp. The replay validator permits equality only for a recorded limit at the trigger. Next-open and reaction entries retain strict ordering. All alternative brackets use the same weekly closure rule. Settings, replay traces and activity counts travel with the result. Detailed definitions appear in the README.

Verify with `.venv/bin/python -m unittest backend.test_htf_precision backend.test_htf_research`, `node --test frontend/test/*.test.mjs` on a TypeScript-capable Node release and a production UI build. Keep validation fixtures separate from saved research.

### 2026-12-12 — HTF Precision

The registered `nq-htf-precision-v1` profile has independent `HtfSettings`. The Primus Python runner uses `backend/eth_sessions.py` for session-aligned candles, `backend/htf_signals.py` for the closed-candle state machine, and `backend/htf_precision.py` for sizing, one-second limits, reaction and next-open fills, carried positions and matched target outcomes. The shared bracket scanner accepts ordered prints from successive sessions. Historical HTF records retain the ETH exit session, original UTC timestamp, trigger sequence and alternative exit results. Other profiles retain their original accounting rules.

The editor, reports and chart use the catalog and the replay trace. The README describes rule definitions and limitations. Run `.venv/bin/python -m unittest backend.test_htf_precision` for focused tests on alignment, first touch, confirmation order, both stop methods, fees, rolls and overnight persistence.

### `2026-12-09` — Account risk sizing, optional buying-power cap, LEAN adapter & LumiBot engine slot
- **Account & risk sizing:** Default QQQ settings target `1%` of a `$50,000` reference account (`$500` initial stop risk per trade) via `whole shares = floor(risk budget / stop distance per share)`. Every trade stores its actual `replay.shares` count and up to `10` extra minutes of real post-exit replay bars (`postExitMinutes=10`).
- **Optional buying-power cap (`buyingPowerUsd`):** When omitted/blank (`None`), **no** position-value cap is applied. When set, share count is capped at `floor(buyingPowerUsd / entry_price)` across longs, shorts, and fixed-share sizing.
- **LEAN adapter (`backend/lean_runner.py` + `backend/lean/PrimusReplay.cs`):** Optional local .NET 10 LEAN runner (`data/lean-runtime`, gitignored, verified via `adapter-sha256` against `PrimusReplay.cs`). **Verification scope:** Primus Python computes signals and share counts, exports only the entry-to-cutoff 1-second windows, and `PrimusReplay.cs` replays the bracket exit loop using `NullBuyingPowerModel`, `ConstantFeeModel(0)`, and `PrimusFillModel` (tag-driven fills). Matching results verify local LEAN runtime plumbing and exit-loop parity — *not* independent signal detection or native LEAN `StopMarketOrder`/`LimitOrder` matching. *(Next time `sh backend/lean/build-runtime.sh` is re-run, consider updating `PrimusReplay.cs` to make `ReplayPlan.Target` nullable `decimal?` for targetless strategies and pass `CultureInfo.InvariantCulture` on `ToString("yyyyMMdd")`.)*
- **LumiBot reservation:** Exposed in `/api/backtests/options` as `available=False` and rejected with HTTP `422` for 1-second QQQ runs — reserved cleanly for future strategies operating on minute or daily bars.

### `2026-12-08` — Draft-first backtests (explicit save only)
- **Rule:** Running a backtest NEVER auto-saves into `data/quant_terminal.db`.
- **Implementation:** `BacktestJobs` (`backend/backtest_jobs.py`) stores completed monthly runs in memory as temporary `draft_*` entries (`summary.saved = False`, capped at 48 drafts in memory).
- **User workflow:** Inspect **Performance**, **Trades & replay**, **Monte Carlo** preview, and **Rules & data** first. Click **Save run** (or **Save all** on a multi-month batch) to persist to SQLite, or **Discard** to drop it.
- **Endpoints:**
  - `GET /api/backtests/drafts` — list unsaved draft summaries
  - `GET /api/backtests/drafts/{draft_id}` — inspect full draft detail + candle replay
  - `POST /api/backtests/drafts/{draft_id}/save` — persist one draft to SQLite (`run_*`)
  - `POST /api/backtests/drafts/batch/{batch_id}/save` — persist all drafts in a batch
  - `POST /api/backtests/drafts/{draft_id}/monte-carlo` — preview trade-order shuffle without saving
  - `DELETE /api/backtests/drafts/{draft_id}` and `DELETE /api/backtests/drafts` — discard drafts

### `2026-12-08` — Isolated per-strategy modules + central registry
- **Rule:** Every distinct strategy (e.g., mean reversion vs. momentum breakout vs. VWAP pullback) gets **its own Python module**, **its own version slug**, and **its own entry in `backend/strategy_registry.py`**.
- **Do NOT reuse or mutate `backend/qqq_structure_shift.py`** to build an unrelated strategy (such as a momentum or breakout system). Clicking **Run backtest** on a strategy card launches **that strategy's own isolated runner and parameter profile**.

### `2026-12-08` — Shared 1-second bracket execution model (`backend/execution_model.py`)
- **Rule:** Every strategy reuses `backend/execution_model.py` for entry/stop/target validation, tick rounding, stop buffers, breakeven stops, and exit fills so backtest assumptions stay comparable across strategies.
- **Fixed-point precision:** All prices use Databento nanodollars (`PRICE_SCALE = 10**9`, `CENT_SCALE = 10**7 = $0.01`). Net and gross P&L are stored in exact integer cents.
- **Conservative intrabar fill order (`simulate_bracket_exit`):**
  1. Bar open worse than active stop → fills at `bar.open` (`gap_stop`).
  2. Bar open at/through target → fills at `target_price` (`target`).
  3. Adverse bar extreme touches active stop → fills at `active_stop` (`stop` or `breakeven`). **If both stop and target touch in the same 1-second bar, the stop wins.**
  4. Favorable bar extreme touches target → fills at `target_price` (`target`).
  5. Breakeven stop (`breakeven_at_r`) arms **only after** the current 1-second bar finishes without exiting, effective on subsequent seconds (zero intrabar lookahead).
  6. Unclosed trades exit at the configured cutoff second's open (`timed`).

---

## 2. Registered Strategies

| Strategy ID (slug) | Name | Category | Status | Symbol / Dataset | Module | Entry / Stop / Target |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `qqq-opening-structure-shift-v1` | QQQ Opening Reversal · Structure Shift | `mean_reversion` | `ready` (Web UI) | `QQQ` · `XNAS.ITCH` `ohlcv-1s` | `backend/qqq_structure_shift.py` | Entry: `5s/15s/30s/60s` close past confirmed swing after `09:40` NY (next bar open). Stop: morning extreme, structure swing, or fixed minute candle + optional ¢ buffer + optional breakeven at R. Target: configurable `%` of 10-min opening range (default `50%`), fixed R:R, `09:30` open, or nearest swing. |
| `nq-opening-structure-shift-v1` | NQ / MNQ Opening Reversal · Structure Shift | `mean_reversion` | Ready | `NQ / MNQ` · `GLBX.MDP3` `ohlcv-1s` | `backend/nq_structure_shift.py` | Fades the 09:30–09:40 New York move. Defaults to a 09:40–09:45 entry window and a 09:55 time exit. |
| `nq-1120-structure-shift-v1` | NQ / MNQ 11:20 Reversal · Structure Shift | `mean_reversion` | Ready | `NQ / MNQ` · `GLBX.MDP3` `ohlcv-1s` | `backend/nq_1120_reversal.py` | Fades the 11:10–11:20 New York move. Defaults to an 11:20–11:25 entry window and an 11:35 time exit. Uses the same confirmed swing and one-second execution rules. The fixed-minute stop option uses 11:15 by default. |

*(Add a new row here whenever a new strategy is registered in `backend/strategy_registry.py`. Legacy `backend/opening_reversal.py` CLI script was removed from the active catalog on `2026-12-09`.)*

---

## 3. Hard Repository Rules (Never Violate)

1. **Python 3.9 compatibility:** Use `Optional[X]` and `Union[X, Y]` from `typing`. Never write `X | None` syntax.
2. **Pydantic strict models:** `BacktestModel` uses `strict=True, frozen=True, extra="forbid", allow_inf_nan=False`. Always serialize optional parameters with `settings.model_dump(exclude_none=True)` when putting them into `StrategySnapshot.parameters` (which rejects `None` values).
3. **Zero fake data or synthetic bars:** Keep Databento `.dbn.zst` files outside Git (`~/Documents/Primus-data`). Never forward-fill empty seconds with synthetic prices. Mark missing windows/cutoffs as `outcome="unavailable"` and valid no-trade days as `outcome="skipped"`.
4. **Backward compatibility:** Never change defaults or remove fields needed to deserialize existing rows in `data/quant_terminal.db`.
5. **No auto-saving:** Runners return `list[BacktestCreate]` only; `BacktestJobs` handles draft storage and explicit user saves.

---

## 4. Shared Execution API (`backend/execution_model.py`)

```python
from backend.execution_model import (
    CENT_SCALE,            # 10**7 (1 cent in Databento nanodollars)
    ExitConfig,            # ExitConfig(cutoff_second, cutoff_label, breakeven_at_r=None)
    ExitOutcome,           # ExitOutcome(second, price, kind, reason)
    TradePlan,             # TradePlan(side, signal_second, entry_second, entry_price, stop_price, target_price, ...)
    apply_stop_buffer,     # apply_stop_buffer(raw_stop, side, buffer_cents) -> int
    compute_range_target,  # compute_range_target(range_low, range_high, side, percent) -> int
    round_cent_away,       # round_cent_away(exact_decimal, side) -> int
    round_cent_nearest,    # round_cent_nearest(exact_decimal) -> int
    simulate_bracket_exit, # simulate_bracket_exit(seconds, plan, config) -> ExitOutcome
    validate_bracket,      # validate_bracket(side, entry_price, stop_price, target_price, stop_label) -> str
)
```

---

## 5. How to Add a New Strategy (e.g. Momentum / Breakout)

1. **Create an isolated module**, e.g. `backend/qqq_momentum.py`, implementing:
   ```python
   def run_request(
       path: Path,
       request: HistoricalRunRequest,
       batch_id: str,
       progress: Callable[[int, int], None],
   ) -> list[BacktestCreate]: ...
   ```
   Use `backend/historical_bars.py` (`read_bars`, `Bar`, `NY`, `PRICE_SCALE`, `epoch`), `backend/equity_calendar.py` (`session_close`), and `backend/execution_model.py` (`TradePlan`, `validate_bracket`, `simulate_bracket_exit`).
2. **Define its own Pydantic settings model** (do not overload `OpeningSettings` with unrelated parameters if the strategy has a different structure).
3. **Register it in `backend/strategy_registry.py`** with a unique slug (e.g. `qqq-opening-momentum-v1`), `category="momentum"`, `status="ready"`, `runnable=True`, `runner=run_qqq_momentum`, and its own `runnerKind` / UI form in `frontend/src/components/BacktestSettings.tsx`.
4. **Update this log (`docs/strategy-engine-log.md`)** and add unit tests in `backend/test_backtests.py` covering entry confirmation, stop/target ordering, skip vs unavailable sessions, and cost deductions.

*(External script option: Any standalone Python script can also push completed results via `POST /api/backtests` using `BacktestCreate` JSON with integer `netPnlCents`, or export a CSV with `closed_at` ISO-8601 + timezone, `net_pnl` USD, optional `symbol` and `reason`, and import via the UI.)*

---

## 6. Copy-Paste Prompt for ChatGPT / External AI

```text
I use a local Python 3.9 + FastAPI + React backtest desk called Primus Bot Desk (repo: Quant-terminalPM).
Build a NEW, COMPLETELY SEPARATE strategy module — do NOT modify backend/qqq_structure_shift.py.

Follow these strict repository rules:
1. Python 3.9 typing only (use Optional[X] and Union[X, Y], NEVER X | None).
2. Put the new strategy in its own file: backend/<strategy_name>.py with its own unique version slug (<symbol>-<name>-v1).
3. Reuse backend/execution_model.py (TradePlan, ExitConfig, validate_bracket, simulate_bracket_exit, apply_stop_buffer, round_cent_away, round_cent_nearest) and backend/historical_bars.py (Bar, NY, PRICE_SCALE=10**9, epoch, read_bars).
4. Conservative 1-second fill rules: gap_stop fills at worse bar.open; stop beats target if both touch in the same second; breakeven arms only after the current second closes; no lookahead; never forward-fill missing seconds.
5. Return list[BacktestCreate] from run_request(path, request, batch_id, progress) — NEVER auto-save to SQLite (BacktestJobs stores runs as unsaved drafts until I click Save).
6. Use integer cents for grossPnlCents and netPnlCents, and pass **settings.model_dump(exclude_none=True) into StrategySnapshot.parameters.
7. Include registration code for backend/strategy_registry.py, a dedicated preset + defaults, and unittest unit tests covering entry timing, no-lookahead, stop-before-target ordering, skip vs unavailable sessions, and fees/slippage.

Strategy idea I want you to design and code:
[DESCRIBE YOUR STRATEGY HERE — symbol, session window, entry trigger, stop rule, target rule, filters, time exit]
```
