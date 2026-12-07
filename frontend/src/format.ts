import type {
  AccountCategory,
  BotMode,
  BotStatus,
  BrokerAdapter,
  DrawdownMode,
  StrategyDirection,
} from './types'

const usdFormatter = new Intl.NumberFormat('en-US', {
  style: 'currency',
  currency: 'USD',
  maximumFractionDigits: 2,
})

const usdCompactFormatter = new Intl.NumberFormat('en-US', {
  style: 'currency',
  currency: 'USD',
  maximumFractionDigits: 0,
})

const utcClockFormatter = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'UTC',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hour12: false,
})

const utcDateFormatter = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'UTC',
  year: 'numeric',
  month: 'short',
  day: '2-digit',
})

export function formatUsd(value: number | null | undefined, compact = false): string {
  if (value === null || value === undefined) return '—'
  return compact ? usdCompactFormatter.format(value) : usdFormatter.format(value)
}

export function formatBytes(bytes: number): string {
  if (bytes <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let idx = 0
  let size = bytes
  while (size >= 1024 && idx < units.length - 1) {
    size /= 1024
    idx += 1
  }
  return `${size >= 100 || idx === 0 ? size.toFixed(0) : size.toFixed(1)} ${units[idx]}`
}

export function formatUtcTime(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso
  return `${utcClockFormatter.format(date)} UTC`
}

export function formatUtcDateTime(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso
  return `${utcDateFormatter.format(date)} · ${utcClockFormatter.format(date)} UTC`
}

export const CATEGORY_LABELS: Record<AccountCategory, string> = {
  prop_eval: 'Prop Eval',
  prop_funded: 'Prop Funded',
  personal: 'Personal',
}

export const DRAWDOWN_LABELS: Record<DrawdownMode, string> = {
  eod: 'End of Day',
  intraday: 'Intraday',
  none: 'Fixed / None',
}

export const BROKER_LABELS: Record<BrokerAdapter, string> = {
  none: 'Not linked yet',
  tradovate: 'Tradovate',
  rithmic: 'Rithmic',
  projectx: 'ProjectX',
  ibkr: 'Interactive Brokers',
}

export const DIRECTION_LABELS: Record<StrategyDirection, string> = {
  long_only: 'Long Only',
  short_only: 'Short Only',
  both: 'Long & Short',
}

export const MODE_LABELS: Record<BotMode, string> = {
  backtest_only: 'Backtest Only',
  paper: 'Paper Trading',
  live: 'Live Trading',
}

export const BOT_STATUS_LABELS: Record<BotStatus, string> = {
  stopped: 'Stopped',
  armed: 'Armed for research',
  paused: 'Paused',
  halted: 'Halted',
}

export const FUTURES_PRESETS = ['NQ', 'MNQ', 'ES', 'MES', 'YM', 'RTY', 'GC', 'CL']
export const FIRM_PRESETS = ['Topstep', 'Apex', 'FundedNext', 'Tradeify', 'Interactive Brokers', 'Personal']
