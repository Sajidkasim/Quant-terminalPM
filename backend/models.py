from datetime import datetime
from typing import Literal, Optional

from pydantic import BaseModel, Field, computed_field

BotStatus = Literal["IDLE", "RUNNING", "PAUSED"]
EventKind = Literal["SIGNAL", "FILL", "SKIPPED", "SYSTEM"]


class StrategyParameters(BaseModel):
    instrument: str = "NQ"
    confirmationInstrument: str = "ES"
    pointValue: float = 20
    targetPoints: float = 8
    stopPoints: float = 6


class Strategy(BaseModel):
    id: str = "london-reclaim"
    name: str = "NQ London Sweep & Reclaim with ES confirmation"
    parameters: StrategyParameters = Field(default_factory=StrategyParameters)


class RiskSettings(BaseModel):
    maxContracts: int = Field(default=1, ge=1)


class Bot(BaseModel):
    id: str = "primus-01"
    name: str = "Primus 01"
    strategyId: str
    accountId: str
    status: BotStatus = "IDLE"
    riskSettings: RiskSettings = Field(default_factory=RiskSettings)
    lastActivity: Optional[datetime] = None


class Position(BaseModel):
    symbol: str
    direction: Literal["LONG"] = "LONG"
    contracts: int
    entryPrice: float
    markPrice: float
    pointValue: float

    @computed_field
    @property
    def unrealizedPnl(self) -> float:
        return round((self.markPrice - self.entryPrice) * self.pointValue * self.contracts, 2)


class Account(BaseModel):
    id: str = "paper-01"
    name: str = "Paper Futures - 50K Demo"
    currency: Literal["USD"] = "USD"
    balance: float = 50_000
    realizedPnl: float = 0
    position: Optional[Position] = None

    @computed_field
    @property
    def unrealizedPnl(self) -> float:
        return self.position.unrealizedPnl if self.position else 0.0

    @computed_field
    @property
    def sessionPnl(self) -> float:
        return round(self.realizedPnl + self.unrealizedPnl, 2)


class Event(BaseModel):
    id: int
    timestamp: datetime
    kind: EventKind
    title: str
    reason: str


class ReplayState(BaseModel):
    status: Literal["IDLE", "PLAYING", "COMPLETE", "ERROR"] = "IDLE"
    clock: Optional[datetime] = None


class Desk(BaseModel):
    mode: Literal["paper_demo"] = "paper_demo"
    strategy: Strategy
    bot: Bot
    account: Account
    replay: ReplayState = Field(default_factory=ReplayState)
    events: list[Event] = Field(default_factory=list)


def fresh_desk() -> Desk:
    strategy = Strategy()
    account = Account()
    return Desk(strategy=strategy, bot=Bot(strategyId=strategy.id, accountId=account.id), account=account)
