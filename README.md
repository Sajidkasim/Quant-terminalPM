# Quant Terminal PM

An institutional futures portfolio, bot orchestration, and Databento dataset management desk built with **FastAPI**, **SQLite**, and **React + TypeScript**.

Zero simulated prices, zero demo accounts, zero fake P&L — all accounts, strategies, bots, and local Databento datasets are real user-managed records persisted in SQLite (`data/quant_terminal.db`).

## Run Locally (macOS)

Launch the entire terminal (API + institutional UI) with **one single command**:

```sh
.venv/bin/python -m uvicorn backend.main:app --host 127.0.0.1 --port 8010
```

Open **http://127.0.0.1:8010** in your browser. Interactive OpenAPI docs are available at **http://127.0.0.1:8010/docs**.

*(Optional React/Vite dev server if Node.js & pnpm are installed: `pnpm --dir frontend dev`.)*

## Core Capabilities

- **Prop & Personal Accounts (`02 Accounts`)**: Add, filter, and disconnect `Prop Eval`, `Prop Funded`, and `Personal` futures accounts with daily loss limits, EOD/intraday trailing drawdown rules, profit targets, contract caps, and per-account kill switches.
- **Bot Fleet (`03 Bot Fleet`)**: Bind strategies to accounts with contract and daily trade caps. Arm, Pause, Halt, or Disconnect individual bots, or trigger **Global Emergency Stop** from the top command strip.
- **Strategy Registry (`04 Strategies`)**: Register futures strategies with target tickers (`NQ`, `MNQ`, `ES`, `MES`, `YM`, `RTY`, `GC`, `CL`, etc.), granularity, direction, and key/value parameters.
- **Databento Datasets (`05 Data & Backtest`)**: Connect local Databento folders or files (`.dbn`, `.dbn.zst`, `.parquet`, `.csv`), verify actual file counts and sizes read-only on disk, re-scan anytime, and disconnect without touching files.
- **Audit Ledger (`06 Audit Ledger`)**: Full UTC-timestamped operator and risk event log stored in SQLite.

## Verification

```sh
.venv/bin/python -m unittest discover -s backend -p "test_*.py"
pnpm --dir frontend build
```
