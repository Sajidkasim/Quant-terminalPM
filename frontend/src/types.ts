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

export type NavSection = 'overview' | 'accounts' | 'bots' | 'strategies' | 'data' | 'audit'
