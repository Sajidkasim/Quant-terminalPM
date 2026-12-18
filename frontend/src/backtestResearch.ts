import type { ClosedTrade, DiagnosticContext, OpeningSettings, SavedBacktest } from './types'
import { REGIME_META, REGIME_ORDER } from './backtestDiagnostics.ts'

const nyDay = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit',
})

type SessionStatus = SavedBacktest['sessions'][number]['outcome'] | 'unrecorded'
type IndexedTrade = { index: number; trade: ClosedTrade }
type SessionSide = { status: SessionStatus; trades: IndexedTrade[]; pnlCents: number }
export type SessionChange = {
  date: string
  baseline: SessionSide
  selected: SessionSide
  kind: 'coverage' | 'gained' | 'lost' | 'fills' | 'pnl'
  change: string
  deltaCents: number | null
}

function runSessions(run: SavedBacktest) {
  const days = new Map<string, SessionSide>()
  for (const session of run.sessions) {
    days.set(session.date, { status: session.outcome, trades: [], pnlCents: 0 })
  }
  run.trades.forEach((trade, index) => {
    const date = trade.sessionDate ?? nyDay.format(new Date(trade.closedAt))
    const day = days.get(date) ?? { status: 'traded', trades: [], pnlCents: 0 }
    day.status = 'traded'
    day.trades.push({ index, trade })
    day.pnlCents += trade.netPnlCents
    days.set(date, day)
  })
  return days
}

function entryKey({ trade }: IndexedTrade) {
  const r = trade.replay
  return [trade.symbol, r?.side, r?.shares, r?.pointMultiplier, r?.modeledEntryAt ?? r?.entryTime,
    r?.entryPrice, r?.nativeEntryAt]
}

function exitKey({ trade }: IndexedTrade) {
  const r = trade.replay
  return [Date.parse(trade.closedAt), r?.modeledExitAt ?? r?.exitTime, r?.exitPrice, r?.exitKind, r?.nativeExitAt]
}

// Keep entry/exit pairs together while ignoring incidental ordering within a session.
function fingerprint(day: SessionSide, key: (item: IndexedTrade) => unknown) {
  return day.trades.map(item => JSON.stringify(key(item))).sort().join('\n')
}
const fillKey = (item: IndexedTrade) => [entryKey(item), exitKey(item)]
const pnlKey = (item: IndexedTrade) => [fillKey(item), item.trade.netPnlCents]

const unrecorded: SessionSide = { status: 'unrecorded', trades: [], pnlCents: 0 }
export const isCovered = (status: SessionStatus) => status === 'traded' || status === 'skipped'

export function compareSessions(baseline: SavedBacktest, selected: SavedBacktest) {
  const before = runSessions(baseline)
  const after = runSessions(selected)
  const dates = [...new Set([...before.keys(), ...after.keys()])].sort()
  const comparablePnl = baseline.pnlBasis === selected.pnlBasis && selected.pnlBasis !== 'unknown'
  const rows: SessionChange[] = []
  let sharedSessions = 0
  let baselineOnly = 0
  let selectedOnly = 0
  let baselineSharedPnl = 0
  let selectedSharedPnl = 0
  let baselineOnlyPnl = 0
  let selectedOnlyPnl = 0
  for (const date of dates) {
    const left = before.get(date) ?? unrecorded
    const right = after.get(date) ?? unrecorded
    const leftCovered = isCovered(left.status)
    const rightCovered = isCovered(right.status)
    if (leftCovered && rightCovered) {
      sharedSessions++
      baselineSharedPnl += left.pnlCents
      selectedSharedPnl += right.pnlCents
    } else if (leftCovered) {
      baselineOnly++
      baselineOnlyPnl += left.pnlCents
    } else if (rightCovered) {
      selectedOnly++
      selectedOnlyPnl += right.pnlCents
    }
    const countChange = right.trades.length - left.trades.length
    let kind: SessionChange['kind']
    let change: string
    if (!leftCovered || !rightCovered) {
      kind = 'coverage'
      change = !leftCovered && !rightCovered ? 'Neither covered' : 'Coverage differs'
    } else if (countChange) {
      kind = countChange > 0 ? 'gained' : 'lost'
      change = `${countChange > 0 ? '+' : ''}${countChange} ${Math.abs(countChange) === 1 ? 'trade' : 'trades'}`
    } else if (fingerprint(left, fillKey) !== fingerprint(right, fillKey)) {
      kind = 'fills'
      const entry = fingerprint(left, entryKey) !== fingerprint(right, entryKey)
      const exit = fingerprint(left, exitKey) !== fingerprint(right, exitKey)
      change = entry && exit ? 'Entry and exit changed' : entry ? 'Entry or size changed'
        : exit ? 'Exit changed' : 'Fill pairing changed'
    } else if (comparablePnl && fingerprint(left, pnlKey) !== fingerprint(right, pnlKey)) {
      kind = 'pnl'
      change = 'P&L changed'
    } else continue
    rows.push({ date, baseline: left, selected: right, kind, change,
      deltaCents: kind !== 'coverage' && comparablePnl ? right.pnlCents - left.pnlCents : null })
  }
  const changed = rows.filter(row => row.kind !== 'coverage')
  const coverage = rows.filter(row => row.kind === 'coverage')
  const sharedDelta = comparablePnl && sharedSessions ? selectedSharedPnl - baselineSharedPnl : null
  const outsideDelta = comparablePnl ? selectedOnlyPnl - baselineOnlyPnl : null
  const fullDelta = comparablePnl && baseline.summary && selected.summary
    ? selected.summary.netPnlCents - baseline.summary.netPnlCents : null
  const changedSum = changed.reduce((sum, row) => sum + (row.deltaCents ?? 0), 0)
  const reconciled = fullDelta === null ? null : changedSum === (sharedDelta ?? 0) && changedSum + (outsideDelta ?? 0) === fullDelta
  return { rows, changed, coverage, sharedSessions, baselineOnly, selectedOnly, baselineSharedPnl, selectedSharedPnl,
    baselineOnlyPnl, selectedOnlyPnl, comparablePnl, sharedDelta, outsideDelta, fullDelta, reconciled }
}

export function comparisonSummary(sessions: ReturnType<typeof compareSessions>) {
  const { changed, sharedSessions, sharedDelta, outsideDelta, fullDelta, reconciled } = sessions
  const count = (kind: SessionChange['kind']) => changed.filter(row => row.kind === kind).length
  const lines = [
    `${changed.length} changed sessions across ${sharedSessions} shared covered NY dates · ${count('gained')} gained trades · ${count('lost')} lost trades · ${count('fills')} changed fills or exits · ${count('pnl')} P&L only.`,
    `${sessions.baselineOnly} baseline-only covered · ${sessions.selectedOnly} selected-only covered · ${sessions.coverage.length - sessions.baselineOnly - sessions.selectedOnly} neither covered.`,
  ]
  if (fullDelta !== null && outsideDelta !== null) {
    lines.push(`Full-run P&L delta ${signedDollars(fullDelta)}. Shared-date delta ${sharedDelta === null ? 'unavailable' : signedDollars(sharedDelta)}. Outside shared coverage ${signedDollars(outsideDelta)}.`)
    if (reconciled === false) lines.push('Warning: session contributions do not reconcile to the recorded totals.')
  } else lines.push('Monetary differences unavailable because the P&L bases differ or are unknown.')
  return lines
}

// Work from the same scoped trades that drive the dashboard headline. Each trade
// contributes once, even if several levels overlapped on the tap bar.
export function htfReport(trades: ClosedTrade[]) {
  const levels = new Map<string, { count: number; wins: number; net: number }>()
  let net = 0
  let best = -Infinity
  let bestDate = ''
  let ordered = 0
  for (const trade of trades) {
    const r = trade.replay
    const h = r?.htf
    if (!r || !h) return null
    if (h.knownAt <= h.tapAt && h.tapAt < h.structureAt && r.signalTime != null &&
        h.structureAt <= (h.readyAt ?? h.structureAt) && (h.readyAt ?? h.structureAt) <= r.signalTime &&
        r.signalConfirmedAt != null && (h.fillMode === 'limit'
          ? r.signalTime === r.entryTime && r.signalConfirmedAt === r.modeledEntryAt && h.triggerPrice === r.entryPrice
          : r.signalTime < r.signalConfirmedAt) &&
        r.modeledEntryAt != null && r.signalConfirmedAt <= r.modeledEntryAt &&
        r.modeledExitAt != null && r.modeledEntryAt <= r.modeledExitAt) ordered++
    const name = h.levelKind === 'OB' ? 'Order block' : h.levelKind
    const row = levels.get(name) ?? { count: 0, wins: 0, net: 0 }
    row.count++
    if (trade.netPnlCents > 0) row.wins++
    row.net += trade.netPnlCents
    levels.set(name, row)
    net += trade.netPnlCents
    if (trade.netPnlCents > best) {
      best = trade.netPnlCents
      bestDate = trade.sessionDate ?? trade.closedAt.slice(0, 10)
    }
  }
  return trades.length ? { levels: [...levels.entries()], best, bestDate, rest: net - best, ordered } : null
}

export const studyGroups = {
  count: 'Signal count', pattern: 'Signal combination', level: 'Key level',
  side: 'Direction', year: 'Exit year', exit: 'Exit type', weekend: 'Weekend exposure',
  fill: 'Fill vs trigger',
}
export type StudyGroup = keyof typeof studyGroups
export type StudyTrade = { trade: ClosedTrade; index: number }

// The trading week starts on Sunday evening in New York. Old records lack
// the holding flag, so compare the NY entry day with the assigned exit session.
function weekStart(iso: string) {
  const d = new Date(iso + 'T00:00:00Z')
  return d.getTime() - d.getUTCDay() * 86400000
}
export function studyKey(trade: ClosedTrade, by: StudyGroup): string {
  const r = trade.replay
  const h = r?.htf
  if (!r || !h) return 'Unknown'
  switch (by) {
    case 'count': return h.confirmation?.includes('+') ? '2+ signals' : '1 signal'
    case 'pattern': return h.confirmation || 'Unknown'
    case 'level': return h.levelKind === 'OB' ? 'Order block' : h.levelKind
    case 'side': return r.side === 'long' ? 'Long' : 'Short'
    case 'year': return (trade.sessionDate ?? trade.closedAt).slice(0, 4)
    case 'exit': return h.weekendExit ? 'Weekend cutoff' : ({
      stop: 'Stop', target: 'Target', gap_stop: 'Gap through stop', timed: 'Time cutoff', breakeven: 'Breakeven',
    })[r.exitKind] ?? r.exitKind
    case 'weekend': {
      if (h.weekendExit) return 'Weekend cutoff'
      if (h.heldWeekend != null) return h.heldWeekend ? 'Held over weekend' : 'Within week'
      if (!trade.sessionDate || !r.entryTime) return 'Unknown'
      return weekStart(nyDay.format(new Date(r.entryTime * 1000))) !== weekStart(trade.sessionDate)
        ? 'Held over weekend' : 'Within week'
    }
    case 'fill': {
      const delta = (r.entryPrice - h.triggerPrice) * (r.side === 'long' ? 1 : -1)
      return delta === 0 ? 'At trigger' : delta > 0 ? 'Worse price' : 'Better price'
    }
  }
}

export function studyMetrics(items: StudyTrade[]) {
  let net = 0, peak = 0, drawdown = 0, wins = 0, measured = 0
  let best: StudyTrade | undefined, worst: StudyTrade | undefined
  const reached = [0, 0, 0]
  for (const item of items) {
    const cents = item.trade.netPnlCents
    if (!best || best.trade.netPnlCents < cents) best = item
    if (!worst || worst.trade.netPnlCents > cents) worst = item
    net += cents
    peak = Math.max(peak, net)
    drawdown = Math.max(drawdown, peak - net)
    if (cents > 0) wins++
    const move = item.trade.replay?.htf?.favorableR
    if (move != null) {
      measured++
      for (let n = 1; n <= 3; n++) if (move >= n) reached[n - 1]++
    }
  }
  return { net, drawdown, wins, measured, reached, count: items.length, best, worst,
    withoutBest: items.length > 1 && best ? net - best.trade.netPnlCents : null }
}

const macroClock = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'America/New_York', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
})

export function macroWindows(extended: boolean) {
  return extended ? [['09:45', '10:15'], ['10:45', '11:15']] as const
    : [['09:50', '10:10'], ['10:50', '11:10']] as const
}

export function compareMacroWindows(trades: ClosedTrade[], extended = false) {
  const windows = macroWindows(extended).map(([start, end]) => ({ start, end, trades: [] as StudyTrade[] }))
  let unassigned = 0
  trades.forEach((trade, index) => {
    const entry = trade.replay?.modeledEntryAt ?? trade.replay?.entryTime
    const clock = entry == null ? '' : macroClock.format(entry * 1000)
    const window = windows.find(({ start, end }) => start <= clock && clock < end)
    if (window) window.trades.push({ trade, index })
    else unassigned++
  })
  const rows = windows.map(({ start, end, trades: group }) => {
    group.sort((a, b) => Date.parse(a.trade.closedAt) - Date.parse(b.trade.closedAt))
    const { net, drawdown, wins, count } = studyMetrics(group)
    return {
      start, label: `${start}–${end}`, net, drawdown, count,
      winRate: count ? 100 * wins / count : null,
      average: count ? net / count : null,
      targets: group.filter(({ trade }) => trade.replay?.exitKind === 'target').length,
      breakevens: group.filter(({ trade }) => trade.replay?.exitKind === 'breakeven').length,
    }
  })
  return { rows, unassigned }
}

export function groupStudy(items: StudyTrade[], by: StudyGroup) {
  const groups = new Map<string, StudyTrade[]>()
  for (const item of items) {
    const name = studyKey(item.trade, by)
    if (!groups.has(name)) groups.set(name, [])
    groups.get(name)!.push(item)
  }
  return Array.from(groups, ([name, rows]) => ({ name, rows, ...studyMetrics(rows) }))
    .sort((a, b) => a.name.localeCompare(b.name))
}

export function costStress(run: SavedBacktest) {
  const settings = run.historical?.request.settings
  if (!settings || run.pnlBasis !== 'net') return null
  const multiplier = { MNQ: 2, NQ: 20, ES: 50, XAUUSD: 1, EURUSD: 1000, GBPUSD: 1000 }[settings.contract]
  const tickCents = { MNQ: 50, NQ: 500, ES: 1250, XAUUSD: 10, EURUSD: 10, GBPUSD: 10 }[settings.contract]
  if (!multiplier || !tickCents) return null
  const sideCostCents = settings.feeCentsPerContractPerSide + settings.slippageTicksPerSide * tickCents
  let contracts = 0
  let currentNetCents = 0
  for (const trade of run.trades) {
    const size = trade.replay?.shares
    if (!size || !Number.isSafeInteger(size) || size < 1 || trade.replay?.pointMultiplier !== multiplier
      || trade.grossPnlCents === null || trade.grossPnlCents - trade.netPnlCents !== 2 * sideCostCents * size) return null
    contracts += size
    currentNetCents += trade.netPnlCents
  }
  const extraTickCents = 2 * tickCents * contracts
  return { contracts, currentNetCents, extraTickCents, tickCents, currentCostsCents: 2 * sideCostCents * contracts,
    breakEvenTicks: extraTickCents && currentNetCents >= 0 ? currentNetCents / extraTickCents : null }
}

export function runSettings(run: SavedBacktest): Record<string, unknown> {
  const source = run.historical ?? run.legacyQqq
  if (run.historical && ('keyMinutes' in run.historical.request.settings || 'tpMode' in run.historical.request.settings || 'macroStart' in run.historical.request.settings || 'htfMinutes' in run.historical.request.settings)) {
    return { strategyVersion: run.strategy.version, engine: run.historical.request.engine, ...run.historical.request.settings }
  }
  return source ? { strategyVersion: run.strategy.version, engine: source.request.engine,
    entryConfirmation: 'mss_only', ...(run.historical ? { showSessionVwap: false, vwapMaxDistancePoints: null,
      showPriorPivots: false, pivotLevel: 'pivot', pivotMaxDistancePoints: null } : {}), ...source.request.settings }
    : { strategyVersion: run.strategy.version, ...run.strategy.parameters }
}

export function changedSettings(before: Record<string, unknown>, after: Record<string, unknown>) {
  return [...new Set([...Object.keys(before), ...Object.keys(after)])]
    .filter((key) => key !== 'entryLookaheadChecks' && before[key] !== after[key])
}

const settingLabels: Record<string, string> = {
  obMode: 'Order block qualification', sweepMode: 'Liquidity sweep', fillMode: 'Entry execution',
  confirmationMode: 'Same-close confirmations', requireDisplacement: 'Displacement + FVG',
  displacementBodyPct: 'Minimum body (%)', displacementMultiple: 'Body vs prior 10',
  invalidation: 'Invalidation candle', weekendMode: 'Weekend rule', weekendBufferMinutes: 'Weekly cutoff (min)',
  strategyVersion: 'Strategy version', allowProxy: 'Allow proxy prices', maxMoveToRange: 'Max move / range',
  triggerSeconds: 'Trigger (seconds)', minRewardRisk: 'Minimum reward / risk', entryStart: 'Entry start (NY)',
  entryEnd: 'Entry end (NY)', stopReference: 'Stop reference (NY)', timedExit: 'Time exit (NY)', engine: 'Engine', contract: 'Execution contract',
  entryConfirmation: 'Entry confirmation', feeCentsPerContractPerSide: 'Fee (cents/contract/side)',
  sessionTimezone: 'Session timezone', asiaStart: 'Asia start', asiaEnd: 'Asia end',
  londonStart: 'London start', londonEnd: 'London end', pivotLength: 'Swing pivot length',
  ifvgLookback: 'IFVG lookback (bars)', tpMode: 'Take profit mode',
  stopBufferTicks: 'Stop buffer (ticks)', oneTradePerSession: '1 trade per session',
  slippageTicksPerSide: 'Slippage (ticks/side)', showSessionVwap: 'Show VWAP on chart',
  vwapMaxDistancePoints: 'VWAP distance filter (pts)', showPriorPivots: 'Show pivots on chart',
  pivotLevel: 'Prior-session level', pivotMaxDistancePoints: 'Prior-session distance filter (pts)',
  allowedRegimes: 'Market regime gate',
  htfMinutes: 'HTF bias timeframe (min)', htfSwingStrength: 'HTF swing strength',
  m15PivotLength: 'M15 MSS pivot length', entryMode: 'MSS entry mode', retracePct: 'MSS retracement (%)', retraceMaxBars: 'MSS retrace wait (M15 bars)', requireFib: 'Require Fib retracement', fibMinPct: 'Fib min retracement (%)', fibMaxPct: 'Fib max retracement (%)',
  pivotReaction: 'Weekly pivot reaction', pivotLookbackBars: 'Pivot & Fib lookback (M15 bars)',
  pivotSnapPct: 'SL pivot snap (%)', holdMode: 'Holding mode',
}
export const settingLabel = (key: string) => settingLabels[key] ?? key.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/^./, letter => letter.toUpperCase())

const reviewSettings: readonly (keyof OpeningSettings)[] = [
  'entryStart', 'entryEnd', 'triggerSeconds', 'entryConfirmation', 'direction', 'stopMode',
  'stopReference', 'stopBufferTicks', 'targetMode', 'targetRangePercent', 'minRewardRisk',
  'minStopPoints', 'minStopMode', 'maxStopPoints', 'maxStopRangeMultiple', 'minTargetPoints',
  'maxMoveToRange', 'breakevenAtR', 'timedExit', 'showSessionVwap', 'vwapMaxDistancePoints',
  'showPriorPivots', 'pivotLevel', 'pivotMaxDistancePoints', 'allowedRegimes', 'postExitMinutes',
]
const money = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' })
const dollars = (cents: number) => money.format(cents / 100)
const signedDollars = (cents: number) => `${cents > 0 ? '+' : ''}${dollars(cents)}`
const recorded = (value: unknown) => value === undefined ? 'Unknown' : value === null ? 'Off' : String(value)
const recordedUsd = (value: unknown) => typeof value === 'number' ? money.format(value) : recorded(value)
const legacyValues = new Set(['both', 'long_only', 'short_only', 'reference_candle', 'morning_extreme',
  'structure_swing', 'nearest_swing', 'or_midpoint', 'fixed_rr', 'opening_open', 'risk_percent', 'fixed_shares'])

function legacyReviewSettings(values: Record<string, unknown>): Record<string, number | string | null | undefined> {
  const keys = ['entryStart', 'entryEnd', 'triggerSeconds', 'direction', 'stopMode', 'stopReference', 'stopBufferCents',
    'targetMode', 'targetRangePercent', 'minRewardRisk', 'minTargetCents', 'maxStopCents', 'maxStopRangeMultiple',
    'maxMoveToRange', 'breakevenAtR', 'timedExit', 'postExitMinutes', 'sizingMode', 'accountSizeUsd', 'riskPercent',
    'shares', 'buyingPowerUsd', 'feeCentsPerOrder', 'slippageCentsPerSharePerSide']
  return Object.fromEntries(keys.map((key) => {
    const value = values[key]
    const safe = value === null || typeof value === 'number' || typeof value === 'string' &&
      (legacyValues.has(value) || /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value))
    return [key, safe ? value : undefined]
  }))
}

// Imported names, notes, paths and arbitrary parameters are intentionally excluded.
function reviewRun(run: SavedBacktest, heading: string, context?: DiagnosticContext): string[] {
  const { summary, historical, legacyQqq, metrics } = run
  const snapshot = historical ?? legacyQqq
  const code = (value: unknown) => ['NQ', 'MNQ', 'ES', 'QQQ', 'XAUUSD', 'EURUSD', 'GBPUSD'].find((symbol) => symbol === value) ?? 'Unknown'
  const price = code(summary.dataInstrument)
  const sizing = code(summary.executionInstrument)
  const instrumentMode = [price, sizing].includes('Unknown') ? 'proxy status unknown' : price === sizing ? 'native' : 'proxy'
  const basis = run.pnlBasis === 'unknown' ? 'P&L (cost basis unknown)' : `${run.pnlBasis === 'net' ? 'Net' : 'Gross'} P&L`
  const settings = historical?.request.settings
  const version = [
    'nq-htf-pivot-m15-v1', 'nq-asia-london-reversal-v1', 'nq-htf-precision-v1',
    'nq-opening-structure-shift-v1', 'nq-1120-structure-shift-v1', 'nq-ny-macro-reversal-v1',
    'nq-es-ny-smt-reversal-v1', 'nq-rejection-quadrant-v1', 'qqq-opening-structure-shift-v1',
  ].find((value) => value === snapshot?.request.strategy) ?? 'Unknown'
  const notes = [
    `## ${heading}`,
    `- Strategy version ${version} · engine ${snapshot?.request.engine ?? 'unknown'}.`,
    `- ${summary.periodStart} to ${summary.periodEnd} · ${price} prices / ${sizing} sizing (${instrumentMode}).`,
    `- Selected months ${snapshot?.request.months.join(', ') ?? 'unknown'}.`,
    `- Coverage ${run.sessions.length ? `${metrics.coveredSessions} covered, ${metrics.skippedSessions} skipped, ${metrics.unavailableSessions} unavailable` : 'unknown (no session log)'}.`,
    `- ${summary.tradeCount} trades · win rate ${summary.tradeCount && summary.wins != null ? `${(100 * summary.wins / summary.tradeCount).toFixed(1)}%` : 'unavailable'} · ${basis} ${dollars(summary.netPnlCents)} · max drawdown ${dollars(summary.maxDrawdownCents)}.`,
  ]
  if (run.trades.length > 0) {
    const hasGross = run.trades.every((t) => t.grossPnlCents != null)
    const grossTotal = hasGross ? run.trades.reduce((sum, t) => sum + (t.grossPnlCents ?? 0), 0) : null
    const grossWins = hasGross ? run.trades.filter((t) => (t.grossPnlCents ?? 0) > 0).reduce((s, t) => s + (t.grossPnlCents ?? 0), 0) : 0
    const grossLosses = hasGross ? run.trades.filter((t) => (t.grossPnlCents ?? 0) < 0).reduce((s, t) => s - (t.grossPnlCents ?? 0), 0) : 0
    const grossPf = hasGross ? (grossLosses > 0 ? (grossWins / grossLosses).toFixed(2) : grossWins > 0 ? '∞' : '0.00') : null
    const netPf = metrics.profitFactor != null ? metrics.profitFactor.toFixed(2) : 'n/a'
    const costsTotal = grossTotal != null ? grossTotal - summary.netPnlCents : null
    const avgWin = metrics.averageWinCents != null ? signedDollars(metrics.averageWinCents) : 'n/a'
    const avgLoss = metrics.averageLossCents != null ? signedDollars(metrics.averageLossCents) : 'n/a'
    notes.push(
      `- Profitability · ${grossTotal != null ? `Gross P&L ${signedDollars(grossTotal)} (Gross PF ${grossPf}) · total friction ${dollars(costsTotal!)} · ` : ''}Net PF ${netPf} · avg win ${avgWin} / avg loss ${avgLoss}.`,
    )

    // Long vs. Short split
    const bySide = { long: { n: 0, w: 0, net: 0, gross: 0 }, short: { n: 0, w: 0, net: 0, gross: 0 } }
    const byExit = new Map<string, { n: 0 | number; w: number; net: number }>()
    const byYear = new Map<string, { n: number; w: number; net: number; gross: number }>()
    const stopDists: number[] = []
    const sizes: number[] = []
    for (const trade of run.trades) {
      const r = trade.replay
      const net = trade.netPnlCents
      const gross = trade.grossPnlCents ?? 0
      const yr = (trade.sessionDate ?? trade.closedAt).slice(0, 4)
      const yRow = byYear.get(yr) ?? { n: 0, w: 0, net: 0, gross: 0 }
      yRow.n += 1
      if (net > 0) yRow.w += 1
      yRow.net += net
      yRow.gross += gross
      byYear.set(yr, yRow)

      if (r) {
        const sRow = bySide[r.side]
        sRow.n += 1
        if (net > 0) sRow.w += 1
        sRow.net += net
        sRow.gross += gross

        const exitKey = r.htf?.weekendExit ? 'weekend cutoff' : r.exitKind
        const eRow = byExit.get(exitKey) ?? { n: 0, w: 0, net: 0 }
        eRow.n += 1
        if (net > 0) eRow.w += 1
        eRow.net += net
        byExit.set(exitKey, eRow)

        const dist = Math.abs(r.entryPrice - r.stopPrice)
        if (Number.isFinite(dist) && dist > 0) stopDists.push(dist)
        if (r.shares != null && r.shares > 0) sizes.push(r.shares)
      }
    }
    const sideParts = (['long', 'short'] as const)
      .filter((side) => bySide[side].n > 0)
      .map((side) => {
        const s = bySide[side]
        const wr = (100 * s.w / s.n).toFixed(1)
        return `${side === 'long' ? 'Long' : 'Short'} ${s.n}t (${wr}% WR${hasGross ? `, gross ${signedDollars(s.gross)}` : ''}, net ${signedDollars(s.net)})`
      })
    if (sideParts.length) notes.push(`- Direction split · ${sideParts.join(' · ')}.`)

    const exitParts = [...byExit.entries()]
      .sort((a, b) => b[1].n - a[1].n)
      .map(([kind, row]) => `${kind} ${row.n}t (${signedDollars(row.net)}, avg ${signedDollars(row.net / row.n)})`)
    if (exitParts.length) notes.push(`- Exit breakdown · ${exitParts.join(' · ')}.`)

    if (stopDists.length) {
      stopDists.sort((a, b) => a - b)
      const pct = (p: number) => stopDists[Math.min(stopDists.length - 1, Math.floor((stopDists.length - 1) * p))]
      const meanDist = stopDists.reduce((sum, v) => sum + v, 0) / stopDists.length
      notes.push(`- Stop distance (pts, n=${stopDists.length}) · min ${stopDists[0].toFixed(2)} · median ${pct(0.5).toFixed(2)} · mean ${meanDist.toFixed(2)} · p90 ${pct(0.9).toFixed(2)} · max ${stopDists[stopDists.length - 1].toFixed(2)}.`)
    }
    if (sizes.length) {
      const avgSize = sizes.reduce((sum, v) => sum + v, 0) / sizes.length
      const minSize = Math.min(...sizes)
      const maxSize = Math.max(...sizes)
      const maxCap = settings && 'maxContracts' in settings ? settings.maxContracts : null
      const capText = maxCap != null
        ? (() => {
            const capped = sizes.filter((sz) => sz >= maxCap).length
            return ` · capped at max ${maxCap} ct on ${capped}/${sizes.length} trades (${(100 * capped / sizes.length).toFixed(1)}%)`
          })()
        : ''
      notes.push(`- Contract sizing · avg ${avgSize.toFixed(2)} ct (range ${minSize}–${maxSize})${capText}.`)
    }
    if (byYear.size > 0) {
      const yearParts = [...byYear.entries()]
        .sort((a, b) => a[0].localeCompare(b[0]))
        .map(([yr, row]) => `${yr}: ${row.n}t (${(100 * row.w / row.n).toFixed(1)}% WR${hasGross ? `, gross ${signedDollars(row.gross)}` : ''}, net ${signedDollars(row.net)})`)
      notes.push(`- Yearly breakdown · ${yearParts.join(' | ')}.`)
    }
    if (context?.regimeStatus === 'ready' && context.regimes && context.regimes.length > 0) {
      const byDate = new Map(context.regimes.map((row) => [row.date, row]))
      const rMap = new Map(REGIME_ORDER.map((code) => [code, { n: 0, w: 0, net: 0, winSum: 0, lossSum: 0 }]))
      const bMap = { bull: { n: 0, w: 0, net: 0 }, bear: { n: 0, w: 0, net: 0 } }
      let matched = 0
      for (const trade of run.trades) {
        const day = (trade.sessionDate ?? trade.closedAt).slice(0, 10)
        const reg = byDate.get(day)
        if (!reg) continue
        matched += 1
        const r = rMap.get(reg.regime)!
        r.n += 1
        if (trade.netPnlCents > 0) { r.w += 1; r.winSum += trade.netPnlCents }
        else if (trade.netPnlCents < 0) r.lossSum -= trade.netPnlCents
        r.net += trade.netPnlCents
        const b = bMap[reg.bias]
        b.n += 1
        if (trade.netPnlCents > 0) b.w += 1
        b.net += trade.netPnlCents
      }
      if (matched > 0) {
        const regParts = REGIME_ORDER.map((code) => {
          const r = rMap.get(code)!
          if (!r.n) return `${REGIME_META[code].label}: 0t`
          const pf = r.lossSum > 0 ? (r.winSum / r.lossSum).toFixed(2) : (r.winSum > 0 ? '∞' : '0.00')
          return `${REGIME_META[code].label}: ${r.n}t (${(100 * r.w / r.n).toFixed(1)}% WR, PF ${pf}, net ${signedDollars(r.net)})`
        })
        notes.push(`- Market regime (4-box, prior-day NQ, matched ${matched}/${run.trades.length}) · ${regParts.join(' | ')}.`)
        const biasParts = (['bull', 'bear'] as const)
          .filter((k) => bMap[k].n > 0)
          .map((k) => `${k === 'bull' ? 'Bull' : 'Bear'} ${bMap[k].n}t (${(100 * bMap[k].w / bMap[k].n).toFixed(1)}% WR, net ${signedDollars(bMap[k].net)})`)
        if (biasParts.length) notes.push(`- Daily trend bias (20d prior NQ) · ${biasParts.join(' · ')}.`)
      }
    }
  }
  if (settings) {
    notes.push(`- Risk sizing ${settings.sizingMode === 'risk_percent' ? `${settings.riskPercent}% of ${money.format(settings.accountSizeUsd)}` : `${settings.contracts} fixed contracts`} · max contracts ${recorded('maxContracts' in settings ? settings.maxContracts : null)}.`)
    notes.push(`- Fee ${dollars(settings.feeCentsPerContractPerSide)} and slippage ${settings.slippageTicksPerSide} ticks per contract per side.`)
    const values = runSettings(run)
    notes.push(`- Settings ${('keyMinutes' in settings || 'macroStart' in settings || 'tpMode' in settings || 'htfMinutes' in settings ? Object.keys(settings) : reviewSettings).map((key) => `${key}=${recorded(values[key])}`).join(', ')}.`)
  } else if (legacyQqq) {
    const { sizingMode, accountSizeUsd, riskPercent, shares, buyingPowerUsd, feeCentsPerOrder,
      slippageCentsPerSharePerSide, ...rules } = legacyReviewSettings(legacyQqq.request.settings)
    const sizing = sizingMode === 'risk_percent' ? `${recorded(riskPercent)}% of ${recordedUsd(accountSizeUsd)}`
      : sizingMode === 'fixed_shares' ? `${recorded(shares)} fixed shares` : 'Unknown'
    notes.push(`- Risk sizing ${sizing} · buying power ${recordedUsd(buyingPowerUsd)}.`)
    notes.push(`- Fee (cents/order) ${recorded(feeCentsPerOrder)} · slippage (cents/share/side) ${recorded(slippageCentsPerSharePerSide)}.`)
    notes.push(`- Settings (times NY) ${Object.entries(rules).map(([key, value]) => `${key}=${recorded(value)}`).join(', ')}.`)
  } else {
    notes.push('- Structured strategy settings, costs and risk sizing unavailable in this brief.')
  }
  if (settings && 'keyMinutes' in settings) {
    const report = htfReport(run.trades)
    if (report) {
      notes.push(`- HTF sequence timestamps in order on ${report.ordered}/${run.trades.length} trades.`)
      if (report.best > 0) notes.push(`- Best exit session ${report.bestDate} at ${dollars(report.best)}. Remaining trades ${dollars(report.rest)}.`)
      for (const [name, row] of report.levels)
        notes.push(`- ${name} entries · ${row.wins}/${row.count} wins · net ${dollars(row.net)}.`)
      const trades = run.trades.map((trade, index) => ({ trade, index }))
      for (const by of ['count', 'pattern', 'weekend', 'fill'] as const) {
        for (const row of groupStudy(trades, by))
          notes.push(`- ${row.name} · ${row.wins}/${row.count} wins · net ${dollars(row.net)}` +
            (row.withoutBest != null ? ` · excluding best ${dollars(row.withoutBest)}.` : '.'))
      }
      const study = studyMetrics(trades)
      if (study.measured) notes.push(`- Favorable price move before costs, measured on ${study.measured} trades · ` +
        study.reached.map((count, i) => `${i + 1}R reached on ${count}`).join(', ') + '.')
    }
  }
  if (settings && 'tpMode' in settings) {
    const byConf = new Map<string, { n: number; w: number; net: number; winSum: number; lossSum: number }>()
    for (const trade of run.trades) {
      const kind = trade.replay?.asiaLondon?.confirmationKind
      if (!kind) continue
      const row = byConf.get(kind) ?? { n: 0, w: 0, net: 0, winSum: 0, lossSum: 0 }
      row.n += 1
      if (trade.netPnlCents > 0) { row.w += 1; row.winSum += trade.netPnlCents }
      else if (trade.netPnlCents < 0) row.lossSum -= trade.netPnlCents
      row.net += trade.netPnlCents
      byConf.set(kind, row)
    }
    if (byConf.size > 0) {
      const parts = Array.from(byConf.entries())
        .sort((a, b) => (b[1].w / b[1].n) - (a[1].w / a[1].n) || b[1].net - a[1].net)
        .map(([kind, r]) => {
          const pf = r.lossSum > 0 ? (r.winSum / r.lossSum).toFixed(2) : (r.winSum > 0 ? '∞' : '0.00')
          return `${kind}: ${r.n}t (${(100 * r.w / r.n).toFixed(1)}% WR, PF ${pf}, net ${signedDollars(r.net)})`
        })
      notes.push(`- Confirmation breakdown · ${parts.join(' | ')}.`)
    }
  }
  if (settings && 'htfMinutes' in settings) {
    const agg = (extract: (t: ClosedTrade) => string | undefined) => {
      const m = new Map<string, { n: number; w: number; net: number; winSum: number; lossSum: number }>()
      for (const trade of run.trades) {
        const key = extract(trade)
        if (!key) continue
        const row = m.get(key) ?? { n: 0, w: 0, net: 0, winSum: 0, lossSum: 0 }
        row.n += 1
        if (trade.netPnlCents > 0) { row.w += 1; row.winSum += trade.netPnlCents }
        else if (trade.netPnlCents < 0) row.lossSum -= trade.netPnlCents
        row.net += trade.netPnlCents
        m.set(key, row)
      }
      return Array.from(m.entries())
        .sort((a, b) => b[1].n - a[1].n)
        .map(([k, r]) => {
          const pf = r.lossSum > 0 ? (r.winSum / r.lossSum).toFixed(2) : (r.winSum > 0 ? '∞' : '0.00')
          return `${k}: ${r.n}t (${(100 * r.w / r.n).toFixed(1)}% WR, PF ${pf}, net ${signedDollars(r.net)})`
        })
    }
    const reactParts = agg((t) => t.replay?.htfPivot?.reactionKind)
    if (reactParts.length) notes.push(`- Pivot reaction breakdown · ${reactParts.join(' | ')}.`)
    const stopParts = agg((t) => t.replay?.htfPivot?.stopSource.startsWith('Weekly ') ? 'Weekly Pivot Snap' : t.replay?.htfPivot?.stopSource)
    if (stopParts.length) notes.push(`- Stop-loss source breakdown · ${stopParts.join(' | ')}.`)
    const tgtParts = agg((t) => t.replay?.htfPivot?.targetName)
    if (tgtParts.length) notes.push(`- Target breakdown · ${tgtParts.join(' | ')}.`)
  }
  const stress = costStress(run)
  if (stress) {
    notes.push(`- Slippage stress (fixed fills and sizes) +1 tick/side ${dollars(stress.currentNetCents - stress.extraTickCents)}, +2 ticks/side ${dollars(stress.currentNetCents - 2 * stress.extraTickCents)}. Break-even extra ticks/side ${stress.breakEvenTicks?.toFixed(3) ?? 'not applicable'}.`)
  } else notes.push('- Slippage stress unavailable.')
  return notes
}

export function buildAiReview(run: SavedBacktest, baseline?: SavedBacktest, context?: DiagnosticContext): string {
  const lines = ['# Primus backtest review', '', ...reviewRun(run, 'Selected run', context)]
  if (baseline) {
    lines.push('', ...reviewRun(baseline, baseline.summary.saved === false ? 'Draft baseline' : 'Saved baseline'), '', '## Selected minus baseline')
    if (baseline.historical && run.historical) {
      const first = baseline.historical
      const second = run.historical
      if (first.request.strategy !== second.request.strategy) lines.push('- Strategy versions differ. See the recorded versions above.')
      if (first.request.datasetId !== second.request.datasetId || first.archiveSizeBytes !== second.archiveSizeBytes ||
          first.archiveModifiedAt !== second.archiveModifiedAt) lines.push('- Archive versions differ.')
      const before = runSettings(baseline)
      const after = runSettings(run)
      const keys = changedSettings(before, after).filter((key) => 'keyMinutes' in before || 'keyMinutes' in after || reviewSettings.includes(key as keyof OpeningSettings) ||
        ['contract', 'allowProxy', 'engine', 'sizingMode', 'riskPercent', 'accountSizeUsd', 'contracts', 'maxContracts',
          'feeCentsPerContractPerSide', 'slippageTicksPerSide'].includes(key))
      for (const key of keys) lines.push(`- ${settingLabel(key)} · ${recorded(before[key])} → ${recorded(after[key])}.`)
    }
    const sessions = compareSessions(baseline, run)
    const completeCoverage = baseline.sessions.length > 0 && run.sessions.length > 0
    if (completeCoverage) {
      for (const line of comparisonSummary(sessions)) lines.push(`- ${line}`)
    } else {
      lines.push('- Coverage differences are incomplete. At least one run has no session log.')
      if (sessions.fullDelta !== null) lines.push(`- Full-run P&L delta ${signedDollars(sessions.fullDelta)}.`)
    }
    if (sessions.comparablePnl) {
      for (const [title, rows] of [['Changed shared dates', sessions.changed], ['Outside shared coverage', sessions.coverage]] as const) {
        const largest = rows.map(row => ({ ...row, contribution: row.selected.pnlCents - row.baseline.pnlCents }))
          .filter(row => row.kind !== 'coverage' || row.contribution !== 0)
          .sort((a, b) => Math.abs(b.contribution) - Math.abs(a.contribution)).slice(0, 6)
        if (largest.length) lines.push(`### ${completeCoverage ? title : 'Recorded dates'} · largest contributions`)
        for (const row of largest) lines.push(`- ${row.date} NY · ${row.change} · ${signedDollars(row.contribution)}${row.kind === 'coverage' ? ` (${row.baseline.status} → ${row.selected.status})` : ''}.`)
      }
    }
  }
  lines.push('', '## Review requested',
    'Give three evidence-backed findings, one weakness to investigate, and one next test that changes a single variable. Separate measured results from hypotheses. Use the supplied evidence, identify missing data, and say which run or session supports each finding.')
  return lines.join('\n')
}
