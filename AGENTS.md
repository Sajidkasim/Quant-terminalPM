# Primus Bot Desk

The current project is a standalone, local futures configuration and dataset desk. The README and FastAPI’s generated OpenAPI schema describe its API. Build the React UI before serving it with FastAPI. Keep market data on disk outside the repo. The first backtest should validate one real historical session before adding more strategies or execution.

When implementing a strategy, check record correctness with automated tests or a limited smoke run. The user runs research backtests. Start broader runs only when explicitly requested.

The earlier Quant Terminal PM broker contract below is a separate draft kept for reference. Its workflow and endpoints do not govern Primus Bot Desk.

---

# Quant Terminal PM

## v1 delivery order

1. Draft the three dashboard views, API examples, and shared trading state in `docs/api-contract.json`.
2. Ask Gemini to audit account-level risk, lifecycle transitions, order ownership, and restart recovery. Resolve material findings before locking the contract.
3. Commit the audited contract and agent guidance to `main`. Record the commit SHA in each implementation branch.
4. Codex owns the LumiBot + Databento backend. Antigravity owns the dashboard. Both start from the same contract commit and coordinate contract changes through `main`.
5. Claude Code verifies the shared risk gate, Pause, bot Flatten, account Emergency Stop, partial fills, and restart without duplicate broker orders.

## v1 scope

- Account & Risk Bar shows balance, daily P&L versus its loss limit, trailing drawdown buffer, and kill-switch status.
- Bots Panel shows the lifecycle state, active strategy, and open position, with Start, Pause, and Flatten actions. It also shows when a command is pending or needs attention.
- Activity Feed shows recent signals, orders, fills, and errors. Use paper trading for the first end-to-end loop.

## Backend invariants

- One persistent coordinator owns order admission per broker account. It applies risk checks across every bot, including outstanding entry reservations, and persists reservations atomically with order intents before submission. An account without current risk inputs or with unresolved broker state blocks exposure-increasing orders. Protective exits and emergency reduction remain available when broker state allows them to be sized safely.
- Pause blocks new entries immediately and cancels working entry orders. It continues to manage existing stops and targets, including any fills that race with entry cancellation.
- Bot Flatten blocks that bot's entries, cancels its working orders, and market-closes its verified remaining position. Account Emergency Stop latches the kill switch and halts all bots, cancels all account orders, and market-closes all verified account exposure. Both re-read positions after cancellation and verify completion against the broker. If the market is closed, the broker is unreachable, or ownership is unresolved, surface the unfinished command and keep entries blocked. Emergency Stop requires a separate operator reset after reconciliation and restored risk eligibility. Reset leaves bots halted until a separate Start.
- A position and its entry reservations belong to one bot per account and canonical instrument. Reserve ownership before submission and keep it until exposure is zero and all relevant orders are terminal. A broker position with no verified owner blocks entries for the account pending reconciliation. Only account Emergency Stop can close unattributed exposure. Use a dedicated paper account for v1.
- Persist commands, bot states, ownership, order intents, broker IDs, fills, and the kill-switch latch in SQLite. For each order intent persist a stable broker client order ID before any network call. On startup, block entries and reconcile working orders, recent executions, and positions. After an ambiguous submission, look up the client order ID. Resubmit with that same ID only if the broker guarantees idempotency for the retry window. Otherwise stop automated entry and flag the unresolved intent. Replay fills by broker execution ID and account so each is applied once.
- Require an authenticated operator for control commands. Keep broker credentials server-side. The first broker adapter must demonstrate working-order, execution, and position reconciliation and a documented client-order-ID strategy in paper trading.
