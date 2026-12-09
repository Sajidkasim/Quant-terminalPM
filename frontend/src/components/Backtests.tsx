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
  StrategyCatalogEntry,
  StrategySnapshot,
} from '../types'
import { ConfirmModal, ModalFrame } from './Modals'
import { ChartCredit, EquityChart, TradeChart, exitLabels } from './BacktestCharts'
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
): number | null {
  if (typeof replayShares === 'number' && replayShares > 0) return replayShares
  const shares = typeof parameters.shares === 'number' ? parameters.shares : null
  const contracts = typeof parameters.contracts === 'number' ? parameters.contracts : null
  const pointValue = typeof parameters.pointValue === 'number'
    ? parameters.pointValue
    : (symbol.startsWith('NQ') ? 20 : null)
  return shares ?? (contracts && pointValue ? contracts * pointValue : null)
}

const dollars = (cents: number) => formatUsd(cents / 100)
const errorText = (error: unknown) => error instanceof Error ? error.message : 'The request could not be completed.'
const categoryLabels: Record<StrategyCatalogEntry['category'], string> = {
  mean_reversion: 'Mean Reversion',
  momentum: 'Momentum',
  breakout: 'Breakout',
  custom: 'Custom',
}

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
  const [runnerStrategyId, setRunnerStrategyId] = useState('qqq-opening-structure-shift-v1')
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

  const catalog = options?.strategies ?? []
  const activeRunnerStrategy = useMemo(
    () => catalog.find((item) => item.id === runnerStrategyId) ?? catalog.find((item) => item.runnable) ?? catalog[0],
    [catalog, runnerStrategyId],
  )

  const allRuns = useMemo(() => [...draftRuns, ...(savedRuns ?? [])], [draftRuns, savedRuns])
  const filteredDrafts = useMemo(
    () => (strategyFilter === 'all' ? draftRuns : draftRuns.filter((item) => item.strategyVersion === strategyFilter)),
    [draftRuns, strategyFilter],
  )
  const filteredSaved = useMemo(
    () => (strategyFilter === 'all' ? (savedRuns ?? []) : (savedRuns ?? []).filter((item) => item.strategyVersion === strategyFilter)),
    [savedRuns, strategyFilter],
  )
  const visibleRuns = useMemo(() => [...filteredDrafts, ...filteredSaved], [filteredDrafts, filteredSaved])
  const selectedSummary = allRuns.find((item) => item.id === selected)
  const isDraftSelected = selectedSummary ? !selectedSummary.saved : selected.startsWith('draft_')
  const batchId = selectedSummary?.batchId
  const months = useMemo(
    () => (batchId ? allRuns.filter((item) => item.batchId === batchId)
      .sort((a, b) => a.periodStart.localeCompare(b.periodStart)) : []),
    [allRuns, batchId],
  )
  const unsavedBatchMonths = useMemo(() => months.filter((item) => !item.saved), [months])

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

  function openRunnerForStrategy(strategyId: string) {
    setPreset(undefined)
    setRunnerStrategyId(strategyId)
    setSettingsOpen(true)
    window.requestAnimationFrame(() => {
      document.getElementById('backtest-settings')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
    })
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

  async function saveDraftBatch(targetBatchId: string) {
    setSavingId(`batch:${targetBatchId}`)
    setActionError('')
    try {
      const savedList = await api.saveBacktestDraftBatch(targetBatchId)
      const savedSummaries = savedList.map((item) => item.summary)
      setDraftRuns((items) => items.filter((item) => item.batchId !== targetBatchId))
      setSavedRuns((items) => [
        ...savedSummaries,
        ...(items ?? []).filter((item) => !savedSummaries.some((s) => s.id === item.id)),
      ])
      if (selectedSummary && !selectedSummary.saved && selectedSummary.batchId === targetBatchId) {
        const matched = savedList.find((item) => item.summary.periodStart === selectedSummary.periodStart) ?? savedList[0]
        if (matched) {
          setRun(matched)
          setSelected(matched.summary.id)
        }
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

  const busyAction = Boolean(savingId) || deleting

  return (
    <div className="view-stack backtests">
      <div className="view-header">
        <div>
          <h1>Backtests</h1>
          <p className="view-sub">Each strategy runs in its own Python module. Runs stay as unsaved drafts until you click Save.</p>
        </div>
        <div className="row-actions">
          <button type="button" className="btn btn-ghost btn-sm" onClick={() => setBlueprintOpen(true)}>Strategy spec</button>
          <button type="button" className="btn btn-ghost btn-sm" onClick={() => setImportOpen(true)}>Import CSV</button>
          <button
            type="button"
            className="btn btn-primary"
            aria-expanded={settingsOpen}
            aria-controls="backtest-settings"
            onClick={() => setSettingsOpen(!settingsOpen)}
          >
            {settingsOpen ? 'Hide Settings' : 'Run Backtest'}
          </button>
        </div>
      </div>

      <section className="panel" aria-label="Registered backtest strategies">
        <div className="panel-header">
          <div>
            <h2>Strategy engines ({catalog.length})</h2>
            <p className="panel-sub">
              Pick a strategy to run its own isolated bracket rules, or click <strong>Strategy spec</strong> when creating a new algo.
            </p>
          </div>
          {strategyFilter !== 'all' && (
            <button type="button" className="mini-chip mini-chip-active" onClick={() => setStrategyFilter('all')}>
              Showing: {catalog.find((s) => s.id === strategyFilter)?.shortName ?? strategyFilter} ×
            </button>
          )}
        </div>
        {optionsError && (
          <p className="form-error" role="alert">
            {optionsError}{' '}
            <button type="button" className="btn-link" onClick={() => setOptionsReload((v) => v + 1)}>Retry</button>
          </p>
        )}
        {!options && !optionsError && <p className="panel-sub" role="status">Loading registered strategies…</p>}
        {catalog.length > 0 && (
          <div className="strategy-catalog-list">
            {catalog.map((item) => {
              const savedCount = (savedRuns ?? []).filter((r) => r.strategyVersion === item.id).length
              const draftCount = draftRuns.filter((r) => r.strategyVersion === item.id).length
              const isFiltered = strategyFilter === item.id
              const isRunningTarget = settingsOpen && activeRunnerStrategy?.id === item.id
              return (
                <article key={item.id} className={`strategy-catalog-row${isRunningTarget ? ' strategy-catalog-row-active' : ''}`}>
                  <div className="strategy-catalog-main">
                    <div className="strategy-catalog-top">
                      <strong>{item.name}</strong>
                      <span className="status-pill status-pill-neutral">{categoryLabels[item.category]}</span>
                      <span className={`status-pill ${item.runnable ? 'status-pill-saved' : 'status-pill-muted'}`}>
                        {item.runnable ? 'Ready' : 'CLI script'}
                      </span>
                      <span className="mono panel-sub">{item.symbol}</span>
                    </div>
                    <p className="panel-sub">{item.summary}</p>
                    <dl className="strategy-rules-mini">
                      <div><dt>Entry</dt><dd>{item.entryModel}</dd></div>
                      <div><dt>Stop</dt><dd>{item.stopModel}</dd></div>
                      <div><dt>Target</dt><dd>{item.targetModel}</dd></div>
                    </dl>
                    <p className="strategy-catalog-meta mono">
                      {item.modulePath} · {item.datasetRequirement} · {savedCount} saved{draftCount ? ` · ${draftCount} unsaved draft${draftCount > 1 ? 's' : ''}` : ''}
                    </p>
                  </div>
                  <div className="strategy-catalog-actions">
                    {item.runnable ? (
                      <button
                        type="button"
                        className="btn btn-primary btn-sm"
                        onClick={() => openRunnerForStrategy(item.id)}
                      >
                        Run backtest
                      </button>
                    ) : (
                      <span className="panel-sub mono">CLI only</span>
                    )}
                    {(savedCount > 0 || draftCount > 0) && (
                      <button
                        type="button"
                        className={`btn btn-xs ${isFiltered ? 'btn-primary' : 'btn-ghost'}`}
                        onClick={() => setStrategyFilter(isFiltered ? 'all' : item.id)}
                      >
                        {isFiltered ? 'Show all runs' : `Filter (${savedCount + draftCount})`}
                      </button>
                    )}
                  </div>
                </article>
              )
            })}
          </div>
        )}
      </section>

      <BacktestSettings
        preset={preset}
        open={settingsOpen}
        strategy={activeRunnerStrategy}
        options={options}
        optionsError={optionsError}
        onRetryOptions={() => setOptionsReload((v) => v + 1)}
        onClose={() => setSettingsOpen(false)}
        onComplete={completed}
      />

      {(listError || detailError || actionError) && <div className="alert-strip alert-danger" role="alert">
        <span>{actionError || listError || detailError}</span>
        <button type="button" className="btn-link" onClick={() => { setActionError(''); setReload((value) => value + 1) }}>Retry</button>
      </div>}

      {!savedRuns && !listError && <p role="status">Loading runs…</p>}

      {savedRuns && allRuns.length === 0 && <section className="panel empty-panel">
        <h2>No backtests yet</h2>
        <p>Click <strong>Run backtest</strong> on a strategy above to preview a draft run, or import a historical trade CSV.</p>
        <button type="button" className="btn btn-primary" onClick={() => setImportOpen(true)}>Import results</button>
      </section>}

      {savedRuns && allRuns.length > 0 && (
        <>
          <div className="backtest-toolbar">
            <div className="field backtest-selector">
              <label htmlFor="saved-run">
                Run log ({filteredDrafts.length ? `${filteredDrafts.length} draft · ` : ''}{filteredSaved.length} saved)
              </label>
              <select id="saved-run" value={selected} onChange={(event) => { setDetailError(''); setActionError(''); setSelected(event.target.value) }}>
                {filteredDrafts.length > 0 && (
                  <optgroup label={`Unsaved drafts (${filteredDrafts.length})`}>
                    {filteredDrafts.map((item) => <option key={item.id} value={item.id}>
                      [DRAFT] {item.strategyName} · {item.periodStart} → {item.periodEnd}{item.settingsLabel ? ` · ${item.settingsLabel}` : ''} · {item.tradeCount} tr · {dollars(item.netPnlCents)}
                    </option>)}
                  </optgroup>
                )}
                {filteredSaved.length > 0 && (
                  <optgroup label={`Saved runs (${filteredSaved.length})`}>
                    {filteredSaved.map((item) => <option key={item.id} value={item.id}>
                      {item.strategyName} · {item.periodStart} → {item.periodEnd}{item.settingsLabel ? ` · ${item.settingsLabel}` : ''} · {item.tradeCount} tr · {dollars(item.netPnlCents)}
                    </option>)}
                  </optgroup>
                )}
              </select>
            </div>
            <div className="row-actions">
              {isDraftSelected && selectedSummary && (
                <button type="button" className="btn btn-primary btn-sm" disabled={busyAction}
                  onClick={() => void saveDraft(selectedSummary.id)}>
                  {savingId === selectedSummary.id ? 'Saving…' : 'Save run'}
                </button>
              )}
              {run?.summary.id === selected && run.trades.length > 0 && (
                <button type="button" className="btn btn-ghost btn-sm" onClick={exportCsv}>Export CSV</button>
              )}
              {isDraftSelected && selectedSummary ? (
                <>
                  <button type="button" className="btn btn-ghost-danger btn-sm" disabled={busyAction}
                    onClick={() => void discardDraft(selectedSummary.id)}>Discard</button>
                  {draftRuns.length > 1 && (
                    <button type="button" className="btn btn-ghost-danger btn-sm" disabled={busyAction}
                      onClick={() => void clearAllDrafts()}>Discard all ({draftRuns.length})</button>
                  )}
                </>
              ) : (
                <>
                  <button type="button" className="btn btn-ghost-danger btn-sm" disabled={busyAction}
                    onClick={() => { setDeleteError(''); setConfirmClear('one') }}>Delete run</button>
                  {savedRuns.length > 1 && (
                    <button type="button" className="btn btn-ghost-danger btn-sm" disabled={busyAction}
                      onClick={() => { setDeleteError(''); setConfirmClear('all') }}>Clear saved ({savedRuns.length})</button>
                  )}
                </>
              )}
            </div>
          </div>

          {!!months.length && <section className="panel" aria-label="Monthly comparison">
            <div className="panel-header">
              <div>
                <h2>Monthly comparison</h2>
                <p className="panel-sub">Same settings across these months. Drawdown uses closed trades after costs.</p>
              </div>
              {unsavedBatchMonths.length > 0 && batchId && (
                <button type="button" className="btn btn-primary btn-sm" disabled={busyAction}
                  onClick={() => void saveDraftBatch(batchId)}>
                  {savingId === `batch:${batchId}` ? 'Saving…' : `Save all unsaved (${unsavedBatchMonths.length})`}
                </button>
              )}
            </div>
            <div className="table-wrap"><table className="data-table">
              <thead><tr>
                <th scope="col">Month</th>
                <th scope="col">Status</th>
                <th scope="col">Trades</th>
                <th scope="col">Win rate</th>
                <th scope="col">Gross P&amp;L</th>
                <th scope="col">Net P&amp;L</th>
                <th scope="col">Net drawdown</th>
                <th scope="col">Coverage</th>
                {unsavedBatchMonths.length > 0 && <th scope="col" className="right">Action</th>}
              </tr></thead>
              <tbody>{months.map((item) => {
                const complete = (item.coveredSessions ?? 0) > 0
                return <tr key={item.id}>
                  <td><button type="button" className="btn-link" aria-pressed={item.id === selected}
                    onClick={() => setSelected(item.id)}>{monthLabel(item.periodStart.slice(0, 7))}</button></td>
                  <td>
                    <span className={`status-pill ${item.saved ? 'status-pill-saved' : 'status-pill-draft'}`}>
                      {item.saved ? 'Saved' : 'Draft'}
                    </span>
                  </td>
                  <td>{item.tradeCount}</td>
                  <td>{item.tradeCount && item.wins !== null ? `${(100 * item.wins / item.tradeCount).toFixed(1)}%` : '—'}</td>
                  <td>{complete ? moneyOrDash(item.grossPnlCents) : '—'}</td>
                  <td>{complete ? dollars(item.netPnlCents) : '—'}</td>
                  <td>{complete ? dollars(item.maxDrawdownCents) : '—'}</td>
                  <td>{item.coveredSessions ?? 0} covered{item.unavailableSessions ? ` · ${item.unavailableSessions} unavailable` : ''}</td>
                  {unsavedBatchMonths.length > 0 && (
                    <td className="right">
                      {!item.saved ? (
                        <button type="button" className="btn btn-ghost btn-xs" disabled={busyAction}
                          onClick={() => void saveDraft(item.id)}>
                          {savingId === item.id ? 'Saving…' : 'Save'}
                        </button>
                      ) : <span className="panel-sub">—</span>}
                    </td>
                  )}
                </tr>
              })}</tbody>
              {months.length > 1 && (() => {
                const totTrades = months.reduce((s, m) => s + m.tradeCount, 0)
                const totWins = months.reduce((s, m) => s + (m.wins ?? 0), 0)
                const hasGross = months.some((m) => m.grossPnlCents !== null)
                const totGross = months.reduce((s, m) => s + (m.grossPnlCents ?? 0), 0)
                const totNet = months.reduce((s, m) => s + m.netPnlCents, 0)
                const totCov = months.reduce((s, m) => s + (m.coveredSessions ?? 0), 0)
                const totUnav = months.reduce((s, m) => s + (m.unavailableSessions ?? 0), 0)
                const worstDd = Math.max(0, ...months.map((m) => m.maxDrawdownCents))
                return (
                  <tfoot>
                    <tr className="batch-total-row">
                      <td><strong>Total ({months.length} mo)</strong></td>
                      <td>—</td>
                      <td className="mono"><strong>{totTrades}</strong></td>
                      <td className="mono"><strong>{totTrades ? `${(100 * totWins / totTrades).toFixed(1)}%` : '—'}</strong></td>
                      <td className="mono"><strong>{hasGross ? dollars(totGross) : '—'}</strong></td>
                      <td className={`mono ${totNet > 0 ? 'tone-green' : totNet < 0 ? 'tone-red' : ''}`}><strong>{dollars(totNet)}</strong></td>
                      <td className="mono"><strong>{dollars(worstDd)} peak mo</strong></td>
                      <td>{totCov} covered{totUnav ? ` · ${totUnav} unav` : ''}</td>
                      {unsavedBatchMonths.length > 0 && <td />}
                    </tr>
                  </tfoot>
                )
              })()}
            </table></div>
          </section>}

          {run?.summary.id === selected ? (
            <>
              <div className="row-actions">
                <button type="button" className="btn btn-ghost" aria-expanded={compareOpen}
                  onClick={() => setCompareOpen(!compareOpen)}>Compare runs</button>
                {run.summary.saved && run.historical && <button type="button" className="btn btn-ghost"
                  onClick={() => {
                    if (!run.historical) return
                    setPreset({ ...run.historical })
                    setRunnerStrategyId(run.historical.request.strategy)
                    setSettingsOpen(true)
                    requestAnimationFrame(() => document.querySelector('#backtest-settings')?.scrollIntoView())
                  }}>Load saved settings</button>}
              </div>
              {compareOpen && <RunComparison key={selected} run={run} runs={allRuns} />}
              <RunDetails key={selected} run={run} onPlanBot={() => onPlanBot(run.summary)} />
            </>
          ) : !detailError && <p role="status">Loading run…</p>}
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

function RunDetails({ run, onPlanBot }: { run: SavedBacktest; onPlanBot: () => void }) {
  const [tab, setTab] = useState<RunTab>('performance')
  const [latest, setLatest] = useState(run.simulation)
  const [method, setMethod] = useState<SimulationMethod>(run.simulation?.method ?? 'trade-order-shuffle-v1')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [visible, setVisible] = useState(50)
  const [selectedTrade, setSelectedTrade] = useState(() => run.trades.findIndex((trade) => trade.replay))
  const [phase, setPhase] = useState({ entered: true, exited: true })
  const handlePhase = useCallback((next: { entered: boolean; exited: boolean }) => {
    setPhase((prev) => (prev.entered === next.entered && prev.exited === next.exited ? prev : next))
  }, [])
  const dailyTotals = useMemo(() => {
    const totals = new Map<string, { count: number; cents: number }>()
    for (const trade of run.trades) {
      const date = trade.closedAt.slice(0, 10)
      const daily = totals.get(date) ?? { count: 0, cents: 0 }
      totals.set(date, { count: daily.count + 1, cents: daily.cents + trade.netPnlCents })
    }
    return totals
  }, [run.trades])
  const simulation = latest?.method === method ? latest : null
  const { summary, strategy, metrics } = run
  const trade = run.trades[selectedTrade]
  const pnlLabel = run.pnlBasis === 'gross' ? 'Gross P&L' : run.pnlBasis === 'net' ? 'Net P&L' : 'Reported P&L'
  const winRate = summary.tradeCount ? `${(100 * metrics.wins / summary.tradeCount).toFixed(1)}%` : '—'
  const replayOptions = run.trades.flatMap((item, index) => item.replay ? [{ item, index }] : [])
  const replayPosition = replayOptions.findIndex((opt) => opt.index === selectedTrade)
  const selectedReplay = trade?.replay ?? null
  const selectedRisk = selectedReplay ? Math.abs(selectedReplay.entryPrice - selectedReplay.stopPrice) : 0
  const selectedReward = selectedReplay?.targetPrice != null ? Math.abs(selectedReplay.targetPrice - selectedReplay.entryPrice) : null
  const selectedPlannedR = selectedReward !== null && selectedRisk > 0 ? selectedReward / selectedRisk : null
  const selectedMult = trade ? tradeUnitMultiplier(strategy.parameters, trade.symbol, selectedReplay?.shares) : null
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
  const stopRisks = run.trades.flatMap(({ replay }) => replay?.shares
    ? [Math.abs(replay.entryPrice - replay.stopPrice) * replay.shares]
    : [])
  const minStopRisk = stopRisks.length > 0 ? Math.min(...stopRisks) : null
  const maxStopRisk = stopRisks.length > 0 ? Math.max(...stopRisks) : null
  const endingBalanceUsd = accountSizeUsd !== null ? accountSizeUsd + summary.netPnlCents / 100 : null
  const returnPct = accountSizeUsd !== null ? ((summary.netPnlCents / 100) / accountSizeUsd) * 100 : null
  const ddPct = accountSizeUsd !== null ? ((summary.maxDrawdownCents / 100) / accountSizeUsd) * 100 : null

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
    [['Win rate', winRate], ['W / L / Flat', `${metrics.wins} / ${metrics.losses} / ${metrics.breakeven}`]],
    [['Profit factor', ratio(metrics.profitFactor)], ['Average trade', moneyOrDash(metrics.averageTradeCents), metrics.averageTradeCents !== null ? (metrics.averageTradeCents > 0 ? 'tone-green' : metrics.averageTradeCents < 0 ? 'tone-red' : '') : '']],
    [['Average win', moneyOrDash(metrics.averageWinCents), 'tone-green'], ['Average loss', moneyOrDash(metrics.averageLossCents), 'tone-red']],
    [['Best trade', moneyOrDash(metrics.bestTradeCents), 'tone-green'], ['Worst trade', moneyOrDash(metrics.worstTradeCents), 'tone-red']],
    [['Sharpe', ratio(metrics.sharpe)], ['Sortino', ratio(metrics.sortino)]],
    [['Gross gains', dollars(metrics.positivePnlCents), 'tone-green'], ['Trade losses', dollars(-metrics.negativePnlCents), metrics.negativePnlCents > 0 ? 'tone-red' : '']],
  ]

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
    <section className="panel backtest-summary" aria-label="Run results">
      <div className="panel-header">
        <div>
          <div className="strategy-catalog-top">
            <h2>{strategy.name}</h2>
            <span className={`status-pill ${summary.saved ? 'status-pill-saved' : 'status-pill-draft'}`}>
              {summary.saved ? 'Saved' : 'Draft'}
            </span>
          </div>
          <p className="panel-sub">
            {summary.periodStart} to {summary.periodEnd} · {summary.tradeCount} closed trades
            {summary.settingsLabel ? ` · ${summary.settingsLabel}` : ''}
          </p>
        </div>
        <button
          type="button"
          className="btn btn-ghost"
          disabled={!summary.saved}
          title={summary.saved ? undefined : 'Save this run first before planning a bot setup'}
          onClick={onPlanBot}
        >
          Plan Bot Setup
        </button>
      </div>
      {run.historical?.request.strategy === 'qqq-opening-structure-shift-v1' &&
        <p className="panel-sub">QQQ research proxy · U.S. equity shares · simulated QQQ fills and costs</p>}
      {run.pnlBasis === 'gross' && <p className="backtest-basis">Before fees and slippage</p>}
      <dl className="backtest-metrics backtest-key-metrics">
        <div>
          <dt>{pnlLabel}</dt>
          <dd className={summary.netPnlCents < 0 ? 'tone-red' : summary.netPnlCents > 0 ? 'tone-green' : ''}>
            {dollars(summary.netPnlCents)}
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
              {formatUsd(riskBudgetUsd)} risk budget ({riskPercent}%)
            </span>
            {minStopRisk !== null && maxStopRisk !== null && <span className="metric-sub mono">
              {Math.abs(maxStopRisk - minStopRisk) < 0.005
                ? `${formatUsd(minStopRisk)} sized stop risk`
                : `${formatUsd(minStopRisk)} to ${formatUsd(maxStopRisk)} sized stop risk`}
            </span>}
          </div>
        ) : null}
        <div>
          <dt>Max closed-trade drawdown</dt>
          <dd>{dollars(summary.maxDrawdownCents)}</dd>
          {ddPct !== null && <span className="metric-sub mono">{ddPct.toFixed(2)}% of account</span>}
        </div>
        <div>
          <dt>Win rate</dt>
          <dd>{winRate}</dd>
          {accountSizeUsd !== null && (
            <span className="metric-sub mono">{metrics.wins}W / {metrics.losses}L · Sharpe {ratio(metrics.sharpe)}</span>
          )}
        </div>
        {accountSizeUsd === null && <div><dt>Sharpe</dt><dd>{ratio(metrics.sharpe)}</dd></div>}
      </dl>
      <p className="panel-sub">
        {run.sessions.length ? `${metrics.coveredSessions} covered sessions · ${metrics.skippedSessions} valid skips · ${metrics.unavailableSessions} unavailable`
          : 'Session coverage unavailable. Daily risk ratios require a coverage log.'}
      </p>
    </section>

    <div className="filter-bar research-tabs" role="group" aria-label="Run view">
      {tabs.map(([key, label]) => <button type="button" key={key} aria-pressed={tab === key}
        className={`filter-pill${tab === key ? ' filter-pill-active' : ''}`} onClick={() => setTab(key)}>{label}</button>)}
    </div>

    {tab === 'performance' && <>
      <div className="chart-workbench">
        <EquityChart trades={run.trades} startingBalanceUsd={accountSizeUsd} />
        <aside className="telemetry-rail" aria-label="Trade statistics">
          {statPairs.map(([left, right], idx) => (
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
          ))}
        </aside>
      </div>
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
            <TradeChart key={`${summary.id}-${selectedTrade}`} replay={selectedReplay} onPlaybackPhase={handlePhase} />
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
                <span className="telemetry-val mono">{phase.entered ? `$${selectedReplay.entryPrice.toFixed(2)}` : '—'}</span>
              </div>
              <div>
                <span className="telemetry-label">Exit price</span>
                <span className="telemetry-val mono">{phase.exited ? `$${selectedReplay.exitPrice.toFixed(2)}` : '—'}</span>
              </div>
            </div>
            <div className="telemetry-tile">
              <div>
                <span className="telemetry-label">Stop loss</span>
                <span className="telemetry-val mono tone-red">{phase.entered ? `$${selectedReplay.stopPrice.toFixed(2)}` : '—'}</span>
              </div>
              <div>
                <span className="telemetry-label">{selectedTotalRisk !== null && selectedReplay.shares ? 'Planned risk' : 'Risk / share'}</span>
                <span className="telemetry-val mono">
                  {selectedTotalRisk !== null && selectedReplay.shares
                    ? formatUsd(selectedTotalRisk)
                    : `$${selectedRisk.toFixed(2)}`}
                </span>
              </div>
            </div>
            <div className="telemetry-tile">
              <div>
                <span className="telemetry-label">Target</span>
                <span className="telemetry-val mono tone-green">
                  {selectedReplay.targetPrice != null ? (phase.entered ? `$${selectedReplay.targetPrice.toFixed(2)}` : '—') : 'None'}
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
                {selectedReplay.shares ? `${selectedReplay.shares.toLocaleString('en-US')} sh ($${selectedRisk.toFixed(2)}/sh stop)` : `${selectedMult ?? '—'} sh`}
              </dd></div>
              {selectedReplay.shares && <div><dt>Opening position value</dt><dd className="mono">
                {formatUsd(selectedReplay.entryPrice * selectedReplay.shares)}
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
                <span>{selectedReplay.side === 'long' ? 'Long' : 'Short'} next-bar open @ ${selectedReplay.entryPrice.toFixed(2)} (stop ${selectedReplay.stopPrice.toFixed(2)})</span>
              </li>
              <li>
                <span className="seq-tag seq-tag-exit">EXIT</span>
                <span className="mono">{nyClock.format(selectedReplay.exitTime * 1000)} NY</span>
                <span>{exitLabels[selectedReplay.exitKind]} @ ${selectedReplay.exitPrice.toFixed(2)} · {dollars(trade.netPnlCents)}</span>
              </li>
            </ol>
            {trade.reason && <p className="trade-focus-reason">{trade.reason}</p>}
          </section>
        </div>
      </>}
      <section className="panel">
        <div className="panel-header">
          <div>
            <h2>Closed trades ({run.trades.length})</h2>
            {!!replayOptions.length && <p className="panel-sub">Click any trade row to load it in the replay chart above.</p>}
          </div>
        </div>
        {run.trades.length ? <>
          {!replayOptions.length && <p className="panel-sub">This run has a trade log. Candle replay requires saved market bars and fill prices.</p>}
          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th scope="col">Closed (UTC)</th>
                  <th scope="col">Symbol</th>
                  {!!replayOptions.length && <th scope="col" className="num">Size</th>}
                  {!!replayOptions.length && <th scope="col" className="num">Entry → Exit</th>}
                  {!!replayOptions.length && <th scope="col" className="num">Stop / Risk</th>}
                  {!!replayOptions.length && <th scope="col" className="num">Net R</th>}
                  <th scope="col" className="num">{pnlLabel}</th>
                  <th scope="col">Reason</th>
                  {!!replayOptions.length && <th scope="col" className="right">Replay</th>}
                </tr>
              </thead>
              <tbody>{run.trades.slice(0, visible).map((item, index) => {
                const rep = item.replay
                const unitMultiplier = tradeUnitMultiplier(strategy.parameters, item.symbol, rep?.shares)
                const riskPerUnit = rep ? Math.abs(rep.entryPrice - rep.stopPrice) : 0
                const totalRiskUsd = unitMultiplier && riskPerUnit > 0 ? riskPerUnit * unitMultiplier : null
                const netR = totalRiskUsd ? (item.netPnlCents / 100) / totalRiskUsd : null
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
                    {item.symbol || '—'}
                    {rep && <span className={`cell-sub ${rep.side === 'long' ? 'tone-green' : 'tone-red'}`}> {rep.side.toUpperCase()}</span>}
                  </td>
                  {!!replayOptions.length && <td className="num mono nowrap">
                    {rep?.shares ? `${rep.shares.toLocaleString('en-US')} sh` : unitMultiplier ? `${unitMultiplier} sh` : '—'}
                  </td>}
                  {!!replayOptions.length && <td className="num mono nowrap">
                    {rep ? `${rep.entryPrice.toFixed(2)} → ${rep.exitPrice.toFixed(2)}` : '—'}
                  </td>}
                  {!!replayOptions.length && <td className="num mono nowrap">
                    {rep
                      ? totalRiskUsd && (rep.shares ?? 0) > 1
                        ? `${rep.stopPrice.toFixed(2)} (${formatUsd(totalRiskUsd)})`
                        : `${rep.stopPrice.toFixed(2)} ($${riskPerUnit.toFixed(2)})`
                      : '—'}
                  </td>}
                  {!!replayOptions.length && <td className={`num mono nowrap ${netR !== null ? (netR > 0 ? 'tone-green' : netR < 0 ? 'tone-red' : '') : 'muted'}`}>
                    {netR !== null ? `${netR >= 0 ? '+' : ''}${netR.toFixed(2)}R` : '—'}
                  </td>}
                  <td className={`num mono nowrap ${item.netPnlCents > 0 ? 'tone-green' : item.netPnlCents < 0 ? 'tone-red' : ''}`}>{dollars(item.netPnlCents)}</td>
                  <td>{item.reason || '—'}</td>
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
          {visible < run.trades.length && <button className="btn btn-ghost" type="button" onClick={() => setVisible((count) => count + 50)}>Show 50 more</button>}
        </> : <p className="panel-sub">This run recorded no closed trades.</p>}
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
      {simulation && <div className="simulation-result" aria-live="polite">
        <p className="panel-sub">{simulation.trials.toLocaleString()} trials · Seed {simulation.seed}{simulation.blockSessions && ` · ${simulation.blockSessions} sessions per block`}</p>
        <dl className="backtest-metrics backtest-key-metrics">
          <div><dt>Historical drawdown</dt><dd>{dollars(summary.maxDrawdownCents)}</dd></div>
          <div><dt>Median sampled</dt><dd>{dollars(simulation.medianDrawdownCents)}</dd></div>
          <div><dt>95th percentile</dt><dd>{dollars(simulation.p95DrawdownCents)}</dd></div>
          <div><dt>Worst sampled</dt><dd>{dollars(simulation.worstSampledDrawdownCents)}</dd></div>
        </dl>
        {simulation.medianEndingPnlCents != null && <dl className="backtest-metrics backtest-key-metrics">
          <div><dt>Ending P&amp;L · 5th percentile</dt><dd>{moneyOrDash(simulation.p05EndingPnlCents)}</dd></div>
          <div><dt>Median ending P&amp;L</dt><dd>{dollars(simulation.medianEndingPnlCents)}</dd></div>
          <div><dt>Ending P&amp;L · 95th percentile</dt><dd>{moneyOrDash(simulation.p95EndingPnlCents)}</dd></div>
        </dl>}
        <h3 className="parameter-heading">Drawdown distribution</h3>
        <ul className="drawdown-bins">
          {simulation.bins.map((bin) => <li key={bin.fromCents}>
            <span>{dollars(bin.fromCents)}{bin.toCents > bin.fromCents && ` – ${dollars(bin.toCents)}`}</span>
            <meter min={0} max={simulation.trials} value={bin.count} aria-label="Trials in range" />
            <span>{bin.count}</span>
          </li>)}
        </ul>
        <p className="panel-sub">{simulation.method === 'trade-order-shuffle-v1' ? 'Trade shuffling breaks historical loss clustering.' : 'Blocks preserve the order of trades within each block and stop at known coverage gaps.'} Both estimates use this historical sample.</p>
      </div>}
    </section>}

    {tab === 'settings' && <>
      <section className="panel">
        <div className="panel-header"><h2>Strategy &amp; settings</h2></div>
        <dl className="run-settings">
          <div><dt>Strategy version</dt><dd>{strategy.version}</dd></div>
          {run.historical && <div><dt>Engine</dt><dd>{({ 'primus-python': 'Primus Python', lumibot: 'LumiBot', lean: 'LEAN' } as Record<string, string>)[run.historical.request.engine] ?? run.historical.request.engine}</dd></div>}
          <div><dt>Data and contracts</dt><dd>{run.dataset}</dd></div>
          <div><dt>Rules</dt><dd>{strategy.rules}</dd></div>
          <div><dt>Execution and costs</dt><dd>{run.executionNotes}</dd></div>
        </dl>
        <h3 className="parameter-heading">Parameters</h3>
        {Object.entries(strategy.parameters).length ? <dl className="param-grid">
          {Object.entries(strategy.parameters).map(([name, value]) => <div key={name}><dt>{name}</dt><dd>{String(value)}</dd></div>)}
        </dl> : <p className="panel-sub">No parameters recorded for this run.</p>}
      </section>
      {!!run.sessions.length && <section className="panel">
        <div className="panel-header"><h2>Daily replay report</h2></div>
        <p className="panel-sub">Historical simulations. Broker fills and live feed status require an NQ shadow connection.</p>
        <div className="table-wrap"><table className="data-table">
          <thead><tr><th scope="col">Date</th><th scope="col">Outcome</th><th scope="col">Trades</th><th scope="col">Simulated P&amp;L</th><th scope="col">Reason</th></tr></thead>
          <tbody>{run.sessions.map((session) => {
            const daily = dailyTotals.get(session.date)
            return <tr key={session.date}>
              <td>{session.date}</td><td>{session.outcome}</td><td>{daily?.count ?? 0}</td>
              <td>{session.outcome === 'unavailable' ? '—' : dollars(daily?.cents ?? 0)}</td>
              <td>{session.reason}</td>
            </tr>
          })}</tbody>
        </table></div>
      </section>}
    </>}
  </>
}
