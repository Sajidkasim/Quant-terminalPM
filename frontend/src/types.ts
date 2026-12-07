export type AccountCategory = 'prop_eval' | 'prop_funded' | 'personal'
export type DrawdownMode = 'eod' | 'intraday' | 'none'
export type BrokerAdapter = 'none' | 'tradovate' | 'rithmic' | 'projectx' | 'ibkr'
export type ConnectionStatus = 'disconnected' | 'connected'
export type KillSwitchState = 'armed' | 'latched'

export type StrategyDirection = 'long_only' | 'short_only' | 'both'
export type StrategyStatus = 'draft' | 'ready' | 'archived'

export type BotStatus = 'stopped' | 'armed' | 'paused' | 'halted'
export type BotMode = 'backtest_only' | 'paper' | 'live'

export type DataProvider = 'databento' | 'local_parquet' | 'local_csv'
export type DataSourceStatus = 'discovered' | 'header_verified' | 'path_missing' | 'empty' | 'invalid' | 'scan_incomplete' | 'disconnected'

export type EventSeverity = 'INFO' | 'WARN' | 'CRITICAL'
export type EventCategory = 'ACCOUNT' | 'BOT' | 'STRATEGY' | 'DATA' | 'RISK' | 'SYSTEM'

export type Account = {
  id: string
  name: string
  category: AccountCategory
  firm: string
  currency: 'USD'
  startingBalance: number
  dailyLossLimit: number | null
  trailingDrawdownLimit: number | null
  drawdownMode: DrawdownMode
  profitTarget: number | null
  maxContracts: number
  brokerAdapter: BrokerAdapter
  connectionStatus: ConnectionStatus
  killSwitch: KillSwitchState
  currentBalance: number | null
  dailyPnl: number | null
  notes: string
  createdAt: string
  updatedAt: string
}

export type AccountCreatePayload = {
  name: string
  category: AccountCategory
  firm: string
  startingBalance: number
  dailyLossLimit: number | null
  trailingDrawdownLimit: number | null
  drawdownMode: DrawdownMode
  profitTarget: number | null
  maxContracts: number
  brokerAdapter: BrokerAdapter
  notes: string
}

export type Strategy = {
  id: string
  code: string
  name: string
  instruments: string[]
  timeframe: string
  direction: StrategyDirection
  description: string
  parameters: Record<string, string | number | boolean>
  status: StrategyStatus
  createdAt: string
  updatedAt: string
}

export type StrategyCreatePayload = {
  code: string
  name: string
  instruments: string[]
  timeframe: string
  direction: StrategyDirection
  description: string
  parameters: Record<string, string | number | boolean>
  status: StrategyStatus
}

export type Bot = {
  id: string
  code: string
  name: string
  accountId: string
  strategyId: string
  symbol: string
  maxContracts: number
  maxDailyTrades: number | null
  mode: BotMode
  status: BotStatus
  createdAt: string
  updatedAt: string
}

export type BotCreatePayload = {
  code: string
  name: string
  accountId: string
  strategyId: string
  symbol: string
  maxContracts: number
  maxDailyTrades: number | null
  mode: BotMode
}

export type DataSource = {
  id: string
  name: string
  provider: DataProvider
  path: string
  symbols: string[]
  schemaType: string
  status: DataSourceStatus
  fileCount: number
  totalBytes: number
  detectedFormats: string[]
  sampleFiles: string[]
  scanDetail: string
  lastScannedAt: string | null
  createdAt: string
  updatedAt: string
}

export type DataSourceCreatePayload = {
  name: string
  provider: DataProvider
  path: string
  symbols: string[]
  schemaType: string
}

export type AuditEvent = {
  id: number
  timestamp: string
  severity: EventSeverity
  category: EventCategory
  entityId: string | null
  title: string
  detail: string
}

export type DeskSummary = {
  totalAccounts: number
  propAccounts: number
  personalAccounts: number
  latchedKillSwitches: number
  totalBots: number
  armedBots: number
  pausedBots: number
  haltedBots: number
  totalStrategies: number
  connectedDataSources: number
  totalDataFiles: number
  totalDataBytes: number
}

export type DeskState = {
  serverTime: string
  summary: DeskSummary
  accounts: Account[]
  strategies: Strategy[]
  bots: Bot[]
  dataSources: DataSource[]
  events: AuditEvent[]
}

export type NavSection = 'overview' | 'accounts' | 'bots' | 'strategies' | 'data' | 'audit' | 'backtests'

export type BacktestSummary = {
  id: string
  createdAt: string
  strategyName: string
  strategyVersion: string
  periodStart: string
  periodEnd: string
  tradeCount: number
  netPnlCents: number
  maxDrawdownCents: number
  batchId: string | null
  grossPnlCents: number | null
  wins: number | null
  coveredSessions: number | null
  unavailableSessions: number | null
}

export type OpeningSettings = {
  entryStart: string
  entryEnd: string
  stopReference: string
  timedExit: string
  shares: number
  feeCentsPerOrder: number
  slippageCentsPerSharePerSide: number
}

export type HistoricalRunRequest = {
  engine: 'primus-python'
  strategy: 'qqq-opening-structure-shift-v1'
  datasetId: string
  months: string[]
  settings: OpeningSettings
}

export type BacktestOptions = {
  settings: OpeningSettings
  datasets: { id: string; label: string; months: { month: string; coverage: 'in-range' | 'partial' | 'outside-range' }[] }[]
}

export type HistoricalJob = {
  id: string
  status: 'queued' | 'running' | 'completed' | 'failed'
  message: string
  sessionsRead: number
  totalSessions: number
  results: BacktestSummary[]
}

export type StrategySnapshot = {
  name: string
  version: string
  parameters: Record<string, string | number | boolean>
  rules: string
}

export type BacktestImport = {
  strategy: StrategySnapshot
  dataset: string
  periodStart: string
  periodEnd: string
  executionNotes: string
  tradeCsv: string
}

export type SimulationResult = {
  method: 'trade-order-shuffle-v1'
  trials: number
  seed: number
  medianDrawdownCents: number
  p95DrawdownCents: number
  worstSampledDrawdownCents: number
  bins: { fromCents: number; toCents: number; count: number }[]
}

export type ReplayBar = { time: number; open: number; high: number; low: number; close: number }

export type TradeReplay = {
  side: 'long' | 'short'
  barIntervalSeconds: 5 | 60
  signalTime: number | null
  entryTime: number
  exitTime: number
  entryPrice: number
  stopPrice: number
  targetPrice: number | null
  exitPrice: number
  exitKind: 'timed' | 'stop' | 'gap_stop' | 'target'
  bars: ReplayBar[]
}

export type ClosedTrade = {
  closedAt: string
  netPnlCents: number
  grossPnlCents: number | null
  symbol: string
  reason: string
  replay: TradeReplay | null
}

export type BacktestMetrics = {
  wins: number
  losses: number
  breakeven: number
  positivePnlCents: number
  negativePnlCents: number
  profitFactor: number | null
  averageTradeCents: number | null
  averageWinCents: number | null
  averageLossCents: number | null
  bestTradeCents: number | null
  worstTradeCents: number | null
  coveredSessions: number
  skippedSessions: number
  unavailableSessions: number
  sharpe: number | null
  sortino: number | null
}

export type SavedBacktest = Omit<BacktestImport, 'tradeCsv'> & {
  summary: BacktestSummary
  pnlBasis: 'gross' | 'net' | 'unknown'
  trades: ClosedTrade[]
  sessions: { date: string; outcome: 'traded' | 'skipped' | 'unavailable'; reason: string }[]
  metrics: BacktestMetrics
  simulation: SimulationResult | null
  historical: { batchId: string; month: string; request: HistoricalRunRequest; archiveSizeBytes: number; archiveModifiedAt: string } | null
}
