import csv
import io
import re
from collections.abc import Iterable
from datetime import date, datetime, timedelta, timezone
from decimal import Decimal
from math import sqrt
from random import Random
from statistics import mean, stdev
from typing import Annotated, Literal, Optional, Union

from pydantic import BaseModel, ConfigDict, Field, StringConstraints, ValidationError, field_validator, model_validator

MAX_TRADES = 5000
MAX_CSV_CHARS = 1_000_000
MAX_TRADE_CENTS = 100_000_000_000
Parameter = Union[bool, int, float, Annotated[str, StringConstraints(max_length=500)]]
ParameterName = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=80)]
ExitKind = Literal["timed", "stop", "gap_stop", "target"]


class BacktestModel(BaseModel):
    model_config = ConfigDict(strict=True, frozen=True, extra="forbid", str_strip_whitespace=True, allow_inf_nan=False)


def month_range(month: str) -> tuple[date, date]:
    start = date.fromisoformat(f"{month}-01")
    end = (start.replace(day=28) + timedelta(days=4)).replace(day=1)
    return start, end


def minute_of_day(clock: str) -> int:
    hour, minute = map(int, clock.split(":"))
    return hour * 60 + minute


Clock = Annotated[str, StringConstraints(pattern=r"^(?:[01]\d|2[0-3]):[0-5]\d$")]
Month = Annotated[str, StringConstraints(pattern=r"^20\d{2}-(?:0[1-9]|1[0-2])$")]


class OpeningSettings(BacktestModel):
    entryStart: Clock = "09:40"
    entryEnd: Clock = "09:45"
    stopReference: Clock = "09:35"
    timedExit: Clock = "09:45"
    shares: int = Field(default=1, ge=1, le=100_000)
    feeCentsPerOrder: int = Field(default=0, ge=0, le=100_000)
    slippageCentsPerSharePerSide: int = Field(default=0, ge=0, le=10_000)

    @model_validator(mode="after")
    def valid_window(self) -> "OpeningSettings":
        if not "09:40" <= self.entryStart < self.entryEnd <= self.timedExit <= "16:00":
            raise ValueError("Set an entry window starting at or after 09:40 and ending by the cutoff (16:00 latest).")
        if not "09:30" <= self.stopReference < self.entryStart:
            raise ValueError("The stop reference must be a completed candle between 09:30 and entry start.")
        return self


class HistoricalRunRequest(BacktestModel):
    engine: Literal["primus-python"] = "primus-python"
    strategy: Literal["qqq-opening-structure-shift-v1"] = "qqq-opening-structure-shift-v1"
    datasetId: str = Field(pattern=r"^[a-f0-9]{64}$")
    months: list[Month] = Field(min_length=1, max_length=12)
    settings: OpeningSettings = Field(default_factory=OpeningSettings)

    @field_validator("months")
    @classmethod
    def unique_months(cls, months: list[str]) -> list[str]:
        if len(months) != len(set(months)):
            raise ValueError("Select each month once.")
        return sorted(months)


class HistoricalRunSnapshot(BacktestModel):
    batchId: str
    month: Month
    request: HistoricalRunRequest
    archiveSizeBytes: int
    archiveModifiedAt: str


class StrategySnapshot(BacktestModel):
    name: str = Field(min_length=1, max_length=100)
    version: str = Field(min_length=1, max_length=80)
    parameters: dict[ParameterName, Parameter] = Field(default_factory=dict, max_length=100)
    rules: str = Field(min_length=1, max_length=8000)


class BacktestConfig(BacktestModel):
    strategy: StrategySnapshot
    dataset: str = Field(min_length=1, max_length=200)
    periodStart: str = Field(min_length=10, max_length=10)
    periodEnd: str = Field(min_length=10, max_length=10)
    executionNotes: str = Field(min_length=1, max_length=4000)
    currency: Literal["USD"] = "USD"
    pnlBasis: Literal["net", "gross", "unknown"] = "unknown"
    historical: Optional[HistoricalRunSnapshot] = None

    @model_validator(mode="after")
    def validate_period(self) -> "BacktestConfig":
        if date.fromisoformat(self.periodStart) > date.fromisoformat(self.periodEnd):
            raise ValueError("End date must be on or after the start date.")
        return self


class ReplayBar(BacktestModel):
    time: int = Field(ge=0, le=4_102_444_800)
    open: float
    high: float
    low: float
    close: float

    @model_validator(mode="after")
    def valid_bounds(self) -> "ReplayBar":
        if not self.low <= min(self.open, self.close) <= max(self.open, self.close) <= self.high:
            raise ValueError("OHLC prices are inconsistent.")
        return self


class TradeReplay(BacktestModel):
    side: Literal["long", "short"]
    barIntervalSeconds: Literal[5, 60] = 60
    signalTime: Optional[int] = None
    entryTime: int
    exitTime: int
    entryPrice: float
    stopPrice: float
    targetPrice: Optional[float] = None
    exitPrice: float
    exitKind: ExitKind
    bars: list[ReplayBar] = Field(min_length=1, max_length=4681)

    @model_validator(mode="after")
    def valid_replay(self) -> "TradeReplay":
        times = [bar.time for bar in self.bars]
        if times != sorted(set(times)) or self.entryTime not in times or self.exitTime not in times:
            raise ValueError("Replay bars must be unique and chronological and contain the entry and exit.")
        if self.entryTime > self.exitTime:
            raise ValueError("The replay exit cannot precede entry.")
        if self.signalTime is not None and (self.signalTime not in times or self.signalTime >= self.entryTime):
            raise ValueError("The replay signal must identify a bar before entry.")
        if self.targetPrice is not None:
            direction = 1 if self.side == "long" else -1
            if (self.targetPrice - self.entryPrice) * direction <= 0:
                raise ValueError("The target price must be on the profitable side of entry.")
        elif self.exitKind == "target":
            raise ValueError("A target exit requires a target price.")
        return self


class BacktestSession(BacktestModel):
    date: str = Field(min_length=10, max_length=10)
    outcome: Literal["traded", "skipped", "unavailable"]
    reason: str = Field(min_length=1, max_length=500)


class ClosedTrade(BacktestModel):
    closedAt: str = Field(min_length=19, max_length=40)
    netPnlCents: int = Field(ge=-MAX_TRADE_CENTS, le=MAX_TRADE_CENTS)
    grossPnlCents: Optional[int] = Field(default=None, ge=-MAX_TRADE_CENTS, le=MAX_TRADE_CENTS)
    symbol: str = Field(default="", max_length=40)
    reason: str = Field(default="", max_length=500)
    replay: Optional[TradeReplay] = None

    @field_validator("closedAt")
    @classmethod
    def normalize_close(cls, value: str) -> str:
        timestamp = datetime.fromisoformat(value[:-1] + "+00:00" if value.endswith("Z") else value)
        if timestamp.tzinfo is None:
            raise ValueError("Trade close time must include a time zone, such as Z or +00:00.")
        return timestamp.astimezone(timezone.utc).isoformat(timespec="microseconds").replace("+00:00", "Z")


class BacktestCreate(BacktestConfig):
    trades: list[ClosedTrade] = Field(max_length=MAX_TRADES)
    sessions: list[BacktestSession] = Field(default_factory=list, max_length=5000)

    @model_validator(mode="after")
    def validate_trade_period(self) -> "BacktestCreate":
        if any(not self.periodStart <= trade.closedAt[:10] <= self.periodEnd for trade in self.trades):
            raise ValueError("Every trade close must fall inside the run's UTC date range.")
        if self.sessions:
            trade_days = {trade.closedAt[:10] for trade in self.trades}
            dates = {session.date for session in self.sessions}
            if len(dates) != len(self.sessions) or any(
                not self.periodStart <= date.fromisoformat(day).isoformat() <= self.periodEnd for day in dates
            ):
                raise ValueError("Coverage dates must be unique and inside the run's UTC date range.")
            if trade_days != {session.date for session in self.sessions if session.outcome == "traded"}:
                raise ValueError("Coverage must mark the UTC dates with closed trades as traded.")
        return self


class BacktestImport(BacktestConfig):
    tradeCsv: str = Field(min_length=1, max_length=MAX_CSV_CHARS)


class RunSummary(BacktestModel):
    id: str
    createdAt: str
    strategyName: str
    strategyVersion: str
    periodStart: str
    periodEnd: str
    tradeCount: int
    netPnlCents: int
    maxDrawdownCents: int
    batchId: Optional[str] = None
    grossPnlCents: Optional[int] = None
    wins: Optional[int] = None
    coveredSessions: Optional[int] = None
    unavailableSessions: Optional[int] = None


class HistoricalJob(BacktestModel):
    id: str
    status: Literal["queued", "running", "completed", "failed"]
    message: str
    sessionsRead: int = 0
    totalSessions: int = 0
    results: list[RunSummary] = Field(default_factory=list)


class SimulationRequest(BacktestModel):
    trials: int = Field(default=1000, ge=100, le=1000)
    seed: int = Field(default=42, ge=0, le=2**32 - 1)


class DrawdownBin(BacktestModel):
    fromCents: int
    toCents: int
    count: int


class SimulationResult(BacktestModel):
    method: Literal["trade-order-shuffle-v1"] = "trade-order-shuffle-v1"
    trials: int
    seed: int
    medianDrawdownCents: int
    p95DrawdownCents: int
    worstSampledDrawdownCents: int
    bins: list[DrawdownBin]


class BacktestMetrics(BacktestModel):
    wins: int
    losses: int
    breakeven: int
    positivePnlCents: int
    negativePnlCents: int
    profitFactor: Optional[float]
    averageTradeCents: Optional[float]
    averageWinCents: Optional[float]
    averageLossCents: Optional[float]
    bestTradeCents: Optional[int]
    worstTradeCents: Optional[int]
    coveredSessions: int
    skippedSessions: int
    unavailableSessions: int
    sharpe: Optional[float]
    sortino: Optional[float]


def performance(run: BacktestCreate) -> BacktestMetrics:
    amounts = [trade.netPnlCents for trade in run.trades]
    wins = [amount for amount in amounts if amount > 0]
    losses = [amount for amount in amounts if amount < 0]
    gains = sum(wins)
    loss = -sum(losses)
    daily = {session.date: 0 for session in run.sessions if session.outcome != "unavailable"}
    if daily:
        for trade in run.trades:
            daily[trade.closedAt[:10]] += trade.netPnlCents
    values = list(daily.values())
    sharpe = sortino = None
    if len(values) >= 2:
        average = mean(values)
        deviation = stdev(values)
        downside = sqrt(mean(min(0, value) ** 2 for value in values))
        if deviation:
            sharpe = sqrt(252) * average / deviation
        if downside:
            sortino = sqrt(252) * average / downside
    return BacktestMetrics(
        wins=len(wins), losses=len(losses), breakeven=len(amounts) - len(wins) - len(losses),
        positivePnlCents=gains, negativePnlCents=loss, profitFactor=gains / loss if loss else None,
        averageTradeCents=mean(amounts) if amounts else None, averageWinCents=mean(wins) if wins else None,
        averageLossCents=mean(losses) if losses else None, bestTradeCents=max(amounts, default=None),
        worstTradeCents=min(amounts, default=None), coveredSessions=len(values),
        skippedSessions=sum(session.outcome == "skipped" for session in run.sessions),
        unavailableSessions=sum(session.outcome == "unavailable" for session in run.sessions),
        sharpe=sharpe, sortino=sortino,
    )


class BacktestDetail(BacktestCreate):
    summary: RunSummary
    metrics: BacktestMetrics
    simulation: Optional[SimulationResult] = None


def parse_trade_csv(text: str) -> list[ClosedTrade]:
    reader = csv.DictReader(io.StringIO(text.lstrip("\ufeff"), newline=""), strict=True)
    try:
        fields = reader.fieldnames or []
        required = {"closed_at", "net_pnl"}
        if not required.issubset(fields) or len(set(fields)) != len(fields):
            raise ValueError("CSV needs unique closed_at and net_pnl columns.")
        trades = []
        for row in reader:
            line = reader.line_num
            if len(trades) == MAX_TRADES:
                raise ValueError(f"A run supports up to {MAX_TRADES:,} trades.")
            try:
                amount = (row["net_pnl"] or "").strip()
                if None in row or not re.fullmatch(r"[+-]?\d{1,10}(?:\.\d{1,2})?", amount):
                    raise ValueError("use a USD net P&L amount with at most two decimals")
                trades.append(ClosedTrade(
                    closedAt=row["closed_at"] or "",
                    netPnlCents=int(Decimal(amount) * 100),
                    symbol=row.get("symbol") or "",
                    reason=row.get("reason") or "",
                ))
            except ValidationError as exc:
                raise ValueError(f"CSV line {line}: {exc.errors()[0]['msg']}") from exc
            except (ValueError, OverflowError) as exc:
                raise ValueError(f"CSV line {line}: {exc}") from exc
        return trades
    except csv.Error as exc:
        raise ValueError(f"CSV line {reader.line_num}: {exc}") from exc


def max_drawdown(pnl: Iterable[int]) -> int:
    equity = peak = drawdown = 0
    for change in pnl:
        equity += change
        peak = max(peak, equity)
        drawdown = max(drawdown, peak - equity)
    return drawdown


def simulate_trade_order(pnl: list[int], settings: SimulationRequest) -> SimulationResult:
    if len(pnl) < 2:
        raise ValueError("At least two closed trades are needed to reshuffle their order.")
    generator = Random(settings.seed)
    path = pnl.copy()
    values = []
    for _ in range(settings.trials):
        generator.shuffle(path)
        values.append(max_drawdown(path))
    values.sort()
    low, high = values[0], values[-1]
    width = max(1, (high - low + 10) // 10)
    counts = [0] * ((high - low) // width + 1)
    for value in values:
        counts[(value - low) // width] += 1
    return SimulationResult(
        trials=settings.trials,
        seed=settings.seed,
        medianDrawdownCents=values[(50 * len(values) + 99) // 100 - 1],
        p95DrawdownCents=values[(95 * len(values) + 99) // 100 - 1],
        worstSampledDrawdownCents=high,
        bins=[
            DrawdownBin(fromCents=low + index * width, toCents=min(high, low + (index + 1) * width - 1), count=count)
            for index, count in enumerate(counts)
        ],
    )
