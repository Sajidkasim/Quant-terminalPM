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

export type NavSection = 'overview' | 'data' | 'accounts' | 'bots' | 'strategies' | 'audit' | 'backtests' | 'portfolio'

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
  evidence?: 'exploration' | 'legacy_holdout' | 'locked_holdout' | 'forward_paper' | 'imported' | null
  saved: boolean
}

export type ContractCode = 'MNQ' | 'NQ' | 'ES' | 'XAUUSD' | 'EURUSD' | 'GBPUSD'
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
  allowedRegimes?: string | null
}

export type BacktestEngineId = 'primus-python' | 'lumibot' | 'lean'

export type HtfSettings = Pick<OpeningSettings,
  'contract' | 'allowProxy' | 'direction' | 'sizingMode' | 'accountSizeUsd' | 'maxContracts' |
  'riskPercent' | 'contracts' | 'feeCentsPerContractPerSide' | 'slippageTicksPerSide' |
  'postExitMinutes' | 'minRewardRisk' | 'stopBufferTicks' | 'allowedRegimes'> & {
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

export type QuadrantSettings = HtfSettings & {
  minWickPct: number
  minWickPoints: number
  quadrantTarget: '2r' | '3r' | 'opposite'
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

export type MacroSettings = {
  macroStart: '09:45' | '09:50' | '10:45' | '10:50' | 'both' | '09:30'
  macroSchedule?: 'original' | 'extended'
  smtMode?: 'required' | 'off' | null
  dayAnchor?: 'cash' | 'futures' | '20:00' | '00:00'
  entryModel?: 'next_open' | 'fvg_retest' | 'pullback_fvg_retest' | 'displacement_fvg_retest'
  triggerSeconds: 15 | 30 | 60
  targetR: 2 | 3
  breakevenAtR?: number | null
  londonStart: string | null
  londonEnd: string | null
  londonTimezone: string
  asiaStart?: string | null
  asiaEnd?: string | null
  timedExit: '16:00'
  contract: ContractCode
  allowProxy: boolean
  contracts: 1
  sizingMode: 'fixed_contracts' | 'risk_percent'
  riskPercent?: 1
  accountSizeUsd: number
  feeCentsPerContractPerSide: number
  slippageTicksPerSide: number
  allowedRegimes?: string | null
}

export type AsiaLondonConfirmation = 'mss' | 'ifvg' | 'cisd'
export type AsiaLondonTpMode = '1:2' | '1:3' | 'both_50_50'

export type AsiaLondonSettings = {
  sessionTimezone: string
  asiaStart: string
  asiaEnd: string
  londonStart: string
  londonEnd: string
  timedExit: string
  entryConfirmation: AsiaLondonConfirmation
  useMss?: boolean
  useIfvg?: boolean
  useCisd?: boolean
  confirmationMode?: 'any' | 'two' | 'all'
  esSmtConfirm?: boolean
  pivotLength: number
  ifvgLookback: number
  tpMode: AsiaLondonTpMode
  breakevenAtR?: number | null
  stopBufferTicks: number
  oneTradePerSession: boolean
  direction: DirectionFilter
  triggerSeconds: 60
  contract: ContractCode
  allowProxy: boolean
  postExitMinutes: number
  sizingMode: SizingMode
  accountSizeUsd: number
  maxContracts: number | null
  riskPercent: number
  contracts: number
  feeCentsPerContractPerSide: number
  slippageTicksPerSide: number
  allowedRegimes?: string | null
}

export type AsiaLondonTrace = {
  asiaStart: number
  asiaEnd: number
  asiaHigh: number
  asiaLow: number
  londonStart: number
  londonEnd: number
  sweptSide: 'high' | 'low'
  sweepAt: number
  sweepExtreme: number
  confirmationKind: string
  confirmationLevel: number
  esSmtConfirmed?: boolean | null
  esMssLevel?: number | null
  tpMode: AsiaLondonTpMode
  tp1Price: number
  tp2Price?: number | null
  tp1ExitAt?: number | null
  tp1Qty?: number | null
  tp2Qty?: number | null
}

export type HtfPivotReactionMode = 'both' | 'rejection' | 'acceptance'
export type HtfPivotTargetMode = 'nearest' | 'next_pivot' | 'prior_day' | 'prior_week' | 'htf_swing'
export type HtfPivotHoldMode = 'overnight_flat_weekend' | 'intraday_cash'
export type HtfPivotEntryMode = 'next_open' | 'retrace_limit'

export type HtfPivotSettings = {
  htfMinutes: 240 | 1440
  htfSwingStrength: number
  m15PivotLength: number
  entryMode?: HtfPivotEntryMode
  retracePct?: number
  retraceMaxBars?: number
  requireFib?: boolean
  fibMinPct: number
  fibMaxPct: number
  pivotReaction: HtfPivotReactionMode
  pivotLookbackBars: number
  pivotSnapPct: number
  stopBufferTicks: number
  targetMode: HtfPivotTargetMode
  minRewardRisk: number
  breakevenAtR?: number | null
  holdMode: HtfPivotHoldMode
  maxSessions: number
  weekendBufferMinutes: number
  direction: DirectionFilter
  triggerSeconds: 900
  contract: ContractCode
  allowProxy: boolean
  postExitMinutes: number
  sizingMode: SizingMode
  accountSizeUsd: number
  maxContracts: number | null
  riskPercent: number
  contracts: number
  feeCentsPerContractPerSide: number
  slippageTicksPerSide: number
  allowedRegimes?: string | null
}

export type HtfPivotTrace = {
  htfMinutes: 240 | 1440
  htfBias: 'bullish' | 'bearish'
  fibUsed?: boolean
  legLow: number
  legHigh: number
  fibZoneLow: number
  fibZoneHigh: number
  fibMinPct: number
  fibMaxPct: number
  pivotName: string
  pivotPrice: number
  reactionKind: 'Rejection' | 'Acceptance'
  reactionAt: number
  m15SwingPrice: number
  mssLevel: number
  stopSource: string
  targetName: string
  weeklyPivots: Record<string, number>
}

export type HistoricalRunRequest = {
  engine: BacktestEngineId
  strategy: string
  datasetId: string
  months: string[]
  settings: OpeningSettings | HtfSettings | MacroSettings | AsiaLondonSettings | HtfPivotSettings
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
  runnerKind: 'opening_structure_shift' | 'htf_precision' | 'macro_reversal' | 'asia_london' | 'htf_pivot_m15' | 'none'
  defaultMacro?: MacroSettings | null
  defaultHtf?: HtfSettings | null
  defaultQuadrant?: QuadrantSettings | null
  defaultAsiaLondon?: AsiaLondonSettings | null
  defaultHtfPivot?: HtfPivotSettings | null
  supportsSpot?: boolean
  defaultSettings: OpeningSettings | null
  referenceStart?: string
  referenceEnd?: string
}

export type BacktestOptions = {
  engines: { id: BacktestEngineId; name: string; available: boolean; detail: string }[]
  settings: OpeningSettings
  datasets: BacktestDataset[]
  spotDatasets?: { symbol: string; firstDay: string; lastDay: string; candles: number }[]
  strategies: StrategyCatalogEntry[]
  blueprintPath: string
}

type MonthCoverage = { month: string; coverage: 'in-range' | 'partial' | 'outside-range'; expectedSessions?: number; estimatedSessions?: number }
export type BacktestDataset = {
  id: string; label: string; dataContracts: ContractCode[]; schemaType?: 'ohlcv-1m' | 'ohlcv-1s'
  paired?: boolean; isSpot?: boolean; archiveSizeBytes: number; archiveModifiedAt: string
  months: MonthCoverage[]; secondMonths?: MonthCoverage[] | null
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
  forwardPaper?: boolean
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

type MacroSweepMarket = { levelAt: number; level: number; wick: number; swept: boolean }
export type MacroSweepTrace = {
  rangeStart: number
  rangeEnd: number
  sweepAt: number
  side: 'high' | 'low'
  nq: MacroSweepMarket
  es: MacroSweepMarket
}

export type TradeReplay = {
  htf?: HtfTrace | null
  macroSwing?: { swingAt: number; confirmedAt: number; price: number } | null
  macroSweep?: MacroSweepTrace | null
  quadrant?: {
    wickAt: number; wickKnownAt: number; keyMinutes: number; base: number; tip: number
    lower: [number, number]; upper: [number, number]; touchedZone: 'lower' | 'upper'
    tapAt: number; swingAt: number; swingPrice: number; confirmation: string
  } | null
  asiaLondon?: AsiaLondonTrace | null
  htfPivot?: HtfPivotTrace | null
  side: 'long' | 'short'
  barIntervalSeconds: TriggerInterval | 900
  signalTime: number | null
  signalConfirmedAt?: number | null
  signalKind?: 'CISD' | 'IFVG' | 'CISD + IFVG' | null
  modeledEntryAt?: number | null
  modeledExitAt?: number | null
  eligibleEntryAt?: number | null
  entryOrder?: 'next_open' | 'resting_limit' | null
  competingLevels?: boolean | null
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
  macroEsBars?: ReplayBar[]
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
  sessions: { date: string; outcome: 'traded' | 'skipped' | 'unavailable'; reason: string; sourceBarSeconds?: 1 | 60 | null; referenceContext?: ReferenceContext | null; htfStats?: Record<string, number> | null }[]
  metrics: BacktestMetrics
  simulation: SimulationResult | null
  historical: { batchId: string; month: string; request: HistoricalRunRequest; archiveSizeBytes: number; archiveModifiedAt: string; dataContract: ContractCode | null;
    holdoutBaseline?: HoldoutBaseline | null; experiment?: FrozenExperiment | null; archiveParts?: ArchivePart[];
    regimeVersion?: string | null; engineVersion?: string | null } | null
  legacyQqq: { batchId: string; month: string; request: Omit<HistoricalRunRequest, 'settings'> & { settings: Record<string, unknown> }; archiveSizeBytes: number; archiveModifiedAt: string } | null
}

export type ArchivePart = { file: string; barSeconds: 1 | 60; bytes: number; version: string }
export type ExperimentMetric = 'net_per_session' | 'net_per_trade' | 'profit_factor'
export type ExperimentCriteria = { hypothesis: string; metric: ExperimentMetric; minimumValue: number; minimumTrades: number; minimumCoveragePct: number }
export type FrozenExperiment = ExperimentCriteria & {
  id: string; lockedAt: string
  markets: { signal: ContractCode[]; confirmation: ContractCode[]; prices: ContractCode; execution: ContractCode }
}
export type ResearchPlan = {
  experiment: FrozenExperiment; baseline: HoldoutBaseline; baselineName: string; request: HistoricalRunRequest
  archiveSizeBytes: number; archiveModifiedAt: string; archiveParts: ArchivePart[]
  engineVersion: string
  result: { passed: boolean | null; measuredValue: number | null; trades: number; coveragePct: number | null; reason: string } | null
  resultRunId: string | null
}
export type QuoteSample = { observedAt: number; bid: number; ask: number }

export type ReferenceContext = { rangePoints: number; netMovePoints: number; moveToRange: number }

export type RegimeCode = 'low_vol_trend' | 'high_vol_trend' | 'low_vol_chop' | 'high_vol_chop'

export type SessionRegime = {
  date: string
  asOfDate: string
  regime: RegimeCode
  volatility: 'high' | 'low'
  trend: 'trend' | 'chop'
  bias: 'bull' | 'bear'
  atr20Pct: number
  volBaselinePct: number
  efficiency20: number
}

export type DiagnosticContext = {
  referenceWindow: string | null
  references: (ReferenceContext & { date: string; source: 'session' | 'replay' })[]
  rateStatus: 'ready' | 'missing' | 'invalid'
  rates: { date: string; observationDate: string; availableFrom: string; percent: number }[]
  regimeStatus?: 'ready' | 'missing' | 'invalid'
  regimes?: SessionRegime[]
}

export type PortfolioBotInput = {
  runId: string
  weight: number
  allowedRegimes: RegimeCode[] | null
  enabled: boolean
}

export type PortfolioSimulateRequest = {
  bots: PortfolioBotInput[]
  startingBalanceUsd: number
  dailyLossLimitUsd: number | null
  maxOpenRiskUsd?: number | null
  dateFrom: string | null
  dateTo: string | null
  monteCarloTrials: number
  seed: number
}

export type PortfolioSplitMetrics = {
  trades: number
  wins: number
  winRatePct: number
  netPnlCents: number
  profitFactor: number | null
  maxDrawdownCents: number
}

export type PortfolioEquityPoint = {
  date: string
  balanceCents: number
  cumulativePnlCents: number
  dayPnlCents: number
  drawdownCents: number
  tradeCount: number
}

export type PortfolioBotContribution = {
  runId: string
  name: string
  weight: number
  allowedRegimes: string | null
  trades: number
  wins: number
  winRatePct: number
  netPnlCents: number
  grossPnlCents: number
  profitFactor: number | null
  standaloneDrawdownCents: number
  avgTradeCents: number
}

export type PortfolioCorrelationMatrix = {
  runIds: string[]
  labels: string[]
  values: (number | null)[][]
  sampleSessions: number[][]
}

export type PortfolioRegimeRow = {
  code: RegimeCode
  label: string
  trades: number
  wins: number
  winRatePct: number
  netPnlCents: number
  profitFactor: number | null
  maxDrawdownCents: number
}

export type PortfolioYearRow = {
  year: string
  trades: number
  wins: number
  winRatePct: number
  netPnlCents: number
  grossPnlCents: number
}

export type PortfolioMonteCarlo = {
  trials: number
  seed: number
  blockSessions: number
  p05EndingPnlCents: number
  medianEndingPnlCents: number
  p95EndingPnlCents: number
  medianDrawdownCents: number
  p95DrawdownCents: number
  worstDrawdownCents: number
  recommendedKillSwitchCents: number
}

export type PortfolioDayExtreme = {
  date: string
  pnlCents: number
  trades: number
}

export type PortfolioSimulateResponse = {
  startingBalanceUsd: number
  endingBalanceCents: number
  netPnlCents: number
  grossPnlCents: number
  totalFrictionCents: number
  tradeCount: number
  blockedByDailyLimit: number
  wins: number
  losses: number
  winRatePct: number
  profitFactor: number | null
  grossProfitFactor: number | null
  maxDrawdownCents: number
  maxDrawdownPct: number
  sumStandaloneDrawdownCents: number
  drawdownReductionPct: number
  sharpe: number | null
  sortino: number | null
  breakEvenExtraTicks: number | null
  tradesPerMonth: number
  bestDay: PortfolioDayExtreme | null
  worstDay: PortfolioDayExtreme | null
  inSample: PortfolioSplitMetrics
  outOfSample: PortfolioSplitMetrics
  equityCurve: PortfolioEquityPoint[]
  botContributions: PortfolioBotContribution[]
  correlationMatrix: PortfolioCorrelationMatrix
  regimes: PortfolioRegimeRow[]
  yearly: PortfolioYearRow[]
  monteCarlo: PortfolioMonteCarlo | null
  commonCoveredSessions: number
  openRisk: {
    peakOpenPositions: number; peakPendingOrders: number; peakReservedRiskCents: number; markedDrawdownCents: number
    blockedByRiskCap: number; blockedWithoutRiskData: number; modeledTrades: number; tradesWithMarks: number
    closeOnlyTrades: number; overlappingEntrySignals: number
  }
}

export type ResearchGateCheck = {
  id: 'simplicity' | 'in_sample' | 'slippage' | 'out_of_sample' | 'drawdown'
  label: string
  passed: boolean
  measured: string
  threshold: string
  detail: string
}

export type ResearchExperiment = {
  id: string
  createdAt: string
  runId: string
  runName: string
  strategyVersion: string
  hypothesis: string
  changedVariable: string
  allowedRegimes: string | null
  verdict: 'promoted' | 'rejected'
  passedGates: number
  totalGates: number
  summary: string
  trades: number
  netPnlCents: number
  profitFactor: number | null
  maxDrawdownCents: number
  isTrades: number
  isNetPnlCents: number
  isProfitFactor: number | null
  oosTrades: number
  oosNetPnlCents: number
  oosProfitFactor: number | null
  breakEvenExtraTicks: number | null
  regimePnlCents: Record<string, number>
  gates: ResearchGateCheck[]
  notes: string | null
}

export type ResearchProposal = {
  id: string
  priority: 'high' | 'medium' | 'low'
  targetRegime: string | null
  title: string
  hypothesis: string
  changedVariable: string
  rationale: string
  basedOnRunId: string | null
}

export type RegimeCoverageSlot = {
  code: RegimeCode
  label: string
  status: 'covered' | 'candidate' | 'uncovered' | 'cash'
  promotedCount: number
  bestBotName: string | null
  bestRunId: string | null
  bestPf: number | null
  bestNetPnlCents: number | null
}

export type ResearchEvaluateRequest = {
  runId: string
  hypothesis: string
  changedVariable: string
  allowedRegimes: RegimeCode[] | null
  notes?: string | null
}

export type ResearchLogResponse = {
  experiments: ResearchExperiment[]
  promotedCount: number
  rejectedCount: number
  coverage: RegimeCoverageSlot[]
  proposals: ResearchProposal[]
  gateRules: string[]
}
