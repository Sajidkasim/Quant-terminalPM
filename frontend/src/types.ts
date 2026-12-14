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

export type NavSection = 'overview' | 'accounts' | 'bots' | 'strategies' | 'audit' | 'backtests'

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
  settingsLabel: string | null
  selectedMonths: number | null
  dataInstrument: string | null
  executionInstrument: string | null
  saved: boolean
}

export type ContractCode = 'MNQ' | 'NQ'
export type StopMode = 'reference_candle' | 'morning_extreme' | 'structure_swing'
export type MinStopMode = 'skip' | 'widen'
export type TargetMode = 'nearest_swing' | 'or_midpoint' | 'fixed_rr' | 'opening_open'
export type DirectionFilter = 'both' | 'long_only' | 'short_only'
export type TriggerInterval = 5 | 15 | 30 | 60
export type SizingMode = 'fixed_contracts' | 'risk_percent'
export type ConfirmationMode =
  | 'mss_only' | 'cisd_only' | 'ifvg_only' | 'cisd' | 'ifvg' | 'either' | 'both'
  | 'cisd_ifvg_both' | 'cisd_ifvg_either'
export type PivotLevel = 'pivot' | 'priorHigh' | 'priorLow' | 'r1' | 's1' | 'r2' | 's2'

export type OpeningSettings = {
  contract: ContractCode
  allowProxy: boolean
  entryStart: string
  entryEnd: string
  triggerSeconds: TriggerInterval
  entryConfirmation?: ConfirmationMode
  direction: DirectionFilter
  stopMode: StopMode
  stopReference: string
  stopBufferTicks: number
  targetMode: TargetMode
  targetRangePercent: number
  breakevenAtR: number | null
  minRewardRisk: number
  minTargetPoints: number | null
  minStopPoints: number | null
  minStopMode?: MinStopMode
  maxStopPoints: number | null
  maxStopRangeMultiple: number | null
  maxMoveToRange: number | null
  timedExit: string
  postExitMinutes: number
  sizingMode: SizingMode
  accountSizeUsd: number
  maxContracts: number | null
  riskPercent: number
  contracts: number
  feeCentsPerContractPerSide: number
  slippageTicksPerSide: number
  showSessionVwap?: boolean
  vwapMaxDistancePoints?: number | null
  showPriorPivots?: boolean
  pivotLevel?: PivotLevel
  pivotMaxDistancePoints?: number | null
}

export type BacktestEngineId = 'primus-python' | 'lumibot' | 'lean'

export type HtfSettings = Pick<OpeningSettings,
  'contract' | 'allowProxy' | 'direction' | 'sizingMode' | 'accountSizeUsd' | 'maxContracts' |
  'riskPercent' | 'contracts' | 'feeCentsPerContractPerSide' | 'slippageTicksPerSide' |
  'postExitMinutes' | 'minRewardRisk' | 'stopBufferTicks'> & {
  keyMinutes: number
  structureMinutes: number
  entryMinutes: number
  useFvg: boolean
  useOb: boolean
  useSwing: boolean
  sweepMode: 'off' | 'swings' | 'all'
  obMode: 'basic' | 'break' | 'fvg' | 'both'
  invalidation: 'key' | 'structure'
  strength: number
  levelAge: number
  useMss: boolean
  useCisd: boolean
  useIfvg: boolean
  confirmationMode: 'any' | 'two' | 'all'
  requireDisplacement: boolean
  displacementBodyPct: number
  displacementMultiple: number
  confirmationBars: number
  entryModel: 'quadrant' | 'fvg' | 'cisd'
  fillMode: 'limit' | 'next' | 'reaction'
  quadrant: number
  entryBars: number
  stopMode: 'level' | 'structure' | 'ratio'
  targetMode: 'swing' | 'fvg' | 'nearest' | 'fixed_rr'
  rewardRisk: number
  excludeOpenMinutes: number
  excludeCloseMinutes: number
  maxSessions: number
  weekendMode: 'hold' | 'flat'
  weekendBufferMinutes: number
}

export type HtfTrace = {
  levelKind: 'FVG' | 'OB' | 'Swing'
  levelLow: number
  levelHigh: number
  knownAt: number
  levelOriginAt?: number | null
  tapAt: number
  structureAt: number
  confirmation: string
  legStart: number
  legLow: number
  legHigh: number
  triggerPrice: number
  entryModel: string
  fillMode?: HtfSettings['fillMode']
  keyMinutes?: number | null
  structureMinutes?: number | null
  entrySeconds?: number | null
  readyAt?: number | null
  sweepAt?: number | null
  sweepPrice?: number | null
  bodyPct?: number | null
  gapAt?: number | null
  gapLow?: number | null
  gapHigh?: number | null
  weekendExit?: boolean
  heldWeekend?: boolean | null
  favorableR?: number | null
  adverseR?: number | null
  targetKind: 'swing' | 'fvg' | 'fixed_rr'
  comparisons: Partial<Record<'swing' | 'fvg' | 'fixed_rr', {
    target: number; exitAt: number; exitKind: string; netPnlCents: number
  }>>
}

export type HistoricalRunRequest = {
  engine: BacktestEngineId
  strategy: string
  datasetId: string
  months: string[]
  settings: OpeningSettings | HtfSettings
}

export type HoldoutBaseline = {
  runId: string
  months: string[]
  netPnlCents: number
  tradeCount: number
  maxDrawdownCents: number
  coveredSessions: number | null
  unavailableSessions: number | null
}

export type StrategyCatalogEntry = {
  id: string
  name: string
  shortName: string
  category: 'mean_reversion' | 'momentum' | 'breakout' | 'custom'
  status: 'ready' | 'cli_only'
  runnable: boolean
  symbol: string
  datasetRequirement: string
  modulePath: string
  summary: string
  entryModel: string
  stopModel: string
  targetModel: string
  runnerKind: 'opening_structure_shift' | 'htf_precision' | 'none'
  defaultHtf?: HtfSettings | null
  defaultSettings: OpeningSettings | null
  referenceStart?: string
  referenceEnd?: string
}

export type BacktestOptions = {
  engines: { id: BacktestEngineId; name: string; available: boolean; detail: string }[]
  settings: OpeningSettings
  datasets: { id: string; label: string; dataContracts: ContractCode[]; archiveSizeBytes: number; archiveModifiedAt: string; months: { month: string; coverage: 'in-range' | 'partial' | 'outside-range' }[] }[]
  strategies: StrategyCatalogEntry[]
  blueprintPath: string
}

export type HistoricalJob = {
  phase?: 'queued' | 'metadata' | 'archive' | 'sessions' | 'lean' | 'preview' | 'completed' | 'failed'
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

export type SimulationMethod = 'trade-order-shuffle-v1' | 'session-block-bootstrap-v1'
export type SimulationRequest = { trials: number; seed: number; method: SimulationMethod; blockSessions: number }

export type SimulationResult = {
  method: SimulationMethod
  blockSessions: number | null
  p05EndingPnlCents: number | null
  medianEndingPnlCents: number | null
  p95EndingPnlCents: number | null
  trials: number
  seed: number
  medianDrawdownCents: number
  p95DrawdownCents: number
  worstSampledDrawdownCents: number
  bins: { fromCents: number; toCents: number; count: number }[]
  equityFan?: { indices: number[]; actual: number[]; p05: number[]; p50: number[]; p95: number[]; samples: number[][] } | null
}

export type ReplayBar = { time: number; open: number; high: number; low: number; close: number }

export type TradeReplay = {
  htf?: HtfTrace | null
  side: 'long' | 'short'
  barIntervalSeconds: TriggerInterval
  signalTime: number | null
  signalConfirmedAt?: number | null
  signalKind?: 'CISD' | 'IFVG' | 'CISD + IFVG' | null
  modeledEntryAt?: number | null
  modeledExitAt?: number | null
  nativeEntryAt?: number | null
  nativeExitAt?: number | null
  entryTime: number
  exitTime: number
  entryPrice: number
  stopPrice: number
  targetPrice: number | null
  exitPrice: number
  exitKind: 'timed' | 'stop' | 'gap_stop' | 'target' | 'breakeven'
  shares: number | null
  pointMultiplier?: number | null
  entryConfirmations?: { kind: 'CISD' | 'IFVG'; confirmedAt: number; level: number }[]
  indicators?: {
    showVwap: boolean
    showPivots: boolean
    signalClose: number
    vwapAtSignal: number | null
    vwapMaxDistancePoints: number | null
    pivotLevel: PivotLevel | null
    pivotMaxDistancePoints: number | null
    priorSession: { date: string; closeTime: number; closePrice: number; levels: Record<PivotLevel, number> } | null
    priorSessionIssue: string | null
    vwap: { confirmedAt: number; value: number }[]
  } | null
  bars: ReplayBar[]
  keyBars?: ReplayBar[]
  structureBars?: ReplayBar[]
}

export type ClosedTrade = {
  sessionDate?: string | null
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
  sessions: { date: string; outcome: 'traded' | 'skipped' | 'unavailable'; reason: string; referenceContext?: ReferenceContext | null; htfStats?: Record<string, number> | null }[]
  metrics: BacktestMetrics
  simulation: SimulationResult | null
  historical: { batchId: string; month: string; request: HistoricalRunRequest; archiveSizeBytes: number; archiveModifiedAt: string; dataContract: ContractCode | null; holdoutBaseline?: HoldoutBaseline | null } | null
  legacyQqq: { batchId: string; month: string; request: Omit<HistoricalRunRequest, 'settings'> & { settings: Record<string, unknown> }; archiveSizeBytes: number; archiveModifiedAt: string } | null
}

export type ReferenceContext = { rangePoints: number; netMovePoints: number; moveToRange: number }

export type DiagnosticContext = {
  referenceWindow: string | null
  references: (ReferenceContext & { date: string; source: 'session' | 'replay' })[]
  rateStatus: 'ready' | 'missing' | 'invalid'
  rates: { date: string; observationDate: string; availableFrom: string; percent: number }[]
}
