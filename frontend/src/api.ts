import type {
  AccountCreatePayload,
  BacktestImport,
  BacktestOptions,
  BacktestSummary,
  HistoricalJob,
  HistoricalRunRequest,
  SavedBacktest,
  SimulationRequest,
  SimulationResult,
  TradeReplay,
  BotCreatePayload,
  DataSourceCreatePayload,
  DeskState,
  DiagnosticContext,
  ExperimentCriteria,
  PortfolioSimulateRequest,
  PortfolioSimulateResponse,
  ResearchEvaluateRequest,
  ResearchLogResponse,
  ResearchPlan,
  QuoteSample,
  StrategyCreatePayload,
} from './types'

export class ApiError extends Error {
  status: number
  code: string

  constructor(status: number, code: string, message: string) {
    super(message)
    this.status = status
    this.code = code
  }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, {
    ...init,
    cache: 'no-store',
    headers: {
      'Content-Type': 'application/json',
      ...(init?.headers ?? {}),
    },
  })

  if (!response.ok) {
    let code = 'request_failed'
    let message = `Request failed (${response.status})`
    try {
      const data = (await response.json()) as {
        code?: string
        message?: string
        detail?: string | Array<{ msg?: string; loc?: Array<string | number> }>
      }
      if (data.code) code = data.code
      if (data.message) {
        message = data.message
      } else if (typeof data.detail === 'string') {
        message = data.detail
      } else if (Array.isArray(data.detail) && data.detail.length > 0) {
        const first = data.detail[0]
        const field = first.loc ? first.loc.slice(1).join('.') : ''
        message = field ? `${field}: ${first.msg ?? 'Invalid value'}` : first.msg ?? message
      }
    } catch {
      // Keep fallback message
    }
    throw new ApiError(response.status, code, message)
  }

  return (await response.json()) as T
}

// Candles are immutable for a given run and index. Reuse them across Compare
// and Trades, retaining only a few recent selections in this browser tab.
const recentCandles = new Map<string, TradeReplay>()
async function readCandles(path: string, signal?: AbortSignal) {
  const cached = recentCandles.get(path)
  if (cached) return cached
  const replay = await request<TradeReplay>(path, { signal })
  if (!signal?.aborted) {
    recentCandles.set(path, replay)
    if (recentCandles.size > 8) recentCandles.delete(recentCandles.keys().next().value!)
  }
  return replay
}

export const api = {
  getDesk: (signal?: AbortSignal) => request<DeskState>('/api/desk', { method: 'GET', signal }),

  createAccount: (payload: AccountCreatePayload) =>
    request<DeskState>('/api/accounts', { method: 'POST', body: JSON.stringify(payload) }),

  updateAccount: (accountId: string, payload: AccountCreatePayload) =>
    request<DeskState>(`/api/accounts/${encodeURIComponent(accountId)}`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    }),

  latchKillSwitch: (accountId: string) =>
    request<DeskState>(`/api/accounts/${encodeURIComponent(accountId)}/kill-switch/latch`, {
      method: 'POST',
    }),

  resetKillSwitch: (accountId: string) =>
    request<DeskState>(`/api/accounts/${encodeURIComponent(accountId)}/kill-switch/reset`, {
      method: 'POST',
    }),

  deleteAccount: (accountId: string, force = false) =>
    request<DeskState>(
      `/api/accounts/${encodeURIComponent(accountId)}?force=${force ? 'true' : 'false'}`,
      { method: 'DELETE' }
    ),

  globalEmergencyStop: () => request<DeskState>('/api/emergency-stop', { method: 'POST' }),

  createStrategy: (payload: StrategyCreatePayload) =>
    request<DeskState>('/api/strategies', { method: 'POST', body: JSON.stringify(payload) }),

  deleteStrategy: (strategyId: string, force = false) =>
    request<DeskState>(
      `/api/strategies/${encodeURIComponent(strategyId)}?force=${force ? 'true' : 'false'}`,
      { method: 'DELETE' }
    ),

  createBot: (payload: BotCreatePayload) =>
    request<DeskState>('/api/bots', { method: 'POST', body: JSON.stringify(payload) }),

  commandBot: (botId: string, action: 'arm' | 'pause' | 'halt' | 'stop') =>
    request<DeskState>(`/api/bots/${encodeURIComponent(botId)}/command`, {
      method: 'POST',
      body: JSON.stringify({ action }),
    }),

  deleteBot: (botId: string) =>
    request<DeskState>(`/api/bots/${encodeURIComponent(botId)}`, { method: 'DELETE' }),

  discoverDataSources: (signal: AbortSignal) =>
    request<{ roots: string[]; downloads: DataSourceCreatePayload[] }>('/api/data-sources/discover', { signal }),

  createDataSource: (payload: DataSourceCreatePayload) =>
    request<DeskState>('/api/data-sources?check=true', { method: 'POST', body: JSON.stringify(payload) }),

  rescanDataSource: (sourceId: string) =>
    request<DeskState>(`/api/data-sources/${encodeURIComponent(sourceId)}/rescan`, {
      method: 'POST',
    }),

  deleteDataSource: (sourceId: string) =>
    request<DeskState>(`/api/data-sources/${encodeURIComponent(sourceId)}`, { method: 'DELETE' }),

  listBacktests: (signal: AbortSignal) => request<BacktestSummary[]>('/api/backtests', { signal }),
  listBacktestDrafts: (signal: AbortSignal) => request<BacktestSummary[]>('/api/backtests/drafts', { signal }),
  backtestOptions: (signal: AbortSignal) => request<BacktestOptions>('/api/backtests/options', { signal }),
  backtestBlueprint: (signal?: AbortSignal) =>
    request<{ path: string; markdown: string }>('/api/backtests/blueprint', { signal }),
  backtestDiagnostics: (id: string, saved: boolean, signal?: AbortSignal) =>
    request<DiagnosticContext>(`/api/backtests/${saved ? '' : 'drafts/'}${encodeURIComponent(id)}/diagnostics`, { signal }),
  launchBacktest: (payload: HistoricalRunRequest) =>
    request<HistoricalJob>('/api/backtests/jobs', { method: 'POST', body: JSON.stringify(payload) }),
  launchHoldout: (tuningId: string, months: string[]) =>
    request<HistoricalJob>(`/api/backtests/${encodeURIComponent(tuningId)}/holdout`, {
      method: 'POST', body: JSON.stringify({ months }),
    }),
  backtestJob: (id: string, signal: AbortSignal) =>
    request<HistoricalJob>(`/api/backtests/jobs/${encodeURIComponent(id)}`, { signal }),
  getBacktest: (id: string, signal?: AbortSignal, includeReplay = false) =>
    request<SavedBacktest>(
      `/api/backtests/${encodeURIComponent(id)}?includeReplay=${includeReplay ? 'true' : 'false'}`,
      { signal },
    ),
  getBacktestTradeReplay: (id: string, tradeIndex: number, signal?: AbortSignal) =>
    readCandles(`/api/backtests/${encodeURIComponent(id)}/trades/${tradeIndex}/replay`, signal),
  getBacktestDraft: (id: string, signal?: AbortSignal, includeReplay = false) =>
    request<SavedBacktest>(
      `/api/backtests/drafts/${encodeURIComponent(id)}?includeReplay=${includeReplay ? 'true' : 'false'}`,
      { signal },
    ),
  getBacktestDraftTradeReplay: (id: string, tradeIndex: number, signal?: AbortSignal) =>
    readCandles(`/api/backtests/drafts/${encodeURIComponent(id)}/trades/${tradeIndex}/replay`, signal),
  saveBacktestDraft: (id: string, includeReplay = false) =>
    request<SavedBacktest>(
      `/api/backtests/drafts/${encodeURIComponent(id)}/save?includeReplay=${includeReplay ? 'true' : 'false'}`,
      { method: 'POST' },
    ),
  saveBacktestDraftBatch: (batchId: string) =>
    request<SavedBacktest[]>(`/api/backtests/drafts/batch/${encodeURIComponent(batchId)}/save`, { method: 'POST' }),
  discardBacktestDraft: (id: string) =>
    request<BacktestSummary[]>(`/api/backtests/drafts/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  clearBacktestDrafts: () =>
    request<BacktestSummary[]>('/api/backtests/drafts', { method: 'DELETE' }),
  deleteBacktest: (id: string) =>
    request<BacktestSummary[]>(`/api/backtests/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  clearBacktests: () =>
    request<BacktestSummary[]>('/api/backtests', { method: 'DELETE' }),
  importBacktest: (payload: BacktestImport) =>
    request<SavedBacktest>('/api/backtests/import', { method: 'POST', body: JSON.stringify(payload) }),
  simulateBacktest: (id: string, settings: SimulationRequest) =>
    request<SimulationResult>(`/api/backtests/${encodeURIComponent(id)}/monte-carlo`, {
      method: 'POST', body: JSON.stringify(settings),
    }),
  simulateBacktestDraft: (id: string, settings: SimulationRequest) =>
    request<SimulationResult>(`/api/backtests/drafts/${encodeURIComponent(id)}/monte-carlo`, {
      method: 'POST', body: JSON.stringify(settings),
    }),

  simulatePortfolio: (payload: PortfolioSimulateRequest) =>
    request<PortfolioSimulateResponse>('/api/portfolio/simulate', {
      method: 'POST', body: JSON.stringify(payload),
    }),
  getResearchLog: (signal?: AbortSignal) =>
    request<ResearchLogResponse>('/api/research/log', { signal }),
  evaluateResearch: (payload: ResearchEvaluateRequest) =>
    request<ResearchLogResponse>('/api/research/evaluate', {
      method: 'POST', body: JSON.stringify(payload),
    }),
  auditAllResearch: () =>
    request<ResearchLogResponse>('/api/research/audit-all', { method: 'POST' }),
  deleteResearchExperiment: (expId: string) =>
    request<ResearchLogResponse>(`/api/research/log/${encodeURIComponent(expId)}`, { method: 'DELETE' }),
  listResearchPlans: (signal?: AbortSignal) => request<ResearchPlan[]>('/api/research/plans', { signal }),
  lockResearchPlan: (payload: ExperimentCriteria & { baselineRunId: string; months: string[] }) =>
    request<ResearchPlan>('/api/research/plans', { method: 'POST', body: JSON.stringify(payload) }),
  runResearchPlan: (id: string) =>
    request<HistoricalJob>(`/api/research/plans/${encodeURIComponent(id)}/run`, { method: 'POST' }),
  executionQuote: (contract: string, at: number, signal: AbortSignal) =>
    request<QuoteSample | null>(`/api/execution/quote?contract=${encodeURIComponent(contract)}&at=${at}`, { signal }),

  clearEvents: () => request<DeskState>('/api/events', { method: 'DELETE' }),
}
