# Primus Strategy & Backtest Engine Log

This file is the **source-of-truth architectural log** for adding new trading strategies to **Primus Bot Desk** (`Quant-terminalPM`). Paste the blueprint section below into ChatGPT, Codex, or Gemini whenever building a new strategy so every algo uses its own isolated module instead of mutating or breaking existing strategies.

---

## 1. Architecture Decision Log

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
