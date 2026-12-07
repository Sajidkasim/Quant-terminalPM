from typing import Literal, Optional, Union

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

AccountCategory = Literal["prop_eval", "prop_funded", "personal"]
DrawdownMode = Literal["eod", "intraday", "none"]
BrokerAdapter = Literal["none", "tradovate", "rithmic", "projectx", "ibkr"]
ConnectionStatus = Literal["disconnected", "connected"]
KillSwitchState = Literal["armed", "latched"]

StrategyDirection = Literal["long_only", "short_only", "both"]
StrategyStatus = Literal["draft", "ready", "archived"]

BotStatus = Literal["stopped", "armed", "paused", "halted"]
BotMode = Literal["backtest_only", "paper", "live"]

DataProvider = Literal["databento", "local_parquet", "local_csv"]
DataSourceStatus = Literal["discovered", "header_verified", "path_missing", "empty", "invalid", "scan_incomplete", "disconnected"]

EventSeverity = Literal["INFO", "WARN", "CRITICAL"]
EventCategory = Literal["ACCOUNT", "BOT", "STRATEGY", "DATA", "RISK", "SYSTEM"]

ParamValue = Union[str, int, float, bool]


def _clean_symbols(values: list[str]) -> list[str]:
    seen: list[str] = []
    for raw in values:
        sym = raw.strip().upper()
        if sym and sym not in seen:
            seen.append(sym)
    return seen


class InputModel(BaseModel):
    model_config = ConfigDict(str_strip_whitespace=True, allow_inf_nan=False, extra="forbid")


class AccountCreate(InputModel):
    name: str = Field(..., min_length=1, max_length=80)
    category: AccountCategory
    firm: str = Field(..., min_length=1, max_length=60)
    startingBalance: float = Field(..., gt=0)
    dailyLossLimit: Optional[float] = Field(default=None, gt=0)
    trailingDrawdownLimit: Optional[float] = Field(default=None, gt=0)
    drawdownMode: DrawdownMode = "eod"
    profitTarget: Optional[float] = Field(default=None, gt=0)
    maxContracts: int = Field(default=1, ge=1, le=500)
    brokerAdapter: BrokerAdapter = "none"
    notes: str = Field(default="", max_length=300)

    @model_validator(mode="after")
    def validate_drawdown(self):
        if self.drawdownMode == "none" and self.trailingDrawdownLimit is not None:
            raise ValueError("Choose a drawdown mode when setting a trailing limit")
        return self


class AccountUpdate(InputModel):
    name: Optional[str] = Field(default=None, min_length=1, max_length=80)
    category: Optional[AccountCategory] = None
    firm: Optional[str] = Field(default=None, min_length=1, max_length=60)
    startingBalance: Optional[float] = Field(default=None, gt=0)
    dailyLossLimit: Optional[float] = Field(default=None, gt=0)
    trailingDrawdownLimit: Optional[float] = Field(default=None, gt=0)
    drawdownMode: Optional[DrawdownMode] = None
    profitTarget: Optional[float] = Field(default=None, gt=0)
    maxContracts: Optional[int] = Field(default=None, ge=1, le=500)
    brokerAdapter: Optional[BrokerAdapter] = None
    notes: Optional[str] = Field(default=None, max_length=300)

    @model_validator(mode="after")
    def reject_null_required_fields(self):
        nullable = {"dailyLossLimit", "trailingDrawdownLimit", "profitTarget"}
        for field in sorted(self.model_fields_set - nullable):
            if getattr(self, field) is None:
                raise ValueError(f"{field} cannot be null")
        return self


class Account(BaseModel):
    id: str
    name: str
    category: AccountCategory
    firm: str
    currency: Literal["USD"] = "USD"
    startingBalance: float
    dailyLossLimit: Optional[float] = None
    trailingDrawdownLimit: Optional[float] = None
    drawdownMode: DrawdownMode = "eod"
    profitTarget: Optional[float] = None
    maxContracts: int
    brokerAdapter: BrokerAdapter = "none"
    connectionStatus: ConnectionStatus = "disconnected"
    killSwitch: KillSwitchState = "armed"
    currentBalance: Optional[float] = None
    dailyPnl: Optional[float] = None
    notes: str = ""
    createdAt: str
    updatedAt: str


class StrategyCreate(InputModel):
    code: str = Field(..., min_length=2, max_length=20)
    name: str = Field(..., min_length=1, max_length=100)
    instruments: list[str] = Field(default_factory=list)
    timeframe: str = Field(default="1m", min_length=1, max_length=20)
    direction: StrategyDirection = "both"
    description: str = Field(default="", max_length=400)
    parameters: dict[str, ParamValue] = Field(default_factory=dict, max_length=100)
    status: StrategyStatus = "ready"

    @field_validator("code")
    @classmethod
    def normalize_code(cls, value: str) -> str:
        cleaned = value.strip().upper().replace(" ", "-")
        if len(cleaned) < 2:
            raise ValueError("Strategy code must be at least 2 characters")
        return cleaned

    @field_validator("instruments")
    @classmethod
    def normalize_instruments(cls, values: list[str]) -> list[str]:
        return _clean_symbols(values)


class Strategy(BaseModel):
    id: str
    code: str
    name: str
    instruments: list[str]
    timeframe: str
    direction: StrategyDirection
    description: str
    parameters: dict[str, ParamValue]
    status: StrategyStatus
    createdAt: str
    updatedAt: str


class BotCreate(InputModel):
    code: str = Field(..., min_length=2, max_length=20)
    name: str = Field(..., min_length=1, max_length=80)
    accountId: str = Field(..., min_length=1)
    strategyId: str = Field(..., min_length=1)
    symbol: str = Field(..., min_length=1, max_length=20)
    maxContracts: int = Field(default=1, ge=1, le=500)
    maxDailyTrades: Optional[int] = Field(default=None, ge=1, le=500)
    mode: BotMode = "backtest_only"

    @field_validator("code", "symbol", mode="before")
    @classmethod
    def normalize_upper(cls, value: str) -> str:
        return value.strip().upper().replace(" ", "-") if isinstance(value, str) else value


class BotAction(InputModel):
    action: Literal["arm", "pause", "halt", "stop"]


class Bot(BaseModel):
    id: str
    code: str
    name: str
    accountId: str
    strategyId: str
    symbol: str
    maxContracts: int
    maxDailyTrades: Optional[int] = None
    mode: BotMode
    status: BotStatus
    createdAt: str
    updatedAt: str


class DataSourceCreate(InputModel):
    name: str = Field(..., min_length=1, max_length=100)
    provider: DataProvider = "databento"
    path: str = Field(..., min_length=1, max_length=500)
    symbols: list[str] = Field(default_factory=list)
    schemaType: str = Field(default="ohlcv-1m", min_length=1, max_length=40)

    @field_validator("symbols")
    @classmethod
    def normalize_symbols(cls, values: list[str]) -> list[str]:
        return _clean_symbols(values)


class DataSource(BaseModel):
    id: str
    name: str
    provider: DataProvider
    path: str
    symbols: list[str]
    schemaType: str
    status: DataSourceStatus
    fileCount: int
    totalBytes: int
    detectedFormats: list[str]
    sampleFiles: list[str]
    scanDetail: str = ""
    lastScannedAt: Optional[str] = None
    createdAt: str
    updatedAt: str


class AuditEvent(BaseModel):
    id: int
    timestamp: str
    severity: EventSeverity
    category: EventCategory
    entityId: Optional[str] = None
    title: str
    detail: str


class DeskSummary(BaseModel):
    totalAccounts: int
    propAccounts: int
    personalAccounts: int
    latchedKillSwitches: int
    totalBots: int
    armedBots: int
    pausedBots: int
    haltedBots: int
    totalStrategies: int
    connectedDataSources: int
    totalDataFiles: int
    totalDataBytes: int


class DeskState(BaseModel):
    serverTime: str
    summary: DeskSummary
    accounts: list[Account]
    strategies: list[Strategy]
    bots: list[Bot]
    dataSources: list[DataSource]
    events: list[AuditEvent]
