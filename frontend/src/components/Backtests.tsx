import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type MouseEvent, type ReactNode } from 'react'
import { api } from '../api'
import { replayExcursions } from '../backtestDiagnostics'
import { buildAiReview, compareMacroWindows } from '../backtestResearch'
import { formatEntryConfirmation, formatUsd, formatUtcDateTime } from '../format'
import { evidenceLabel } from '../researchProtocol'
import type {
  BacktestOptions,
  BacktestSummary,
  DataSource,
  DiagnosticContext,
  SimulationMethod,
  SavedBacktest,
  Strategy,
  StrategySnapshot,
  TradeReplay,
} from '../types'
import { ConfirmModal, ModalFrame } from './Modals'
import { IconChart, IconPlus, IconSearch, IconTerminal } from './Icons'
import { ChartCredit, EquityChart, TradeChart, exitLabels } from './BacktestCharts'
import { MonteCarloCharts } from './MonteCarloCharts'
import { RunComparison } from './RunComparison'
import { BacktestSettings, monthLabel } from './BacktestSettings'
import { BacktestDiagnostics } from './BacktestDiagnostics'
import { TargetComparison, HtfSequence, htfExitSummary } from './HtfPrecision'
import { HtfStudy, SetupActivity, type Trial } from './HtfStudy'
import { RunRobustness } from './RunRobustness'
import { FillAudit } from './ExecutionAudit'

const nyClock = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'America/New_York', hour: '2-digit', minute: '2-digit', second: '2-digit',
})

const nyDateClock = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'America/New_York', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', second: '2-digit',
})
const nySessionClock = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23',
})

function entrySession(stamp: number) {
  const [date, hour] = nySessionClock.format(stamp * 1000).split(' ')
  return Number(hour) >= 18 ? new Date(Date.parse(`${date}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10) : date
}

function runTitle(item: BacktestSummary) {
  if (item.strategyVersion !== 'nq-htf-precision-v1') return item.strategyName
  return item.strategyName.replace(/(\d+)m \/ (\d+)m \/ (\d+)m/, (_, key, structure, entry) =>
    [key, structure, entry].map(n => n === '1440' ? '1D' : Number(n) >= 60 ? Number(n) / 60 + 'H' : n + 'm').join(' → '))
}

function formatHold(seconds: number): string {
  const safe = Math.max(0, Math.round(seconds))
  if (safe < 60) return `${safe}s`
  const mins = Math.floor(safe / 60)
  const rem = safe % 60
  return rem ? `${mins}m ${String(rem).padStart(2, '0')}s` : `${mins}m`
}

function tradeUnitMultiplier(
  parameters: StrategySnapshot['parameters'],
  symbol: string,
  replayShares?: number | null,
  replayPointMultiplier?: number | null,
): number | null {
  const mult = typeof replayPointMultiplier === 'number' && replayPointMultiplier > 0
    ? replayPointMultiplier
    : typeof parameters.pointMultiplier === 'number'
      ? parameters.pointMultiplier
      : typeof parameters.pointValue === 'number'
        ? parameters.pointValue
        : (symbol.startsWith('MNQ') ? 2 : symbol.startsWith('NQ') ? 20 : 1)
  if (typeof replayShares === 'number' && replayShares > 0) return replayShares * mult
  const contracts = typeof parameters.contracts === 'number' ? parameters.contracts : null
  const shares = typeof parameters.shares === 'number' ? parameters.shares : null
  return contracts ? contracts * mult : shares
}

const dollars = (cents: number) => formatUsd(cents / 100)

function MacroComparison({ trades, sessions, extended }: {
  trades: SavedBacktest['trades']
  sessions: SavedBacktest['sessions']
  extended: boolean
}) {
  const { rows: [early, late], unassigned } = useMemo(() => compareMacroWindows(trades, extended), [trades, extended])
  const covered = sessions.filter(session => session.outcome !== 'unavailable').length
  const unavailable = sessions.length - covered
  const metrics: [string, number | null, number | null, 'count' | 'rate' | 'money'][] = [
    ['Trades', early.count, late.count, 'count'],
    ['Win rate', early.winRate, late.winRate, 'rate'],
    ['Net P&L', early.net, late.net, 'money'],
    ['Net P&L per trade', early.average, late.average, 'money'],
    ['Max drawdown', early.count ? early.drawdown : null, late.count ? late.drawdown : null, 'money'],
    ['Target exits', early.targets, late.targets, 'count'],
    ['Break-even exits', early.breakevens, late.breakevens, 'count'],
  ]
  function value(n: number | null, unit: 'count' | 'rate' | 'money', delta = false) {
    if (n === null) return '—'
    const sign = delta && n > 0 ? '+' : ''
    if (unit === 'rate') return `${sign}${n.toFixed(1)}${delta ? ' pp' : '%'}`
    return sign + (unit === 'money' ? dollars(n) : n.toLocaleString())
  }
  return <section className="panel" aria-label="Macro comparison">
    <div className="panel-header">
      <div><h2>Macro comparison</h2>
        <p className="panel-sub">New York time · Same run settings · {sessions.length ? `${covered} covered · ${unavailable} unavailable` : 'Coverage unrecorded'}</p>
      </div>
    </div>
    <div className="table-wrap"><table className="data-table data-table-compact">
      <thead><tr><th scope="col">Metric</th><th scope="col" className="num">{early.label}</th>
        <th scope="col" className="num">{late.label}</th><th scope="col" className="num">{late.start} minus {early.start}</th></tr></thead>
      <tbody>{metrics.map(([label, a, b, unit]) => (
        <tr key={label}><th scope="row">{label}</th><td className="num mono">{value(a, unit)}</td>
          <td className="num mono">{value(b, unit)}</td>
          <td className="num mono">{value(a === null || b === null ? null : b - a, unit, true)}</td></tr>
      ))}</tbody>
    </table></div>
    {unassigned > 0 && <p className="panel-sub">Entry time unavailable or outside both macro windows for {unassigned} {unassigned === 1 ? 'trade' : 'trades'}.</p>}
  </section>
}

function fmtTradePrice(val: number, rep?: { entryPrice: number; pointMultiplier?: number | null } | null): string {
  const decimals = rep && rep.entryPrice < 20 ? 5 : rep?.pointMultiplier === 1 ? 3 : 2
  return val.toFixed(decimals)
}

function HtfPivotBreakdown({
  trades,
  onInspect,
}: {
  trades: SavedBacktest['trades']
  onInspect: (index: number) => void
}) {
  const [dimension, setDimension] = useState<'pivot' | 'reaction' | 'stop' | 'target'>('pivot')
  const hasTrace = useMemo(() => trades.some((t) => Boolean(t.replay?.htfPivot)), [trades])
  const rows = useMemo(() => {
    if (!hasTrace) return []
    const map = new Map<string, {
      label: string; trades: number; wins: number; losses: number; netCents: number; winSum: number; lossSum: number; lastIdx: number
    }>()
    trades.forEach((trade, idx) => {
      const hp = trade.replay?.htfPivot
      if (!hp) return
      const label = dimension === 'pivot'
        ? `Weekly ${hp.pivotName}`
        : dimension === 'reaction'
          ? `Weekly ${hp.pivotName} · ${hp.reactionKind}`
          : dimension === 'stop'
            ? (hp.stopSource.startsWith('Weekly ') ? 'Weekly Pivot Snap (0 buffer)' : hp.stopSource)
            : hp.targetName
      const cur = map.get(label) ?? { label, trades: 0, wins: 0, losses: 0, netCents: 0, winSum: 0, lossSum: 0, lastIdx: idx }
      cur.trades += 1
      cur.lastIdx = idx
      cur.netCents += trade.netPnlCents
      if (trade.netPnlCents > 0) { cur.wins += 1; cur.winSum += trade.netPnlCents }
      else if (trade.netPnlCents < 0) { cur.losses += 1; cur.lossSum -= trade.netPnlCents }
      map.set(label, cur)
    })
    return Array.from(map.values())
      .map((r) => ({
        ...r,
        winRate: r.trades > 0 ? (100 * r.wins) / r.trades : 0,
        pf: r.lossSum > 0 ? r.winSum / r.lossSum : (r.winSum > 0 ? 99 : null),
        avgCents: r.trades > 0 ? r.netCents / r.trades : 0,
      }))
      .sort((a, b) => b.netCents - a.netCents || b.winRate - a.winRate)
  }, [trades, hasTrace, dimension])

  if (!hasTrace || rows.length === 0) return null

  return (
    <section className="panel" aria-label="HTF Weekly Pivot setup breakdown">
      <div className="panel-header">
        <div>
          <h2>HTF Weekly Pivot · M15 MSS breakdown</h2>
          <p className="panel-sub">Compare win rate, net P&amp;L and profit factor by pivot reaction, stop placement rule, or liquidity target.</p>
        </div>
        <div className="seg-control" role="group" aria-label="Breakdown dimension">
          {([
            ['pivot', 'Pivot hit'],
            ['reaction', 'Pivot × Reaction'],
            ['stop', 'Stop source'],
            ['target', 'Target hit'],
          ] as const).map(([key, lbl]) => (
            <button
              key={key}
              type="button"
              className={`seg-btn${dimension === key ? ' seg-btn-active' : ''}`}
              aria-pressed={dimension === key}
              onClick={() => setDimension(key)}
            >{lbl}</button>
          ))}
        </div>
      </div>
      <div className="table-wrap">
        <table className="data-table">
          <thead>
            <tr>
              <th>{dimension === 'pivot' ? 'Weekly pivot hit' : dimension === 'reaction' ? 'Pivot & Reaction' : dimension === 'stop' ? 'Stop-Loss Rule' : 'Target Liquidity / Pivot'}</th>
              <th>Trades</th>
              <th>W / L</th>
              <th>Win Rate</th>
              <th>Net P&amp;L</th>
              <th>Profit Factor</th>
              <th>Avg Trade</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.label}>
                <td className="cell-primary">{row.label}</td>
                <td className="mono">{row.trades}</td>
                <td className="mono muted">{row.wins} / {row.losses}</td>
                <td className={`mono ${row.winRate >= 40 ? 'tone-green' : row.winRate < 25 ? 'tone-red' : ''}`}>
                  <strong>{row.winRate.toFixed(1)}%</strong>
                </td>
                <td className={`mono ${row.netCents > 0 ? 'tone-green' : row.netCents < 0 ? 'tone-red' : ''}`}>
                  {row.netCents >= 0 ? '+' : ''}{formatUsd(row.netCents / 100)}
                </td>
                <td className="mono">{row.pf == null ? '—' : row.pf >= 99 ? '∞' : row.pf.toFixed(2)}</td>
                <td className={`mono ${row.avgCents > 0 ? 'tone-green' : row.avgCents < 0 ? 'tone-red' : ''}`}>
                  {row.avgCents >= 0 ? '+' : ''}{formatUsd(row.avgCents / 100)}
                </td>
                <td>
                  <button type="button" className="btn-link" onClick={() => onInspect(row.lastIdx)}>
                    Inspect →
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  )
}

function AsiaLondonConfirmationBreakdown({
  trades,
  esSmt,
  onInspect,
}: {
  trades: SavedBacktest['trades']
  esSmt: boolean
  onInspect: (index: number) => void
}) {
  const rows = useMemo(() => {
    const map = new Map<string, {
      kind: string
      trades: number
      wins: number
      losses: number
      netCents: number
      winSum: number
      lossSum: number
      lastIdx: number
    }>()
    trades.forEach((trade, idx) => {
      const kind = trade.replay?.asiaLondon?.confirmationKind
      if (!kind) return
      const cur = map.get(kind) ?? {
        kind, trades: 0, wins: 0, losses: 0, netCents: 0, winSum: 0, lossSum: 0, lastIdx: idx,
      }
      cur.trades += 1
      cur.lastIdx = idx
      cur.netCents += trade.netPnlCents
      if (trade.netPnlCents > 0) {
        cur.wins += 1
        cur.winSum += trade.netPnlCents
      } else if (trade.netPnlCents < 0) {
        cur.losses += 1
        cur.lossSum -= trade.netPnlCents
      }
      map.set(kind, cur)
    })
    return Array.from(map.values())
      .map((r) => ({
        ...r,
        winRate: r.trades > 0 ? (100 * r.wins) / r.trades : 0,
        pf: r.lossSum > 0 ? r.winSum / r.lossSum : (r.winSum > 0 ? 99 : null),
        avgCents: r.trades > 0 ? r.netCents / r.trades : 0,
      }))
      .sort((a, b) => b.winRate - a.winRate || b.netCents - a.netCents)
  }, [trades])

  if (rows.length === 0) return null

  return (
    <section className="panel" aria-label="Entry confirmation performance breakdown">
      <div className="panel-header">
        <div>
          <h2>Entry confirmation win-rate breakdown</h2>
          <p className="panel-sub">
            Ranked by win rate across fired 1-minute confirmations{esSmt ? ' · ES SMT simultaneous 1m MSS required' : ''}.
          </p>
        </div>
      </div>
      <div className="table-wrap">
        <table className="data-table">
          <thead>
            <tr>
              <th>Confirmation</th>
              <th>Trades</th>
              <th>W / L</th>
              <th>Win Rate</th>
              <th>Net P&amp;L</th>
              <th>Profit Factor</th>
              <th>Avg Trade</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {rows.map((row, idx) => (
              <tr key={row.kind}>
                <td className="cell-primary">
                  {row.kind}
                  {rows.length > 1 && idx === 0 && (
                    <span className="tag tag-pos" style={{ marginLeft: 6 }}>Strongest WR</span>
                  )}
                </td>
                <td className="mono">{row.trades}</td>
                <td className="mono muted">{row.wins} / {row.losses}</td>
                <td className={`mono ${row.winRate >= 35 ? 'tone-green' : row.winRate < 25 ? 'tone-red' : ''}`}>
                  <strong>{row.winRate.toFixed(1)}%</strong>
                </td>
                <td className={`mono ${row.netCents > 0 ? 'tone-green' : row.netCents < 0 ? 'tone-red' : ''}`}>
                  {row.netCents >= 0 ? '+' : ''}{formatUsd(row.netCents / 100)}
                </td>
                <td className="mono">{row.pf == null ? '—' : row.pf >= 99 ? '∞' : row.pf.toFixed(2)}</td>
                <td className={`mono ${row.avgCents > 0 ? 'tone-green' : row.avgCents < 0 ? 'tone-red' : ''}`}>
                  {row.avgCents >= 0 ? '+' : ''}{formatUsd(row.avgCents / 100)}
                </td>
                <td>
                  <button type="button" className="btn-link" onClick={() => onInspect(row.lastIdx)}>
                    Inspect →
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  )
}
const shortMonthFmt = new Intl.DateTimeFormat('en-US', { month: 'short', year: 'numeric', timeZone: 'UTC' })
const shortMonth = (ym: string) => shortMonthFmt.format(new Date(`${ym}-01T00:00:00Z`))

function formatRunPeriod(start: string, end: string): string {
  const sYm = start.slice(0, 7)
  const eYm = end.slice(0, 7)
  return sYm === eYm ? monthLabel(sYm) : `${shortMonth(sYm)} – ${shortMonth(eYm)}`
}

function calcMaxDrawdownCents(pnls: number[]): number {
  let equity = 0
  let peak = 0
  let dd = 0
  for (const p of pnls) {
    equity += p
    if (equity > peak) peak = equity
    if (peak - equity > dd) dd = peak - equity
  }
  return dd
}

function compactSettingTags(label: string | null): string[] {
  if (!label) return []
  return label
    .replace('trend≤', 'move/range ≤ ')
    .split(' · ')
    .filter((tag) => !tag.endsWith('/side') && !tag.endsWith(' slip') && !tag.includes('risk ('))
    .map((tag) =>
      tag
        .replace(' ($2/pt)', '')
        .replace(' ($20/pt)', '')
        .replace(' trigger', '')
        .replace(' target', ''),
    )
}

const errorText = (error: unknown) => error instanceof Error ? error.message : 'The request could not be completed.'

function focusReplay() {
  requestAnimationFrame(() => {
    const panel = document.getElementById('trade-replay-panel')
    panel?.focus({ preventScroll: true })
    panel?.scrollIntoView({ block: 'start' })
  })
}

function focusRunResults() {
  window.requestAnimationFrame(() => {
    const result = document.getElementById('selected-backtest-result')
    if (!result?.getClientRects().length) return
    result?.focus({ preventScroll: true })
    result?.scrollIntoView({ block: 'start' })
  })
}

function closeActionMenu(event: MouseEvent<HTMLDivElement>) {
  if (event.target instanceof Element && event.target.closest('button')) {
    event.currentTarget.closest('details')?.removeAttribute('open')
  }
}

function extractChatGptPrompt(markdown: string): string {
  const marker = '```text\n'
  const start = markdown.indexOf(marker)
  if (start === -1) return markdown
  const body = markdown.slice(start + marker.length)
  const end = body.indexOf('\n```')
  return end === -1 ? body.trim() : body.slice(0, end).trim()
}

export function Backtests({ active, initialSaved, strategies, datasets, initialRunId, initialStrategy, initialRunnerId, onPlanBot }: {
  active: boolean
  initialSaved?: BacktestSummary[]
  strategies: Strategy[]
  datasets: DataSource[]
  initialRunId?: string
  initialStrategy?: Strategy
  initialRunnerId?: string
  onPlanBot: (run: BacktestSummary) => void
}) {
  const firstList = useRef(initialSaved)
  const [notice, setNotice] = useState('')
  useEffect(() => {
    if (!notice) return
    const timer = window.setTimeout(() => setNotice(''), 2400)
    return () => window.clearTimeout(timer)
  }, [notice])
  const [options, setOptions] = useState<BacktestOptions>()
  const [optionsError, setOptionsError] = useState('')
  const [optionsReload, setOptionsReload] = useState(0)
  const [savedRuns, setSavedRuns] = useState<BacktestSummary[]>()
  const [draftRuns, setDraftRuns] = useState<BacktestSummary[]>([])
  const [batchResults, setBatchResults] = useState<BacktestSummary[]>([])
  const [runSearch, setRunSearch] = useState('')
  const [historyOpen, setHistoryOpen] = useState(false)
  const [listFilter, setListFilter] = useState<'all' | 'drafts' | 'saved'>('all')
  const [runnerStrategyId, setRunnerStrategyId] = useState(initialRunnerId ?? 'nq-opening-structure-shift-v1')
  const [selected, setSelected] = useState(initialRunId ?? '')
  const [compareOpen, setCompareOpen] = useState(false)
  const [compareBaselineId, setCompareBaselineId] = useState('')
  const [loadedBaseline, setLoadedBaseline] = useState<SavedBacktest>()
  const [baselineError, setBaselineError] = useState('')
  const [newSetupNumber, setNewSetupNumber] = useState(0)
  const [preset, setPreset] = useState<NonNullable<SavedBacktest['historical']> & { trial?: Trial; source?: string }>()
  const [frozenRunId, setFrozenRunId] = useState('')
  const [run, setRun] = useState<SavedBacktest>()
  const [listError, setListError] = useState('')
  const [detailError, setDetailError] = useState('')
  const [actionError, setActionError] = useState('')
  const [savingId, setSavingId] = useState('')
  const [reload, setReload] = useState(0)
  const [importOpen, setImportOpen] = useState(Boolean(initialStrategy))
  const [blueprintOpen, setBlueprintOpen] = useState(false)
  const [settingsOpen, setSettingsOpen] = useState(() => Boolean(initialRunnerId || sessionStorage.getItem('primus-active-replay')))
  const [confirmClear, setConfirmClear] = useState<'one' | 'all' | null>(null)
  const [deleting, setDeleting] = useState(false)
  const [deleteError, setDeleteError] = useState('')
  useEffect(() => {
    if (initialRunId) selectFromHistory(initialRunId)
    if (initialRunnerId) openRunnerForStrategy(initialRunnerId)
    if (initialStrategy) setImportOpen(true)
  }, [initialRunId, initialRunnerId, initialStrategy])

  const catalog = options?.strategies ?? []
  const activeRunnerStrategy = useMemo(
    () => catalog.find((item) => item.id === runnerStrategyId) ?? catalog.find((item) => item.runnable) ?? catalog[0],
    [catalog, runnerStrategyId],
  )

  const allRuns = useMemo(() => [...draftRuns, ...(savedRuns ?? [])], [draftRuns, savedRuns])
  const listedRuns = useMemo(() => {
    const query = runSearch.toLowerCase().trim().split(/\s+/).filter(Boolean)
    return allRuns.filter((item) => {
      if ((listFilter === 'drafts' && item.saved) || (listFilter === 'saved' && !item.saved)) return false
      if (!query.length) return true
      const dates = formatRunPeriod(item.periodStart, item.periodEnd)
      const search = [item.strategyName, runTitle(item), item.settingsLabel, dates, item.periodStart, item.periodEnd,
        item.dataInstrument, item.executionInstrument, item.saved ? 'saved' : 'draft',
        item.dataInstrument && item.executionInstrument && item.dataInstrument !== item.executionInstrument ? 'proxy' : '',
      ].join(' ').toLowerCase()
      return query.every((term) => search.includes(term))
    })
  }, [allRuns, listFilter, runSearch])
  const selectedSummary = allRuns.find((item) => item.id === selected)
  const isDraftSelected = selectedSummary ? !selectedSummary.saved : selected.startsWith('draft_')
  const baselineRow = compareOpen && compareBaselineId !== selected
    ? allRuns.find((item) => item.id === compareBaselineId) : undefined
  const activeBaselineId = baselineRow?.id ?? ''
  const comparisonBaseline = activeBaselineId && loadedBaseline?.summary.id === activeBaselineId ? loadedBaseline : undefined

  useEffect(() => {
    setBaselineError('')
    if (!activeBaselineId || comparisonBaseline) return
    const controller = new AbortController()
    const read = baselineRow?.saved ? api.getBacktest : api.getBacktestDraft
    void read(activeBaselineId, controller.signal).then((baseline) => {
      if (!controller.signal.aborted) setLoadedBaseline(baseline)
    }).catch((failure: unknown) => {
      if (!controller.signal.aborted) setBaselineError(errorText(failure))
    })
    return () => controller.abort()
  }, [activeBaselineId, baselineRow?.saved, comparisonBaseline])

  useEffect(() => {
    if (options) return
    const controller = new AbortController()
    setOptionsError('')
    void api.backtestOptions(controller.signal).then((result) => {
      if (controller.signal.aborted) return
      setOptions(result)
      const firstRunnable = result.strategies.find((item) => item.runnable)
      if (firstRunnable) setRunnerStrategyId((prev) => result.strategies.some((s) => s.id === prev) ? prev : firstRunnable.id)
    }).catch((failure: unknown) => {
      if (!controller.signal.aborted) setOptionsError(errorText(failure))
    })
    return () => controller.abort()
  }, [options, optionsReload])

  const completed = useCallback((results: BacktestSummary[]) => {
    if (!results.length) return
    setActionError('')
    setDraftRuns((items) => [...results, ...items.filter((item) => !results.some((result) => result.id === item.id))])
    setBatchResults(results.length > 1 ? results : [])
    setRunSearch('')
    setListFilter('all')
    setSelected(results[0].id)
    setSettingsOpen(false)
    setHistoryOpen(false)
    setCompareOpen(Boolean(preset?.trial && preset.source))
    if (preset?.trial && preset.source) setCompareBaselineId(preset.source)
    focusRunResults()
    setNotice(results.length > 1 ? `Multi-market batch complete · ${results.length} markets ready` : 'Backtest complete · Draft ready')
    setReload((value) => value + 1)
  }, [preset])

  useEffect(() => {
    if (!active) return
    const controller = new AbortController()
    setListError('')
    const savedList = reload === 0 && firstList.current ? firstList.current : api.listBacktests(controller.signal)
    void Promise.all([savedList, api.listBacktestDrafts(controller.signal)])
      .then(([saved, drafts]) => {
        if (controller.signal.aborted) return
        firstList.current = undefined
        setSavedRuns(saved)
        setDraftRuns(drafts)
        const combined = [...drafts, ...saved]
        setSelected((id) => (combined.some((item) => item.id === id) ? id : combined[0]?.id || ''))
      })
      .catch((error) => {
        if (!controller.signal.aborted) setListError(errorText(error))
      })
    return () => controller.abort()
  }, [active, reload])

  useEffect(() => {
    if (!selected) {
      setRun(undefined)
      return
    }
    setDetailError('')
    if (run?.summary.id === selected) return
    const controller = new AbortController()
    const fetchRun = isDraftSelected ? api.getBacktestDraft : api.getBacktest
    void fetchRun(selected, controller.signal).then((item) => {
      if (!controller.signal.aborted) setRun(item)
    }).catch((error) => {
      if (!controller.signal.aborted) setDetailError(errorText(error))
    })
    return () => controller.abort()
  }, [selected, isDraftSelected, reload, run?.summary.id])

  function imported(item: SavedBacktest) {
    setSavedRuns((items) => [item.summary, ...(items ?? []).filter((summary) => summary.id !== item.summary.id)])
    setRun(item)
    setRunSearch('')
    setListFilter('all')
    setSelected(item.summary.id)
    setSettingsOpen(false)
    setCompareOpen(false)
    setImportOpen(false)
  }

  function openRunnerForStrategy(strategyId: string) {
    setNewSetupNumber((number) => number + 1)
    setPreset(undefined)
    setFrozenRunId('')
    setRunnerStrategyId(strategyId)
    setSettingsOpen(true)
    setHistoryOpen(false)
    window.requestAnimationFrame(() => {
      document.getElementById('backtest-settings')?.scrollIntoView({ block: 'start' })
    })
  }

  function selectFromHistory(id: string) {
    setDetailError('')
    setActionError('')
    setSelected(id)
    setSettingsOpen(false)
    if (window.matchMedia('(max-width: 1100px)').matches) setHistoryOpen(false)
    focusRunResults()
  }

  function editCurrentRun(trial?: Trial) {
    if (!run?.historical) return
    setActionError('')
    setFrozenRunId('')
    setPreset({ ...run.historical, trial, source: run.summary.id })
    setRunnerStrategyId(run.historical.request.strategy)
    setSettingsOpen(true)
    setHistoryOpen(false)
    requestAnimationFrame(() => document.getElementById('backtest-settings')?.scrollIntoView({ block: 'start' }))
  }

  function openFrozenTest(tuning: SavedBacktest) {
    if (!tuning.historical) return
    setPreset({ ...tuning.historical })
    setFrozenRunId(tuning.summary.id)
    setRunnerStrategyId(tuning.historical.request.strategy)
    setSettingsOpen(true)
    setHistoryOpen(false)
    window.requestAnimationFrame(() => {
      document.getElementById('backtest-settings')?.scrollIntoView({ block: 'start' })
    })
  }

  async function saveDraft(draftId: string) {
    setSavingId(draftId)
    setActionError('')
    try {
      const saved = await api.saveBacktestDraft(draftId)
      setNotice('Run saved')
      setDraftRuns((items) => items.filter((item) => item.id !== draftId))
      setSavedRuns((items) => [saved.summary, ...(items ?? []).filter((item) => item.id !== saved.summary.id)])
      if (draftId === compareBaselineId) setCompareBaselineId(saved.summary.id)
      if (preset?.source === draftId) setPreset({ ...preset, source: saved.summary.id })
      if (selected === draftId) {
        setRun(saved)
        setSelected(saved.summary.id)
      }
    } catch (error) {
      setActionError(errorText(error))
    } finally {
      setSavingId('')
    }
  }

  async function discardDraft(draftId: string) {
    setSavingId(draftId)
    setActionError('')
    try {
      const remaining = await api.discardBacktestDraft(draftId)
      setDraftRuns(remaining)
      if (selected === draftId) {
        const nextId = remaining[0]?.id ?? savedRuns?.[0]?.id ?? ''
        setSelected(nextId)
        if (!nextId) setRun(undefined)
      }
    } catch (error) {
      setActionError(errorText(error))
    } finally {
      setSavingId('')
    }
  }

  async function clearAllDrafts() {
    setSavingId('drafts:all')
    setActionError('')
    try {
      const remaining = await api.clearBacktestDrafts()
      setDraftRuns(remaining)
      if (isDraftSelected) {
        const nextId = remaining[0]?.id ?? savedRuns?.[0]?.id ?? ''
        setSelected(nextId)
        if (!nextId) setRun(undefined)
      }
    } catch (error) {
      setActionError(errorText(error))
    } finally {
      setSavingId('')
    }
  }

  async function removeSavedRuns(mode: 'one' | 'all') {
    setDeleting(true)
    setDeleteError('')
    try {
      const remaining = mode === 'all' ? await api.clearBacktests() : await api.deleteBacktest(selected)
      setSavedRuns(remaining)
      const nextId = draftRuns[0]?.id ?? remaining[0]?.id ?? ''
      setSelected(nextId)
      if (!nextId) setRun(undefined)
      setConfirmClear(null)
    } catch (error) {
      setDeleteError(errorText(error))
    } finally {
      setDeleting(false)
    }
  }

  function exportCsv() {
    if (!run) return
    const escapeCsv = (val: string) => (/[",\n]/.test(val) ? `"${val.replaceAll('"', '""')}"` : val)
    const hasHtf = run.trades.some(t => t.replay?.htf)
    const extra = ['exit_session', 'side', 'quantity', 'level', 'tap_utc', 'sweep_utc', 'shift_utc',
      'signals', 'body_percent', 'fvg_confirmed_utc', 'execution', 'trigger', 'entry_utc', 'entry', 'stop', 'target',
      'exit', 'exit_type', 'best_move_r', 'worst_move_r', 'weekend_exit']
    const iso = (n?: number | null) => n == null ? '' : new Date(n * 1000).toISOString()
    const lines = [['closed_at','net_pnl','symbol','reason', ...(hasHtf ? extra : [])].join(',')]
    for (const t of run.trades) {
      const r = t.replay, h = r?.htf
      const detail = hasHtf ? [t.sessionDate, r?.side, r?.shares, h?.levelKind, iso(h?.tapAt), iso(h?.sweepAt), iso(h?.structureAt),
        h?.confirmation, h?.bodyPct, iso(h?.gapAt), h?.fillMode, h?.triggerPrice, iso(r?.modeledEntryAt), r?.entryPrice, r?.stopPrice,
        r?.targetPrice, r?.exitPrice, r?.exitKind, h?.favorableR, h?.adverseR, h?.weekendExit] : []
      lines.push([t.closedAt, (t.netPnlCents / 100).toFixed(2), t.symbol, t.reason, ...detail]
        .map(x => escapeCsv(String(x ?? ''))).join(','))
    }
    const blob = new Blob([lines.join('\n')], { type: 'text/csv;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const link = document.createElement('a')
    link.href = url
    link.download = `${run.strategy.version}-${run.summary.periodStart}-to-${run.summary.periodEnd}.csv`
    link.click()
    URL.revokeObjectURL(url)
  }

  const busyAction = Boolean(savingId) || deleting

  return (
    <div className="view-stack backtests">
      {notice && <span className="desk-toast" role="status">{notice}</span>}
      <header className="view-header backtests-header">
        <div>
          <h1>Backtests</h1>
        </div>
        <div className="row-actions">
          <details className="backtests-menu">
            <summary className="btn btn-ghost btn-sm">More</summary>
            <div className="backtests-menu-items" onClick={closeActionMenu}>
              <button type="button" onClick={() => setBlueprintOpen(true)}>Strategy spec</button>
              <button type="button" onClick={() => setImportOpen(true)}>Import CSV</button>
            </div>
          </details>
          <button type="button" className="btn btn-primary" aria-controls="backtest-settings"
            onClick={() => openRunnerForStrategy(activeRunnerStrategy?.id ?? 'nq-opening-structure-shift-v1')}>
            <IconPlus /> New backtest
          </button>
        </div>
      </header>

      <div className="backtests-workspace-bar">
        <div className="seg-control" role="group" aria-label="Backtests view">
          <button type="button" aria-pressed={!settingsOpen}
            className={`seg-btn${!settingsOpen ? ' seg-btn-active' : ''}`} onClick={() => setSettingsOpen(false)}>
            <IconChart /> Results
          </button>
          <button type="button" aria-pressed={settingsOpen} aria-controls="backtest-settings"
            className={`seg-btn${settingsOpen ? ' seg-btn-active' : ''}`} onClick={() => setSettingsOpen(true)}>
            <IconTerminal /> Setup
          </button>
        </div>
        <button type="button" className="btn btn-ghost btn-sm backtests-history-toggle"
          aria-expanded={historyOpen} aria-controls="backtest-history" onClick={() => setHistoryOpen((value) => !value)}>
          <IconSearch /> Run history <span className="muted">{allRuns.length}</span>
        </button>
      </div>

      {(listError || detailError || actionError) && <div className="alert-strip alert-danger" role="alert">
        <span>{actionError || listError || detailError}</span>
        <button type="button" className="btn-link" onClick={() => { setActionError(''); setReload((value) => value + 1) }}>Retry</button>
      </div>}

      <div className={`backtests-workspace${historyOpen ? '' : ' is-wide'}`}>
        <aside id="backtest-history" aria-label="Run history" className="panel backtests-history" hidden={!historyOpen}>
          <div className="backtests-history-title">
            <h2>Run history <span className="muted">{allRuns.length}</span></h2>
            {(draftRuns.length > 1 || (savedRuns?.length ?? 0) > 1) && <details className="backtests-menu">
              <summary className="btn btn-ghost btn-xs" aria-label="Manage run history">•••</summary>
              <div className="backtests-menu-items" onClick={closeActionMenu}>
                {draftRuns.length > 1 && <button type="button" disabled={busyAction} onClick={() => void clearAllDrafts()}>Discard all drafts</button>}
                {(savedRuns?.length ?? 0) > 1 && <button type="button" disabled={busyAction}
                  onClick={() => { setDeleteError(''); setConfirmClear('all') }}>Clear all saved runs</button>}
              </div>
            </details>}
          </div>
          <label className="backtests-history-search">
            <IconSearch />
            <input type="search" aria-label="Search runs" placeholder="Search name, month or settings…" value={runSearch}
              onChange={(event) => setRunSearch(event.target.value)} />
          </label>
          <div className="seg-control backtests-history-filters" role="group" aria-label="Filter runs">
            {([['all', 'All', allRuns.length], ['drafts', 'Drafts', draftRuns.length],
              ['saved', 'Saved', savedRuns?.length ?? 0]] as const).map(([filter, label, count]) =>
              <button key={filter} type="button" aria-pressed={listFilter === filter}
                className={`seg-btn${listFilter === filter ? ' seg-btn-active' : ''}`}
                onClick={() => setListFilter(filter)}>{label} <span>{count}</span></button>)}
          </div>
          {!savedRuns && !listError && <p className="panel-sub" role="status">Loading runs…</p>}
          {savedRuns && !listedRuns.length && <p className="panel-sub" role="status">
            {allRuns.length ? 'No matching runs.' : 'Your runs will appear here.'}
          </p>}
          <ul className="backtests-run-list" aria-label="Backtest runs">
            {listedRuns.map((item) => {
              const hasProxy = item.dataInstrument && item.executionInstrument && item.dataInstrument !== item.executionInstrument
              const exit = item.strategyVersion === 'nq-htf-precision-v1'
                ? item.settingsLabel?.includes('ratio stop') ? 'Ratio stop' : 'Key-level stop'
                : item.settingsLabel?.match(/\bexit \d{2}:\d{2}/)?.[0]
              return <li key={item.id}>
                <button type="button" className="backtests-run-entry" aria-current={item.id === selected ? 'true' : undefined}
                  onClick={() => selectFromHistory(item.id)}>
                  <span className="backtests-run-name">{runTitle(item)}</span>
                  <span className="backtests-run-facts">{formatRunPeriod(item.periodStart, item.periodEnd)}{exit && ` · ${exit}`}</span>
                  {item.strategyVersion === 'nq-htf-precision-v1' && <span className="backtests-run-facts">
                    {item.tradeCount} {item.tradeCount === 1 ? 'trade' : 'trades'} · {item.settingsLabel?.includes('fixed_rr target') ? 'Fixed R' : item.settingsLabel?.includes('nearest target') ? 'Nearest' : 'Key target'}
                    {item.settingsLabel?.includes('limit fill') ? ' · Limit' : item.settingsLabel?.includes('reaction fill') ? ' · Reaction' : ' · Next open'}
                  </span>}
                  <span className="backtests-run-result">
                    <span className={`status-pill ${item.saved ? 'status-pill-saved' : 'status-pill-draft'}`}>{item.saved ? 'Saved' : 'Draft'}</span>
                    {hasProxy && <span className="backtests-run-proxy">{item.dataInstrument} prices → {item.executionInstrument} sizing</span>}
                    <strong className={item.netPnlCents > 0 ? 'tone-green' : item.netPnlCents < 0 ? 'tone-red' : ''}>{dollars(item.netPnlCents)}</strong>
                  </span>
                </button>
              </li>
            })}
          </ul>
        </aside>

        <div className="backtests-main">
          <BacktestSettings
            newSetupNumber={newSetupNumber}
            preset={preset}
            frozenRunId={frozenRunId}
            open={settingsOpen}
            strategy={activeRunnerStrategy}
            options={options}
            optionsError={optionsError}
            onRetryOptions={() => setOptionsReload((v) => v + 1)}
            onStrategyChange={(id) => { setPreset(undefined); setFrozenRunId(''); setRunnerStrategyId(id) }}
            onComplete={completed}
          />
          <div id="selected-backtest-result" className="backtests-results" hidden={settingsOpen} tabIndex={-1}>
            {!savedRuns && !listError && <p role="status">Loading runs…</p>}
            {savedRuns && allRuns.length === 0 && <section className="panel empty-panel">
          <h2>No backtests yet</h2>
              <p>Start a historical replay from a local archive.</p>

            </section>}
            {batchResults.length > 1 && (
              <section className="panel" aria-label="Multi-market comparison">
                <div className="panel-header">
                  <div>
                    <h2>All markets comparison ({batchResults.length})</h2>
                    <p className="panel-sub">Same strategy rules run cleanly on each market’s native archive &amp; fees. Click a market to inspect its trades &amp; replay below.</p>
                  </div>
                  <button type="button" className="btn btn-ghost btn-xs" onClick={() => setBatchResults([])}>Dismiss</button>
                </div>
                <div className="table-wrap">
                  <table className="data-table data-table-compact">
                    <thead>
                      <tr>
                        <th scope="col">Market</th>
                        <th scope="col">Period</th>
                        <th scope="col" className="num">Trades</th>
                        <th scope="col" className="num">Win rate</th>
                        <th scope="col" className="num">Net P&amp;L</th>
                        <th scope="col" className="num">Max DD</th>
                        <th scope="col" className="num">Action</th>
                      </tr>
                    </thead>
                    <tbody>
                      {batchResults.map((item) => {
                        const isActive = item.id === selected
                        const marketLabel = item.executionInstrument ?? item.dataInstrument ?? item.strategyName
                        return (
                          <tr key={item.id} className={isActive ? 'is-selected' : undefined}>
                            <th scope="row">
                              <strong>{marketLabel}</strong>
                              {item.dataInstrument && item.executionInstrument && item.dataInstrument !== item.executionInstrument && (
                                <span className="muted"> ({item.dataInstrument} proxy)</span>
                              )}
                            </th>
                            <td className="mono">{formatRunPeriod(item.periodStart, item.periodEnd)}</td>
                            <td className="num mono">{item.tradeCount}</td>
                            <td className="num mono">{item.winRatePct.toFixed(1)}%</td>
                            <td className={`num mono ${item.netPnlCents > 0 ? 'tone-green' : item.netPnlCents < 0 ? 'tone-red' : ''}`}>
                              {dollars(item.netPnlCents)}
                            </td>
                            <td className="num mono">{dollars(item.maxDrawdownCents)}</td>
                            <td className="num">
                              <button
                                type="button"
                                className={`btn btn-xs ${isActive ? 'btn-primary' : 'btn-ghost'}`}
                                onClick={() => setSelected(item.id)}
                              >
                                {isActive ? 'Viewing' : 'Inspect'}
                              </button>
                            </td>
                          </tr>
                        )
                      })}
                    </tbody>
                  </table>
                </div>
              </section>
            )}
            {run?.summary.id === selected ? (
              <RunDetails
                key={selected}
                run={run}
                compareOpen={compareOpen}
                comparison={compareOpen && <RunComparison run={run} runs={allRuns} id={compareBaselineId}
                  key={compareBaselineId} baseline={comparisonBaseline} error={baselineError}
                  onBaseline={setCompareBaselineId} onSwap={(baselineId) => {
                    if (!comparisonBaseline) return
                    setRun(comparisonBaseline)
                    setLoadedBaseline(run)
                    setCompareBaselineId(selected)
                    selectFromHistory(baselineId)
                  }} />}
                reviewBaseline={comparisonBaseline}
                reviewBaselinePending={Boolean(activeBaselineId && !comparisonBaseline)}
                onToggleCompare={() => setCompareOpen((v) => !v)}
                onExportCsv={run.trades.length > 0 ? exportCsv : undefined}
                onSaveDraft={!run.summary.saved ? () => void saveDraft(run.summary.id) : undefined}
                savingDraft={savingId === run.summary.id}
                onEdit={run.historical ? editCurrentRun : undefined}
                onRemove={() => {
                  if (!run.summary.saved) { void discardDraft(run.summary.id); return }
                  setDeleteError('')
                  setConfirmClear('one')
                }}
                busyAction={busyAction}
                onPlanBot={() => onPlanBot(run.summary)}
                onTestLater={run.summary.saved && run.historical && !run.historical.holdoutBaseline && run.pnlBasis === 'net'
                  ? () => openFrozenTest(run) : undefined}
              />
            ) : savedRuns && selected && !detailError && <p role="status">Loading run…</p>}
          </div>
        </div>
      </div>

      {importOpen && <ImportResults strategies={strategies} datasets={datasets} initialStrategy={initialStrategy}
        onSaved={imported} onClose={() => setImportOpen(false)} />}
      {blueprintOpen && <BlueprintModal onClose={() => setBlueprintOpen(false)} />}
      {confirmClear && (
        <ConfirmModal
          title={confirmClear === 'all' ? 'Clear all saved backtests?' : 'Delete saved backtest?'}
          message={confirmClear === 'all'
            ? `Remove all ${savedRuns?.length ?? 0} saved backtest runs from the database? Your local Databento files and unsaved drafts are not affected.`
            : 'Remove this saved backtest run from the database? You can export its CSV first if you want a copy.'}
          confirmLabel={confirmClear === 'all' ? 'Clear saved runs' : 'Delete run'}
          danger
          busy={deleting}
          error={deleteError}
          onConfirm={() => removeSavedRuns(confirmClear)}
          onClose={() => { if (!deleting) { setDeleteError(''); setConfirmClear(null) } }}
        />
      )}
    </div>
  )
}

function BlueprintModal({ onClose }: { onClose: () => void }) {
  const [markdown, setMarkdown] = useState('')
  const [path, setPath] = useState('docs/strategy-engine-log.md')
  const [error, setError] = useState('')
  const [copied, setCopied] = useState<'prompt' | 'full' | null>(null)

  useEffect(() => {
    const controller = new AbortController()
    void api.backtestBlueprint(controller.signal).then((res) => {
      if (controller.signal.aborted) return
      setPath(res.path)
      setMarkdown(res.markdown)
    }).catch((failure: unknown) => {
      if (!controller.signal.aborted) setError(errorText(failure))
    })
    return () => controller.abort()
  }, [])

  async function copy(kind: 'prompt' | 'full') {
    const text = kind === 'prompt' ? extractChatGptPrompt(markdown) : markdown
    try {
      await navigator.clipboard.writeText(text)
      setCopied(kind)
      window.setTimeout(() => setCopied(null), 2000)
    } catch {
      setError('Clipboard copy failed — select and copy from the box below.')
    }
  }

  return (
    <ModalFrame title="Strategy Engine Log & AI Blueprint" onClose={onClose}>
      <div className="desk-form">
        <p className="panel-sub">
          Source file: <code className="mono">{path}</code>. Paste the prompt into ChatGPT when building a new strategy (e.g. momentum or breakout) so it creates a separate module instead of touching your existing reversal strategy.
        </p>
        <div className="row-actions">
          <button type="button" className="btn btn-primary btn-sm" disabled={!markdown} onClick={() => void copy('prompt')}>
            {copied === 'prompt' ? 'Copied ChatGPT prompt!' : 'Copy ChatGPT prompt'}
          </button>
          <button type="button" className="btn btn-ghost btn-sm" disabled={!markdown} onClick={() => void copy('full')}>
            {copied === 'full' ? 'Copied full log!' : 'Copy full log'}
          </button>
        </div>
        {error && <p className="form-error" role="alert">{error}</p>}
        {!markdown && !error && <p className="panel-sub" role="status">Loading blueprint…</p>}
        {markdown && <pre className="blueprint-pre">{markdown}</pre>}
        <div className="modal-actions">
          <button type="button" className="btn btn-ghost" onClick={onClose}>Close</button>
        </div>
      </div>
    </ModalFrame>
  )
}

function readParameters(raw: string): StrategySnapshot['parameters'] {
  const entries: [string, string | number | boolean][] = []
  const keys = new Set<string>()
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue
    const separator = line.indexOf('=')
    const key = line.slice(0, Math.max(0, separator)).trim()
    if (!key || keys.has(key)) throw new Error('Enter one unique name=value parameter per line.')
    keys.add(key)
    const value = line.slice(separator + 1).trim()
    let parsed: string | number | boolean = value
    try {
      const scalar: unknown = JSON.parse(value)
      if (typeof scalar === 'boolean' || typeof scalar === 'string' ||
          typeof scalar === 'number' && Number.isFinite(scalar)) parsed = scalar
    } catch {
      // Bare words are text parameters.
    }
    entries.push([key, parsed])
  }
  return Object.fromEntries(entries)
}

function serializeParameters(parameters: Strategy['parameters']) {
  return Object.entries(parameters).map(([key, value]) => `${key}=${JSON.stringify(value)}`).join('\n')
}

function ImportResults({ strategies, datasets, initialStrategy, onSaved, onClose }: {
  strategies: Strategy[]
  datasets: DataSource[]
  initialStrategy?: Strategy
  initialRunnerId?: string
  onSaved: (run: SavedBacktest) => void
  onClose: () => void
}) {
  const [name, setName] = useState(initialStrategy?.name ?? '')
  const [rules, setRules] = useState(initialStrategy?.description ?? '')
  const [params, setParams] = useState(serializeParameters(initialStrategy?.parameters ?? {}))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  function copyStrategy(id: string) {
    const strategy = strategies.find((item) => item.id === id)
    if (!strategy) return
    setName(strategy.name)
    setRules(strategy.description)
    setParams(serializeParameters(strategy.parameters))
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy) return
    setError('')
    const form = new FormData(event.currentTarget)
    const file = form.get('file')
    if (!(file instanceof File) || !file.size || file.size > 1_000_000) {
      setError('Choose a nonempty trade CSV up to 1 MB.')
      return
    }
    const read = (key: string) => String(form.get(key) ?? '').trim()
    setBusy(true)
    try {
      const item = await api.importBacktest({
        strategy: { name, version: read('version'), rules, parameters: readParameters(params) },
        dataset: read('dataset'), executionNotes: read('executionNotes'),
        forwardPaper: form.get('source') === 'paper',
        periodStart: read('periodStart'), periodEnd: read('periodEnd'), tradeCsv: await file.text(),
      })
      onSaved(item)
    } catch (error) {
      setError(errorText(error))
    } finally {
      setBusy(false)
    }
  }

  return <ModalFrame title="Import trade results" onClose={() => { if (!busy) onClose() }}>
    <form className="desk-form" onSubmit={(event) => void submit(event)}>
      {error && <p className="form-error" role="alert">{error}</p>}
      <label className="field">Result source<select name="source" defaultValue="historical">
        <option value="historical">Historical trade log</option><option value="paper">Forward paper trading log</option>
      </select></label>
      <div className="field">
        <label htmlFor="backtest-file">Closed trades CSV</label>
        <input id="backtest-file" name="file" type="file" accept=".csv,text/csv" data-initial-focus required />
        <span className="field-hint">Columns <code>closed_at</code> (ISO timestamp with time zone) and <code>net_pnl</code> (USD after costs). Optional columns <code>symbol</code> and <code>reason</code>.</span>
      </div>
      {strategies.length > 0 && <div className="field">
        <label htmlFor="copy-strategy">Copy a registered strategy</label>
        <select id="copy-strategy" value="" onChange={(event) => copyStrategy(event.target.value)}>
          <option value="">Enter details below</option>
          {strategies.map((strategy) => <option key={strategy.id} value={strategy.id}>{strategy.name}</option>)}
        </select>
      </div>}
      <div className="form-grid-2">
        <div className="field"><label htmlFor="run-strategy">Strategy name</label><input id="run-strategy" value={name} onChange={(event) => setName(event.target.value)} required maxLength={100} /></div>
        <div className="field"><label htmlFor="run-version">Rule version or Git commit</label><input id="run-version" name="version" required maxLength={80} /></div>
        <div className="field"><label htmlFor="run-start">Start date (UTC)</label><input id="run-start" name="periodStart" type="date" required /></div>
        <div className="field"><label htmlFor="run-end">End date (UTC)</label><input id="run-end" name="periodEnd" type="date" required /></div>
      </div>
      <div className="field">
        <label htmlFor="run-dataset">Dataset and contracts used</label>
        <input id="run-dataset" name="dataset" list="linked-datasets" required maxLength={200} />
        <datalist id="linked-datasets">
          {datasets.filter((item) => item.schemaType !== 'definition').map((item) =>
            <option key={item.id} value={item.name} />)}
        </datalist>
      </div>
      <div className="field"><label htmlFor="run-rules">Entry, skip, exit and risk rules</label><textarea id="run-rules" value={rules} onChange={(event) => setRules(event.target.value)} required maxLength={8000} rows={3} /></div>
      <div className="field"><label htmlFor="run-params">Parameters (one name=value per line)</label><textarea id="run-params" value={params} onChange={(event) => setParams(event.target.value)} rows={3} /></div>
      <div className="field"><label htmlFor="run-execution">Fill, fee and slippage assumptions</label><textarea id="run-execution" name="executionNotes" required maxLength={4000} rows={2} /></div>
      <div className="modal-actions">
        <button type="button" className="btn btn-ghost" onClick={onClose} disabled={busy}>Cancel</button>
        <button type="submit" className="btn btn-primary" disabled={busy}>{busy ? 'Saving…' : 'Save backtest'}</button>
      </div>
    </form>
  </ModalFrame>
}

const resultTabs = [
  ['performance', 'Performance'], ['trades', 'Trades & replay'], ['diagnostics', 'Diagnostics'],
  ['robustness', 'Robustness'], ['simulation', 'Monte Carlo'], ['settings', 'Rules & data'],
] as const
const primaryResultTabs = resultTabs.slice(0, 3)
const additionalResultTabs = resultTabs.slice(3)
type RunTab = typeof resultTabs[number][0]
const moneyOrDash = (value: number | null) => value === null ? '—' : dollars(value)
const ratio = (value: number | null) => value === null ? '—' : value.toFixed(2)

function RunDetails({
  run,
  compareOpen,
  comparison,
  reviewBaseline,
  reviewBaselinePending,
  onToggleCompare,
  onExportCsv,
  onSaveDraft,
  savingDraft,
  onEdit,
  onRemove,
  busyAction,
  onPlanBot,
  onTestLater,
}: {
  run: SavedBacktest
  compareOpen: boolean
  comparison?: ReactNode
  reviewBaseline?: SavedBacktest
  reviewBaselinePending: boolean
  onToggleCompare: () => void
  onExportCsv?: () => void
  onSaveDraft?: () => void
  savingDraft?: boolean
  onEdit?: (trial?: Trial) => void
  onRemove: () => void
  busyAction: boolean
  onPlanBot: () => void
  onTestLater?: () => void
}) {
  const [tab, setTab] = useState<RunTab>(run.historical?.holdoutBaseline ? 'robustness' : 'performance')
  const [context, setContext] = useState<DiagnosticContext>()
  const [contextError, setContextError] = useState('')
  useEffect(() => {
    if (tab !== 'diagnostics' || compareOpen || context) return
    const abort = new AbortController()
    setContextError('')
    void api.backtestDiagnostics(run.summary.id, run.summary.saved, abort.signal).then(result => {
      if (!abort.signal.aborted) setContext(result)
    }).catch((error: unknown) => {
      if (!abort.signal.aborted) setContextError(errorText(error))
    })
    return () => abort.abort()
  }, [tab, compareOpen, context, run.summary.id, run.summary.saved])
  const [reviewCopy, setReviewCopy] = useState('')
  useEffect(() => {
    if (!reviewCopy) return
    const timeout = window.setTimeout(() => setReviewCopy(''), 2400)
    return () => window.clearTimeout(timeout)
  }, [reviewCopy])
  useEffect(() => setReviewCopy(''), [reviewBaseline, compareOpen])
  const [reviewFallback, setReviewFallback] = useState('')

  async function copyReview() {
    let ctx = context
    if (!ctx) {
      try {
        ctx = await api.backtestDiagnostics(run.summary.id, run.summary.saved)
        setContext(ctx)
      } catch {
        // Proceed with review even if optional diagnostics context is unavailable.
      }
    }
    const markdown = buildAiReview(run, reviewBaseline, ctx)
    setReviewCopy('')
    try {
      await navigator.clipboard.writeText(markdown)
      setReviewCopy(reviewBaseline ? 'Review with baseline copied.' : 'AI review copied.')
    } catch {
      setReviewFallback(markdown)
    }
  }
  const [activeYear, setActiveYear] = useState<string | null>(null)
  const [activeMonth, setActiveMonth] = useState<string | null>(null)
  const [breakdownMode, setBreakdownMode] = useState<'year' | 'month'>('year')
  const [curveDate, setCurveDate] = useState<string | null>(null)
  const [tradeOutcome, setTradeOutcome] = useState<'all' | 'wins' | 'losses'>('all')
  const [tradeSide, setTradeSide] = useState<'all' | 'long' | 'short'>('all')
  const [tradeExit, setTradeExit] = useState<string>('all')
  const [tradeSort, setTradeSort] = useState<'date_asc' | 'date_desc' | 'pnl_desc' | 'pnl_asc' | 'r_desc' | 'r_asc'>('date_asc')
  const [tradeQuery, setTradeQuery] = useState('')
  const [sessionFilter, setSessionFilter] = useState<'all' | 'traded' | 'skipped' | 'unavailable'>('all')
  const [latest, setLatest] = useState(run.simulation)
  const [method, setMethod] = useState<SimulationMethod>(run.simulation?.method ?? 'trade-order-shuffle-v1')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [visible, setVisible] = useState(200)
  const [selectedTrade, setSelectedTrade] = useState(() => run.trades.findIndex((trade) => trade.replay))
  const [loadedReplay, setLoadedReplay] = useState<{ index: number; replay: TradeReplay }>()
  const [replayLoading, setReplayLoading] = useState(false)
  const [replayAttempt, setReplayAttempt] = useState(0)
  const [replayLoadError, setReplayLoadError] = useState('')
  const [phase, setPhase] = useState({ entered: true, exited: true })
  const handlePhase = useCallback((next: { entered: boolean; exited: boolean }) => {
    setPhase((prev) => (prev.entered === next.entered && prev.exited === next.exited ? prev : next))
  }, [])

  const monthlyRows = useMemo(() => {
    const map = new Map<string, {
      month: string
      trades: number
      wins: number
      losses: number
      grossCents: number
      hasGross: boolean
      netCents: number
      pnls: number[]
      covered: number
      skipped: number
      unavailable: number
    }>()
    const ensure = (ym: string) => {
      let row = map.get(ym)
      if (!row) {
        row = { month: ym, trades: 0, wins: 0, losses: 0, grossCents: 0, hasGross: false, netCents: 0, pnls: [], covered: 0, skipped: 0, unavailable: 0 }
        map.set(ym, row)
      }
      return row
    }
    for (const s of run.sessions) {
      const row = ensure(s.date.slice(0, 7))
      if (s.outcome === 'unavailable') row.unavailable += 1
      else {
        row.covered += 1
        if (s.outcome === 'skipped') row.skipped += 1
      }
    }
    for (const t of run.trades) {
      const row = ensure((t.sessionDate ?? t.closedAt).slice(0, 7))
      row.trades += 1
      if (t.netPnlCents > 0) row.wins += 1
      else if (t.netPnlCents < 0) row.losses += 1
      row.netCents += t.netPnlCents
      row.pnls.push(t.netPnlCents)
      if (t.grossPnlCents != null) {
        row.hasGross = true
        row.grossCents += t.grossPnlCents
      }
    }
    return Array.from(map.values())
      .sort((a, b) => a.month.localeCompare(b.month))
      .map((row) => ({ ...row, maxDrawdownCents: calcMaxDrawdownCents(row.pnls) }))
  }, [run.trades, run.sessions])

  const yearlyRows = useMemo(() => {
    const map = new Map<string, {
      year: string
      monthsCount: number
      trades: number
      wins: number
      losses: number
      grossCents: number
      hasGross: boolean
      netCents: number
      pnls: number[]
      covered: number
      skipped: number
      unavailable: number
    }>()
    for (const m of monthlyRows) {
      const year = m.month.slice(0, 4)
      let row = map.get(year)
      if (!row) {
        row = { year, monthsCount: 0, trades: 0, wins: 0, losses: 0, grossCents: 0, hasGross: false, netCents: 0, pnls: [], covered: 0, skipped: 0, unavailable: 0 }
        map.set(year, row)
      }
      row.monthsCount += 1
      row.trades += m.trades
      row.wins += m.wins
      row.losses += m.losses
      row.netCents += m.netCents
      row.pnls.push(...m.pnls)
      if (m.hasGross) {
        row.hasGross = true
        row.grossCents += m.grossCents
      }
      row.covered += m.covered
      row.skipped += m.skipped
      row.unavailable += m.unavailable
    }
    return Array.from(map.values())
      .sort((a, b) => a.year.localeCompare(b.year))
      .map((row) => ({ ...row, maxDrawdownCents: calcMaxDrawdownCents(row.pnls) }))
  }, [monthlyRows])

  const isMultiYear = yearlyRows.length > 1
  const yearMonths = useMemo(
    () => (activeYear ? monthlyRows.filter((m) => m.month.startsWith(`${activeYear}-`)) : monthlyRows),
    [monthlyRows, activeYear],
  )

  const scopedIndexedTrades = useMemo(() => {
    const out: Array<{ trade: SavedBacktest['trades'][number]; runIndex: number }> = []
    for (let i = 0; i < run.trades.length; i++) {
      const t = run.trades[i]
      if (activeMonth) {
        if ((t.sessionDate ?? t.closedAt).slice(0, 7) !== activeMonth) continue
      } else if (activeYear) {
        if ((t.sessionDate ?? t.closedAt).slice(0, 4) !== activeYear) continue
      }
      out.push({ trade: t, runIndex: i })
    }
    return out
  }, [run.trades, activeYear, activeMonth])

  const scopedTrades = useMemo(() => scopedIndexedTrades.map((entry) => entry.trade), [scopedIndexedTrades])
  const scopedSessions = useMemo(
    () => (activeMonth
      ? run.sessions.filter((s) => s.date.slice(0, 7) === activeMonth)
      : activeYear
        ? run.sessions.filter((s) => s.date.slice(0, 4) === activeYear)
        : run.sessions),
    [run.sessions, activeYear, activeMonth],
  )

  const dailyTotals = useMemo(() => {
    const totals = new Map<string, { count: number; cents: number }>()
    for (const trade of scopedTrades) {
      const date = (trade.sessionDate ?? trade.closedAt).slice(0, 10)
      const daily = totals.get(date) ?? { count: 0, cents: 0 }
      totals.set(date, { count: daily.count + 1, cents: daily.cents + trade.netPnlCents })
    }
    return totals
  }, [scopedTrades])

  function focusYear(year: string | null, openTab?: RunTab) {
    setActiveYear(year)
    setActiveMonth(null)
    setCurveDate(null)
    setVisible(200)
    const targetTrades = year ? run.trades.filter((t) => (t.sessionDate ?? t.closedAt).slice(0, 4) === year) : run.trades
    setSelectedTrade(targetTrades.findIndex((t) => t.replay))
    setPhase({ entered: true, exited: true })
    if (openTab) setTab(openTab)
  }

  function focusMonth(ym: string | null, openTab?: RunTab) {
    setActiveMonth(ym)
    if (ym) setActiveYear(ym.slice(0, 4))
    else if (!isMultiYear) setActiveYear(null)
    setCurveDate(null)
    setVisible(200)
    const targetTrades = ym
      ? run.trades.filter((t) => (t.sessionDate ?? t.closedAt).slice(0, 7) === ym)
      : activeYear
        ? run.trades.filter((t) => (t.sessionDate ?? t.closedAt).slice(0, 4) === activeYear)
        : run.trades
    setSelectedTrade(targetTrades.findIndex((t) => t.replay))
    setPhase({ entered: true, exited: true })
    if (openTab) setTab(openTab)
    if (openTab === 'trades') focusReplay()
  }

  function openTradeReplayFromCurve(tradeIndex: number) {
    setSelectedTrade(tradeIndex)
    setPhase({ entered: true, exited: true })
    setTab('trades')
    focusReplay()
  }

  const simulation = latest?.method === method ? latest : null
  const { summary, strategy, metrics } = run
  const runPeriod = formatRunPeriod(summary.periodStart, summary.periodEnd)
  const compactSummaryLine = compactSettingTags(summary.settingsLabel).join(' · ')
  const lookahead = strategy.parameters.entryLookaheadChecks
  const htfSettings = run.historical?.request.settings
  const htf = htfSettings && 'keyMinutes' in htfSettings ? htfSettings : undefined

  const scopedStats = useMemo(() => {
    if (!activeMonth && !activeYear) {
      return {
        tradeCount: summary.tradeCount,
        netPnlCents: summary.netPnlCents,
        maxDrawdownCents: summary.maxDrawdownCents,
        wins: metrics.wins,
        losses: metrics.losses,
        breakeven: metrics.breakeven,
        positivePnlCents: metrics.positivePnlCents,
        negativePnlCents: metrics.negativePnlCents,
        profitFactor: metrics.profitFactor,
        averageTradeCents: metrics.averageTradeCents,
        averageWinCents: metrics.averageWinCents,
        averageLossCents: metrics.averageLossCents,
        bestTradeCents: metrics.bestTradeCents,
        worstTradeCents: metrics.worstTradeCents,
        coveredSessions: metrics.coveredSessions,
        skippedSessions: metrics.skippedSessions,
        unavailableSessions: metrics.unavailableSessions,
        sharpe: metrics.sharpe,
        sortino: metrics.sortino,
      }
    }
    const pnls = scopedTrades.map((t) => t.netPnlCents)
    const winsArr = pnls.filter((p) => p > 0)
    const lossesArr = pnls.filter((p) => p < 0)
    const pos = winsArr.reduce((a, b) => a + b, 0)
    const neg = lossesArr.reduce((a, b) => a + Math.abs(b), 0)
    const net = pnls.reduce((a, b) => a + b, 0)
    const covered = scopedSessions.filter((s) => s.outcome !== 'unavailable').length
    const skipped = scopedSessions.filter((s) => s.outcome === 'skipped').length
    const unavailable = scopedSessions.filter((s) => s.outcome === 'unavailable').length
    return {
      tradeCount: scopedTrades.length,
      netPnlCents: net,
      maxDrawdownCents: calcMaxDrawdownCents(pnls),
      wins: winsArr.length,
      losses: lossesArr.length,
      breakeven: pnls.filter((p) => p === 0).length,
      positivePnlCents: pos,
      negativePnlCents: neg,
      profitFactor: neg > 0 ? pos / neg : null,
      averageTradeCents: pnls.length ? net / pnls.length : null,
      averageWinCents: winsArr.length ? pos / winsArr.length : null,
      averageLossCents: lossesArr.length ? -neg / lossesArr.length : null,
      bestTradeCents: pnls.length ? Math.max(...pnls) : null,
      worstTradeCents: pnls.length ? Math.min(...pnls) : null,
      coveredSessions: covered,
      skippedSessions: skipped,
      unavailableSessions: unavailable,
      sharpe: null as number | null,
      sortino: null as number | null,
    }
  }, [activeMonth, activeYear, summary, metrics, scopedTrades, scopedSessions])

  const hasObservations = scopedStats.tradeCount > 0 || scopedStats.coveredSessions > 0
  const fullRunView = compareOpen || tab === 'simulation' || tab === 'robustness'
  const coverageLabel = (covered: number, unavailable: number) =>
    run.sessions.length ? `${covered} covered · ${unavailable} unavailable` : 'Coverage unrecorded'
  const trade = scopedTrades[selectedTrade]
  const selectedRunIndex = scopedIndexedTrades[selectedTrade]?.runIndex ?? -1
  const pnlLabel = run.pnlBasis === 'gross' ? 'Gross P&L' : run.pnlBasis === 'net' ? 'Net P&L' : 'Reported P&L'
  const winRate = scopedStats.tradeCount ? `${(100 * scopedStats.wins / scopedStats.tradeCount).toFixed(1)}%` : '—'
  const replayOptions = scopedTrades.flatMap((item, index) => item.replay ? [{ item, index }] : [])
  const replayPosition = replayOptions.findIndex((opt) => opt.index === selectedTrade)
  const rawReplay = trade?.replay ?? null
  const selectedReplay = loadedReplay?.index === selectedRunIndex ? loadedReplay.replay : rawReplay
  const excursion = useMemo(() => tab === 'trades' && selectedReplay?.bars.length
    ? replayExcursions(selectedReplay) : null, [selectedReplay, tab])

  useEffect(() => {
    if (compareOpen || tab !== 'trades' || selectedRunIndex < 0 || !rawReplay) return
    if (selectedReplay?.bars.length) {
      setReplayLoading(false)
      setReplayLoadError('')
      return
    }
    const controller = new AbortController()
    setReplayLoading(true)
    setReplayLoadError('')
    const fetchReplay = summary.saved ? api.getBacktestTradeReplay : api.getBacktestDraftTradeReplay
    void fetchReplay(summary.id, selectedRunIndex, controller.signal)
      .then((loaded) => {
        if (controller.signal.aborted) return
        setLoadedReplay({ index: selectedRunIndex, replay: loaded })
      })
      .catch((failure: unknown) => {
        if (!controller.signal.aborted) setReplayLoadError(errorText(failure))
      })
      .finally(() => {
        if (!controller.signal.aborted) setReplayLoading(false)
      })
    return () => controller.abort()
  }, [replayAttempt, compareOpen, tab, selectedRunIndex, rawReplay, selectedReplay, summary.id, summary.saved])
  const selectedRisk = selectedReplay ? Math.abs(selectedReplay.entryPrice - selectedReplay.stopPrice) : 0
  const selectedReward = selectedReplay?.targetPrice != null ? Math.abs(selectedReplay.targetPrice - selectedReplay.entryPrice) : null
  const selectedPlannedR = selectedReward !== null && selectedRisk > 0 ? selectedReward / selectedRisk : null
  const selectedMult = trade ? tradeUnitMultiplier(strategy.parameters, trade.symbol, selectedReplay?.shares, selectedReplay?.pointMultiplier) : null
  const selectedTotalRisk = selectedMult && selectedRisk > 0 ? selectedRisk * selectedMult : null
  const selectedNetR = trade && selectedTotalRisk ? (trade.netPnlCents / 100) / selectedTotalRisk : null
  const selectedCostCents = trade && trade.grossPnlCents !== null ? trade.grossPnlCents - trade.netPnlCents : null
  const isRiskSized = strategy.parameters.sizingMode === 'risk_percent'
  const accountSizeUsd = isRiskSized && typeof strategy.parameters.accountSizeUsd === 'number'
    ? strategy.parameters.accountSizeUsd
    : null
  const riskPercent = isRiskSized && typeof strategy.parameters.riskPercent === 'number'
    ? strategy.parameters.riskPercent
    : null
  const riskBudgetUsd = accountSizeUsd !== null && riskPercent !== null
    ? (accountSizeUsd * riskPercent) / 100
    : null
  const stopRisks = scopedTrades.flatMap(({ replay }) => replay?.shares
    ? [Math.abs(replay.entryPrice - replay.stopPrice) * replay.shares * (replay.pointMultiplier ?? 1)]
    : [])
  const minStopRisk = stopRisks.length > 0 ? Math.min(...stopRisks) : null
  const maxStopRisk = stopRisks.length > 0 ? Math.max(...stopRisks) : null
  const endingBalanceUsd = accountSizeUsd !== null ? accountSizeUsd + scopedStats.netPnlCents / 100 : null
  const returnPct = accountSizeUsd !== null ? ((scopedStats.netPnlCents / 100) / accountSizeUsd) * 100 : null
  const ddPct = accountSizeUsd !== null ? ((scopedStats.maxDrawdownCents / 100) / accountSizeUsd) * 100 : null

  function inspectTrade(index: number, scroll = true) {
    setSelectedTrade(index)
    setPhase({ entered: true, exited: true })
    if (scroll) {
      focusReplay()
    }
  }
  const tradeStats: Array<[string, string, string?]> = [
    ['Win rate', winRate], ['Wins / Losses / Flat', `${scopedStats.wins} / ${scopedStats.losses} / ${scopedStats.breakeven}`],
    ['Average win', moneyOrDash(scopedStats.averageWinCents), 'tone-green'], ['Average loss', moneyOrDash(scopedStats.averageLossCents), 'tone-red'],
    ['Best trade', moneyOrDash(scopedStats.bestTradeCents)], ['Worst trade', moneyOrDash(scopedStats.worstTradeCents)],
    ['Sharpe', ratio(scopedStats.sharpe)], ['Sortino', ratio(scopedStats.sortino)],
    ['Gross gains', dollars(scopedStats.positivePnlCents), 'tone-green'], ['Trade losses', dollars(-scopedStats.negativePnlCents), 'tone-red'],
  ]
  const averageTrade = scopedStats.averageTradeCents ?? 0
  const averageTone = averageTrade > 0 ? 'tone-green' : averageTrade < 0 ? 'tone-red' : ''
  const maxAbsMonthNet = Math.max(1, ...yearMonths.map((row) => Math.abs(row.netCents)))
  const maxAbsYearNet = Math.max(1, ...yearlyRows.map((row) => Math.abs(row.netCents)))
  const totalMonths = summary.selectedMonths
  const hasProxyPrices = summary.dataInstrument && summary.executionInstrument &&
    summary.dataInstrument !== summary.executionInstrument
  const activeScopeLabel = activeMonth
    ? monthLabel(activeMonth)
    : activeYear
      ? activeYear
      : totalMonths != null ? `${totalMonths} selected ${totalMonths === 1 ? 'month' : 'months'}` : runPeriod

  const enrichedTrades = useMemo(() => scopedTrades.map((item, index) => {
    const rep = item.replay
    const unitMultiplier = tradeUnitMultiplier(strategy.parameters, item.symbol, rep?.shares, rep?.pointMultiplier)
    const riskPerUnit = rep ? Math.abs(rep.entryPrice - rep.stopPrice) : 0
    const totalRiskUsd = unitMultiplier && riskPerUnit > 0 ? riskPerUnit * unitMultiplier : null
    const netR = totalRiskUsd ? (item.netPnlCents / 100) / totalRiskUsd : null
    const exitKind = rep?.htf?.weekendExit ? 'weekend' : rep?.exitKind ?? 'other'
    const exitLabel = rep?.htf?.weekendExit ? 'Weekend cutoff' : rep ? exitLabels[rep.exitKind] : 'Closed'
    const sizeLabel = rep?.shares
      ? `${rep.shares.toLocaleString('en-US')} ${rep.pointMultiplier ? 'ct' : 'sh'}`
      : unitMultiplier ? `${unitMultiplier}` : '—'
    return {
      index,
      item,
      rep,
      side: rep?.side ?? null,
      exitKind,
      exitLabel,
      riskPerUnit,
      totalRiskUsd,
      netR,
      sizeLabel,
      date: (item.sessionDate ?? item.closedAt).slice(0, 10),
    }
  }), [scopedTrades, strategy.parameters])

  const curveIndex = useMemo(() => {
    const dates: string[] = []
    const byDate = new Map<string, {
      trades: typeof enrichedTrades
      dayPnlCents: number
      endingCumCents: number
      endingDdCents: number
    }>()
    let cum = 0
    let peak = 0
    for (const row of enrichedTrades) {
      cum += row.item.netPnlCents
      peak = Math.max(peak, cum)
      const dd = peak - cum
      let bucket = byDate.get(row.date)
      if (!bucket) {
        bucket = { trades: [], dayPnlCents: 0, endingCumCents: cum, endingDdCents: dd }
        byDate.set(row.date, bucket)
        dates.push(row.date)
      }
      bucket.trades.push(row)
      bucket.dayPnlCents += row.item.netPnlCents
      bucket.endingCumCents = cum
      bucket.endingDdCents = dd
    }
    return { dates, byDate }
  }, [enrichedTrades])

  const activeCurveDay = curveDate ? curveIndex.byDate.get(curveDate) ?? null : null
  const activeCurvePos = curveDate ? curveIndex.dates.indexOf(curveDate) : -1

  const tradeCounts = useMemo(() => {
    let wins = 0
    let losses = 0
    let longs = 0
    let shorts = 0
    const exits = new Map<string, { label: string; count: number }>()
    for (const row of enrichedTrades) {
      if (row.item.netPnlCents > 0) wins += 1
      else if (row.item.netPnlCents < 0) losses += 1
      if (row.side === 'long') longs += 1
      else if (row.side === 'short') shorts += 1
      if (row.rep) {
        const cur = exits.get(row.exitKind)
        if (cur) cur.count += 1
        else exits.set(row.exitKind, { label: row.exitLabel, count: 1 })
      }
    }
    return { wins, losses, longs, shorts, exits: Array.from(exits.entries()) }
  }, [enrichedTrades])

  const filteredTrades = useMemo(() => {
    const q = tradeQuery.trim().toLowerCase()
    const list = enrichedTrades.filter((row) => {
      if (tradeOutcome === 'wins' && row.item.netPnlCents <= 0) return false
      if (tradeOutcome === 'losses' && row.item.netPnlCents >= 0) return false
      if (tradeSide !== 'all' && row.side !== tradeSide) return false
      if (tradeExit !== 'all' && row.exitKind !== tradeExit) return false
      if (q) {
        const hay = `${row.date} ${row.item.symbol} ${row.side ?? ''} ${row.exitLabel} ${row.item.reason}`.toLowerCase()
        if (!hay.includes(q)) return false
      }
      return true
    })
    if (tradeSort === 'date_asc') return list
    const sorted = [...list]
    if (tradeSort === 'date_desc') sorted.reverse()
    else if (tradeSort === 'pnl_desc') sorted.sort((a, b) => b.item.netPnlCents - a.item.netPnlCents)
    else if (tradeSort === 'pnl_asc') sorted.sort((a, b) => a.item.netPnlCents - b.item.netPnlCents)
    else if (tradeSort === 'r_desc') sorted.sort((a, b) => (b.netR ?? -999) - (a.netR ?? -999))
    else if (tradeSort === 'r_asc') sorted.sort((a, b) => (a.netR ?? 999) - (b.netR ?? 999))
    return sorted
  }, [enrichedTrades, tradeOutcome, tradeSide, tradeExit, tradeQuery, tradeSort])

  const hasTradeFilter = tradeOutcome !== 'all' || tradeSide !== 'all' || tradeExit !== 'all' || tradeQuery.trim() !== '' || tradeSort !== 'date_asc'
  const filteredNetCents = useMemo(
    () => filteredTrades.reduce((sum, row) => sum + row.item.netPnlCents, 0),
    [filteredTrades],
  )

  function resetTradeFilters() {
    setTradeOutcome('all')
    setTradeSide('all')
    setTradeExit('all')
    setTradeSort('date_asc')
    setTradeQuery('')
  }

  async function simulate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy) return
    const fields = new FormData(event.currentTarget)
    setError('')
    setBusy(true)
    try {
      const fn = summary.saved ? api.simulateBacktest : api.simulateBacktestDraft
      setLatest(await fn(summary.id, {
        trials: Number(fields.get('trials')), seed: Number(fields.get('seed')), method,
        blockSessions: Number(fields.get('blockSessions') ?? 3),
      }))
    } catch (failure) {
      setError(errorText(failure))
    } finally {
      setBusy(false)
    }
  }

  return <>
    <header className="run-pin" aria-label="Selected run" aria-live="polite">
      <h2 title={summary.strategyName}>{runTitle(summary)}
        {run.historical && 'timedExit' in run.historical.request.settings && <span className="run-pin-exit"> · Exit {run.historical.request.settings.timedExit} NY</span>}
      </h2>
      <span className="mono">{activeMonth ?? activeYear ?? `${summary.periodStart} – ${summary.periodEnd}`}</span>
      <strong className={hasProxyPrices ? 'run-result-proxy' : ''}>
        {hasProxyPrices ? `${summary.dataInstrument} prices · ${summary.executionInstrument} sizing`
          : summary.executionInstrument ?? summary.dataInstrument ?? 'Imported run'}
      </strong>
    </header>
    <section className="panel backtest-summary backtest-summary-compact" aria-label="Run results">
      <div className="panel-header">
        <div className="run-result-context">
          <span className={`status-pill ${summary.saved ? 'status-pill-saved' : 'status-pill-draft'}`}>
            {summary.saved ? 'Saved' : 'Draft'}
          </span>
          <span>{evidenceLabel(run)}</span>
          <span>{scopedStats.tradeCount} trades · {coverageLabel(scopedStats.coveredSessions, scopedStats.unavailableSessions)}</span>
        </div>
        <div className="row-actions run-result-actions">
          {onSaveDraft && (
            <button type="button" className="btn btn-primary btn-xs" disabled={savingDraft} onClick={onSaveDraft}>
              {savingDraft ? 'Saving…' : 'Save run'}
            </button>
          )}
          <button type="button" className="btn btn-ghost btn-xs" aria-expanded={compareOpen} onClick={() => {
            if (!compareOpen && (activeYear || activeMonth)) focusYear(null)
            onToggleCompare()
          }}>
            {compareOpen ? 'Hide compare' : 'Compare'}
          </button>
          {reviewCopy && <span role="status" className="desk-toast">{reviewCopy}</span>}
          {onEdit && <button type="button" className="btn btn-ghost btn-xs" disabled={busyAction} onClick={() => onEdit()}>Edit settings</button>}
          <details className="backtests-menu">
            <summary className="btn btn-ghost btn-xs" aria-label="More run actions">•••</summary>
            <div className="backtests-menu-items" onClick={closeActionMenu}>
              <button type="button" disabled={reviewBaselinePending} onClick={() => void copyReview()}>Copy for AI review</button>
              {onExportCsv && <button type="button" onClick={onExportCsv}>Export CSV</button>}
              {!hasProxyPrices && summary.executionInstrument !== 'QQQ' && summary.saved &&
                <button type="button" onClick={onPlanBot}>Plan bot</button>}
              <button type="button" className="tone-red" disabled={busyAction} onClick={onRemove}>
                {summary.saved ? 'Delete run' : 'Discard draft'}
              </button>
            </div>
          </details>
        </div>
      </div>
      {run.pnlBasis === 'gross' && <p className="backtest-basis">Before fees and slippage</p>}
      <dl className="backtest-metrics backtest-key-metrics">
        <div>
          <dt>{activeMonth ? `${shortMonth(activeMonth)} ${pnlLabel}` : activeYear ? `${activeYear} ${pnlLabel}` : pnlLabel}</dt>
          <dd className={scopedStats.netPnlCents < 0 ? 'tone-red' : scopedStats.netPnlCents > 0 ? 'tone-green' : ''}>
            {hasObservations ? dollars(scopedStats.netPnlCents) : '—'}
          </dd>
          {hasObservations && returnPct !== null && (
            <span className={`metric-sub mono ${returnPct > 0 ? 'tone-green' : returnPct < 0 ? 'tone-red' : ''}`}>
              {returnPct >= 0 ? '+' : ''}{returnPct.toFixed(2)}% on ${(accountSizeUsd! / 1000).toFixed(accountSizeUsd! % 1000 === 0 ? 0 : 1)}k
            </span>
          )}
        </div>
        <div>
          <dt>Max drawdown</dt>
          <dd>{hasObservations ? dollars(scopedStats.maxDrawdownCents) : '—'}</dd>
          {hasObservations && ddPct !== null && <span className="metric-sub mono">{ddPct.toFixed(2)}% of account</span>}
        </div>
        <div>
          <dt>Average trade</dt>
          <dd className={averageTone}>{moneyOrDash(scopedStats.averageTradeCents)}</dd>
        </div>
        <div>
          <dt>Profit factor</dt>
          <dd>{ratio(scopedStats.profitFactor)}</dd>
        </div>
      </dl>
      <details className="desk-details run-result-scope">
        <summary>Period &amp; settings <span>{activeScopeLabel}</span></summary>
        {compactSummaryLine && <p className="panel-sub">{compactSummaryLine}</p>}
        {htf ? <p className="panel-sub">{htfExitSummary(htf)} · {htf.maxSessions} session limit{htf.weekendMode === 'flat' && ' · Weekend exit'}</p>
          : typeof lookahead === 'number' && <p className="panel-sub">{lookahead.toLocaleString('en-US')} lookahead checks across the full run.</p>}
      {fullRunView ? <p className="panel-sub">This view uses the full run.</p> : isMultiYear ? (
        <div className="scope-stack">
          <div className="month-scope-bar" role="group" aria-label="Filter run by year">
            <button
              type="button"
              className={`month-scope-pill${activeYear === null ? ' month-scope-pill-active' : ''}`}
              aria-pressed={activeYear === null}
              onClick={() => focusYear(null)}
            >
              <strong>All selected months</strong>
              <span className={`mono ${summary.netPnlCents > 0 ? 'tone-green' : summary.netPnlCents < 0 ? 'tone-red' : ''}`}>
                {dollars(summary.netPnlCents)}
              </span>
            </button>
            {yearlyRows.map((row) => (
              <button
                key={row.year}
                type="button"
                className={`month-scope-pill${activeYear === row.year ? ' month-scope-pill-active' : ''}`}
                aria-pressed={activeYear === row.year}
                onClick={() => focusYear(activeYear === row.year ? null : row.year)}
              >
                <span>{row.year}</span>
                <span className={`mono ${row.netCents > 0 ? 'tone-green' : row.netCents < 0 ? 'tone-red' : ''}`}>
                  {row.trades || row.covered ? `${row.netCents > 0 ? '+' : ''}${dollars(row.netCents)}` : '—'}
                </span>
              </button>
            ))}
          </div>
          {activeYear && yearMonths.length > 1 && (
            <div className="month-scope-bar month-scope-subbar" role="group" aria-label={`Months in ${activeYear}`}>
              <button
                type="button"
                className={`month-scope-pill${activeMonth === null ? ' month-scope-pill-active' : ''}`}
                aria-pressed={activeMonth === null}
                onClick={() => focusYear(activeYear)}
              >
                <strong>All {activeYear}</strong>
              </button>
              {yearMonths.map((row) => (
                <button
                  key={row.month}
                  type="button"
                  className={`month-scope-pill${activeMonth === row.month ? ' month-scope-pill-active' : ''}`}
                  aria-pressed={activeMonth === row.month}
                  onClick={() => focusMonth(activeMonth === row.month ? null : row.month)}
                >
                  <span>{shortMonth(row.month).slice(0, 3)}</span>
                  <span className={`mono ${row.netCents > 0 ? 'tone-green' : row.netCents < 0 ? 'tone-red' : ''}`}>
                    {row.trades || row.covered ? `${row.netCents > 0 ? '+' : ''}${dollars(row.netCents)}` : '—'}
                  </span>
                </button>
              ))}
            </div>
          )}
        </div>
      ) : monthlyRows.length > 1 && (
        <div className="month-scope-bar" role="group" aria-label="Filter run by month">
          <button
            type="button"
            className={`month-scope-pill${activeMonth === null ? ' month-scope-pill-active' : ''}`}
            aria-pressed={activeMonth === null}
            onClick={() => focusMonth(null)}
          >
            <strong>All {monthlyRows.length} mo</strong>
            <span className={`mono ${summary.netPnlCents > 0 ? 'tone-green' : summary.netPnlCents < 0 ? 'tone-red' : ''}`}>
              {dollars(summary.netPnlCents)}
            </span>
          </button>
          {monthlyRows.map((row) => (
            <button
              key={row.month}
              type="button"
              className={`month-scope-pill${activeMonth === row.month ? ' month-scope-pill-active' : ''}`}
              aria-pressed={activeMonth === row.month}
              onClick={() => focusMonth(activeMonth === row.month ? null : row.month)}
            >
              <span>{shortMonth(row.month)}</span>
              <span className={`mono ${row.netCents > 0 ? 'tone-green' : row.netCents < 0 ? 'tone-red' : ''}`}>
                {row.trades || row.covered ? `${row.netCents > 0 ? '+' : ''}${dollars(row.netCents)}` : '—'}
              </span>
            </button>
          ))}
        </div>
      )}

      </details>
      {reviewFallback && <ModalFrame title="AI review brief" subtitle="Automatic copy was unavailable. Select and copy this Markdown."
        onClose={() => setReviewFallback('')}>
        <label className="field">Review Markdown
          <textarea data-initial-focus readOnly rows={16} value={reviewFallback} onFocus={(event) => event.currentTarget.select()} />
        </label>
      </ModalFrame>}
    </section>

    {!compareOpen && <div className="filter-bar research-tabs backtests-result-nav" role="group" aria-label="Run view">
      {primaryResultTabs.map(([key, label]) => <button type="button" key={key} aria-pressed={tab === key}
        className={`filter-pill${tab === key ? ' filter-pill-active' : ''}`} onClick={() => setTab(key)}>{label}</button>)}
      <details className="backtests-menu">
        <summary className={`filter-pill${additionalResultTabs.some(([key]) => tab === key) ? ' filter-pill-active' : ''}`}>
          {additionalResultTabs.find(([key]) => tab === key)?.[1] ?? 'More analysis'} <span aria-hidden="true">▾</span>
        </summary>
        <div className="backtests-menu-items" onClick={closeActionMenu}>
          {additionalResultTabs.map(([key, label]) => <button type="button" key={key} aria-pressed={tab === key}
            onClick={() => {
              if (key === 'robustness' || key === 'simulation') focusYear(null)
              setTab(key)
            }}>{label}</button>)}
        </div>
      </details>
      {(activeMonth || activeYear) && (
        <button type="button" className="mini-chip mini-chip-active" onClick={() => focusYear(null)}>Clear period</button>
      )}
    </div>}

    {compareOpen ? comparison : <>
    {tab === 'robustness' && <RunRobustness run={run} onTestLater={onTestLater} onInspect={openTradeReplayFromCurve} />}

    <div className={`performance-workbench${activeCurveDay && curveDate ? ' has-inspection' : ''}`} hidden={tab !== 'performance'}>
        <EquityChart
          trades={scopedTrades}
          startingBalanceUsd={accountSizeUsd}
          selectedDate={curveDate}
          onSelectDate={setCurveDate}
          subtitle={activeMonth
            ? `${monthLabel(activeMonth)} · ${scopedTrades.length} closed trades · UTC`
            : activeYear
              ? `${activeYear} · ${scopedTrades.length} closed trades · UTC`
              : `${runPeriod} · ${scopedTrades.length} closed trades · UTC`}
        />
        {activeCurveDay && curveDate &&
            <section className="day-inspector-card" aria-label={`Trades on ${curveDate}`}>
              <div className="day-inspector-head">
                <div>
                  <span className="day-inspector-eyebrow mono">SELECTED DAY</span>
                  <div className="day-inspector-title-row">
                    <strong className="mono">{curveDate}</strong>
                    <span className={`mono day-inspector-pnl ${activeCurveDay.dayPnlCents > 0 ? 'tone-green' : activeCurveDay.dayPnlCents < 0 ? 'tone-red' : ''}`}>
                      {activeCurveDay.dayPnlCents >= 0 ? '+' : ''}{dollars(activeCurveDay.dayPnlCents)}
                    </span>
                  </div>
                </div>
                <div className="row-actions">
                  <button
                    type="button"
                    className="btn btn-ghost btn-xs"
                    aria-label="Previous traded day"
                    disabled={activeCurvePos <= 0}
                    onClick={() => setCurveDate(curveIndex.dates[activeCurvePos - 1])}
                  >←</button>
                  <button
                    type="button"
                    className="btn btn-ghost btn-xs"
                    aria-label="Next traded day"
                    disabled={activeCurvePos < 0 || activeCurvePos >= curveIndex.dates.length - 1}
                    onClick={() => setCurveDate(curveIndex.dates[activeCurvePos + 1])}
                  >→</button>
                  <button
                    type="button"
                    className="btn btn-ghost btn-xs"
                    aria-label="Close selected day"
                    onClick={() => setCurveDate(null)}
                  >Close</button>
                </div>
              </div>

              <div className="day-inspector-list">
                {activeCurveDay.trades.map((row) => (
                  <div key={row.index} className="day-trade-card">
                    <div className="day-trade-top">
                      <div className="day-trade-badges">
                        {row.side && (
                          <span className={`side-pill ${row.side === 'long' ? 'side-pill-long' : 'side-pill-short'}`}>
                            {row.side.toUpperCase()}
                          </span>
                        )}
                        <strong className="mono">{row.item.symbol || '—'}</strong>
                        {row.sizeLabel !== '—' && <span className="mono muted">{row.sizeLabel}</span>}
                      </div>
                      <span className={`exit-pill exit-pill-${row.exitKind}`}>{row.exitLabel}</span>
                    </div>

                    <dl className="day-trade-grid mono">
                      <div>
                        <dt>Net P&amp;L</dt>
                        <dd className={row.item.netPnlCents > 0 ? 'tone-green' : row.item.netPnlCents < 0 ? 'tone-red' : ''}>
                          {row.item.netPnlCents >= 0 ? '+' : ''}{dollars(row.item.netPnlCents)}
                        </dd>
                      </div>
                      <div>
                        <dt>Net R</dt>
                        <dd className={row.netR !== null ? (row.netR > 0 ? 'tone-green' : row.netR < 0 ? 'tone-red' : '') : 'muted'}>
                          {row.netR !== null ? `${row.netR >= 0 ? '+' : ''}${row.netR.toFixed(2)}R` : '—'}
                        </dd>
                      </div>
                      {row.rep && (
                        <>
                          <div>
                            <dt>Entry → Exit</dt>
                            <dd>{fmtTradePrice(row.rep.entryPrice, row.rep)} → {fmtTradePrice(row.rep.exitPrice, row.rep)}</dd>
                          </div>
                          <div>
                            <dt>Stop / Risk</dt>
                            <dd>{fmtTradePrice(row.rep.stopPrice, row.rep)}{row.totalRiskUsd ? ` (${formatUsd(row.totalRiskUsd)})` : ''}</dd>
                          </div>
                        </>
                      )}
                    </dl>

                    {row.item.reason && (
                      <p className="day-trade-reason" title={row.item.reason}>{row.item.reason}</p>
                    )}

                    {row.rep && (
                      <button
                        type="button"
                        className="btn btn-primary btn-xs day-trade-replay-btn"
                        onClick={() => openTradeReplayFromCurve(row.index)}
                      >
                        Open replay →
                      </button>
                    )}
                  </div>
                ))}
              </div>

              <div className="day-inspector-foot mono">
                <span>Day {activeCurvePos + 1} / {curveIndex.dates.length}</span>
                <span>
                  {accountSizeUsd !== null
                    ? `Bal ${formatUsd(accountSizeUsd + activeCurveDay.endingCumCents / 100)}`
                    : `Net ${dollars(activeCurveDay.endingCumCents)}`}
                  {activeCurveDay.endingDdCents > 0 ? ` · DD ${dollars(activeCurveDay.endingDdCents)}` : ''}
                </span>
              </div>
            </section>
        }
      </div>

    {tab === 'performance' && <>
      {strategy.parameters.macroStart === 'both' && <MacroComparison trades={scopedTrades} sessions={scopedSessions} extended={strategy.parameters.macroSchedule === 'extended'} />}
      <AsiaLondonConfirmationBreakdown
        trades={scopedTrades}
        esSmt={Boolean(strategy.parameters.esSmtConfirm)}
        onInspect={openTradeReplayFromCurve}
      />
      <HtfPivotBreakdown
        trades={scopedTrades}
        onInspect={openTradeReplayFromCurve}
      />
      <details className="panel desk-details backtests-advanced-metrics">
        <summary>More metrics</summary>
        <dl className="backtests-stat-grid">
          {tradeStats.map(([label, value, tone]) => <div key={label}>
            <dt>{label}</dt><dd className={`mono ${tone ?? ''}`}>{value}</dd>
          </div>)}
          {endingBalanceUsd !== null && <div><dt>Ending balance</dt><dd className="mono">{hasObservations ? formatUsd(endingBalanceUsd) : '—'}</dd></div>}
          {riskBudgetUsd !== null && riskPercent !== null && <div><dt>Planned risk budget</dt><dd className="mono">{formatUsd(riskBudgetUsd)} · {riskPercent}%</dd></div>}
          {minStopRisk !== null && maxStopRisk !== null && <div><dt>Initial stop risk</dt><dd className="mono">
            {formatUsd(minStopRisk)}{Math.abs(maxStopRisk - minStopRisk) >= 0.005 && `–${formatUsd(maxStopRisk)}`}
          </dd></div>}
        </dl>
      </details>
      {htf && scopedTrades.some(t => t.replay?.htf) &&
        <HtfStudy key={activeMonth ?? activeYear ?? 'all'} trades={scopedTrades} settings={htf}
          replay={openTradeReplayFromCurve} edit={busyAction ? undefined : onEdit} />}
      {htf && <SetupActivity sessions={scopedSessions} />}
      <TargetComparison run={run} trades={scopedTrades} />
      {monthlyRows.length > 1 && (
        <details className="panel desk-details">
          <summary>Performance by period</summary>
          <div className="panel-header">
            <h2>
              {isMultiYear && !activeYear && breakdownMode === 'year'
                ? `Yearly breakdown (${yearlyRows.length} years)`
                : activeYear
                  ? `Monthly breakdown · ${activeYear} (${yearMonths.length} mo)`
                  : `Monthly breakdown (${monthlyRows.length} months)`}
            </h2>
            <div className="row-actions">
              {isMultiYear && !activeYear && (
                <div className="seg-control" role="group" aria-label="Breakdown granularity">
                  <button type="button" className={`seg-btn${breakdownMode === 'year' ? ' seg-btn-active' : ''}`}
                    onClick={() => setBreakdownMode('year')}>By year</button>
                  <button type="button" className={`seg-btn${breakdownMode === 'month' ? ' seg-btn-active' : ''}`}
                    onClick={() => setBreakdownMode('month')}>By month</button>
                </div>
              )}
              {(activeMonth || activeYear) && (
                <button type="button" className="btn btn-ghost btn-xs" onClick={() => focusYear(null)}>
                  Full run
                </button>
              )}
            </div>
          </div>
          {isMultiYear && !activeYear && breakdownMode === 'year' ? (
            <div className="table-wrap"><table className="data-table">
              <thead><tr>
                <th scope="col">Year</th>
                <th scope="col" className="num">Months</th>
                <th scope="col" className="num">Trades</th>
                <th scope="col" className="num">Win rate</th>
                <th scope="col" className="num">Gross P&amp;L</th>
                <th scope="col" className="num">{pnlLabel}</th>
                <th scope="col">Visual</th>
                <th scope="col" className="num">Year DD</th>
                <th scope="col">Coverage</th>
                <th scope="col" className="right">Drill-down</th>
              </tr></thead>
              <tbody>{yearlyRows.map((row) => {
                const barPct = Math.max(1, Math.round((Math.abs(row.netCents) / maxAbsYearNet) * 100))
                return (
                  <tr
                    key={row.year}
                    className="trade-row-clickable"
                    onClick={() => focusYear(row.year)}
                  >
                    <td><strong className="mono">{row.year}</strong></td>
                    <td className="num mono">{row.monthsCount}</td>
                    <td className="num mono">{row.trades}</td>
                    <td className="num mono">{row.trades ? `${(100 * row.wins / row.trades).toFixed(1)}%` : '—'}</td>
                    <td className="num mono">{row.hasGross ? dollars(row.grossCents) : '—'}</td>
                    <td className={`num mono ${row.netCents > 0 ? 'tone-green' : row.netCents < 0 ? 'tone-red' : ''}`}>
                      <strong>{row.covered || row.trades ? dollars(row.netCents) : '—'}</strong>
                    </td>
                    <td className="month-bar-cell">
                      <div className="month-mini-bar">
                        <span
                          className={`month-mini-fill ${row.netCents >= 0 ? 'month-mini-pos' : 'month-mini-neg'}`}
                          style={{ width: `${row.netCents ? barPct : 0}%` }}
                        />
                      </div>
                    </td>
                    <td className="num mono">{row.covered || row.trades ? dollars(row.maxDrawdownCents) : '—'}</td>
                    <td className="panel-sub">{coverageLabel(row.covered, row.unavailable)}</td>
                    <td className="right" onClick={(event) => event.stopPropagation()}>
                      <button type="button" className="btn btn-ghost btn-xs"
                        onClick={() => focusYear(row.year)}>
                        Months →
                      </button>
                    </td>
                  </tr>
                )
              })}</tbody>
              <tfoot>
                <tr className="batch-total-row">
                  <td><strong>Full run ({yearlyRows.length} yrs)</strong></td>
                  <td className="num mono"><strong>{monthlyRows.length}</strong></td>
                  <td className="num mono"><strong>{summary.tradeCount}</strong></td>
                  <td className="num mono"><strong>{summary.tradeCount ? `${(100 * metrics.wins / summary.tradeCount).toFixed(1)}%` : '—'}</strong></td>
                  <td className="num mono"><strong>{summary.grossPnlCents != null ? dollars(summary.grossPnlCents) : '—'}</strong></td>
                  <td className={`num mono ${summary.netPnlCents > 0 ? 'tone-green' : summary.netPnlCents < 0 ? 'tone-red' : ''}`}>
                    <strong>{dollars(summary.netPnlCents)}</strong>
                  </td>
                  <td />
                  <td className="num mono"><strong>{dollars(summary.maxDrawdownCents)}</strong></td>
                  <td>{coverageLabel(metrics.coveredSessions, metrics.unavailableSessions)}</td>
                  <td />
                </tr>
              </tfoot>
            </table></div>
          ) : (
          <div className={`table-wrap${yearMonths.length > 18 ? ' trades-scroll-wrap' : ''}`}><table className="data-table">
            <thead><tr>
              <th scope="col">Month</th>
              <th scope="col" className="num">Trades</th>
              <th scope="col" className="num">Win rate</th>
              <th scope="col" className="num">Gross P&amp;L</th>
              <th scope="col" className="num">{pnlLabel}</th>
              <th scope="col">Visual</th>
              <th scope="col" className="num">Month DD</th>
              <th scope="col">Coverage</th>
              <th scope="col" className="right">Drill-down</th>
            </tr></thead>
            <tbody>{yearMonths.map((row) => {
              const isFocused = activeMonth === row.month
              const barPct = Math.max(1, Math.round((Math.abs(row.netCents) / maxAbsMonthNet) * 100))
              return (
                <tr
                  key={row.month}
                  className={`trade-row-clickable${isFocused ? ' trade-row-active' : ''}`}
                  onClick={() => focusMonth(isFocused ? null : row.month)}
                >
                  <td><button type="button" className="btn-link" aria-pressed={isFocused}
                    onClick={(event) => { event.stopPropagation(); focusMonth(isFocused ? null : row.month) }}>{monthLabel(row.month)}</button></td>
                  <td className="num mono">{row.trades}</td>
                  <td className="num mono">{row.trades ? `${(100 * row.wins / row.trades).toFixed(1)}%` : '—'}</td>
                  <td className="num mono">{row.hasGross ? dollars(row.grossCents) : '—'}</td>
                  <td className={`num mono ${row.netCents > 0 ? 'tone-green' : row.netCents < 0 ? 'tone-red' : ''}`}>
                    <strong>{row.covered || row.trades ? dollars(row.netCents) : '—'}</strong>
                  </td>
                  <td className="month-bar-cell">
                    <div className="month-mini-bar">
                      <span
                        className={`month-mini-fill ${row.netCents >= 0 ? 'month-mini-pos' : 'month-mini-neg'}`}
                        style={{ width: `${row.netCents ? barPct : 0}%` }}
                      />
                    </div>
                  </td>
                  <td className="num mono">{row.covered || row.trades ? dollars(row.maxDrawdownCents) : '—'}</td>
                  <td className="panel-sub">{coverageLabel(row.covered, row.unavailable)}</td>
                  <td className="right" onClick={(event) => event.stopPropagation()}>
                    <button type="button" className="btn btn-ghost btn-xs"
                      disabled={!row.trades} onClick={() => focusMonth(row.month, 'trades')}>
                      {replayOptions.length ? 'Open replay →' : 'Trades →'}
                    </button>
                  </td>
                </tr>
              )
            })}</tbody>
            <tfoot>
              <tr className="batch-total-row">
                <td><strong>{activeMonth ? monthLabel(activeMonth) : activeYear ? `${activeYear} (${yearMonths.length} mo)` : `Full run (${monthlyRows.length} mo)`}</strong></td>
                <td className="num mono"><strong>{scopedStats.tradeCount}</strong></td>
                <td className="num mono"><strong>{winRate}</strong></td>
                <td className="num mono"><strong>{scopedTrades.length && scopedTrades.every(t => t.grossPnlCents != null)
                  ? dollars(scopedTrades.reduce((sum, t) => sum + t.grossPnlCents!, 0)) : '—'}</strong></td>
                <td className={`num mono ${scopedStats.netPnlCents > 0 ? 'tone-green' : scopedStats.netPnlCents < 0 ? 'tone-red' : ''}`}>
                  <strong>{hasObservations ? dollars(scopedStats.netPnlCents) : '—'}</strong>
                </td>
                <td />
                <td className="num mono"><strong>{hasObservations ? dollars(scopedStats.maxDrawdownCents) : '—'}</strong></td>
                <td>{coverageLabel(scopedStats.coveredSessions, scopedStats.unavailableSessions)}</td>
                <td />
              </tr>
            </tfoot>
          </table></div>
          )}
        </details>
      )}
      <details className="desk-details panel">
        <summary>How metrics are calculated</summary>
        <p className="panel-sub">Sharpe and Sortino use daily closed-trade P&amp;L at a fixed capital basis, a zero benchmark, and annualization by the square root of 252. Covered no-trade dates count as zero. Dates with unavailable data are excluded. A short sample can make both ratios unstable.</p>
        <p className="panel-sub">Win rate uses all closed trades. Profit factor is positive trade P&amp;L divided by absolute trade losses, and is undefined without losses. Drawdown uses closed trades only. Intratrade losses and starting-account percentage returns need additional data.</p>
      </details>
    </>}

    {tab === 'diagnostics' && <BacktestDiagnostics
      key={activeMonth ?? activeYear ?? 'all'}
      context={context}
      contextError={contextError}
      run={run}
      trades={scopedTrades}
      sessions={scopedSessions}
      onInspectTrade={openTradeReplayFromCurve}
      onMonth={(month) => focusMonth(month, 'diagnostics')}
      onYear={(year) => focusYear(year, 'diagnostics')}
    />}

    {tab === 'trades' && <>
      {trade && selectedReplay && <>
        <div id="trade-replay-panel" tabIndex={-1} className="chart-workbench" aria-label="Trade replay workbench">
          <section className="panel chart-stage-card">
            <div className="panel-header">
              <div>
                <h2>Trade replay · {(trade.sessionDate ?? trade.closedAt).slice(0, 10)}</h2>
                <p className="panel-sub">
                  {selectedReplay.htf
                    ? 'Multi-timeframe setup replay'
                    : selectedReplay.htfPivot
                      ? `15-minute entry · ${selectedReplay.htfPivot.htfMinutes === 240 ? '4H' : 'Daily'} bias · Weekly Pivots`
                    : selectedReplay.barIntervalSeconds < 60
                      ? `${selectedReplay.barIntervalSeconds}-second candles`
                      : selectedReplay.barIntervalSeconds === 900
                        ? '15-minute candles'
                        : '1-minute candles'} · New York time · Hover any bar for OHLC
                </p>
              </div>
              <div className="replay-nav">
                <div className="row-actions" role="group" aria-label="Step trades">
                  <button
                    type="button"
                    className="btn btn-ghost btn-xs"
                    disabled={replayPosition <= 0}
                    onClick={() => inspectTrade(replayOptions[replayPosition - 1].index, false)}
                  >
                    ← Prev
                  </button>
                  <span className="panel-sub mono nowrap">
                    {replayPosition + 1} / {replayOptions.length}
                  </span>
                  <button
                    type="button"
                    className="btn btn-ghost btn-xs"
                    disabled={replayPosition < 0 || replayPosition >= replayOptions.length - 1}
                    onClick={() => inspectTrade(replayOptions[replayPosition + 1].index, false)}
                  >
                    Next →
                  </button>
                </div>
                <div className="field replay-selector">
                  <label htmlFor="replay-trade">Select trade</label>
                  <select id="replay-trade" value={selectedTrade} onChange={(event) => inspectTrade(Number(event.target.value), false)}>
                    {replayOptions.map(({ item, index }) => <option key={index} value={index}>
                      {(item.sessionDate ?? item.closedAt).slice(0, 10)} · {item.symbol} · {item.replay?.side.toUpperCase()} · {dollars(item.netPnlCents)}
                    </option>)}
                  </select>
                </div>
              </div>
            </div>
            {selectedReplay.bars.length > 0 ? (
              <TradeChart
                key={`${summary.id}-${selectedRunIndex}`}
                replay={selectedReplay}
                netPnlCents={trade.netPnlCents}
                onPlaybackPhase={handlePhase}
                htfTimeframes={run.historical && 'keyMinutes' in run.historical.request.settings ? {
                  keyMinutes: run.historical.request.settings.keyMinutes,
                  structureMinutes: run.historical.request.settings.structureMinutes,
                  entryMinutes: run.historical.request.settings.entryMinutes,
                } : undefined}
              />
            ) : (
              <div className="replay-loading-box mono" role="status">
                {replayLoadError
                  ? <span className="tone-red">{replayLoadError} <button type="button" className="btn-link"
                      onClick={() => setReplayAttempt(value => value + 1)}>Retry replay</button></span>
                  : replayLoading
                    ? 'Loading candle replay…'
                    : 'Preparing candle replay…'}
              </div>
            )}
            {selectedReplay.modeledEntryAt != null && <p className="panel-sub">
              Markers align to candles. Exact times in New York time.
              {phase.entered && selectedReplay.signalConfirmedAt != null && ` Signal confirmed ${nyClock.format(selectedReplay.signalConfirmedAt * 1000)}.`}
              {phase.entered && ` Modeled entry ${nyClock.format(selectedReplay.modeledEntryAt * 1000)}.`}
              {phase.exited && selectedReplay.modeledExitAt != null && ` Modeled exit ${nyClock.format(selectedReplay.modeledExitAt * 1000)}.`}
              {phase.entered && selectedReplay.nativeEntryAt != null && ` LEAN entry event ${nyClock.format(selectedReplay.nativeEntryAt * 1000)}.`}
              {phase.exited && selectedReplay.nativeExitAt != null && ` LEAN exit event ${nyClock.format(selectedReplay.nativeExitAt * 1000)}.`}
            </p>}
            <ChartCredit />
          </section>

          <aside className="telemetry-rail" aria-label="Selected trade metrics">
            <div className="telemetry-tile">
              <div>
                <span className="telemetry-label">Side / Symbol</span>
                <span className={`telemetry-val mono ${selectedReplay.side === 'long' ? 'tone-green' : 'tone-red'}`}>
                  {trade.symbol} {selectedReplay.side.toUpperCase()}
                </span>
              </div>
              <div>
                <span className="telemetry-label">Exit type</span>
                <span className="telemetry-val mono">{phase.exited ? (selectedReplay.htf?.weekendExit ? 'Weekend cutoff' : exitLabels[selectedReplay.exitKind]) : 'Open…'}</span>
              </div>
            </div>
            {selectedReplay.htfPivot && (
              <div className="telemetry-tile" style={{ borderColor: 'rgba(245, 158, 11, 0.45)' }}>
                <div>
                  <span className="telemetry-label">Weekly pivot hit</span>
                  <span className="telemetry-val mono" style={{ color: '#fbbf24' }}>
                    Weekly {selectedReplay.htfPivot.pivotName} · {selectedReplay.htfPivot.reactionKind}
                  </span>
                  <span className="panel-sub mono">
                    @ {fmtTradePrice(selectedReplay.htfPivot.pivotPrice, selectedReplay)}
                  </span>
                </div>
                <div>
                  <span className="telemetry-label">SL / TP anchor</span>
                  <span className="telemetry-val mono">{selectedReplay.htfPivot.stopSource}</span>
                  <span className="panel-sub mono">TP: {selectedReplay.htfPivot.targetName}</span>
                </div>
              </div>
            )}
            <div className="telemetry-tile">
              <div>
                <span className="telemetry-label">Entry price</span>
                <span className="telemetry-val mono">{phase.entered ? (selectedReplay.pointMultiplier ? fmtTradePrice(selectedReplay.entryPrice, selectedReplay) : `$${selectedReplay.entryPrice.toFixed(2)}`) : '—'}</span>
              </div>
              <div>
                <span className="telemetry-label">Exit price</span>
                <span className="telemetry-val mono">{phase.exited ? (selectedReplay.pointMultiplier ? fmtTradePrice(selectedReplay.exitPrice, selectedReplay) : `$${selectedReplay.exitPrice.toFixed(2)}`) : '—'}</span>
              </div>
            </div>
            <div className="telemetry-tile">
              <div>
                <span className="telemetry-label">Stop loss</span>
                <span className="telemetry-val mono tone-red">{phase.entered ? (selectedReplay.pointMultiplier ? fmtTradePrice(selectedReplay.stopPrice, selectedReplay) : `$${selectedReplay.stopPrice.toFixed(2)}`) : '—'}</span>
              </div>
              <div>
                <span className="telemetry-label">{selectedTotalRisk !== null && selectedReplay.shares ? 'Planned risk' : 'Risk / unit'}</span>
                <span className="telemetry-val mono">
                  {selectedTotalRisk !== null && selectedReplay.shares
                    ? formatUsd(selectedTotalRisk)
                    : `${selectedRisk.toFixed(2)} pt`}
                </span>
              </div>
            </div>
            <div className="telemetry-tile">
              <div>
                <span className="telemetry-label">Target</span>
                <span className="telemetry-val mono tone-green">
                  {selectedReplay.targetPrice != null ? (phase.entered ? (selectedReplay.pointMultiplier ? fmtTradePrice(selectedReplay.targetPrice, selectedReplay) : `$${selectedReplay.targetPrice.toFixed(2)}`) : '—') : 'None'}
                </span>
              </div>
              <div>
                <span className="telemetry-label">Planned R:R</span>
                <span className="telemetry-val mono">
                  {selectedPlannedR !== null ? `${selectedPlannedR.toFixed(2)}R` : '—'}
                </span>
              </div>
            </div>
            <div className="telemetry-tile">
              <div>
                <span className="telemetry-label">{pnlLabel}</span>
                <span className={`telemetry-val mono ${phase.exited ? (trade.netPnlCents > 0 ? 'tone-green' : trade.netPnlCents < 0 ? 'tone-red' : '') : 'muted'}`}>
                  {phase.exited ? dollars(trade.netPnlCents) : 'Pending'}
                </span>
              </div>
              <div>
                <span className="telemetry-label">Net R</span>
                <span className={`telemetry-val mono ${phase.exited && selectedNetR !== null ? (selectedNetR > 0 ? 'tone-green' : selectedNetR < 0 ? 'tone-red' : '') : 'muted'}`}>
                  {phase.exited && selectedNetR !== null ? `${selectedNetR >= 0 ? '+' : ''}${selectedNetR.toFixed(2)}R` : '—'}
                </span>
              </div>
            </div>
            <div className="telemetry-tile">
              <div>
                <span className="telemetry-label">Hold time</span>
                <span className="telemetry-val mono">{formatHold((selectedReplay.modeledExitAt ?? selectedReplay.exitTime) - (selectedReplay.modeledEntryAt ?? selectedReplay.entryTime))}</span>
              </div>
              <div>
                <span className="telemetry-label">Trigger bar</span>
                <span className="telemetry-val mono">
                  {selectedReplay.barIntervalSeconds >= 60 ? `${selectedReplay.barIntervalSeconds / 60}m` : `${selectedReplay.barIntervalSeconds}s`}
                </span>
              </div>
            </div>
          </aside>
        </div>

        <details className="panel desk-details replay-details">
        <summary>Execution details</summary>
        <div className="sequence-grid">
          <section className="panel sequence-card">
            <h3><span className="seq-bullet seq-bullet-lime" /> Trade execution</h3>
            <dl className="sequence-kv">
              <div><dt>Session date</dt><dd className="mono">{(trade.sessionDate ?? trade.closedAt).slice(0, 10)}</dd></div>
              <div><dt>Position size</dt><dd className="mono">
                {selectedReplay.shares
                  ? selectedReplay.pointMultiplier
                    ? `${selectedReplay.shares.toLocaleString('en-US')} ct (${selectedRisk.toFixed(2)} pts · $${selectedReplay.pointMultiplier}/pt)`
                    : `${selectedReplay.shares.toLocaleString('en-US')} sh ($${selectedRisk.toFixed(2)}/sh stop)`
                  : `${selectedMult ?? '—'}`}
              </dd></div>
              {selectedReplay.shares && <div><dt>{selectedReplay.pointMultiplier ? 'Opening notional' : 'Opening position value'}</dt><dd className="mono">
                {formatUsd(selectedReplay.entryPrice * selectedReplay.shares * (selectedReplay.pointMultiplier ?? 1))}
              </dd></div>}
              <div><dt>Gross P&amp;L</dt><dd className="mono">{trade.grossPnlCents !== null ? dollars(trade.grossPnlCents) : '—'}</dd></div>
              <div><dt>Costs deducted</dt><dd className="mono">{selectedCostCents !== null ? dollars(-selectedCostCents) : '—'}</dd></div>
              {phase.exited && excursion && (excursion.interior > 0 || selectedReplay.htf?.favorableR != null) && <>
                <div><dt>Best move while open (MFE)</dt><dd className="mono">{excursion.favorable.toFixed(2)} pt</dd></div>
                <div><dt>Worst move while open (MAE)</dt><dd className="mono">{excursion.adverse.toFixed(2)} pt</dd></div>
                <div><dt>Move given back by exit</dt><dd className="mono">{excursion.giveback.toFixed(2)} pt</dd></div>
              </>}
            </dl>
            {phase.exited && excursion && (selectedReplay.htf?.favorableR != null
              ? <p className="panel-sub">Best {selectedReplay.htf.favorableR.toFixed(2)}R · Worst −{selectedReplay.htf.adverseR?.toFixed(2)}R before costs. Fill-bar extremes are excluded where their order is unknown.</p>
              : excursion.interior > 0
              ? <p className="panel-sub">Price moves use fills and complete candles between entry and exit. Extremes in the partial fill candles are excluded, so the measured moves can be smaller than the true moves.</p>
              : <p className="panel-sub">This trade closed before a complete candle formed between the fills. The chart can’t reliably estimate its intratrade extremes.</p>)}
          </section>
          <section className="panel sequence-card">
            <h3><span className="seq-bullet seq-bullet-blue" /> Trigger sequence</h3>
            <ol className="sequence-steps">
              {selectedReplay.entryConfirmations?.map((event) => (
                <li key={event.kind}>
                  <span className="seq-tag seq-tag-signal">{event.kind}</span>
                  <span className="mono">{nyClock.format(event.confirmedAt * 1000)} NY</span>
                  <span>{event.kind === 'CISD' ? 'Closed through the opposing sequence open' : 'Closed beyond the far edge of the opposing gap'} at {event.level.toFixed(2)}</span>
                </li>
              ))}
              {selectedReplay.htf && <HtfSequence trace={selectedReplay.htf} confirmed={selectedReplay.signalConfirmedAt!} />}
              {selectedReplay.htfPivot && <>
                <li>
                  <span className="seq-tag seq-tag-signal">BIAS</span>
                  <span className="mono">{selectedReplay.htfPivot.htfMinutes === 240 ? '4H' : '1D'} {selectedReplay.htfPivot.htfBias}</span>
                  <span>
                    {selectedReplay.htfPivot.fibUsed !== false
                      ? `Fib ${selectedReplay.htfPivot.fibMinPct}–${selectedReplay.htfPivot.fibMaxPct}% zone (${fmtTradePrice(selectedReplay.htfPivot.fibZoneLow, selectedReplay)}–${fmtTradePrice(selectedReplay.htfPivot.fibZoneHigh, selectedReplay)})`
                      : 'HTF directional bias active (Fib filter off)'}
                  </span>
                </li>
                <li>
                  <span className="seq-tag" style={{ background: 'rgba(245, 158, 11, 0.2)', color: '#fbbf24' }}>PIVOT HIT</span>
                  <span className="mono">{nyDateClock.format(selectedReplay.htfPivot.reactionAt * 1000)} NY</span>
                  <span><strong>Weekly {selectedReplay.htfPivot.pivotName}</strong> ({fmtTradePrice(selectedReplay.htfPivot.pivotPrice, selectedReplay)}) — {selectedReplay.htfPivot.reactionKind}</span>
                </li>
                <li>
                  <span className="seq-tag seq-tag-signal">M15 MSS</span>
                  <span className="mono">{nyDateClock.format((selectedReplay.signalConfirmedAt ?? (selectedReplay.signalTime ?? 0) + 900) * 1000)} NY</span>
                  <span>15m body closed {selectedReplay.side === 'long' ? 'above' : 'below'} {fmtTradePrice(selectedReplay.htfPivot.mssLevel, selectedReplay)}</span>
                </li>
              </>}
              {selectedReplay.signalTime != null && !selectedReplay.signalKind && !selectedReplay.htf && !selectedReplay.htfPivot && (
                <li>
                  <span className="seq-tag seq-tag-signal">SHIFT</span>
                  <span className="mono">{nyClock.format((selectedReplay.signalConfirmedAt ?? selectedReplay.signalTime + selectedReplay.barIntervalSeconds) * 1000)} NY</span>
                  <span>{selectedReplay.barIntervalSeconds}s candle closed past confirmed swing</span>
                </li>
              )}
              <li>
                <span className="seq-tag seq-tag-entry">ENTRY</span>
                <span className="mono">{(selectedReplay.htf || selectedReplay.htfPivot ? nyDateClock : nyClock).format((selectedReplay.modeledEntryAt ?? selectedReplay.entryTime) * 1000)} NY</span>
                <span>{selectedReplay.side === 'long' ? 'Long' : 'Short'} fill @ {selectedReplay.pointMultiplier ? fmtTradePrice(selectedReplay.entryPrice, selectedReplay) : `$${selectedReplay.entryPrice.toFixed(2)}`} (stop {selectedReplay.pointMultiplier ? fmtTradePrice(selectedReplay.stopPrice, selectedReplay) : `$${selectedReplay.stopPrice.toFixed(2)}`})</span>
              </li>
              <li>
                <span className="seq-tag seq-tag-exit">EXIT</span>
                <span className="mono">{(selectedReplay.htf || selectedReplay.htfPivot ? nyDateClock : nyClock).format((selectedReplay.modeledExitAt ?? selectedReplay.exitTime) * 1000)} NY</span>
                <span>{(selectedReplay.htf?.weekendExit ? 'Weekend cutoff' : exitLabels[selectedReplay.exitKind])} @ {selectedReplay.pointMultiplier ? fmtTradePrice(selectedReplay.exitPrice, selectedReplay) : `$${selectedReplay.exitPrice.toFixed(2)}`} · {dollars(trade.netPnlCents)}</span>
              </li>
            </ol>
            {trade.reason && <p className="trade-focus-reason">{trade.reason}</p>}
          </section>
        </div>
        </details>
        <FillAudit key={selectedRunIndex} trade={trade} replay={selectedReplay} sourceSeconds={
          run.sessions.find(row => row.date === entrySession(selectedReplay.modeledEntryAt ?? selectedReplay.entryTime))?.sourceBarSeconds
          ?? (typeof strategy.parameters.executionSeconds === 'number' ? strategy.parameters.executionSeconds : null)
        } />
      </>}
      <section className="panel trades-ledger-panel">
        <div className="panel-header trades-ledger-head">
          <div className="strategy-catalog-top">
            <h2>Closed trades ({scopedTrades.length}){activeMonth ? ` · ${monthLabel(activeMonth)}` : ''}</h2>
            {hasTradeFilter && (
              <span className={`run-card-span mono ${filteredNetCents > 0 ? 'tone-green' : filteredNetCents < 0 ? 'tone-red' : ''}`}>
                Showing {filteredTrades.length} · {filteredNetCents >= 0 ? '+' : ''}{dollars(filteredNetCents)}
              </span>
            )}
          </div>
          {hasTradeFilter && (
            <button type="button" className="btn btn-ghost btn-xs" onClick={resetTradeFilters}>Reset filters</button>
          )}
        </div>
        {scopedTrades.length ? <>
          <div className="trades-toolbar" role="region" aria-label="Filter closed trades">
            <div className="seg-control" role="group" aria-label="Outcome filter">
              <button type="button" className={`seg-btn${tradeOutcome === 'all' ? ' seg-btn-active' : ''}`}
                onClick={() => setTradeOutcome('all')}>All ({scopedTrades.length})</button>
              <button type="button" className={`seg-btn${tradeOutcome === 'wins' ? ' seg-btn-active' : ''}`}
                onClick={() => setTradeOutcome('wins')}>Wins ({tradeCounts.wins})</button>
              <button type="button" className={`seg-btn${tradeOutcome === 'losses' ? ' seg-btn-active' : ''}`}
                onClick={() => setTradeOutcome('losses')}>Losses ({tradeCounts.losses})</button>
            </div>

            {(tradeCounts.longs > 0 || tradeCounts.shorts > 0) && (
              <div className="seg-control" role="group" aria-label="Direction filter">
                <button type="button" className={`seg-btn${tradeSide === 'all' ? ' seg-btn-active' : ''}`}
                  onClick={() => setTradeSide('all')}>Both</button>
                <button type="button" className={`seg-btn${tradeSide === 'long' ? ' seg-btn-active' : ''}`}
                  onClick={() => setTradeSide('long')}>Long ({tradeCounts.longs})</button>
                <button type="button" className={`seg-btn${tradeSide === 'short' ? ' seg-btn-active' : ''}`}
                  onClick={() => setTradeSide('short')}>Short ({tradeCounts.shorts})</button>
              </div>
            )}

            {tradeCounts.exits.length > 1 && (
              <select
                className="compact-select"
                aria-label="Filter by exit type"
                value={tradeExit}
                onChange={(event) => setTradeExit(event.target.value)}
              >
                <option value="all">All exits</option>
                {tradeCounts.exits.map(([kind, info]) => (
                  <option key={kind} value={kind}>{info.label} ({info.count})</option>
                ))}
              </select>
            )}

            <select
              className="compact-select"
              aria-label="Sort trades"
              value={tradeSort}
              onChange={(event) => setTradeSort(event.target.value as typeof tradeSort)}
            >
              <option value="date_asc">Date (oldest)</option>
              <option value="date_desc">Date (newest)</option>
              <option value="pnl_desc">Best P&amp;L</option>
              <option value="pnl_asc">Worst P&amp;L</option>
              {!!replayOptions.length && <option value="r_desc">Best R</option>}
              {!!replayOptions.length && <option value="r_asc">Worst R</option>}
            </select>

            <input
              type="search"
              className="compact-search mono"
              aria-label="Search trades"
              placeholder="Date, symbol, reason…"
              value={tradeQuery}
              onChange={(event) => setTradeQuery(event.target.value)}
            />
          </div>

          {!replayOptions.length && <p className="panel-sub">This run has a trade log. Candle replay requires saved market bars and fill prices.</p>}
          {filteredTrades.length === 0 ? (
            <p className="panel-sub">No trades match the current filters.</p>
          ) : (
            <div className="table-wrap trades-scroll-wrap">
              <table className="data-table data-table-compact">
                <thead>
                  <tr>
                    <th scope="col">Closed (UTC)</th>
                    <th scope="col">Instrument</th>
                    {!!replayOptions.length && <th scope="col" className="num">Size</th>}
                    {!!replayOptions.length && <th scope="col" className="num">Entry → Exit</th>}
                    {!!replayOptions.length && <th scope="col" className="num">Stop / Risk</th>}
                    {!!replayOptions.length && <th scope="col" className="num">Net R</th>}
                    <th scope="col" className="num">{pnlLabel}</th>
                    <th scope="col">{replayOptions.length ? 'Exit' : 'Reason'}</th>
                    {!!replayOptions.length && <th scope="col" className="right">Replay</th>}
                  </tr>
                </thead>
                <tbody>{filteredTrades.slice(0, visible).map((row) => {
                  const { index, item, rep, side, exitKind, exitLabel, totalRiskUsd, riskPerUnit, netR, sizeLabel } = row
                  const isSelected = Boolean(rep) && index === selectedTrade
                  return <tr
                    key={index}
                    className={rep ? `trade-row-clickable${isSelected ? ' trade-row-active' : ''}` : undefined}
                    tabIndex={rep ? 0 : undefined}
                    aria-selected={rep ? isSelected : undefined}
                    onClick={rep ? () => inspectTrade(index) : undefined}
                    onKeyDown={rep ? (event) => {
                      if (event.key === 'Enter' || event.key === ' ') {
                        event.preventDefault()
                        inspectTrade(index)
                      }
                    } : undefined}
                  >
                    <td className="mono nowrap"><time dateTime={item.closedAt}>{formatUtcDateTime(item.closedAt)}</time></td>
                    <td className="mono nowrap">
                      <span className="trade-inst-cell">
                        {side && (
                          <span className={`side-pill ${side === 'long' ? 'side-pill-long' : 'side-pill-short'}`}>
                            {side.toUpperCase()}
                          </span>
                        )}
                        <span>{item.symbol || '—'}</span>
                      </span>
                    </td>
                    {!!replayOptions.length && <td className="num mono nowrap">{sizeLabel}</td>}
                    {!!replayOptions.length && <td className="num mono nowrap">
                      {rep ? `${rep.entryPrice.toFixed(2)} → ${rep.exitPrice.toFixed(2)}` : '—'}
                    </td>}
                    {!!replayOptions.length && <td className="num mono nowrap">
                      {rep
                        ? totalRiskUsd
                          ? `${rep.stopPrice.toFixed(2)} (${formatUsd(totalRiskUsd)})`
                          : `${rep.stopPrice.toFixed(2)} (${riskPerUnit.toFixed(2)} pts)`
                        : '—'}
                    </td>}
                    {!!replayOptions.length && <td className={`num mono nowrap ${netR !== null ? (netR > 0 ? 'tone-green' : netR < 0 ? 'tone-red' : '') : 'muted'}`}>
                      {netR !== null ? `${netR >= 0 ? '+' : ''}${netR.toFixed(2)}R` : '—'}
                    </td>}
                    <td className={`num mono nowrap ${item.netPnlCents > 0 ? 'tone-green' : item.netPnlCents < 0 ? 'tone-red' : ''}`}>
                      <strong>{dollars(item.netPnlCents)}</strong>
                    </td>
                    <td title={item.reason || undefined}>
                      {rep ? (
                        <span className={`exit-pill exit-pill-${exitKind}`}>{exitLabel}</span>
                      ) : (
                        <span className="trade-reason-ellipsis">{item.reason || '—'}</span>
                      )}
                    </td>
                    {!!replayOptions.length && <td className="right">
                      {rep && (isSelected ? (
                        <span className="status-pill status-pill-saved">Viewing</span>
                      ) : (
                        <button type="button" className="btn btn-ghost btn-xs"
                          aria-label={`Inspect trade ${index + 1} on chart`}
                          onClick={(event) => {
                            event.stopPropagation()
                            inspectTrade(index)
                          }}>Inspect</button>
                      ))}
                    </td>}
                  </tr>
                })}</tbody>
              </table>
            </div>
          )}
          {visible < filteredTrades.length && (
            <button className="btn btn-ghost btn-xs" type="button" onClick={() => setVisible((count) => count + 200)}>
              Show more ({filteredTrades.length - visible} remaining)
            </button>
          )}
        </> : <p className="panel-sub">No closed trades recorded{activeMonth ? ` in ${monthLabel(activeMonth)}` : ' for this run'}.</p>}
      </section>
    </>}

    {tab === 'simulation' && <section className="panel">
      <div className="panel-header"><h2>Monte Carlo</h2>
        <span className="panel-sub">Full run · {summary.tradeCount} trades · {run.sessions.length ? `${metrics.coveredSessions} covered sessions` : 'Coverage unknown'}</span>
      </div>
      <p className="panel-sub">
        {method === 'trade-order-shuffle-v1'
          ? 'Reshuffle the same trades and compare drawdown. Ending P&L stays fixed.'
          : 'Resample blocks of consecutive covered sessions, including no-trade days. Drawdown and ending P&L can both change.'}
        {!summary.saved && ' Preview runs in memory and saves automatically if you save this draft.'}
      </p>
      <form className="simulation-controls" onSubmit={(event) => void simulate(event)}>
          <div className="field"><label htmlFor="mc-method">Method</label>
            <select id="mc-method" value={method} disabled={busy} onChange={(event) => { setError(''); setMethod(event.target.value as SimulationMethod) }}>
              <option value="trade-order-shuffle-v1">Trade shuffle</option>
              <option value="session-block-bootstrap-v1">Session blocks</option>
            </select>
          </div>
          {method === 'session-block-bootstrap-v1' && <div className="field">
            <label htmlFor="mc-block">Sessions per block</label>
            <input id="mc-block" name="blockSessions" type="number" min="1" max="30" defaultValue={simulation?.blockSessions ?? 3} required />
          </div>}
          <div className="field"><label htmlFor="mc-trials">Trials</label><input id="mc-trials" name="trials" type="number" min="100" max="1000" defaultValue={simulation?.trials ?? 1000} required /></div>
          <div className="field"><label htmlFor="mc-seed">Seed</label><input id="mc-seed" name="seed" type="number" min="0" max="4294967295" defaultValue={simulation?.seed ?? 42} required /></div>
          <button type="submit" className="btn btn-primary" disabled={busy}>{busy ? 'Simulating…' : 'Run simulation'}</button>
        </form>
      {error && <p className="form-error" role="alert">{error}</p>}
      {simulation && <MonteCarloCharts run={run} simulation={simulation} accountSizeUsd={accountSizeUsd} />}
    </section>}

    {tab === 'settings' && (() => {
      const p: Record<string, string | number | boolean | null | undefined> = { ...run.historical?.request.settings, ...strategy.parameters }
      const isOpeningStruct = !!run.historical && typeof p.triggerSeconds === 'number' && typeof p.stopMode === 'string'
      const source = run.historical ?? run.legacyQqq
      const engineName = source
        ? ({ 'primus-python': 'Primus Python', lumibot: 'LumiBot', lean: 'LEAN' } as Record<string, string>)[source.request.engine] ?? source.request.engine
        : 'Imported'
      const archiveShort = run.dataset.includes(' · ') ? run.dataset.split(' · ').slice(-1)[0] : run.dataset
      const referenceWindow = String(p.openingWindow ?? '09:30–09:40')
      const referenceStart = referenceWindow.split('–')[0]
      const dirLabel = p.direction === 'long_only' ? 'Long fades only' : p.direction === 'short_only' ? 'Short fades only' : 'Both (Long & Short)'
      const stopLabel = p.stopMode === 'structure_swing'
        ? `Recent ${p.triggerSeconds}s structure swing`
        : p.stopMode === 'morning_extreme'
          ? `Window extreme (${referenceStart}–signal)`
          : `${String(p.stopReference ?? '09:35')} minute candle`
      const minStopVal = typeof p.minStopPoints === 'number' ? p.minStopPoints : null
      const minStopSummary = minStopVal != null
        ? p.minStopMode === 'widen'
          ? `Widen stops < ${minStopVal} pts out to ${minStopVal} pts`
          : `Skip trades with stop < ${minStopVal} pts`
        : 'Off'
      const targetLabel = p.targetMode === 'fixed_rr'
        ? `Fixed ${p.minRewardRisk}R multiple`
        : p.targetMode === 'or_midpoint'
          ? `${p.targetRangePercent ?? 50}% of the reference range`
          : p.targetMode === 'opening_open'
            ? `${referenceStart} opening price`
            : `Nearest ${p.triggerSeconds}s swing`
      const moveLimit = typeof p.maxMoveToRange === 'number' ? Math.round(p.maxMoveToRange * 1000) / 10 : null
      const contractCode = run.historical?.request.settings.contract ?? summary.executionInstrument ?? 'Unknown'
      const mult = typeof p.pointMultiplier === 'number' ? p.pointMultiplier : ({ MNQ: 2, NQ: 20, ES: 50, XAUUSD: 1, EURUSD: 1000, GBPUSD: 1000 }[contractCode] ?? 2)
      const fee = run.historical?.request.settings.feeCentsPerContractPerSide
      const slipTicks = run.historical?.request.settings.slippageTicksPerSide
      const tradedCnt = scopedSessions.filter((s) => s.outcome === 'traded').length
      const skippedCnt = scopedSessions.filter((s) => s.outcome === 'skipped').length
      const unavailCnt = scopedSessions.filter((s) => s.outcome === 'unavailable').length
      const sourceCounts = scopedSessions.reduce((counts, row) => {
        if (row.outcome !== 'unavailable' && row.sourceBarSeconds) counts[row.sourceBarSeconds]++
        return counts
      }, { 1: 0, 60: 0 })
      const missingReasons = Array.from(scopedSessions.reduce((counts, row) => {
        if (row.outcome === 'unavailable') counts.set(row.reason, (counts.get(row.reason) ?? 0) + 1)
        return counts
      }, new Map<string, number>())).sort((a, b) => b[1] - a[1])
      const roles = run.historical?.experiment?.markets
      const paired = run.historical?.request.strategy === 'nq-es-ny-smt-reversal-v1'
      const filteredSessions = sessionFilter === 'all'
        ? scopedSessions
        : scopedSessions.filter((s) => s.outcome === sessionFilter)

      return <>
        <section className="panel research-panel">
          <h2>Markets &amp; coverage</h2>
          <dl className="research-facts">
            <div><dt>Signal markets</dt><dd>{roles?.signal.join(' + ') ?? (paired ? 'NQ + ES' : summary.dataInstrument ?? 'Unrecorded')}</dd></div>
            <div><dt>Confirmation</dt><dd>{paired && (run.historical?.request.settings as { smtMode?: string } | undefined)?.smtMode === 'required'
              ? 'ES divergence check' : 'Selected signal series'}
              {run.historical?.request.settings.allowedRegimes && ' · prior-day NQ regime'}</dd></div>
            <div><dt>Price series</dt><dd>{summary.dataInstrument ?? 'Unrecorded'}</dd></div>
            <div><dt>Contract sizing</dt><dd>{summary.executionInstrument ?? 'Unrecorded'}</dd></div>
            <div><dt>Actual coverage</dt><dd>{coverageLabel(tradedCnt + skippedCnt, unavailCnt)}</dd></div>
            <div><dt>Recorded bar resolution</dt><dd>{sourceCounts[1] || sourceCounts[60] ? `${sourceCounts[1]} × 1s sessions · ${sourceCounts[60]} × 1m sessions` : 'Session resolution unrecorded'}</dd></div>
          </dl>
          {!!missingReasons.length && <details className="desk-details"><summary>Why sessions were skipped ({unavailCnt})</summary>
            <ul className="coverage-reasons">{missingReasons.map(([reason, count]) => <li key={reason}><strong>{count}</strong> · {reason}</li>)}</ul>
          </details>}
          {run.historical && <details className="desk-details"><summary>Data version</summary>
            <p className="panel-sub mono">Archive {run.historical.archiveModifiedAt} · {Math.round(run.historical.archiveSizeBytes / 1024 / 1024).toLocaleString()} MB</p>
            {run.historical.archiveParts?.map(part => <p className="panel-sub mono" key={part.file}>{part.barSeconds}s · {part.file} · {part.version}</p>)}
            {run.historical.regimeVersion && <p className="panel-sub mono">Regime data {run.historical.regimeVersion}</p>}
            {run.historical.engineVersion && <p className="panel-sub mono">Replay version {run.historical.engineVersion}</p>}
          </details>}
        </section>
        <section className="panel rules-clean-panel">
          <div className="panel-header">
            <div className="strategy-catalog-top">
              <h2>Strategy rules &amp; setup</h2>
              <span className="run-card-span mono">{engineName}</span>
            </div>
            <span className="panel-sub mono">{strategy.version}</span>
          </div>

          {isOpeningStruct ? (
            <div className="rules-cards-grid">
              <div className="rules-card">
                <h3><span className="seq-bullet seq-bullet-lime" /> 1. Signal &amp; Entry</h3>
                <dl className="rules-kv">
                  <div><dt>Reversal bias</dt><dd>Fade {referenceWindow} NY move</dd></div>
                  <div><dt>Entry trigger</dt><dd>{String(p.triggerSeconds)}s · {formatEntryConfirmation(p.entryConfirmation)}</dd></div>
                  <div><dt>Entry window</dt><dd className="mono">{String(p.entryStart ?? '09:40')}–{String(p.entryEnd ?? '09:45')} NY · 1/day</dd></div>
                  <div><dt>Direction</dt><dd>{dirLabel}</dd></div>
                  <div><dt>Move / range filter</dt><dd>{moveLimit != null ? `Skip if 10-min move > ${moveLimit}% of range` : 'Off'}</dd></div>
                </dl>
              </div>

              <div className="rules-card">
                <h3><span className="seq-bullet seq-bullet-blue" /> 2. Stop, Target &amp; Exit</h3>
                <dl className="rules-kv">
                  <div><dt>Stop loss</dt><dd>{stopLabel}</dd></div>
                  <div><dt>Min stop rule</dt><dd>{minStopSummary}</dd></div>
                  <div><dt>Profit target</dt><dd>{targetLabel}</dd></div>
                  <div><dt>Time exit</dt><dd className="mono">{String(p.timedExit ?? '09:55')} NY (1st print in min)</dd></div>
                  <div><dt>Fill priority</dt><dd>Source OHLC · stop wins intrabar tie</dd></div>
                </dl>
              </div>

              <div className="rules-card">
                <h3><span className="seq-bullet seq-bullet-lime" /> 3. Risk &amp; Costs</h3>
                <dl className="rules-kv">
                  <div><dt>Instrument</dt><dd className="mono">{contractCode} (${mult}/pt · ${(0.25 * mult).toFixed(2)}/tick)</dd></div>
                  <div><dt>Sizing</dt><dd>
                    {p.sizingMode === 'risk_percent' && accountSizeUsd != null && riskPercent != null && riskBudgetUsd != null
                      ? `${riskPercent}% of ${formatUsd(accountSizeUsd)} (${formatUsd(riskBudgetUsd)} max risk)`
                      : `${String(p.contracts ?? 1)} fixed ${contractCode}`}
                  </dd></div>
                  <div><dt>Max contracts</dt><dd className="mono">{typeof p.maxContracts === 'number' ? `${p.maxContracts} ${contractCode}` : 'Off'}</dd></div>
                  <div><dt>Fees &amp; slippage</dt><dd className="mono">{fee != null ? dollars(fee) : '—'}/side · {slipTicks ?? '—'}t slip/side</dd></div>
                  <div><dt>Post-exit chart</dt><dd className="mono">+{String(p.postExitMinutes ?? 0)} min context</dd></div>
                </dl>
              </div>

              <div className="rules-card">
                <h3><span className="seq-bullet seq-bullet-blue" /> 4. Engine &amp; Data</h3>
                <dl className="rules-kv">
                  <div><dt>Engine</dt><dd>{engineName}</dd></div>
                  <div><dt>Archive</dt><dd className="mono rules-path" title={run.dataset}>{archiveShort}</dd></div>
                  <div><dt>Price data</dt><dd>{summary.dataInstrument ?? 'Unknown'}</dd></div>
                  <div><dt>Sizing &amp; costs</dt><dd>{summary.executionInstrument ?? 'Unknown'}</dd></div>
                  <div><dt>Rollover</dt><dd>CME quarterly H/M/U/Z (outrights only)</dd></div>
                  <div><dt>Lookahead checks</dt><dd className="mono tone-green">{typeof p.entryLookaheadChecks === 'number' ? `${p.entryLookaheadChecks.toLocaleString('en-US')} verified` : 'Unrecorded'}</dd></div>
                  <div><dt>Coverage</dt><dd className="mono">{coverageLabel(scopedStats.coveredSessions, scopedStats.unavailableSessions)}</dd></div>
                </dl>
              </div>
            </div>
          ) : (
            <div className="rules-cards-grid">
              <div className="rules-card">
                <h3>Strategy rules</h3>
                <p className="panel-sub">{strategy.rules}</p>
              </div>
              <div className="rules-card">
                <h3>Dataset &amp; execution</h3>
                <dl className="rules-kv">
                  <div><dt>Engine</dt><dd>{engineName}</dd></div>
                  <div><dt>Dataset</dt><dd className="mono rules-path">{run.dataset}</dd></div>
                </dl>
                <p className="panel-sub">{run.executionNotes}</p>
              </div>
            </div>
          )}

          <details className="desk-details">
            <summary>Full rule text &amp; raw parameters ({Object.keys(p).length})</summary>
            <dl className="run-settings">
              <div><dt>Full rules</dt><dd>{strategy.rules}</dd></div>
              <div><dt>Execution notes</dt><dd>{run.executionNotes}</dd></div>
            </dl>
            {Object.entries(p).length > 0 && (
              <dl className="param-grid">
                {Object.entries(p).map(([name, value]) => <div key={name}><dt>{name}</dt><dd>{String(value)}</dd></div>)}
              </dl>
            )}
          </details>
        </section>

        {!!scopedSessions.length && <section className="panel trades-ledger-panel">
          <div className="panel-header trades-ledger-head">
            <h2>Daily replay report ({scopedSessions.length}){activeMonth ? ` · ${monthLabel(activeMonth)}` : activeYear ? ` · ${activeYear}` : ''}</h2>
            <div className="seg-control" role="group" aria-label="Filter daily sessions">
              <button type="button" className={`seg-btn${sessionFilter === 'all' ? ' seg-btn-active' : ''}`}
                onClick={() => setSessionFilter('all')}>All ({scopedSessions.length})</button>
              <button type="button" className={`seg-btn${sessionFilter === 'traded' ? ' seg-btn-active' : ''}`}
                onClick={() => setSessionFilter('traded')}>Traded ({tradedCnt})</button>
              <button type="button" className={`seg-btn${sessionFilter === 'skipped' ? ' seg-btn-active' : ''}`}
                onClick={() => setSessionFilter('skipped')}>Skipped ({skippedCnt})</button>
              {unavailCnt > 0 && (
                <button type="button" className={`seg-btn${sessionFilter === 'unavailable' ? ' seg-btn-active' : ''}`}
                  onClick={() => setSessionFilter('unavailable')}>Unavailable ({unavailCnt})</button>
              )}
            </div>
          </div>
          <div className="table-wrap trades-scroll-wrap"><table className="data-table data-table-compact">
            <thead><tr><th scope="col">Date</th><th scope="col">Outcome</th><th scope="col" className="num">Trades</th><th scope="col" className="num">P&amp;L</th><th scope="col">Note</th></tr></thead>
            <tbody>{filteredSessions.slice(0, 400).map((session) => {
              const daily = dailyTotals.get(session.date)
              const cents = daily?.cents ?? 0
              return <tr key={session.date}>
                <td className="mono nowrap">{session.date}</td>
                <td>
                  <span className={`exit-pill ${session.outcome === 'traded' ? 'exit-pill-target' : session.outcome === 'unavailable' ? 'exit-pill-stop' : 'exit-pill-other'}`}>
                    {session.outcome}
                  </span>
                </td>
                <td className="num mono">{session.outcome === 'unavailable' ? '—' : daily?.count ?? 0}</td>
                <td className={`num mono nowrap ${session.outcome !== 'unavailable' ? (cents > 0 ? 'tone-green' : cents < 0 ? 'tone-red' : '') : 'muted'}`}>
                  {session.outcome === 'unavailable' ? '—' : dollars(cents)}
                </td>
                <td className="panel-sub">{session.sourceBarSeconds ? `${session.sourceBarSeconds === 60 ? '1m' : '1s'} · ` : ''}{session.reason}</td>
              </tr>
            })}</tbody>
          </table></div>
          {filteredSessions.length > 400 && (
            <p className="panel-sub">Showing first 400 of {filteredSessions.length.toLocaleString('en-US')} sessions — pick a year or month above to narrow down.</p>
          )}
        </section>}
      </>
    })()}
    </>}
  </>
}
