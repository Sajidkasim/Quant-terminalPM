# Primus Bot Desk

A standalone React and FastAPI dashboard for the **NQ London Sweep & Reclaim with ES confirmation** paper demo. All prices, account values, and fills are simulated.

## Run on macOS

Use Python 3.9+, Node.js 22.13+, and pnpm 11. With Homebrew, install missing tools with `brew install python node pnpm`. Run these commands from the repo root in separate terminals.

**Terminal 1 · API**

```sh
python3 -m venv .venv
.venv/bin/python -m pip install -r backend/requirements.txt
.venv/bin/python -m uvicorn backend.main:app --host 127.0.0.1 --port 8000
```

**Terminal 2 · dashboard**

```sh
pnpm --dir frontend install --frozen-lockfile
pnpm --dir frontend dev
```

Open [Primus Bot Desk](http://127.0.0.1:5173). The API keeps one in-memory session shared by browser tabs on this machine. Use one Uvicorn worker. Restarting FastAPI resets the session.

## Try the replay

- **Replay demo** resets the paper account and starts the bot. A ten-observation session runs at one observation every two seconds. The dashboard polls FastAPI every half-second and shows events oldest first.
- **Start** and **Resume** enable new entries without resetting the session. **Pause new entries** blocks new entries and discards a signal waiting for a fill. Open positions continue to update and exit at their simulated targets or stops.
- **Flatten Position** closes the open position at its latest simulated mark, books realized P&L, and pauses entries. Repeating a flatten request cannot book a second trade.
- To exercise the paused path, click **Pause new entries** after the entry fill at about 10 seconds. The second eligible setup is ignored at about 16 seconds while the position remains open. The simulated target closes it at about 18 seconds, unless you flatten first.

The first setup is skipped because ES had crossed its London low in that setup window. For the taken setup, the bot buys one NQ contract at 21,450.25, marks open P&L at +$60 and +$120, and realizes +$160 at the target. Operator actions add events immediately.

## API and core models

The frontend makes same-origin requests through Vite's `/api` proxy. See the [interactive FastAPI reference](http://127.0.0.1:8000/docs) and [generated OpenAPI schema](http://127.0.0.1:8000/openapi.json). The separate broker-oriented draft remains in `docs/api-contract.json`.

| Method and route | HTTP 200 response |
| --- | --- |
| `GET /api/state` | Current snapshot |
| `POST /api/bot/start` | Snapshot with bot status `RUNNING` |
| `POST /api/bot/pause` | Snapshot with bot status `PAUSED` |
| `POST /api/account/flatten` | Paused snapshot with a flat account |
| `POST /api/demo/replay` | Reset snapshot with bot status `RUNNING` and replay status `PLAYING` |

All routes use the same snapshot shape. POSTs take no body. **Strategy** defines the instruments and strategy parameters. **Bot** references the strategy and account by ID and owns its `IDLE`, `RUNNING`, or `PAUSED` status, risk settings, and last activity timestamp. **Account** owns the paper balance, P&L, and current position. **Replay** carries the playback state and simulated UTC clock. Activity events carry a sequence ID, timestamp, reason, and `SIGNAL`, `FILL`, `SKIPPED`, or `SYSTEM` kind.

Example `GET /api/state` during a paused replay, with the recent event shown.

```json
{
  "mode": "paper_demo",
  "strategy": {
    "id": "london-reclaim",
    "name": "NQ London Sweep & Reclaim with ES confirmation",
    "parameters": {"instrument": "NQ", "confirmationInstrument": "ES", "pointValue": 20, "targetPoints": 8, "stopPoints": 6}
  },
  "bot": {
    "id": "primus-01",
    "name": "Primus 01",
    "strategyId": "london-reclaim",
    "accountId": "paper-01",
    "status": "PAUSED",
    "riskSettings": {"maxContracts": 1},
    "lastActivity": "2025-02-12T09:22:00Z"
  },
  "account": {
    "id": "paper-01",
    "name": "Paper Futures - 50K Demo",
    "currency": "USD",
    "balance": 50000,
    "realizedPnl": 0,
    "unrealizedPnl": 120,
    "sessionPnl": 120,
    "position": {"symbol": "NQ", "direction": "LONG", "contracts": 1, "entryPrice": 21450.25, "markPrice": 21456.25, "pointValue": 20, "unrealizedPnl": 120}
  },
  "replay": {"status": "PLAYING", "clock": "2025-02-12T09:22:00Z"},
  "events": [{
    "id": 9,
    "timestamp": "2025-02-12T09:22:00Z",
    "kind": "SKIPPED",
    "title": "Signal ignored",
    "reason": "Signal ignored: Bot is paused for new entries (existing position remains open)."
  }]
}
```

Example fields from the `POST /api/account/flatten` response at that mark.

```json
{
  "bot": {"status": "PAUSED"},
  "account": {"balance": 50120, "realizedPnl": 120, "unrealizedPnl": 0, "sessionPnl": 120, "position": null}
}
```

## Replay provider and checks

[EventProvider](backend/provider.py) opens a new chronological UTC stream of session boundaries, London range levels, setup windows, and executable price marks. The [engine](backend/replay.py) evaluates the reclaim and ES confirmation, fills an eligible entry at the next mark, and updates simulated P&L. A historical adapter can align local NQ and ES bars from Databento DBN or Parquet and produce those same observations. The dashboard consumes the snapshot API.

```sh
.venv/bin/python -m unittest backend.test_replay
pnpm --dir frontend build
```
