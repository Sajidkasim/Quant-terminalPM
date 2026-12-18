import json
import os
import sqlite3
import uuid
from collections import OrderedDict
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path
from threading import BoundedSemaphore, Lock
from typing import Iterator, Optional, Union

from zstandard import ZstdCompressor, ZstdDecompressor

from .backtests import (
    BacktestCreate, BacktestDetail, ReplayMetadata, RunSummary, SimulationResult, TradeReplay,
    build_backtest_detail, performance, summarize_run_settings, snapshot_labels,
)
from .datasets import DatasetPathError, Scan, scan_data_path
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

SCAN_SLOT = BoundedSemaphore(1)


class DomainError(Exception):
    def __init__(self, status_code: int, code: str, message: str):
        super().__init__(message)
        self.status_code = status_code
        self.code = code
        self.message = message


def utc_now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")


def make_id(prefix: str) -> str:
    return f"{prefix}_{uuid.uuid4().hex}"


COMPRESS_THRESHOLD_BYTES = 262_144  # Compress run_json blobs > 256 KB with Zstd
ZSTD_MAGIC = b"\x28\xb5\x2f\xfd"


def _encode_run_json(text: str) -> Union[str, bytes]:
    raw = text.encode("utf-8")
    if len(raw) <= COMPRESS_THRESHOLD_BYTES:
        return text
    return ZstdCompressor(level=3).compress(raw)


def _decode_run_json(value: Union[str, bytes, bytearray, memoryview]) -> str:
    if isinstance(value, str):
        return value
    raw = bytes(value)
    if raw.startswith(ZSTD_MAGIC):
        return ZstdDecompressor().decompress(raw).decode("utf-8")
    return raw.decode("utf-8")


class DeskStore:
    def __init__(self, db_path: Optional[Path] = None, data_roots: Optional[tuple[Path, ...]] = None):
        env_path = os.environ.get("QT_DB_PATH")
        self.db_path = Path(db_path or env_path or DEFAULT_DB_PATH)
        configured = os.environ.get("QT_DATA_ROOTS")
        if data_roots is None:
            data_roots = tuple(Path(root) for root in configured.split(os.pathsep) if root) if configured else (
                Path.home() / "Documents" / "Primus-data",
            )
        self.data_roots = tuple(root.expanduser().resolve() for root in data_roots)
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        self._replay_cache_lock = Lock()
        self._replay_cache: "OrderedDict[str, list[dict]]" = OrderedDict()
        self._init_schema()

    @contextmanager
    def _conn(self, write: bool = True, transaction: bool = True) -> Iterator[sqlite3.Connection]:
        conn = sqlite3.connect(self.db_path, timeout=1.0)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA foreign_keys = ON")
        try:
            if transaction:
                conn.execute("BEGIN IMMEDIATE" if write else "BEGIN")
            yield conn
            conn.commit()
        except sqlite3.IntegrityError as exc:
            conn.rollback()
            raise DomainError(409, "constraint_conflict", "The operation conflicts with a stored record.") from exc
        except sqlite3.OperationalError as exc:
            conn.rollback()
            if "locked" in str(exc).lower() or "busy" in str(exc).lower():
                raise DomainError(503, "database_busy", "The desk database is busy. Try again shortly.") from exc
            raise
        except Exception:
            conn.rollback()
            raise
        finally:
            conn.close()

    def _init_schema(self) -> None:
        with self._conn(transaction=False) as conn:
            conn.execute("PRAGMA journal_mode = WAL")
            conn.executescript(
                """
                BEGIN IMMEDIATE;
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
                COMMIT;
                """
            )

        self._migrate()

    def _migrate(self) -> None:
        with self._conn() as conn:
            version = conn.execute("PRAGMA user_version").fetchone()[0]
            if version < 1:
                conn.execute("ALTER TABLE data_sources ADD COLUMN scan_detail TEXT NOT NULL DEFAULT ''")
                conn.execute(
                    "UPDATE data_sources SET status = 'discovered', scan_detail = 'Rescan to check headers.' "
                    "WHERE status = 'connected'"
                )
                conn.execute("CREATE INDEX IF NOT EXISTS bots_account_id ON bots(account_id)")
                conn.execute("CREATE INDEX IF NOT EXISTS bots_strategy_id ON bots(strategy_id)")
                conn.execute("CREATE TABLE IF NOT EXISTS desk_settings (key TEXT PRIMARY KEY, value INTEGER NOT NULL)")
                conn.execute("UPDATE bots SET status = 'halted' WHERE status != 'halted' AND account_id IN "
                             "(SELECT id FROM accounts WHERE kill_switch = 'latched')")
                conn.execute("UPDATE bots SET status = 'halted' WHERE mode != 'backtest_only' AND status IN ('armed', 'paused')")
                conn.execute("PRAGMA user_version = 1")
            if version < 2:
                conn.execute("""
                    CREATE TABLE IF NOT EXISTS backtest_runs (
                        id TEXT PRIMARY KEY,
                        created_at TEXT NOT NULL,
                        summary_json TEXT NOT NULL,
                        run_json TEXT NOT NULL,
                        simulation_json TEXT
                    )
                """)
                conn.execute("PRAGMA user_version = 2")
            if version < 3:
                conn.execute("""
                    CREATE TABLE IF NOT EXISTS frozen_experiments (
                        id TEXT PRIMARY KEY,
                        locked_at TEXT NOT NULL,
                        plan_json TEXT NOT NULL,
                        result_run_id TEXT,
                        result_json TEXT
                    )
                """)
                conn.execute("PRAGMA user_version = 3")


    def _scan(self, path: str, provider: str, schema: str, symbols: list[str]) -> Scan:
        if not SCAN_SLOT.acquire(blocking=False):
            raise DomainError(503, "scan_busy", "Another dataset scan is running. Try again shortly.")
        try:
            return scan_data_path(path, self.data_roots, provider, schema, symbols)
        except DatasetPathError as exc:
            raise DomainError(422, "invalid_data_path", str(exc)) from exc
        finally:
            SCAN_SLOT.release()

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
            scanDetail=row["scan_detail"],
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
        with self._conn(write=False) as conn:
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
                    "SELECT * FROM audit_events WHERE id > COALESCE("
                    "(SELECT value FROM desk_settings WHERE key = 'audit_visible_after'), 0) "
                    "ORDER BY id DESC LIMIT 100"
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
            connectedDataSources=sum(1 for d in data_sources if d.status in ("discovered", "header_verified")),
            totalDataFiles=sum(d.fileCount for d in data_sources if d.status in ("discovered", "header_verified")),
            totalDataBytes=sum(d.totalBytes for d in data_sources if d.status in ("discovered", "header_verified")),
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
            updates = {key: value for key, value in updates.items() if value != existing[field_map[key]]}
            if updates:
                drawdown_mode = updates.get("drawdownMode", existing["drawdown_mode"])
                drawdown_limit = updates.get("trailingDrawdownLimit", existing["trailing_drawdown_limit"])
                if {"drawdownMode", "trailingDrawdownLimit"} & updates.keys() and drawdown_mode == "none" and drawdown_limit is not None:
                    raise DomainError(422, "invalid_drawdown", "Choose a drawdown mode when setting a trailing limit.")
                assignments = [f"{field_map[k]} = ?" for k in updates]
                values = [updates[k] for k in updates]
                assignments.append("updated_at = ?")
                changed_at = utc_now()
                values.extend((changed_at, account_id))
                conn.execute(f"UPDATE accounts SET {', '.join(assignments)} WHERE id = ?", values)
                cap = updates.get("maxContracts")
                if cap is not None:
                    halted = conn.execute(
                        "UPDATE bots SET status = 'halted', updated_at = ? "
                        "WHERE account_id = ? AND max_contracts > ? AND status IN ('armed', 'paused')",
                        (changed_at, account_id, cap),
                    ).rowcount
                    if halted:
                        self._log(conn, "WARN", "RISK", "Bots halted after account cap changed",
                                  f"Halted {halted} bot(s) above the new account cap.", entity_id=account_id)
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
            if existing["kill_switch"] == "latched":
                return self._row_to_account(existing)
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
            if existing["kill_switch"] == "armed":
                return self._row_to_account(existing)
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
            self._require_inactive_bots(conn, "account_id", account_id)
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
                self._require_inactive_bots(conn, "strategy_id", strategy_id)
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

    @staticmethod
    def _require_inactive_bots(conn: sqlite3.Connection, field: str, entity_id: str) -> None:
        if conn.execute(
            f"SELECT 1 FROM bots WHERE {field} = ? AND status IN ('armed', 'paused') LIMIT 1", (entity_id,)
        ).fetchone():
            raise DomainError(409, "bot_active", "Halt or stop the active bot configuration before disconnecting it.")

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
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
                    "halted" if account["kill_switch"] == "latched" else "stopped",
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

            commands: dict[str, tuple[str, EventSeverity, str]] = {
                "arm": ("armed", "INFO", "Configuration armed for research."),
                "pause": ("paused", "WARN", "Configuration paused."),
                "halt": ("halted", "WARN", "Configuration halted."),
                "stop": ("stopped", "INFO", "Configuration stopped."),
            }
            if action not in commands:
                raise DomainError(400, "invalid_action", "Unsupported bot action.")
            next_status, severity, detail = commands[action]
            current = bot["status"]
            if account["kill_switch"] == "latched" and action != "halt":
                raise DomainError(409, "kill_switch_latched", "Unlock the account before changing this bot.")
            if action == "arm":
                if bot["mode"] != "backtest_only":
                    raise DomainError(409, "execution_unavailable", "Paper and live execution require a verified broker runner.")
                strategy = conn.execute("SELECT * FROM strategies WHERE id = ?", (bot["strategy_id"],)).fetchone()
                if strategy["status"] != "ready" or bot["symbol"] not in json.loads(strategy["instruments_json"]):
                    raise DomainError(409, "strategy_not_ready", "Arming requires a ready strategy that declares the bot symbol.")
                if bot["max_contracts"] > account["max_contracts"]:
                    raise DomainError(409, "contracts_exceed_account_limit", "The bot exceeds the current account contract cap.")
            elif action == "pause" and current not in ("armed", "paused"):
                raise DomainError(409, "invalid_bot_transition", "Only an armed configuration can be paused.")
            elif action == "stop" and current == "halted":
                raise DomainError(409, "invalid_bot_transition", "A halted configuration must be explicitly re-armed.")
            if current == next_status:
                return self._row_to_bot(bot)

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
            self._require_inactive_bots(conn, "id", bot_id)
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

    def create_data_source(self, payload: DataSourceCreate, check: bool = False) -> DataSource:
        source_id = make_id("data")
        scan = self._scan(payload.path, payload.provider, payload.schemaType, payload.symbols)
        if check and scan.status not in ("header_verified", "discovered"):
            raise DomainError(422, "dataset_unusable", scan.detail)
        symbols = payload.symbols or sorted(scan.symbols)
        schema = scan.schema or payload.schemaType
        now = utc_now()
        with self._conn() as conn:
            if check:
                existing = conn.execute("SELECT * FROM data_sources WHERE path = ? AND schema_type = ?",
                                        (str(scan.path), schema)).fetchone()
                if existing is not None:
                    raise DomainError(409, "dataset_exists", "This dataset is already on your desk. Use Rescan on its card.")
            conn.execute(
                """INSERT INTO data_sources (
                    id, name, provider, path, symbols_json, schema_type, status,
                    file_count, total_bytes, detected_formats_json, sample_files_json,
                    scan_detail, last_scanned_at, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                (source_id, payload.name, payload.provider, str(scan.path), json.dumps(symbols),
                 schema, scan.status, scan.files, scan.size, json.dumps(sorted(scan.formats)),
                 json.dumps(scan.samples), scan.detail, now, now, now),
            )
            self._log(conn, "INFO", "DATA", f"Dataset linked: {payload.name}", scan.detail, entity_id=source_id)
            row = conn.execute("SELECT * FROM data_sources WHERE id = ?", (source_id,)).fetchone()
            return self._row_to_data_source(row)

    def rescan_data_source(self, source_id: str) -> DataSource:
        with self._conn(write=False) as conn:
            existing = conn.execute("SELECT * FROM data_sources WHERE id = ?", (source_id,)).fetchone()
        if existing is None:
            raise DomainError(404, "data_source_not_found", f"Data source {source_id} was not found.")
        scan = self._scan(existing["path"], existing["provider"], existing["schema_type"],
                          json.loads(existing["symbols_json"]))
        now = utc_now()
        with self._conn() as conn:
            update = conn.execute(
                """UPDATE data_sources
                SET path = ?, status = ?, file_count = ?, total_bytes = ?, detected_formats_json = ?,
                    sample_files_json = ?, scan_detail = ?, last_scanned_at = ?, updated_at = ?
                WHERE id = ?""",
                (str(scan.path), scan.status, scan.files, scan.size, json.dumps(sorted(scan.formats)),
                 json.dumps(scan.samples), scan.detail, now, now, source_id),
            )
            if not update.rowcount:
                raise DomainError(404, "data_source_not_found", "The dataset was disconnected during the scan.")
            self._log(conn, "INFO", "DATA", f"Dataset rescanned: {existing['name']}", scan.detail, entity_id=source_id)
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
            conn.execute(
                "INSERT OR REPLACE INTO desk_settings (key, value) "
                "SELECT 'audit_visible_after', COALESCE(MAX(id), 0) FROM audit_events"
            )
            self._log(
                conn,
                "INFO",
                "SYSTEM",
                "Audit view cleared",
                "Prior audit records are retained in SQLite.",
            )

    def save_backtest(self, payload: BacktestCreate) -> BacktestDetail:
        return self.save_backtests([payload])[0]

    def save_backtests(self, payloads: list[BacktestCreate]) -> list[BacktestDetail]:
        prepared = []
        details = []
        now = utc_now()
        for payload in payloads:
            run, detail = build_backtest_detail(payload, make_id("run"), now, saved=True)
            prepared.append((detail, _encode_run_json(run.model_dump_json())))
            details.append(detail)
        with self._conn() as conn:
            for detail, run_blob in prepared:
                summary = detail.summary
                if detail.historical and detail.historical.experiment:
                    from .research_plans import complete_experiment
                    complete_experiment(conn, detail)
                conn.execute(
                    "INSERT INTO backtest_runs (id, created_at, summary_json, run_json) VALUES (?, ?, ?, ?)",
                    (summary.id, summary.createdAt, summary.model_dump_json(), run_blob),
                )
                self._log(conn, "INFO", "STRATEGY", f"Backtest saved: {summary.strategyName}",
                          f"Version {summary.strategyVersion}. {summary.tradeCount} closed trade(s).",
                          entity_id=summary.id)
        return details

    @staticmethod
    def _hydrate_summary(summary_json: str, run_json: Optional[Union[str, bytes]]) -> RunSummary:
        summary = RunSummary.model_validate_json(summary_json)
        if run_json is None or {"settingsLabel", "selectedMonths"} <= summary.model_fields_set:
            return summary
        try:
            raw = json.loads(_decode_run_json(run_json))
            params = raw.get("strategy", {}).get("parameters", {})
            engine = (raw.get("historical") or raw.get("legacyQqq") or {}).get("request", {}).get("engine")
            labels = snapshot_labels(raw)
        except (ValueError, AttributeError):
            params = {}
            engine = None
            labels = {}
        label = summarize_run_settings(params, engine=engine if isinstance(engine, str) else None) if isinstance(params, dict) else None
        return summary.model_copy(update={**labels, "settingsLabel": summary.settingsLabel or label})

    def list_backtests(self) -> list[RunSummary]:
        with self._conn(write=False) as conn:
            rows = conn.execute(
                "SELECT id, summary_json FROM backtest_runs ORDER BY created_at DESC, rowid DESC"
            ).fetchall()
            out: list[RunSummary] = []
            for row in rows:
                summary = RunSummary.model_validate_json(row["summary_json"])
                if not {"settingsLabel", "selectedMonths"} <= summary.model_fields_set:
                    blob_row = conn.execute("SELECT run_json FROM backtest_runs WHERE id = ?", (row["id"],)).fetchone()
                    if blob_row is not None:
                        summary = self._hydrate_summary(row["summary_json"], blob_row["run_json"])
                out.append(summary)
        return out

    def _backtest_row(self, run_id: str) -> sqlite3.Row:
        with self._conn(write=False) as conn:
            row = conn.execute("SELECT * FROM backtest_runs WHERE id = ?", (run_id,)).fetchone()
        if row is None:
            raise DomainError(404, "backtest_not_found", "This backtest could not be found.")
        return row

    def get_backtest(self, run_id: str) -> BacktestDetail:
        row = self._backtest_row(run_id)
        decoded = _decode_run_json(row["run_json"])
        run = BacktestCreate.model_validate_json(decoded)
        return BacktestDetail(
            **dict(run),
            metrics=performance(run),
            summary=self._hydrate_summary(row["summary_json"], decoded),
            simulation=SimulationResult.model_validate_json(row["simulation_json"]) if row["simulation_json"] else None,
        )

    def get_backtest_for_diagnostics(self, run_id: str) -> BacktestDetail:
        """Load a saved run for diagnostics without materializing ReplayBars unless needed."""
        row = self._backtest_row(run_id)
        decoded = _decode_run_json(row["run_json"])
        raw = json.loads(decoded)
        params = (raw.get("strategy") or {}).get("parameters") or {}
        needs_replay = isinstance(params.get("openingWindow"), str) and bool(raw.get("historical") or raw.get("legacyQqq"))
        if needs_replay:
            session_refs = {s.get("date") for s in raw.get("sessions", []) if s.get("outcome") != "unavailable" and s.get("referenceContext") is not None}
            needs_replay = any(
                t.get("replay") is not None and (t.get("sessionDate") or (t.get("closedAt") or "")[:10]) not in session_refs
                for t in raw.get("trades", [])
            )
        if needs_replay:
            run = BacktestCreate.model_validate(raw)
        else:
            run = BacktestCreate.model_validate({**raw, "trades": [dict(t, replay=None) for t in raw.get("trades", [])]})
        return BacktestDetail(
            **dict(run),
            metrics=performance(run),
            summary=self._hydrate_summary(row["summary_json"], decoded),
            simulation=SimulationResult.model_validate_json(row["simulation_json"]) if row["simulation_json"] else None,
        )

    def _remember_replays(self, run_id: str, trades: list[dict]) -> None:
        with self._replay_cache_lock:
            self._replay_cache[run_id] = trades
            self._replay_cache.move_to_end(run_id)
            while len(self._replay_cache) > 2:
                self._replay_cache.popitem(last=False)

    def compact_backtest(self, run_id: str) -> dict:
        """Project a saved record without materializing every ReplayBar and VWAP point.

        Validate the run, coverage and scalar replay fields here. The candle endpoint
        validates the requested full TradeReplay, including chronology and OHLC.
        """
        row = self._backtest_row(run_id)
        decoded = _decode_run_json(row["run_json"])
        raw = json.loads(decoded)
        trades = raw["trades"]
        run = BacktestCreate.model_validate({**raw, "trades": [dict(t, replay=None) for t in trades]})
        data = run.model_dump(mode="json")
        for trade, out in zip(trades, data["trades"]):
            replay = trade.get("replay")
            if replay is None:
                continue
            fields = {key: value for key, value in replay.items() if key not in ("bars", "keyBars", "structureBars", "macroEsBars")}
            if fields.get("indicators") is not None:
                fields["indicators"] = dict(fields["indicators"], vwap=[])
            out["replay"] = dict(ReplayMetadata.model_validate(fields).model_dump(mode="json"),
                                 bars=[], keyBars=[], structureBars=[], macroEsBars=[])
        data["summary"] = self._hydrate_summary(row["summary_json"], decoded).model_dump(mode="json")
        data["metrics"] = performance(run).model_dump(mode="json")
        data["simulation"] = (SimulationResult.model_validate_json(row["simulation_json"]).model_dump(mode="json")
                              if row["simulation_json"] else None)
        # Do not retain unusually large archives just for a possible first click.
        if len(decoded) <= 16 * 1024 * 1024:
            self._remember_replays(run_id, trades)
        return data

    def get_backtest_trade_replay(self, run_id: str, trade_index: int) -> TradeReplay:
        if trade_index < 0:
            raise DomainError(404, "trade_replay_not_found", "This trade replay could not be found.")
        with self._replay_cache_lock:
            cached = self._replay_cache.get(run_id)
            if cached is not None:
                self._replay_cache.move_to_end(run_id)
        if cached is None:
            with self._conn(write=False) as conn:
                row = conn.execute("SELECT run_json FROM backtest_runs WHERE id = ?", (run_id,)).fetchone()
            if row is None:
                raise DomainError(404, "backtest_not_found", "This backtest could not be found.")
            raw = json.loads(_decode_run_json(row["run_json"]))
            cached = raw.get("trades", [])
            self._remember_replays(run_id, cached)
        if trade_index >= len(cached):
            raise DomainError(404, "trade_replay_not_found", "This trade replay could not be found.")
        replay_data = cached[trade_index].get("replay")
        if not replay_data:
            raise DomainError(404, "trade_replay_not_found", "This trade has no saved candle replay.")
        return TradeReplay.model_validate(replay_data)

    def save_simulation(self, run_id: str, result: SimulationResult) -> None:
        with self._conn() as conn:
            cur = conn.execute("UPDATE backtest_runs SET simulation_json = ? WHERE id = ?",
                               (result.model_dump_json(), run_id))
            if not cur.rowcount:
                raise DomainError(404, "backtest_not_found", "This backtest was deleted during simulation.")

    def delete_backtest(self, run_id: str) -> list[RunSummary]:
        with self._conn() as conn:
            row = conn.execute("SELECT summary_json FROM backtest_runs WHERE id = ?", (run_id,)).fetchone()
            if row is None:
                raise DomainError(404, "backtest_not_found", "This backtest could not be found.")
            summary = RunSummary.model_validate_json(row["summary_json"])
            conn.execute("DELETE FROM backtest_runs WHERE id = ?", (run_id,))
            self._log(
                conn,
                "WARN",
                "STRATEGY",
                f"Backtest deleted: {summary.strategyName}",
                f"Removed saved run ({summary.periodStart} to {summary.periodEnd}).",
                entity_id=run_id,
            )
        with self._replay_cache_lock:
            self._replay_cache.pop(run_id, None)
        return self.list_backtests()

    def clear_backtests(self) -> list[RunSummary]:
        with self._conn() as conn:
            deleted = conn.execute("DELETE FROM backtest_runs").rowcount
            self._log(
                conn,
                "WARN",
                "STRATEGY",
                "Cleared saved backtests",
                f"Removed {deleted} saved backtest run(s).",
            )
        with self._replay_cache_lock:
            self._replay_cache.clear()
        return []
