import json
import os
import sqlite3
import uuid
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path
from typing import Iterator, Optional

from .models import (
    Account,
    AccountCreate,
    AccountUpdate,
    AuditEvent,
    Bot,
    BotCreate,
    DataSource,
    DataSourceCreate,
    DeskState,
    DeskSummary,
    EventCategory,
    EventSeverity,
    Strategy,
    StrategyCreate,
)

REPO_ROOT = Path(__file__).resolve().parent.parent
DEFAULT_DB_PATH = REPO_ROOT / "data" / "quant_terminal.db"

SUPPORTED_DATA_SUFFIXES = (".dbn.zst", ".dbn", ".parquet", ".csv", ".zst")


class DomainError(Exception):
    def __init__(self, status_code: int, code: str, message: str):
        super().__init__(message)
        self.status_code = status_code
        self.code = code
        self.message = message


def utc_now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")


def make_id(prefix: str) -> str:
    return f"{prefix}_{uuid.uuid4().hex[:8]}"


def _detect_suffix(filename: str) -> Optional[str]:
    lower = filename.lower()
    for suffix in SUPPORTED_DATA_SUFFIXES:
        if lower.endswith(suffix):
            return suffix
    return None


def scan_data_path(raw_path: str) -> tuple[str, str, int, int, list[str], list[str]]:
    expanded = Path(raw_path).expanduser()
    resolved = str(expanded.resolve(strict=False))
    if not expanded.exists():
        return resolved, "path_missing", 0, 0, [], []

    file_count = 0
    total_bytes = 0
    formats: set[str] = set()
    samples: list[str] = []

    if expanded.is_file():
        suffix = _detect_suffix(expanded.name) or expanded.suffix.lower() or "file"
        file_count = 1
        total_bytes = expanded.stat().st_size
        formats.add(suffix)
        samples.append(expanded.name)
        return resolved, "connected", file_count, total_bytes, sorted(formats), samples

    for root, _dirs, files in os.walk(expanded):
        for fname in sorted(files):
            suffix = _detect_suffix(fname)
            if suffix is None:
                continue
            fpath = Path(root) / fname
            try:
                size = fpath.stat().st_size
            except OSError:
                continue
            file_count += 1
            total_bytes += size
            formats.add(suffix)
            if len(samples) < 6:
                try:
                    samples.append(str(fpath.relative_to(expanded)))
                except ValueError:
                    samples.append(fname)

    return resolved, "connected", file_count, total_bytes, sorted(formats), samples


class DeskStore:
    def __init__(self, db_path: Optional[Path] = None):
        env_path = os.environ.get("QT_DB_PATH")
        self.db_path = Path(db_path or env_path or DEFAULT_DB_PATH)
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        self._init_schema()

    @contextmanager
    def _conn(self) -> Iterator[sqlite3.Connection]:
        conn = sqlite3.connect(self.db_path)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA foreign_keys = ON")
        try:
            yield conn
            conn.commit()
        except Exception:
            conn.rollback()
            raise
        finally:
            conn.close()

    def _init_schema(self) -> None:
        with self._conn() as conn:
            conn.execute("PRAGMA journal_mode = WAL")
            conn.executescript(
                """
                CREATE TABLE IF NOT EXISTS accounts (
                    id TEXT PRIMARY KEY,
                    name TEXT NOT NULL,
                    category TEXT NOT NULL,
                    firm TEXT NOT NULL,
                    currency TEXT NOT NULL DEFAULT 'USD',
                    starting_balance REAL NOT NULL,
                    daily_loss_limit REAL,
                    trailing_drawdown_limit REAL,
                    drawdown_mode TEXT NOT NULL DEFAULT 'eod',
                    profit_target REAL,
                    max_contracts INTEGER NOT NULL DEFAULT 1,
                    broker_adapter TEXT NOT NULL DEFAULT 'none',
                    connection_status TEXT NOT NULL DEFAULT 'disconnected',
                    kill_switch TEXT NOT NULL DEFAULT 'armed',
                    current_balance REAL,
                    daily_pnl REAL,
                    notes TEXT NOT NULL DEFAULT '',
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL
                );

                CREATE TABLE IF NOT EXISTS strategies (
                    id TEXT PRIMARY KEY,
                    code TEXT NOT NULL UNIQUE,
                    name TEXT NOT NULL,
                    instruments_json TEXT NOT NULL,
                    timeframe TEXT NOT NULL,
                    direction TEXT NOT NULL,
                    description TEXT NOT NULL DEFAULT '',
                    parameters_json TEXT NOT NULL DEFAULT '{}',
                    status TEXT NOT NULL DEFAULT 'ready',
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL
                );

                CREATE TABLE IF NOT EXISTS bots (
                    id TEXT PRIMARY KEY,
                    code TEXT NOT NULL UNIQUE,
                    name TEXT NOT NULL,
                    account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
                    strategy_id TEXT NOT NULL REFERENCES strategies(id) ON DELETE RESTRICT,
                    symbol TEXT NOT NULL,
                    max_contracts INTEGER NOT NULL DEFAULT 1,
                    max_daily_trades INTEGER,
                    mode TEXT NOT NULL DEFAULT 'backtest_only',
                    status TEXT NOT NULL DEFAULT 'stopped',
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL
                );

                CREATE TABLE IF NOT EXISTS data_sources (
                    id TEXT PRIMARY KEY,
                    name TEXT NOT NULL,
                    provider TEXT NOT NULL DEFAULT 'databento',
                    path TEXT NOT NULL,
                    symbols_json TEXT NOT NULL DEFAULT '[]',
                    schema_type TEXT NOT NULL DEFAULT 'ohlcv-1m',
                    status TEXT NOT NULL DEFAULT 'connected',
                    file_count INTEGER NOT NULL DEFAULT 0,
                    total_bytes INTEGER NOT NULL DEFAULT 0,
                    detected_formats_json TEXT NOT NULL DEFAULT '[]',
                    sample_files_json TEXT NOT NULL DEFAULT '[]',
                    last_scanned_at TEXT,
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL
                );

                CREATE TABLE IF NOT EXISTS audit_events (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    timestamp TEXT NOT NULL,
                    severity TEXT NOT NULL,
                    category TEXT NOT NULL,
                    entity_id TEXT,
                    title TEXT NOT NULL,
                    detail TEXT NOT NULL
                );
                """
            )

    def _log(
        self,
        conn: sqlite3.Connection,
        severity: EventSeverity,
        category: EventCategory,
        title: str,
        detail: str,
        entity_id: Optional[str] = None,
    ) -> None:
        conn.execute(
            """
            INSERT INTO audit_events (timestamp, severity, category, entity_id, title, detail)
            VALUES (?, ?, ?, ?, ?, ?)
            """,
            (utc_now(), severity, category, entity_id, title, detail),
        )

    @staticmethod
    def _row_to_account(row: sqlite3.Row) -> Account:
        return Account(
            id=row["id"],
            name=row["name"],
            category=row["category"],
            firm=row["firm"],
            currency=row["currency"],
            startingBalance=row["starting_balance"],
            dailyLossLimit=row["daily_loss_limit"],
            trailingDrawdownLimit=row["trailing_drawdown_limit"],
            drawdownMode=row["drawdown_mode"],
            profitTarget=row["profit_target"],
            maxContracts=row["max_contracts"],
            brokerAdapter=row["broker_adapter"],
            connectionStatus=row["connection_status"],
            killSwitch=row["kill_switch"],
            currentBalance=row["current_balance"],
            dailyPnl=row["daily_pnl"],
            notes=row["notes"],
            createdAt=row["created_at"],
            updatedAt=row["updated_at"],
        )

    @staticmethod
    def _row_to_strategy(row: sqlite3.Row) -> Strategy:
        return Strategy(
            id=row["id"],
            code=row["code"],
            name=row["name"],
            instruments=json.loads(row["instruments_json"]),
            timeframe=row["timeframe"],
            direction=row["direction"],
            description=row["description"],
            parameters=json.loads(row["parameters_json"]),
            status=row["status"],
            createdAt=row["created_at"],
            updatedAt=row["updated_at"],
        )

    @staticmethod
    def _row_to_bot(row: sqlite3.Row) -> Bot:
        return Bot(
            id=row["id"],
            code=row["code"],
            name=row["name"],
            accountId=row["account_id"],
            strategyId=row["strategy_id"],
            symbol=row["symbol"],
            maxContracts=row["max_contracts"],
            maxDailyTrades=row["max_daily_trades"],
            mode=row["mode"],
            status=row["status"],
            createdAt=row["created_at"],
            updatedAt=row["updated_at"],
        )

    @staticmethod
    def _row_to_data_source(row: sqlite3.Row) -> DataSource:
        return DataSource(
            id=row["id"],
            name=row["name"],
            provider=row["provider"],
            path=row["path"],
            symbols=json.loads(row["symbols_json"]),
            schemaType=row["schema_type"],
            status=row["status"],
            fileCount=row["file_count"],
            totalBytes=row["total_bytes"],
            detectedFormats=json.loads(row["detected_formats_json"]),
            sampleFiles=json.loads(row["sample_files_json"]),
            lastScannedAt=row["last_scanned_at"],
            createdAt=row["created_at"],
            updatedAt=row["updated_at"],
        )

    @staticmethod
    def _row_to_event(row: sqlite3.Row) -> AuditEvent:
        return AuditEvent(
            id=row["id"],
            timestamp=row["timestamp"],
            severity=row["severity"],
            category=row["category"],
            entityId=row["entity_id"],
            title=row["title"],
            detail=row["detail"],
        )

    def get_state(self) -> DeskState:
        with self._conn() as conn:
            accounts = [
                self._row_to_account(r)
                for r in conn.execute("SELECT * FROM accounts ORDER BY created_at ASC").fetchall()
            ]
            strategies = [
                self._row_to_strategy(r)
                for r in conn.execute("SELECT * FROM strategies ORDER BY created_at ASC").fetchall()
            ]
            bots = [
                self._row_to_bot(r)
                for r in conn.execute("SELECT * FROM bots ORDER BY created_at ASC").fetchall()
            ]
            data_sources = [
                self._row_to_data_source(r)
                for r in conn.execute("SELECT * FROM data_sources ORDER BY created_at ASC").fetchall()
            ]
            events = [
                self._row_to_event(r)
                for r in conn.execute(
                    "SELECT * FROM audit_events ORDER BY id DESC LIMIT 100"
                ).fetchall()
            ]

        summary = DeskSummary(
            totalAccounts=len(accounts),
            propAccounts=sum(1 for a in accounts if a.category in ("prop_eval", "prop_funded")),
            personalAccounts=sum(1 for a in accounts if a.category == "personal"),
            latchedKillSwitches=sum(1 for a in accounts if a.killSwitch == "latched"),
            totalBots=len(bots),
            armedBots=sum(1 for b in bots if b.status == "armed"),
            pausedBots=sum(1 for b in bots if b.status == "paused"),
            haltedBots=sum(1 for b in bots if b.status == "halted"),
            totalStrategies=len(strategies),
            connectedDataSources=sum(1 for d in data_sources if d.status == "connected"),
            totalDataFiles=sum(d.fileCount for d in data_sources if d.status == "connected"),
            totalDataBytes=sum(d.totalBytes for d in data_sources if d.status == "connected"),
        )
        return DeskState(
            serverTime=utc_now(),
            summary=summary,
            accounts=accounts,
            strategies=strategies,
            bots=bots,
            dataSources=data_sources,
            events=events,
        )

    # --- Accounts ---

    def create_account(self, payload: AccountCreate) -> Account:
        now = utc_now()
        account_id = make_id("acc")
        with self._conn() as conn:
            conn.execute(
                """
                INSERT INTO accounts (
                    id, name, category, firm, currency, starting_balance,
                    daily_loss_limit, trailing_drawdown_limit, drawdown_mode,
                    profit_target, max_contracts, broker_adapter, connection_status,
                    kill_switch, current_balance, daily_pnl, notes, created_at, updated_at
                ) VALUES (?, ?, ?, ?, 'USD', ?, ?, ?, ?, ?, ?, ?, 'disconnected', 'armed', NULL, NULL, ?, ?, ?)
                """,
                (
                    account_id,
                    payload.name,
                    payload.category,
                    payload.firm,
                    payload.startingBalance,
                    payload.dailyLossLimit,
                    payload.trailingDrawdownLimit,
                    payload.drawdownMode,
                    payload.profitTarget,
                    payload.maxContracts,
                    payload.brokerAdapter,
                    payload.notes,
                    now,
                    now,
                ),
            )
            self._log(
                conn,
                "INFO",
                "ACCOUNT",
                f"Account registered: {payload.name}",
                f"{payload.firm} ({payload.category.replace('_', ' ').upper()}) · Starting capital USD {payload.startingBalance:,.2f} · Max {payload.maxContracts} contracts.",
                entity_id=account_id,
            )
            row = conn.execute("SELECT * FROM accounts WHERE id = ?", (account_id,)).fetchone()
            return self._row_to_account(row)

    def update_account(self, account_id: str, payload: AccountUpdate) -> Account:
        updates = payload.model_dump(exclude_unset=True)
        field_map = {
            "name": "name",
            "category": "category",
            "firm": "firm",
            "startingBalance": "starting_balance",
            "dailyLossLimit": "daily_loss_limit",
            "trailingDrawdownLimit": "trailing_drawdown_limit",
            "drawdownMode": "drawdown_mode",
            "profitTarget": "profit_target",
            "maxContracts": "max_contracts",
            "brokerAdapter": "broker_adapter",
            "notes": "notes",
        }
        with self._conn() as conn:
            existing = conn.execute("SELECT * FROM accounts WHERE id = ?", (account_id,)).fetchone()
            if existing is None:
                raise DomainError(404, "account_not_found", f"Account {account_id} was not found.")
            if updates:
                assignments = [f"{field_map[k]} = ?" for k in updates]
                values = [updates[k] for k in updates]
                assignments.append("updated_at = ?")
                values.append(utc_now())
                values.append(account_id)
                conn.execute(f"UPDATE accounts SET {', '.join(assignments)} WHERE id = ?", values)
                self._log(
                    conn,
                    "INFO",
                    "ACCOUNT",
                    f"Account updated: {updates.get('name', existing['name'])}",
                    "Updated account risk parameters or profile configuration.",
                    entity_id=account_id,
                )
            row = conn.execute("SELECT * FROM accounts WHERE id = ?", (account_id,)).fetchone()
            return self._row_to_account(row)

    def latch_account_kill_switch(self, account_id: str) -> Account:
        now = utc_now()
        with self._conn() as conn:
            existing = conn.execute("SELECT * FROM accounts WHERE id = ?", (account_id,)).fetchone()
            if existing is None:
                raise DomainError(404, "account_not_found", f"Account {account_id} was not found.")
            conn.execute(
                "UPDATE accounts SET kill_switch = 'latched', updated_at = ? WHERE id = ?",
                (now, account_id),
            )
            cur = conn.execute(
                "UPDATE bots SET status = 'halted', updated_at = ? WHERE account_id = ? AND status != 'halted'",
                (now, account_id),
            )
            self._log(
                conn,
                "CRITICAL",
                "RISK",
                f"Emergency stop latched: {existing['name']}",
                f"Kill switch latched on account {existing['name']}. Halted {cur.rowcount} assigned bot(s).",
                entity_id=account_id,
            )
            row = conn.execute("SELECT * FROM accounts WHERE id = ?", (account_id,)).fetchone()
            return self._row_to_account(row)

    def reset_account_kill_switch(self, account_id: str) -> Account:
        now = utc_now()
        with self._conn() as conn:
            existing = conn.execute("SELECT * FROM accounts WHERE id = ?", (account_id,)).fetchone()
            if existing is None:
                raise DomainError(404, "account_not_found", f"Account {account_id} was not found.")
            conn.execute(
                "UPDATE accounts SET kill_switch = 'armed', updated_at = ? WHERE id = ?",
                (now, account_id),
            )
            self._log(
                conn,
                "WARN",
                "RISK",
                f"Kill switch reset: {existing['name']}",
                "Kill switch re-armed by operator. Bots remain halted until explicitly armed.",
                entity_id=account_id,
            )
            row = conn.execute("SELECT * FROM accounts WHERE id = ?", (account_id,)).fetchone()
            return self._row_to_account(row)

    def global_emergency_stop(self) -> int:
        now = utc_now()
        with self._conn() as conn:
            acc_cur = conn.execute(
                "UPDATE accounts SET kill_switch = 'latched', updated_at = ?",
                (now,),
            )
            bot_cur = conn.execute(
                "UPDATE bots SET status = 'halted', updated_at = ?",
                (now,),
            )
            self._log(
                conn,
                "CRITICAL",
                "RISK",
                "GLOBAL EMERGENCY STOP ACTIVATED",
                f"Latched kill switches across {acc_cur.rowcount} account(s) and halted {bot_cur.rowcount} bot(s).",
            )
            return acc_cur.rowcount

    def delete_account(self, account_id: str, force: bool = False) -> None:
        with self._conn() as conn:
            existing = conn.execute("SELECT * FROM accounts WHERE id = ?", (account_id,)).fetchone()
            if existing is None:
                raise DomainError(404, "account_not_found", f"Account {account_id} was not found.")
            bot_count = conn.execute(
                "SELECT COUNT(*) AS cnt FROM bots WHERE account_id = ?", (account_id,)
            ).fetchone()["cnt"]
            if bot_count > 0 and not force:
                raise DomainError(
                    409,
                    "account_has_bots",
                    f"Account '{existing['name']}' has {bot_count} assigned bot(s). Confirm force disconnect to remove them.",
                )
            conn.execute("DELETE FROM accounts WHERE id = ?", (account_id,))
            self._log(
                conn,
                "WARN",
                "ACCOUNT",
                f"Account disconnected: {existing['name']}",
                f"Removed account {existing['name']} ({existing['firm']}) and {bot_count} assigned bot(s).",
                entity_id=account_id,
            )

    # --- Strategies ---

    def create_strategy(self, payload: StrategyCreate) -> Strategy:
        now = utc_now()
        strategy_id = make_id("strat")
        with self._conn() as conn:
            dup = conn.execute("SELECT id FROM strategies WHERE code = ?", (payload.code,)).fetchone()
            if dup is not None:
                raise DomainError(
                    409,
                    "strategy_code_exists",
                    f"Strategy code '{payload.code}' is already registered.",
                )
            conn.execute(
                """
                INSERT INTO strategies (
                    id, code, name, instruments_json, timeframe, direction,
                    description, parameters_json, status, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    strategy_id,
                    payload.code,
                    payload.name,
                    json.dumps(payload.instruments),
                    payload.timeframe,
                    payload.direction,
                    payload.description,
                    json.dumps(payload.parameters),
                    payload.status,
                    now,
                    now,
                ),
            )
            syms = ", ".join(payload.instruments) if payload.instruments else "Unspecified"
            self._log(
                conn,
                "INFO",
                "STRATEGY",
                f"Strategy registered: {payload.code}",
                f"{payload.name} · Instruments: {syms} · Timeframe: {payload.timeframe}.",
                entity_id=strategy_id,
            )
            row = conn.execute("SELECT * FROM strategies WHERE id = ?", (strategy_id,)).fetchone()
            return self._row_to_strategy(row)

    def delete_strategy(self, strategy_id: str, force: bool = False) -> None:
        with self._conn() as conn:
            existing = conn.execute("SELECT * FROM strategies WHERE id = ?", (strategy_id,)).fetchone()
            if existing is None:
                raise DomainError(404, "strategy_not_found", f"Strategy {strategy_id} was not found.")
            bot_count = conn.execute(
                "SELECT COUNT(*) AS cnt FROM bots WHERE strategy_id = ?", (strategy_id,)
            ).fetchone()["cnt"]
            if bot_count > 0 and not force:
                raise DomainError(
                    409,
                    "strategy_in_use",
                    f"Strategy '{existing['code']}' is assigned to {bot_count} bot(s). Confirm removal to detach those bots.",
                )
            if bot_count > 0:
                conn.execute("DELETE FROM bots WHERE strategy_id = ?", (strategy_id,))
            conn.execute("DELETE FROM strategies WHERE id = ?", (strategy_id,))
            self._log(
                conn,
                "WARN",
                "STRATEGY",
                f"Strategy removed: {existing['code']}",
                f"Removed strategy {existing['name']} and {bot_count} linked bot(s).",
                entity_id=strategy_id,
            )

    # --- Bots ---

    def create_bot(self, payload: BotCreate) -> Bot:
        now = utc_now()
        bot_id = make_id("bot")
        with self._conn() as conn:
            dup = conn.execute("SELECT id FROM bots WHERE code = ?", (payload.code,)).fetchone()
            if dup is not None:
                raise DomainError(409, "bot_code_exists", f"Bot code '{payload.code}' already exists.")
            account = conn.execute("SELECT * FROM accounts WHERE id = ?", (payload.accountId,)).fetchone()
            if account is None:
                raise DomainError(404, "account_not_found", "Selected account does not exist.")
            strategy = conn.execute("SELECT * FROM strategies WHERE id = ?", (payload.strategyId,)).fetchone()
            if strategy is None:
                raise DomainError(404, "strategy_not_found", "Selected strategy does not exist.")
            if payload.maxContracts > account["max_contracts"]:
                raise DomainError(
                    400,
                    "contracts_exceed_account_limit",
                    f"Bot max contracts ({payload.maxContracts}) exceeds account limit ({account['max_contracts']}).",
                )
            conn.execute(
                """
                INSERT INTO bots (
                    id, code, name, account_id, strategy_id, symbol,
                    max_contracts, max_daily_trades, mode, status, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'stopped', ?, ?)
                """,
                (
                    bot_id,
                    payload.code,
                    payload.name,
                    payload.accountId,
                    payload.strategyId,
                    payload.symbol,
                    payload.maxContracts,
                    payload.maxDailyTrades,
                    payload.mode,
                    now,
                    now,
                ),
            )
            self._log(
                conn,
                "INFO",
                "BOT",
                f"Bot created: {payload.code} ({payload.name})",
                f"Assigned {strategy['code']} on {payload.symbol} -> {account['name']} (max {payload.maxContracts} ct, mode: {payload.mode}).",
                entity_id=bot_id,
            )
            row = conn.execute("SELECT * FROM bots WHERE id = ?", (bot_id,)).fetchone()
            return self._row_to_bot(row)

    def command_bot(self, bot_id: str, action: str) -> Bot:
        now = utc_now()
        with self._conn() as conn:
            bot = conn.execute("SELECT * FROM bots WHERE id = ?", (bot_id,)).fetchone()
            if bot is None:
                raise DomainError(404, "bot_not_found", f"Bot {bot_id} was not found.")
            account = conn.execute("SELECT * FROM accounts WHERE id = ?", (bot["account_id"],)).fetchone()

            if action == "arm":
                if account["kill_switch"] == "latched":
                    raise DomainError(
                        409,
                        "kill_switch_latched",
                        f"Cannot arm {bot['code']}: kill switch is latched on account '{account['name']}'. Reset the kill switch first.",
                    )
                next_status = "armed"
                severity: EventSeverity = "INFO"
                detail = f"Bot {bot['code']} armed for {bot['symbol']} on {account['name']} ({bot['mode']})."
            elif action == "pause":
                if bot["status"] == "halted":
                    raise DomainError(
                        409,
                        "bot_halted",
                        f"Bot {bot['code']} is halted. Arm it explicitly after verification.",
                    )
                next_status = "paused"
                severity = "WARN"
                detail = f"Bot {bot['code']} paused. New entries are blocked; open risk remains managed."
            elif action == "halt":
                next_status = "halted"
                severity = "WARN"
                detail = f"Bot {bot['code']} halted by operator."
            elif action == "stop":
                next_status = "stopped"
                severity = "INFO"
                detail = f"Bot {bot['code']} stopped cleanly."
            else:
                raise DomainError(400, "invalid_action", f"Unsupported action '{action}'.")

            conn.execute(
                "UPDATE bots SET status = ?, updated_at = ? WHERE id = ?",
                (next_status, now, bot_id),
            )
            self._log(
                conn,
                severity,
                "BOT",
                f"Bot {next_status}: {bot['code']}",
                detail,
                entity_id=bot_id,
            )
            row = conn.execute("SELECT * FROM bots WHERE id = ?", (bot_id,)).fetchone()
            return self._row_to_bot(row)

    def delete_bot(self, bot_id: str) -> None:
        with self._conn() as conn:
            existing = conn.execute("SELECT * FROM bots WHERE id = ?", (bot_id,)).fetchone()
            if existing is None:
                raise DomainError(404, "bot_not_found", f"Bot {bot_id} was not found.")
            conn.execute("DELETE FROM bots WHERE id = ?", (bot_id,))
            self._log(
                conn,
                "WARN",
                "BOT",
                f"Bot disconnected: {existing['code']}",
                f"Removed bot {existing['name']} ({existing['symbol']}).",
                entity_id=bot_id,
            )

    # --- Data Sources ---

    def create_data_source(self, payload: DataSourceCreate) -> DataSource:
        now = utc_now()
        source_id = make_id("data")
        resolved, status, file_count, total_bytes, formats, samples = scan_data_path(payload.path)
        with self._conn() as conn:
            conn.execute(
                """
                INSERT INTO data_sources (
                    id, name, provider, path, symbols_json, schema_type,
                    status, file_count, total_bytes, detected_formats_json,
                    sample_files_json, last_scanned_at, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    source_id,
                    payload.name,
                    payload.provider,
                    resolved,
                    json.dumps(payload.symbols),
                    payload.schemaType,
                    status,
                    file_count,
                    total_bytes,
                    json.dumps(formats),
                    json.dumps(samples),
                    now,
                    now,
                    now,
                ),
            )
            severity: EventSeverity = "INFO" if status == "connected" else "WARN"
            detail = (
                f"Verified {file_count} data file(s) at {resolved}."
                if status == "connected"
                else f"Path not found on disk yet: {resolved}. Re-scan once mounted."
            )
            self._log(
                conn,
                severity,
                "DATA",
                f"Dataset linked: {payload.name}",
                detail,
                entity_id=source_id,
            )
            row = conn.execute("SELECT * FROM data_sources WHERE id = ?", (source_id,)).fetchone()
            return self._row_to_data_source(row)

    def rescan_data_source(self, source_id: str) -> DataSource:
        now = utc_now()
        with self._conn() as conn:
            existing = conn.execute("SELECT * FROM data_sources WHERE id = ?", (source_id,)).fetchone()
            if existing is None:
                raise DomainError(404, "data_source_not_found", f"Data source {source_id} was not found.")
            resolved, status, file_count, total_bytes, formats, samples = scan_data_path(existing["path"])
            conn.execute(
                """
                UPDATE data_sources
                SET path = ?, status = ?, file_count = ?, total_bytes = ?,
                    detected_formats_json = ?, sample_files_json = ?,
                    last_scanned_at = ?, updated_at = ?
                WHERE id = ?
                """,
                (
                    resolved,
                    status,
                    file_count,
                    total_bytes,
                    json.dumps(formats),
                    json.dumps(samples),
                    now,
                    now,
                    source_id,
                ),
            )
            self._log(
                conn,
                "INFO" if status == "connected" else "WARN",
                "DATA",
                f"Dataset rescanned: {existing['name']}",
                f"Status: {status.upper()} · {file_count} file(s) detected.",
                entity_id=source_id,
            )
            row = conn.execute("SELECT * FROM data_sources WHERE id = ?", (source_id,)).fetchone()
            return self._row_to_data_source(row)

    def delete_data_source(self, source_id: str) -> None:
        with self._conn() as conn:
            existing = conn.execute("SELECT * FROM data_sources WHERE id = ?", (source_id,)).fetchone()
            if existing is None:
                raise DomainError(404, "data_source_not_found", f"Data source {source_id} was not found.")
            conn.execute("DELETE FROM data_sources WHERE id = ?", (source_id,))
            self._log(
                conn,
                "WARN",
                "DATA",
                f"Dataset disconnected: {existing['name']}",
                f"Unlinked path {existing['path']} (local files on disk were not modified).",
                entity_id=source_id,
            )

    def clear_audit_log(self) -> None:
        with self._conn() as conn:
            conn.execute("DELETE FROM audit_events")
            self._log(
                conn,
                "INFO",
                "SYSTEM",
                "Audit log cleared",
                "Operator cleared prior desk audit entries.",
            )
