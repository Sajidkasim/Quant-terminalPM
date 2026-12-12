import type { ClosedTrade, DiagnosticContext, ReferenceContext, SavedBacktest, TradeReplay } from './types'

export type Grouping = 'year' | 'month' | 'season' | 'weekday' | 'ratio' | 'range' | 'rate' | 'side' | 'exit'
export type DiagnosticBucket = {
  key: string
  pnl: number
  trades: number
  wins: number
  covered: number
  unavailable: number
  maxDrawdown: number
  indices: number[]
}

type Session = SavedBacktest['sessions'][number]
type BucketInput = { date: string; reference?: ReferenceContext; rate?: number; trade?: ClosedTrade }

const weekdays = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']
const months = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December']

export function moveBucket(context?: ReferenceContext) {
  if (!context || context.rangePoints === 0 || context.moveToRange == null) return 'Unavailable'
  if (context.moveToRange <= 0.30) return '0–30%'
  if (context.moveToRange >= 0.65) return '65–100%'
  return '>30% to <65%'
}

export function rangeBucket(context?: ReferenceContext) {
  const points = context?.rangePoints
  if (points == null) return 'Unavailable'
  if (points < 25) return '0 to <25 pts'
  if (points < 50) return '25 to <50 pts'
  if (points < 100) return '50 to <100 pts'
  return '≥100 pts'
}

function groupKey(group: Grouping, { date, reference, rate, trade }: BucketInput) {
  switch (group) {
    case 'year': return date.slice(0, 4)
    case 'month': return date.slice(0, 7)
    case 'season': return months[Number(date.slice(5, 7)) - 1]
    case 'weekday': return weekdays[new Date(date + 'T00:00:00Z').getUTCDay()]
    case 'ratio': return moveBucket(reference)
    case 'range': return rangeBucket(reference)
    case 'rate': return rate == null ? 'Unknown' : rate < 2 ? 'Below 2%' : rate < 4 ? '2% to below 4%' : '4% or higher'
    case 'side': return trade?.replay?.side === 'long' ? 'Long' : trade?.replay?.side === 'short' ? 'Short' : 'Unknown'
    case 'exit': return trade?.replay ? ({
      timed: 'Time exit', stop: 'Stop', gap_stop: 'Stop gap', target: 'Target', breakeven: 'Breakeven stop',
    })[trade.replay.exitKind] : 'Unknown'
  }
}

export function diagnosticGroups(
  trades: ClosedTrade[], sessions: Session[], context: DiagnosticContext | undefined, group: Grouping,
): DiagnosticBucket[] {
  const buckets = new Map<string, DiagnosticBucket & { peak: number }>()
  const references = new Map<string, ReferenceContext>()
  const rates = new Map(context?.rates.map((row) => [row.date, row.percent]))
  for (const session of sessions) {
    if (session.referenceContext && session.outcome !== 'unavailable') references.set(session.date, session.referenceContext)
  }
  for (const row of context?.references ?? []) references.set(row.date, row)
  function bucketFor(date: string, trade?: ClosedTrade) {
    const key = groupKey(group, { date, trade, reference: references.get(date), rate: rates.get(date) })
    let bucket = buckets.get(key)
    if (!bucket) {
      bucket = { key, pnl: 0, peak: 0, maxDrawdown: 0, trades: 0, wins: 0, covered: 0, unavailable: 0, indices: [] }
      buckets.set(key, bucket)
    }
    return bucket
  }
  if (group !== 'side' && group !== 'exit') {
    for (const session of sessions) {
      const bucket = bucketFor(session.date)
      if (session.outcome === 'unavailable') bucket.unavailable += 1
      else bucket.covered += 1
    }
  }
  trades.forEach((trade, index) => {
    const bucket = bucketFor((trade.sessionDate ?? trade.closedAt).slice(0, 10), trade)
    bucket.trades += 1
    bucket.wins += Number(trade.netPnlCents > 0)
    bucket.pnl += trade.netPnlCents
    bucket.peak = Math.max(bucket.peak, bucket.pnl)
    bucket.maxDrawdown = Math.max(bucket.maxDrawdown, bucket.peak - bucket.pnl)
    bucket.indices.push(index)
  })
  return [...buckets.values()]
}

export function tradedDays(trades: ClosedTrade[]) {
  const byDate = new Map<string, { date: string; pnl: number; count: number; firstReplay: number | null }>()
  trades.forEach((trade, index) => {
    const date = (trade.sessionDate ?? trade.closedAt).slice(0, 10)
    const day = byDate.get(date) ?? { date, pnl: 0, count: 0, firstReplay: null }
    day.pnl += trade.netPnlCents
    day.count += 1
    if (day.firstReplay === null && trade.replay) day.firstReplay = index
    byDate.set(date, day)
  })
  return [...byDate.values()].sort((a, b) => b.pnl - a.pnl || a.date.localeCompare(b.date))
}

export const ROLLING_TRADES = 20
export function rollingExpectancy(trades: ClosedTrade[]) {
  const windows: { firstIndex: number; start: string; end: string; average: number }[] = []
  let sum = 0
  for (let i = 0; i < trades.length; i++) {
    sum += trades[i].netPnlCents
    if (i >= ROLLING_TRADES) sum -= trades[i - ROLLING_TRADES].netPnlCents
    if (i >= ROLLING_TRADES - 1) {
      windows.push({ firstIndex: i - ROLLING_TRADES + 1, start: (trades[i - ROLLING_TRADES + 1].sessionDate ?? trades[i - ROLLING_TRADES + 1].closedAt).slice(0, 10),
        end: (trades[i].sessionDate ?? trades[i].closedAt).slice(0, 10), average: sum / ROLLING_TRADES })
    }
  }
  return windows
}

export function replayExcursions(replay: TradeReplay) {
  const sign = replay.side === 'long' ? 1 : -1
  const realizedMove = sign * (replay.exitPrice - replay.entryPrice)
  let favorable = Math.max(0, realizedMove)
  let adverse = Math.max(0, -realizedMove)
  let interior = 0
  if (replay.htf?.favorableR != null && replay.htf.adverseR != null) {
    const risk = Math.abs(replay.entryPrice - replay.stopPrice)
    favorable = replay.htf.favorableR * risk
    adverse = replay.htf.adverseR * risk
    interior = replay.bars.filter(b => b.time > replay.entryTime && b.time < replay.exitTime).length
    return { favorable, adverse, interior, giveback: Math.max(0, favorable - realizedMove) }
  }
  for (const bar of replay.bars) {
    if (bar.time <= replay.entryTime || bar.time >= replay.exitTime) continue
    const best = sign > 0 ? bar.high : bar.low
    const worst = sign > 0 ? bar.low : bar.high
    favorable = Math.max(favorable, sign * (best - replay.entryPrice))
    adverse = Math.max(adverse, sign * (replay.entryPrice - worst))
    interior += 1
  }
  return { favorable, adverse, interior, giveback: favorable - realizedMove }
}
