import { formatUsd } from './format'
import type { ExperimentMetric, SavedBacktest } from './types'

export const experimentMetrics: Record<ExperimentMetric, string> = {
  net_per_session: 'Net P&L per covered session',
  net_per_trade: 'Net P&L per trade',
  profit_factor: 'Profit factor',
}

export function experimentValue(metric: ExperimentMetric, value: number | null) {
  return value === null ? '—' : metric === 'profit_factor' ? value.toFixed(2) : formatUsd(value)
}

export function evidenceLabel(run: SavedBacktest) {
  if (run.forwardPaper) return 'Forward paper · imported'
  if (run.historical?.experiment) return 'Locked holdout'
  if (run.historical?.holdoutBaseline) return 'Legacy holdout'
  return run.historical || run.legacyQqq ? 'Exploratory backtest' : 'Imported trade log'
}
