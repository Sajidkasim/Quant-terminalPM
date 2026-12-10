import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react'
import { api } from '../api'
import { formatUsd, formatUtcDateTime } from '../format'
import type {
  BacktestOptions,
  BacktestSummary,
  DataSource,
  SimulationMethod,
  SavedBacktest,
  Strategy,
  StrategySnapshot,
  TradeReplay,
} from '../types'
import { ConfirmModal, ModalFrame } from './Modals'
import { ChartCredit, EquityChart, TradeChart, exitLabels } from './BacktestCharts'
import { MonteCarloCharts } from './MonteCarloCharts'
import { RunComparison } from './RunComparison'
import { BacktestSettings, monthLabel } from './BacktestSettings'

const nyClock = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'America/New_York', hour: '2-digit', minute: '2-digit', second: '2-digit',
})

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
const shortMonthFmt = new Intl.DateTimeFormat('en-US', { month: 'short', year: 'numeric', timeZone: 'UTC' })
const shortMonth = (ym: string) => shortMonthFmt.format(new Date(`${ym}-01T00:00:00Z`))

function formatPeriodSpan(start: string, end: string): { label: string; months: number; shortSpan: string } {
  const sYm = start.slice(0, 7)
  const eYm = end.slice(0, 7)
  if (sYm === eYm) return { label: monthLabel(sYm), months: 1, shortSpan: '1 mo' }
  const [sy, sm] = sYm.split('-').map(Number)
  const [ey, em] = eYm.split('-').map(Number)
  const count = Math.max(1, (ey - sy) * 12 + (em - sm) + 1)
  const shortSpan = count >= 24 ? `${(count / 12).toFixed(count % 12 === 0 ? 0 : 1)} yrs` : `${count} mo`
  return { label: `${shortMonth(sYm)} – ${shortMonth(eYm)}`, months: count, shortSpan }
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

function extractChatGptPrompt(markdown: string): string {
  const marker = '```text\n'
  const start = markdown.indexOf(marker)
  if (start === -1) return markdown
  const body = markdown.slice(start + marker.length)
  const end = body.indexOf('\n```')
  return end === -1 ? body.trim() : body.slice(0, end).trim()
}

export function Backtests({ strategies, datasets, initialRunId, initialStrategy, onPlanBot }: {
  strategies: Strategy[]
  datasets: DataSource[]
  initialRunId?: string
  initialStrategy?: Strategy
  onPlanBot: (run: BacktestSummary) => void
}) {
  const [options, setOptions] = useState<BacktestOptions>()
  const [optionsError, setOptionsError] = useState('')
  const [optionsReload, setOptionsReload] = useState(0)
  const [savedRuns, setSavedRuns] = useState<BacktestSummary[]>()
  const [draftRuns, setDraftRuns] = useState<BacktestSummary[]>([])
  const [strategyFilter, setStrategyFilter] = useState<string>('all')
  const [listFilter, setListFilter] = useState<'all' | 'drafts' | 'saved'>('all')
  const [runnerStrategyId, setRunnerStrategyId] = useState('nq-opening-structure-shift-v1')
  const [selected, setSelected] = useState(initialRunId ?? '')
  const [compareOpen, setCompareOpen] = useState(false)
  const [preset, setPreset] = useState<NonNullable<SavedBacktest['historical']>>()
  const [run, setRun] = useState<SavedBacktest>()
  const [listError, setListError] = useState('')
  const [detailError, setDetailError] = useState('')
  const [actionError, setActionError] = useState('')
  const [savingId, setSavingId] = useState('')
  const [reload, setReload] = useState(0)
  const [importOpen, setImportOpen] = useState(Boolean(initialStrategy))
  const [blueprintOpen, setBlueprintOpen] = useState(false)
  const [settingsOpen, setSettingsOpen] = useState(() => Boolean(sessionStorage.getItem('primus-active-replay')))
  const [confirmClear, setConfirmClear] = useState<'one' | 'all' | null>(null)
  const [deleting, setDeleting] = useState(false)
  const [deleteError, setDeleteError] = useState('')
  const [editingRunId, setEditingRunId] = useState('')

  const catalog = options?.strategies ?? []
  const activeRunnerStrategy = useMemo(
    () => catalog.find((item) => item.id === runnerStrategyId) ?? catalog.find((item) => item.runnable) ?? catalog[0],
    [catalog, runnerStrategyId],
  )

  const allRuns = useMemo(() => [...draftRuns, ...(savedRuns ?? [])], [draftRuns, savedRuns])
  const runStrategies = useMemo(() => {
    const map = new Map<string, { id: string; label: string; count: number }>()
    for (const item of allRuns) {
      const key = item.strategyVersion || item.strategyName
      const existing = map.get(key)
      if (existing) existing.count += 1
      else {
        const cat = catalog.find((c) => c.id === item.strategyVersion)
        map.set(key, { id: key, label: cat?.name ?? item.strategyName, count: 1 })
      }
    }
    return Array.from(map.values())
  }, [allRuns, catalog])
  const filteredDrafts = useMemo(
    () => (strategyFilter === 'all' ? draftRuns : draftRuns.filter((item) => (item.strategyVersion || item.strategyName) === strategyFilter)),
    [draftRuns, strategyFilter],
  )
  const filteredSaved = useMemo(
    () => (strategyFilter === 'all' ? (savedRuns ?? []) : (savedRuns ?? []).filter((item) => (item.strategyVersion || item.strategyName) === strategyFilter)),
    [savedRuns, strategyFilter],
  )
  const visibleRuns = useMemo(() => [...filteredDrafts, ...filteredSaved], [filteredDrafts, filteredSaved])
  const listedRuns = useMemo(
    () => (listFilter === 'drafts' ? filteredDrafts : listFilter === 'saved' ? filteredSaved : visibleRuns),
    [listFilter, filteredDrafts, filteredSaved, visibleRuns],
  )
  const selectedSummary = allRuns.find((item) => item.id === selected)
  const isDraftSelected = selectedSummary ? !selectedSummary.saved : selected.startsWith('draft_')

  useEffect(() => {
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
  }, [optionsReload])

  const completed = useCallback((results: BacktestSummary[]) => {
    if (!results.length) return
    setActionError('')
    setDraftRuns((items) => [...results, ...items.filter((item) => !results.some((result) => result.id === item.id))])
    setStrategyFilter('all')
    setSelected(results[0].id)
    setSettingsOpen(false)
    setReload((value) => value + 1)
  }, [])

  useEffect(() => {
    const controller = new AbortController()
    setListError('')
    void Promise.all([api.listBacktests(controller.signal), api.listBacktestDrafts(controller.signal)])
      .then(([saved, drafts]) => {
        if (controller.signal.aborted) return
        setSavedRuns(saved)
        setDraftRuns(drafts)
        const combined = [...drafts, ...saved]
        setSelected((id) => (combined.some((item) => item.id === id) ? id : combined[0]?.id || ''))
      })
      .catch((error) => {
        if (!controller.signal.aborted) setListError(errorText(error))
      })
    return () => controller.abort()
  }, [reload])

  useEffect(() => {
    if (!visibleRuns.length) return
    if (!visibleRuns.some((item) => item.id === selected)) {
      setSelected(visibleRuns[0].id)
    }
  }, [visibleRuns, selected])

  useEffect(() => {
    if (!selected) {
      setRun(undefined)
      return
    }
    const controller = new AbortController()
    setDetailError('')
    const fetchRun = isDraftSelected ? api.getBacktestDraft : api.getBacktest
    void fetchRun(selected, controller.signal).then((item) => {
      if (!controller.signal.aborted) setRun(item)
    }).catch((error) => {
      if (!controller.signal.aborted) setDetailError(errorText(error))
    })
    return () => controller.abort()
  }, [selected, isDraftSelected, reload])

  function imported(item: SavedBacktest) {
    setSavedRuns((items) => [item.summary, ...(items ?? []).filter((summary) => summary.id !== item.summary.id)])
    setRun(item)
    setStrategyFilter('all')
    setSelected(item.summary.id)
    setImportOpen(false)
  }

  function closeSettings() {
    setSettingsOpen(false)
    setPreset(undefined)
  }

  function openRunnerForStrategy(strategyId: string) {
    setPreset(undefined)
    setRunnerStrategyId(strategyId)
    setSettingsOpen(true)
    window.requestAnimationFrame(() => {
      document.getElementById('backtest-settings')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
    })
  }

  function selectFromHistory(id: string) {
    setDetailError('')
    setActionError('')
    setSelected(id)
    const result = document.getElementById('selected-backtest-result')
    result?.focus({ preventScroll: true })
    result?.scrollIntoView({ block: 'start' })
  }

  async function editRunFromList(item: BacktestSummary) {
    setActionError('')
    setDetailError('')
    setSelected(item.id)
    if (run?.summary.id === item.id) {
      if (!run.historical) {
        setActionError('This run was imported without editable strategy settings.')
        return
      }
      setPreset({ ...run.historical })
      setRunnerStrategyId(run.historical.request.strategy)
      setSettingsOpen(true)
      window.requestAnimationFrame(() => {
        document.getElementById('backtest-settings')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
      })
      return
    }
    setEditingRunId(item.id)
    try {
      const fetched = item.saved ? await api.getBacktest(item.id) : await api.getBacktestDraft(item.id)
      setRun(fetched)
      if (!fetched.historical) {
        setActionError('This run was imported without editable strategy settings.')
        return
      }
      setPreset({ ...fetched.historical })
      setRunnerStrategyId(fetched.historical.request.strategy)
      setSettingsOpen(true)
      window.requestAnimationFrame(() => {
        document.getElementById('backtest-settings')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
      })
    } catch (error) {
      setActionError(errorText(error))
    } finally {
      setEditingRunId('')
    }
  }

  async function saveDraft(draftId: string) {
    setSavingId(draftId)
    setActionError('')
    try {
      const saved = await api.saveBacktestDraft(draftId)
      setDraftRuns((items) => items.filter((item) => item.id !== draftId))
      setSavedRuns((items) => [saved.summary, ...(items ?? []).filter((item) => item.id !== saved.summary.id)])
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
    const lines = ['closed_at,net_pnl,symbol,reason']
    for (const t of run.trades) {
      lines.push([t.closedAt, (t.netPnlCents / 100).toFixed(2), escapeCsv(t.symbol), escapeCsv(t.reason)].join(','))
    }
    const blob = new Blob([lines.join('\n')], { type: 'text/csv;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const link = document.createElement('a')
    link.href = url
    link.download = `${run.strategy.version}-${run.summary.periodStart}-to-${run.summary.periodEnd}.csv`
    link.click()
    URL.revokeObjectURL(url)
  }

  const busyAction = Boolean(savingId) || deleting || Boolean(editingRunId)

  return (
    <div className="view-stack backtests">
      <div className="view-header">
        <div>
          <h1>Backtests</h1>
        </div>
        <div className="row-actions">
          <button type="button" className="btn btn-ghost btn-sm" onClick={() => setBlueprintOpen(true)}>Strategy spec</button>
          <button type="button" className="btn btn-ghost btn-sm" onClick={() => setImportOpen(true)}>Import CSV</button>
          <button
            type="button"
            className="btn btn-primary"
            aria-expanded={settingsOpen}
            aria-controls="backtest-settings"
            onClick={() => {
              if (settingsOpen) closeSettings()
              else openRunnerForStrategy(activeRunnerStrategy?.id ?? 'nq-opening-structure-shift-v1')
            }}
          >
            {settingsOpen ? 'Close' : 'Run backtest'}
          </button>
        </div>
      </div>

      {optionsError && (
        <div className="alert-strip alert-danger" role="alert">
          <span>{optionsError}</span>
          <button type="button" className="btn-link" onClick={() => setOptionsReload((v) => v + 1)}>Retry</button>
        </div>
      )}

      {catalog.length > 0 && (
        <section className="strategy-strip-list" aria-label="Registered backtest strategies">
          {catalog.map((item) => {
            const savedCount = (savedRuns ?? []).filter((r) => r.strategyVersion === item.id).length
            const draftCount = draftRuns.filter((r) => r.strategyVersion === item.id).length
            const isFiltered = strategyFilter === item.id
            const isFreshOpen = settingsOpen && !preset && activeRunnerStrategy?.id === item.id
            return (
              <div key={item.id} className={`strategy-strip${isFreshOpen ? ' strategy-strip-active' : ''}`}>
                <div className="strategy-strip-left">
                  <strong>{item.name}</strong>
                  <span className={`status-pill ${item.runnable ? 'status-pill-saved' : 'status-pill-muted'}`}>
                    {item.runnable ? 'Ready' : 'CLI'}
                  </span>
                  <span className="mono panel-sub">{item.symbol} · {savedCount} saved{draftCount ? ` · ${draftCount} draft` : ''}</span>
                </div>
                {catalog.length > 1 && (
                  <div className="row-actions">
                    {(savedCount > 0 || draftCount > 0) && (
                      <button
                        type="button"
                        className={`btn btn-xs ${isFiltered ? 'btn-primary' : 'btn-ghost'}`}
                        onClick={() => setStrategyFilter(isFiltered ? 'all' : item.id)}
                      >
                        {isFiltered ? 'All runs' : `Filter (${savedCount + draftCount})`}
                      </button>
                    )}
                    {item.runnable && (
                      <button
                        type="button"
                        className={`btn ${isFreshOpen ? 'btn-ghost' : 'btn-primary'} btn-xs`}
                        onClick={() => isFreshOpen ? closeSettings() : openRunnerForStrategy(item.id)}
                      >
                        {isFreshOpen ? 'Close' : 'Run backtest'}
                      </button>
                    )}
                  </div>
                )}
              </div>
            )
          })}
        </section>
      )}

      <BacktestSettings
        preset={preset}
        open={settingsOpen}
        strategy={activeRunnerStrategy}
        options={options}
        optionsError={optionsError}
        onRetryOptions={() => setOptionsReload((v) => v + 1)}
        onClose={closeSettings}
        onComplete={completed}
      />

      {(listError || detailError || actionError) && <div className="alert-strip alert-danger" role="alert">
        <span>{actionError || listError || detailError}</span>
        <button type="button" className="btn-link" onClick={() => { setActionError(''); setReload((value) => value + 1) }}>Retry</button>
      </div>}

      {!savedRuns && !listError && <p role="status">Loading runs…</p>}

      {savedRuns && allRuns.length === 0 && <section className="panel empty-panel">
        <h2>No backtests yet</h2>
        <p>Click <strong>Run backtest</strong> above to preview a draft run, or import a CSV.</p>
        <button type="button" className="btn btn-primary" onClick={() => setImportOpen(true)}>Import results</button>
      </section>}

      {savedRuns && allRuns.length > 0 && (
        <>
          <div id="selected-backtest-result" tabIndex={-1}>
          {run?.summary.id === selected ? (
            <div className="selected-backtest-result">
              {compareOpen && <RunComparison key={selected} run={run} runs={allRuns} />}
              <RunDetails
                key={selected}
                run={run}
                compareOpen={compareOpen}
                onToggleCompare={() => setCompareOpen((v) => !v)}
                onExportCsv={run.trades.length > 0 ? exportCsv : undefined}
                onSaveDraft={!run.summary.saved ? () => void saveDraft(run.summary.id) : undefined}
                savingDraft={savingId === run.summary.id}
                onPlanBot={() => onPlanBot(run.summary)}
              />
            </div>
          ) : !detailError && <p role="status">Loading run…</p>}
          </div>

          <details className="panel desk-details runs-library">
            <summary>Run history ({allRuns.length})</summary>
            <div className="panel-header runs-library-head">
              <div className="row-actions">
                {runStrategies.length > 1 && (
                  <select
                    className="compact-select"
                    aria-label="Filter by strategy"
                    value={strategyFilter}
                    onChange={(event) => setStrategyFilter(event.target.value)}
                  >
                    <option value="all">All strategies ({allRuns.length})</option>
                    {runStrategies.map((s) => (
                      <option key={s.id} value={s.id}>{s.label} ({s.count})</option>
                    ))}
                  </select>
                )}
                <div className="seg-control" role="group" aria-label="Filter runs">
                  <button type="button" className={`seg-btn${listFilter === 'all' ? ' seg-btn-active' : ''}`}
                    onClick={() => setListFilter('all')}>All ({visibleRuns.length})</button>
                  {filteredDrafts.length > 0 && (
                    <button type="button" className={`seg-btn${listFilter === 'drafts' ? ' seg-btn-active' : ''}`}
                      onClick={() => setListFilter('drafts')}>Drafts ({filteredDrafts.length})</button>
                  )}
                  <button type="button" className={`seg-btn${listFilter === 'saved' ? ' seg-btn-active' : ''}`}
                    onClick={() => setListFilter('saved')}>Saved ({filteredSaved.length})</button>
                </div>
                {draftRuns.length > 1 && (
                  <button type="button" className="btn btn-ghost-danger btn-xs" disabled={busyAction}
                    onClick={() => void clearAllDrafts()}>Discard drafts</button>
                )}
                {savedRuns.length > 1 && (
                  <button type="button" className="btn btn-ghost-danger btn-xs" disabled={busyAction}
                    onClick={() => { setDeleteError(''); setConfirmClear('all') }}>Clear saved</button>
                )}
              </div>
            </div>

            {listedRuns.length === 0 ? (
              <p className="panel-sub">No runs match this filter.</p>
            ) : (
              <div className="runs-list" role="listbox" aria-label="Select a backtest run">
                {listedRuns.map((item) => {
                  const isActive = item.id === selected
                  const span = formatPeriodSpan(item.periodStart, item.periodEnd)
                  const tags = compactSettingTags(item.settingsLabel)
                  const wr = item.tradeCount && item.wins !== null ? `${(100 * item.wins / item.tradeCount).toFixed(1)}%` : '—'
                  return (
                    <div
                      key={item.id}
                      role="option"
                      tabIndex={0}
                      aria-selected={isActive}
                      className={`run-card-row${isActive ? ' run-card-row-active' : ''}`}
                      onClick={() => selectFromHistory(item.id)}
                      onKeyDown={(event) => {
                        if (event.target === event.currentTarget && (event.key === 'Enter' || event.key === ' ')) {
                          event.preventDefault()
                          selectFromHistory(item.id)
                        }
                      }}
                    >
                      <div className="run-card-main">
                        <div className="run-card-top">
                          <span className={`status-pill ${item.saved ? 'status-pill-saved' : 'status-pill-draft'}`}>
                            {item.saved ? 'Saved' : 'Draft'}
                          </span>
                          <strong className="run-card-strategy">{item.strategyName}</strong>
                          <span className="run-card-sep" aria-hidden="true">·</span>
                          <span className="run-card-period">{span.label}</span>
                          {item.selectedMonths != null && <span className="run-card-span mono">{item.selectedMonths} selected {item.selectedMonths === 1 ? 'month' : 'months'}</span>}
                          {item.coveredSessions != null && <span className="run-card-span mono">{item.coveredSessions} covered sessions</span>}
                          {item.dataInstrument && item.executionInstrument && item.dataInstrument !== item.executionInstrument &&
                            <span className="status-pill status-pill-draft">{item.dataInstrument} → {item.executionInstrument} proxy</span>}
                        </div>
                        {tags.length > 0 && (
                          <div className="run-tag-strip mono">
                            {tags.map((tag, idx) => <span key={idx} className="run-tag">{tag}</span>)}
                          </div>
                        )}
                      </div>

                      <div className="run-card-metrics mono">
                        <div className="run-card-stat">
                          <span className="run-card-stat-label">NET P&amp;L</span>
                          <strong className={item.netPnlCents > 0 ? 'tone-green' : item.netPnlCents < 0 ? 'tone-red' : ''}>
                            {dollars(item.netPnlCents)}
                          </strong>
                        </div>
                        <div className="run-card-stat">
                          <span className="run-card-stat-label">MAX DD</span>
                          <strong>{dollars(item.maxDrawdownCents)}</strong>
                        </div>
                        <div className="run-card-stat">
                          <span className="run-card-stat-label">WIN RATE</span>
                          <strong>{wr} <span className="muted">({item.tradeCount})</span></strong>
                        </div>
                      </div>

                      <div className="run-card-actions run-card-actions-stack" onClick={(event) => event.stopPropagation()}>
                        {!item.saved ? (
                          <>
                            <button type="button" className="btn btn-primary btn-xs" disabled={busyAction}
                              onClick={() => void saveDraft(item.id)}>
                              {savingId === item.id ? 'Saving…' : 'Save'}
                            </button>
                            <div className="run-card-actions-row">
                              <button type="button" className="btn btn-ghost btn-xs" disabled={busyAction}
                                onClick={() => void editRunFromList(item)}>
                                {editingRunId === item.id ? '…' : 'Edit'}
                              </button>
                              <button type="button" className="btn btn-ghost-danger btn-xs" disabled={busyAction}
                                onClick={() => void discardDraft(item.id)}>Discard</button>
                            </div>
                          </>
                        ) : (
                          <>
                            <button type="button" className="btn btn-ghost-danger btn-xs" disabled={busyAction}
                              onClick={() => {
                                setSelected(item.id)
                                setDeleteError('')
                                setConfirmClear('one')
                              }}>Delete</button>
                            {item.executionInstrument !== 'QQQ' && <button type="button" className="btn btn-ghost btn-xs" disabled={busyAction}
                              onClick={() => void editRunFromList(item)}>
                              {editingRunId === item.id ? 'Loading…' : 'Edit'}
                            </button>}
                          </>
                        )}
                      </div>
                    </div>
                  )
                })}
              </div>
            )}
          </details>
        </>
      )}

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
        periodStart: read('periodStart'), periodEnd: read('periodEnd'), tradeCsv: await file.text(),
      })
      onSaved(item)
    } catch (error) {
      setError(errorText(error))
    } finally {
      setBusy(false)
    }
  }

  return <ModalFrame title="Import backtest results" onClose={() => { if (!busy) onClose() }}>
    <form className="desk-form" onSubmit={(event) => void submit(event)}>
      {error && <p className="form-error" role="alert">{error}</p>}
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

const tabs = [
  ['performance', 'Performance'], ['trades', 'Trades & replay'], ['simulation', 'Monte Carlo'], ['settings', 'Rules & data'],
] as const
type RunTab = typeof tabs[number][0]
const moneyOrDash = (value: number | null) => value === null ? '—' : dollars(value)
const ratio = (value: number | null) => value === null ? '—' : value.toFixed(2)

function RunDetails({
  run,
  compareOpen,
  onToggleCompare,
  onExportCsv,
  onSaveDraft,
  savingDraft,
  onPlanBot,
}: {
  run: SavedBacktest
  compareOpen: boolean
  onToggleCompare: () => void
  onExportCsv?: () => void
  onSaveDraft?: () => void
  savingDraft?: boolean
  onPlanBot: () => void
}) {
  const [tab, setTab] = useState<RunTab>('performance')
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
  const [replayCache, setReplayCache] = useState<Record<number, TradeReplay>>({})
  const [replayLoading, setReplayLoading] = useState(false)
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
      const row = ensure(t.closedAt.slice(0, 7))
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
        if (t.closedAt.slice(0, 7) !== activeMonth) continue
      } else if (activeYear) {
        if (t.closedAt.slice(0, 4) !== activeYear) continue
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
      const date = trade.closedAt.slice(0, 10)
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
    const targetTrades = year ? run.trades.filter((t) => t.closedAt.slice(0, 4) === year) : run.trades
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
      ? run.trades.filter((t) => t.closedAt.slice(0, 7) === ym)
      : activeYear
        ? run.trades.filter((t) => t.closedAt.slice(0, 4) === activeYear)
        : run.trades
    setSelectedTrade(targetTrades.findIndex((t) => t.replay))
    setPhase({ entered: true, exited: true })
    if (openTab) setTab(openTab)
  }

  function openTradeReplayFromCurve(tradeIndex: number) {
    setSelectedTrade(tradeIndex)
    setPhase({ entered: true, exited: true })
    setTab('trades')
    window.requestAnimationFrame(() => {
      document.getElementById('trade-replay-panel')?.scrollIntoView({ behavior: 'smooth', block: 'start' })
    })
  }

  const simulation = latest?.method === method ? latest : null
  const { summary, strategy, metrics } = run
  const periodSpan = formatPeriodSpan(summary.periodStart, summary.periodEnd)
  const compactSummaryLine = compactSettingTags(summary.settingsLabel).join(' · ')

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

  const trade = scopedTrades[selectedTrade]
  const selectedRunIndex = scopedIndexedTrades[selectedTrade]?.runIndex ?? -1
  const pnlLabel = run.pnlBasis === 'gross' ? 'Gross P&L' : run.pnlBasis === 'net' ? 'Net P&L' : 'Reported P&L'
  const winRate = scopedStats.tradeCount ? `${(100 * scopedStats.wins / scopedStats.tradeCount).toFixed(1)}%` : '—'
  const replayOptions = scopedTrades.flatMap((item, index) => item.replay ? [{ item, index }] : [])
  const replayPosition = replayOptions.findIndex((opt) => opt.index === selectedTrade)
  const rawReplay = trade?.replay ?? null
  const selectedReplay = (selectedRunIndex >= 0 ? replayCache[selectedRunIndex] : undefined) ?? rawReplay

  useEffect(() => {
    if (tab !== 'trades' || selectedRunIndex < 0 || !rawReplay) return
    if (rawReplay.bars.length > 0 || replayCache[selectedRunIndex]?.bars.length) {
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
        setReplayCache((prev) => ({ ...prev, [selectedRunIndex]: loaded }))
      })
      .catch((failure: unknown) => {
        if (!controller.signal.aborted) setReplayLoadError(errorText(failure))
      })
      .finally(() => {
        if (!controller.signal.aborted) setReplayLoading(false)
      })
    return () => controller.abort()
  }, [tab, selectedRunIndex, rawReplay, replayCache, summary.id, summary.saved])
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
      window.requestAnimationFrame(() => {
        document.getElementById('trade-replay-panel')?.scrollIntoView({ behavior: 'smooth', block: 'start' })
      })
    }
  }
  const statPairs: Array<[[string, string, string?], [string, string, string?]]> = [
    [['Win rate', winRate], ['W / L / Flat', `${scopedStats.wins} / ${scopedStats.losses} / ${scopedStats.breakeven}`]],
    [['Profit factor', ratio(scopedStats.profitFactor)], ['Average trade', moneyOrDash(scopedStats.averageTradeCents), scopedStats.averageTradeCents !== null ? (scopedStats.averageTradeCents > 0 ? 'tone-green' : scopedStats.averageTradeCents < 0 ? 'tone-red' : '') : '']],
    [['Average win', moneyOrDash(scopedStats.averageWinCents), 'tone-green'], ['Average loss', moneyOrDash(scopedStats.averageLossCents), 'tone-red']],
    [['Best trade', moneyOrDash(scopedStats.bestTradeCents), 'tone-green'], ['Worst trade', moneyOrDash(scopedStats.worstTradeCents), 'tone-red']],
    [['Sharpe', ratio(scopedStats.sharpe)], ['Sortino', ratio(scopedStats.sortino)]],
    [['Gross gains', dollars(scopedStats.positivePnlCents), 'tone-green'], ['Trade losses', dollars(-scopedStats.negativePnlCents), scopedStats.negativePnlCents > 0 ? 'tone-red' : '']],
  ]
  const maxAbsMonthNet = Math.max(1, ...yearMonths.map((row) => Math.abs(row.netCents)))
  const maxAbsYearNet = Math.max(1, ...yearlyRows.map((row) => Math.abs(row.netCents)))
  const totalMonths = summary.selectedMonths
  const hasProxyPrices = summary.dataInstrument && summary.executionInstrument &&
    summary.dataInstrument !== summary.executionInstrument
  const activeScopeLabel = activeMonth
    ? monthLabel(activeMonth)
    : activeYear
      ? activeYear
      : totalMonths != null ? `${totalMonths} selected ${totalMonths === 1 ? 'month' : 'months'}` : periodSpan.label

  const enrichedTrades = useMemo(() => scopedTrades.map((item, index) => {
    const rep = item.replay
    const unitMultiplier = tradeUnitMultiplier(strategy.parameters, item.symbol, rep?.shares, rep?.pointMultiplier)
    const riskPerUnit = rep ? Math.abs(rep.entryPrice - rep.stopPrice) : 0
    const totalRiskUsd = unitMultiplier && riskPerUnit > 0 ? riskPerUnit * unitMultiplier : null
    const netR = totalRiskUsd ? (item.netPnlCents / 100) / totalRiskUsd : null
    const exitKind = rep?.exitKind ?? 'other'
    const exitLabel = rep ? exitLabels[rep.exitKind] : 'Closed'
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
      date: item.closedAt.slice(0, 10),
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
    <section className="panel backtest-summary backtest-summary-compact" aria-label="Run results">
      <div className="panel-header">
        <div>
          <div className="strategy-catalog-top">
            <h2>{summary.strategyName}</h2>
            <span className={`status-pill ${summary.saved ? 'status-pill-saved' : 'status-pill-draft'}`}>
              {summary.saved ? 'Saved' : 'Draft'}
            </span>
            <span className="run-card-span mono">
              {activeScopeLabel} · {scopedStats.tradeCount} trades
            </span>
          </div>
          <p className="panel-sub mono">
            {compactSummaryLine || strategy.name}
            {scopedSessions.length > 0 && ` · ${scopedStats.coveredSessions} covered sessions`}
            {scopedStats.unavailableSessions > 0 && ` · ${scopedStats.unavailableSessions} unavailable`}
          </p>
        </div>
        <div className="row-actions">
          {hasProxyPrices &&
            <span className="status-pill status-pill-draft">{summary.dataInstrument} prices · {summary.executionInstrument} sizing/costs · Proxy</span>}
          {run.legacyQqq && <span className="status-pill">QQQ research archive · Shares</span>}
          {onSaveDraft && (
            <button type="button" className="btn btn-primary btn-xs" disabled={savingDraft} onClick={onSaveDraft}>
              {savingDraft ? 'Saving…' : 'Save run'}
            </button>
          )}
          <button type="button" className="btn btn-ghost btn-xs" aria-expanded={compareOpen} onClick={onToggleCompare}>
            {compareOpen ? 'Hide compare' : 'Compare'}
          </button>
          {onExportCsv && (
            <button type="button" className="btn btn-ghost btn-xs" onClick={onExportCsv}>CSV</button>
          )}
          {!hasProxyPrices && summary.executionInstrument !== 'QQQ' && (
            <button
              type="button"
              className="btn btn-ghost btn-xs"
              disabled={!summary.saved}
              title={summary.saved ? undefined : 'Save this run first before planning a bot setup'}
              onClick={onPlanBot}
            >
              Plan Bot
            </button>
          )}
        </div>
      </div>

      {isMultiYear ? (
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
                  {row.netCents >= 0 ? '+' : ''}{dollars(row.netCents)}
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
                    {row.netCents >= 0 ? '+' : ''}{dollars(row.netCents)}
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
                {row.netCents >= 0 ? '+' : ''}{dollars(row.netCents)}
              </span>
            </button>
          ))}
        </div>
      )}

      {run.pnlBasis === 'gross' && <p className="backtest-basis">Before fees and slippage</p>}
      <dl className="backtest-metrics backtest-key-metrics">
        <div>
          <dt>{activeMonth ? `${shortMonth(activeMonth)} ${pnlLabel}` : activeYear ? `${activeYear} ${pnlLabel}` : pnlLabel}</dt>
          <dd className={scopedStats.netPnlCents < 0 ? 'tone-red' : scopedStats.netPnlCents > 0 ? 'tone-green' : ''}>
            {dollars(scopedStats.netPnlCents)}
          </dd>
          {returnPct !== null && (
            <span className={`metric-sub mono ${returnPct > 0 ? 'tone-green' : returnPct < 0 ? 'tone-red' : ''}`}>
              {returnPct >= 0 ? '+' : ''}{returnPct.toFixed(2)}% on ${(accountSizeUsd! / 1000).toFixed(accountSizeUsd! % 1000 === 0 ? 0 : 1)}k
            </span>
          )}
        </div>
        {endingBalanceUsd !== null && riskBudgetUsd !== null ? (
          <div>
            <dt>Ending balance</dt>
            <dd className="mono">{formatUsd(endingBalanceUsd)}</dd>
            <span className="metric-sub mono">
              {riskPercent}% risk{minStopRisk !== null && maxStopRisk !== null
                ? Math.abs(maxStopRisk - minStopRisk) < 0.005
                  ? ` · ${formatUsd(minStopRisk)}/tr`
                  : ` · ${formatUsd(minStopRisk)}–${formatUsd(maxStopRisk)}`
                : ''}
            </span>
          </div>
        ) : null}
        <div>
          <dt>Max drawdown</dt>
          <dd>{dollars(scopedStats.maxDrawdownCents)}</dd>
          {ddPct !== null && <span className="metric-sub mono">{ddPct.toFixed(2)}% of account</span>}
        </div>
        <div>
          <dt>Win rate</dt>
          <dd>{winRate}</dd>
          {accountSizeUsd !== null && (
            <span className="metric-sub mono">
              {scopedStats.wins}W / {scopedStats.losses}L{scopedStats.sharpe !== null ? ` · Sharpe ${ratio(scopedStats.sharpe)}` : ''}
            </span>
          )}
        </div>
        {accountSizeUsd === null && <div><dt>Sharpe</dt><dd>{ratio(scopedStats.sharpe)}</dd></div>}
      </dl>
    </section>

    <div className="filter-bar research-tabs" role="group" aria-label="Run view">
      {tabs.map(([key, label]) => <button type="button" key={key} aria-pressed={tab === key}
        className={`filter-pill${tab === key ? ' filter-pill-active' : ''}`} onClick={() => setTab(key)}>{label}</button>)}
      {(activeMonth || activeYear) && (
        <button type="button" className="mini-chip mini-chip-active" onClick={() => focusYear(null)}>
          ← Back to full run ({isMultiYear ? `${yearlyRows.length} yrs` : `${monthlyRows.length} mo`})
        </button>
      )}
    </div>

    {tab === 'performance' && <>
      <div className="chart-workbench">
        <EquityChart
          trades={scopedTrades}
          startingBalanceUsd={accountSizeUsd}
          selectedDate={curveDate}
          onSelectDate={setCurveDate}
          subtitle={activeMonth
            ? `${monthLabel(activeMonth)} · ${scopedTrades.length} closed trades · UTC`
            : activeYear
              ? `${activeYear} · ${scopedTrades.length} closed trades · UTC`
              : `${periodSpan.label} · ${scopedTrades.length} closed trades · UTC`}
        />
        <aside className="telemetry-rail" aria-label={activeCurveDay ? 'Selected day trades' : 'Trade statistics'}>
          {activeCurveDay && curveDate ? (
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
                    aria-label="Back to overall statistics"
                    onClick={() => setCurveDate(null)}
                  >Stats ×</button>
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
                            <dd>{row.rep.entryPrice.toFixed(2)} → {row.rep.exitPrice.toFixed(2)}</dd>
                          </div>
                          <div>
                            <dt>Stop / Risk</dt>
                            <dd>{row.rep.stopPrice.toFixed(2)}{row.totalRiskUsd ? ` (${formatUsd(row.totalRiskUsd)})` : ''}</dd>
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
                        Open candle replay →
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
          ) : (
            statPairs.map(([left, right], idx) => (
              <div className="telemetry-tile" key={idx}>
                <div>
                  <span className="telemetry-label">{left[0]}</span>
                  <span className={`telemetry-val mono ${left[2] ?? ''}`}>{left[1]}</span>
                </div>
                <div>
                  <span className="telemetry-label">{right[0]}</span>
                  <span className={`telemetry-val mono ${right[2] ?? ''}`}>{right[1]}</span>
                </div>
              </div>
            ))
          )}
        </aside>
      </div>

      {monthlyRows.length > 1 && (
        <section className="panel" aria-label={isMultiYear && !activeYear && breakdownMode === 'year' ? 'Yearly breakdown' : 'Monthly breakdown'}>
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
                <th scope="col" className="num">Net P&amp;L</th>
                <th scope="col">Visual</th>
                <th scope="col" className="num">Year DD</th>
                <th scope="col">Coverage</th>
                <th scope="col" className="right">Drill-down</th>
              </tr></thead>
              <tbody>{yearlyRows.map((row) => {
                const barPct = Math.max(4, Math.round((Math.abs(row.netCents) / maxAbsYearNet) * 100))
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
                      <strong>{dollars(row.netCents)}</strong>
                    </td>
                    <td className="month-bar-cell">
                      <div className="month-mini-bar">
                        <span
                          className={`month-mini-fill ${row.netCents >= 0 ? 'month-mini-pos' : 'month-mini-neg'}`}
                          style={{ width: `${barPct}%` }}
                        />
                      </div>
                    </td>
                    <td className="num mono">{dollars(row.maxDrawdownCents)}</td>
                    <td className="panel-sub">{row.covered} covered{row.unavailable ? ` · ${row.unavailable} unav` : ''}</td>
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
                  <td>{metrics.coveredSessions} covered{metrics.unavailableSessions ? ` · ${metrics.unavailableSessions} unav` : ''}</td>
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
              <th scope="col" className="num">Net P&amp;L</th>
              <th scope="col">Visual</th>
              <th scope="col" className="num">Month DD</th>
              <th scope="col">Coverage</th>
              <th scope="col" className="right">Drill-down</th>
            </tr></thead>
            <tbody>{yearMonths.map((row) => {
              const isFocused = activeMonth === row.month
              const barPct = Math.max(4, Math.round((Math.abs(row.netCents) / maxAbsMonthNet) * 100))
              return (
                <tr
                  key={row.month}
                  className={`trade-row-clickable${isFocused ? ' trade-row-active' : ''}`}
                  onClick={() => focusMonth(isFocused ? null : row.month)}
                >
                  <td><strong>{monthLabel(row.month)}</strong></td>
                  <td className="num mono">{row.trades}</td>
                  <td className="num mono">{row.trades ? `${(100 * row.wins / row.trades).toFixed(1)}%` : '—'}</td>
                  <td className="num mono">{row.hasGross ? dollars(row.grossCents) : '—'}</td>
                  <td className={`num mono ${row.netCents > 0 ? 'tone-green' : row.netCents < 0 ? 'tone-red' : ''}`}>
                    <strong>{dollars(row.netCents)}</strong>
                  </td>
                  <td className="month-bar-cell">
                    <div className="month-mini-bar">
                      <span
                        className={`month-mini-fill ${row.netCents >= 0 ? 'month-mini-pos' : 'month-mini-neg'}`}
                        style={{ width: `${barPct}%` }}
                      />
                    </div>
                  </td>
                  <td className="num mono">{dollars(row.maxDrawdownCents)}</td>
                  <td className="panel-sub">{row.covered} covered{row.unavailable ? ` · ${row.unavailable} unav` : ''}</td>
                  <td className="right" onClick={(event) => event.stopPropagation()}>
                    <button type="button" className="btn btn-ghost btn-xs"
                      onClick={() => focusMonth(row.month, 'trades')}>
                      Replay →
                    </button>
                  </td>
                </tr>
              )
            })}</tbody>
            <tfoot>
              <tr className="batch-total-row">
                <td><strong>{activeYear ? `${activeYear} (${yearMonths.length} mo)` : `Full run (${monthlyRows.length} mo)`}</strong></td>
                <td className="num mono"><strong>{scopedStats.tradeCount}</strong></td>
                <td className="num mono"><strong>{winRate}</strong></td>
                <td className="num mono"><strong>{!activeYear && !activeMonth && summary.grossPnlCents != null ? dollars(summary.grossPnlCents) : '—'}</strong></td>
                <td className={`num mono ${scopedStats.netPnlCents > 0 ? 'tone-green' : scopedStats.netPnlCents < 0 ? 'tone-red' : ''}`}>
                  <strong>{dollars(scopedStats.netPnlCents)}</strong>
                </td>
                <td />
                <td className="num mono"><strong>{dollars(scopedStats.maxDrawdownCents)}</strong></td>
                <td>{scopedStats.coveredSessions} covered{scopedStats.unavailableSessions ? ` · ${scopedStats.unavailableSessions} unav` : ''}</td>
                <td className="right">
                  {(activeMonth || activeYear) && (
                    <button type="button" className="btn btn-ghost btn-xs" onClick={() => focusYear(null)}>All</button>
                  )}
                </td>
              </tr>
            </tfoot>
          </table></div>
          )}
        </section>
      )}
      <details className="desk-details">
        <summary>How metrics are calculated</summary>
        <p className="panel-sub">Sharpe and Sortino use daily closed-trade P&amp;L at a fixed capital basis, a zero benchmark, and annualization by the square root of 252. Covered no-trade dates count as zero. Dates with unavailable data are excluded. A short sample can make both ratios unstable.</p>
        <p className="panel-sub">Win rate uses all closed trades. Profit factor is positive trade P&amp;L divided by absolute trade losses, and is undefined without losses. Drawdown uses closed trades only. Intratrade losses and starting-account percentage returns need additional data.</p>
      </details>
    </>}

    {tab === 'trades' && <>
      {trade && selectedReplay && <>
        <div id="trade-replay-panel" className="chart-workbench" aria-label="Trade replay workbench">
          <section className="panel chart-stage-card">
            <div className="panel-header">
              <div>
                <h2>Trade replay · {trade.closedAt.slice(0, 10)}</h2>
                <p className="panel-sub">
                  {selectedReplay.barIntervalSeconds < 60
                    ? `${selectedReplay.barIntervalSeconds}-second candles`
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
                      {item.closedAt.slice(0, 10)} · {item.symbol} · {item.replay?.side.toUpperCase()} · {dollars(item.netPnlCents)}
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
              />
            ) : (
              <div className="replay-loading-box mono" role="status">
                {replayLoadError
                  ? <span className="tone-red">{replayLoadError}</span>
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
                <span className="telemetry-val mono">{phase.exited ? exitLabels[selectedReplay.exitKind] : 'Open…'}</span>
              </div>
            </div>
            <div className="telemetry-tile">
              <div>
                <span className="telemetry-label">Entry price</span>
                <span className="telemetry-val mono">{phase.entered ? (selectedReplay.pointMultiplier ? selectedReplay.entryPrice.toFixed(2) : `$${selectedReplay.entryPrice.toFixed(2)}`) : '—'}</span>
              </div>
              <div>
                <span className="telemetry-label">Exit price</span>
                <span className="telemetry-val mono">{phase.exited ? (selectedReplay.pointMultiplier ? selectedReplay.exitPrice.toFixed(2) : `$${selectedReplay.exitPrice.toFixed(2)}`) : '—'}</span>
              </div>
            </div>
            <div className="telemetry-tile">
              <div>
                <span className="telemetry-label">Stop loss</span>
                <span className="telemetry-val mono tone-red">{phase.entered ? (selectedReplay.pointMultiplier ? selectedReplay.stopPrice.toFixed(2) : `$${selectedReplay.stopPrice.toFixed(2)}`) : '—'}</span>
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
                  {selectedReplay.targetPrice != null ? (phase.entered ? (selectedReplay.pointMultiplier ? selectedReplay.targetPrice.toFixed(2) : `$${selectedReplay.targetPrice.toFixed(2)}`) : '—') : 'None'}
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
                <span className="telemetry-label">Net P&amp;L</span>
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
                <span className="telemetry-val mono">{formatHold(selectedReplay.exitTime - selectedReplay.entryTime)}</span>
              </div>
              <div>
                <span className="telemetry-label">Trigger bar</span>
                <span className="telemetry-val mono">{selectedReplay.barIntervalSeconds}s</span>
              </div>
            </div>
          </aside>
        </div>

        <div className="sequence-grid">
          <section className="panel sequence-card">
            <h3><span className="seq-bullet seq-bullet-lime" /> Trade execution</h3>
            <dl className="sequence-kv">
              <div><dt>Session date</dt><dd className="mono">{trade.closedAt.slice(0, 10)}</dd></div>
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
            </dl>
          </section>
          <section className="panel sequence-card">
            <h3><span className="seq-bullet seq-bullet-blue" /> Trigger sequence</h3>
            <ol className="sequence-steps">
              {selectedReplay.signalTime != null && (
                <li>
                  <span className="seq-tag seq-tag-signal">SHIFT</span>
                  <span className="mono">{nyClock.format(selectedReplay.signalTime * 1000)} NY</span>
                  <span>{selectedReplay.barIntervalSeconds}s candle closed past confirmed swing</span>
                </li>
              )}
              <li>
                <span className="seq-tag seq-tag-entry">ENTRY</span>
                <span className="mono">{nyClock.format(selectedReplay.entryTime * 1000)} NY</span>
                <span>{selectedReplay.side === 'long' ? 'Long' : 'Short'} next-bar open @ {selectedReplay.pointMultiplier ? selectedReplay.entryPrice.toFixed(2) : `$${selectedReplay.entryPrice.toFixed(2)}`} (stop {selectedReplay.pointMultiplier ? selectedReplay.stopPrice.toFixed(2) : `$${selectedReplay.stopPrice.toFixed(2)}`})</span>
              </li>
              <li>
                <span className="seq-tag seq-tag-exit">EXIT</span>
                <span className="mono">{nyClock.format(selectedReplay.exitTime * 1000)} NY</span>
                <span>{exitLabels[selectedReplay.exitKind]} @ {selectedReplay.pointMultiplier ? selectedReplay.exitPrice.toFixed(2) : `$${selectedReplay.exitPrice.toFixed(2)}`} · {dollars(trade.netPnlCents)}</span>
              </li>
            </ol>
            {trade.reason && <p className="trade-focus-reason">{trade.reason}</p>}
          </section>
        </div>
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
      <div className="panel-header"><h2>Monte Carlo</h2></div>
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
      const p = strategy.parameters
      const isOpeningStruct = typeof p.triggerSeconds === 'number' && typeof p.stopMode === 'string'
      const source = run.historical ?? run.legacyQqq
      const engineName = source
        ? ({ 'primus-python': 'Primus Python', lumibot: 'LumiBot', lean: 'LEAN' } as Record<string, string>)[source.request.engine] ?? source.request.engine
        : 'Imported'
      const archiveShort = run.dataset.includes(' · ') ? run.dataset.split(' · ').slice(-1)[0] : run.dataset
      const dirLabel = p.direction === 'long_only' ? 'Long fades only' : p.direction === 'short_only' ? 'Short fades only' : 'Both (Long & Short)'
      const stopLabel = p.stopMode === 'structure_swing'
        ? `Recent ${p.triggerSeconds}s structure swing`
        : p.stopMode === 'morning_extreme'
          ? 'Morning extreme (09:30–signal)'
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
          ? `${p.targetRangePercent ?? 50}% of 10-min opening range`
          : p.targetMode === 'opening_open'
            ? '09:30 opening price'
            : `Nearest ${p.triggerSeconds}s swing`
      const trendVal = typeof p.maxMoveToRange === 'number' ? Math.round(p.maxMoveToRange * 1000) / 10 : null
      const contractCode = typeof p.contract === 'string' ? p.contract : 'MNQ'
      const mult = typeof p.pointMultiplier === 'number' ? p.pointMultiplier : (contractCode === 'NQ' ? 20 : 2)
      const feeUsdNum = typeof p.feeCentsPerContractPerSide === 'number' ? p.feeCentsPerContractPerSide / 100 : 0
      const slipTicks = typeof p.slippageTicksPerSide === 'number' ? p.slippageTicksPerSide : 0
      const tradedCnt = scopedSessions.filter((s) => s.outcome === 'traded').length
      const skippedCnt = scopedSessions.filter((s) => s.outcome === 'skipped').length
      const unavailCnt = scopedSessions.filter((s) => s.outcome === 'unavailable').length
      const filteredSessions = sessionFilter === 'all'
        ? scopedSessions
        : scopedSessions.filter((s) => s.outcome === sessionFilter)

      return <>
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
                  <div><dt>Opening bias</dt><dd>Fade 09:30–09:40 NY move</dd></div>
                  <div><dt>Trigger</dt><dd>{String(p.triggerSeconds)}s close past confirmed swing</dd></div>
                  <div><dt>Entry window</dt><dd className="mono">{String(p.entryStart ?? '09:40')}–{String(p.entryEnd ?? '09:45')} NY · 1/day</dd></div>
                  <div><dt>Direction</dt><dd>{dirLabel}</dd></div>
                  <div><dt>Trend-day filter</dt><dd>{trendVal != null ? `Skip if 10-min move > ${trendVal}% of range` : 'Off'}</dd></div>
                </dl>
              </div>

              <div className="rules-card">
                <h3><span className="seq-bullet seq-bullet-blue" /> 2. Stop, Target &amp; Exit</h3>
                <dl className="rules-kv">
                  <div><dt>Stop loss</dt><dd>{stopLabel}</dd></div>
                  <div><dt>Min stop rule</dt><dd>{minStopSummary}</dd></div>
                  <div><dt>Profit target</dt><dd>{targetLabel}</dd></div>
                  <div><dt>Time exit</dt><dd className="mono">{String(p.timedExit ?? '09:55')} NY (1st print in min)</dd></div>
                  <div><dt>Fill priority</dt><dd>1s OHLC · stop wins intrabar tie</dd></div>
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
                  <div><dt>Fees &amp; slippage</dt><dd className="mono">${feeUsdNum.toFixed(2)}/side · {slipTicks}t slip/side</dd></div>
                  <div><dt>Post-exit chart</dt><dd className="mono">+{String(p.postExitMinutes ?? 0)} min context</dd></div>
                </dl>
              </div>

              <div className="rules-card">
                <h3><span className="seq-bullet seq-bullet-blue" /> 4. Engine &amp; Data</h3>
                <dl className="rules-kv">
                  <div><dt>Engine</dt><dd>{engineName}</dd></div>
                  <div><dt>Archive</dt><dd className="mono rules-path" title={run.dataset}>{archiveShort}</dd></div>
                  <div><dt>Price data</dt><dd>{summary.dataInstrument ?? 'Unknown'}</dd></div>
                  <div><dt>Execution sizing</dt><dd>{summary.executionInstrument ?? 'Unknown'}</dd></div>
                  <div><dt>Rollover</dt><dd>CME quarterly H/M/U/Z (outrights only)</dd></div>
                  <div><dt>Lookahead checks</dt><dd className="mono tone-green">{typeof p.entryLookaheadChecks === 'number' ? `${p.entryLookaheadChecks.toLocaleString('en-US')} verified` : 'Verified'}</dd></div>
                  <div><dt>Coverage</dt><dd className="mono">{scopedStats.coveredSessions} covered · {scopedStats.unavailableSessions} unav</dd></div>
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
                <td className="num mono">{daily?.count ?? 0}</td>
                <td className={`num mono nowrap ${session.outcome !== 'unavailable' ? (cents > 0 ? 'tone-green' : cents < 0 ? 'tone-red' : '') : 'muted'}`}>
                  {session.outcome === 'unavailable' ? '—' : dollars(cents)}
                </td>
                <td className="panel-sub">{session.reason}</td>
              </tr>
            })}</tbody>
          </table></div>
          {filteredSessions.length > 400 && (
            <p className="panel-sub">Showing first 400 of {filteredSessions.length.toLocaleString('en-US')} sessions — pick a year or month above to narrow down.</p>
          )}
        </section>}
      </>
    })()}
  </>
}
