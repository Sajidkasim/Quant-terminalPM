import { useEffect, useMemo, useState } from 'react'
import { api } from '../api'
import { changedSettings, compareSessions, comparisonSummary, isCovered, runSettings, settingLabel, type SessionChange } from '../backtestResearch'
import { formatEntryConfirmation, formatUsd } from '../format'
import type { BacktestSummary, SavedBacktest, TradeReplay } from '../types'
import { TradeChart, exitLabels } from './BacktestCharts'
import { ModalFrame } from './Modals'

type ReplaySelection = { run: SavedBacktest; index: number; date: string; side: 'Baseline' | 'Selected' }

function ComparisonReplay({ selection, onClose }: { selection: ReplaySelection; onClose: () => void }) {
  const { run, index, date, side } = selection
  const [replay, setReplay] = useState<TradeReplay>()
  const [error, setError] = useState('')
  useEffect(() => {
    const controller = new AbortController()
    const load = run.summary.saved ? api.getBacktestTradeReplay : api.getBacktestDraftTradeReplay
    void load(run.summary.id, index, controller.signal).then((data) => {
      if (!controller.signal.aborted) setReplay(data)
    }).catch((failure: unknown) => {
      if (!controller.signal.aborted) setError(failure instanceof Error ? failure.message : 'Could not load candles.')
    })
    return () => controller.abort()
  }, [run, index])
  return <ModalFrame title={`${side} replay · ${date} NY`} subtitle={run.summary.strategyName} onClose={onClose}>
    {error ? <p className="form-error" role="alert">{error}</p>
      : replay ? <TradeChart replay={replay} netPnlCents={run.trades[index].netPnlCents}
          htfTimeframes={run.historical && 'keyMinutes' in run.historical.request.settings ? {
            keyMinutes: run.historical.request.settings.keyMinutes,
            structureMinutes: run.historical.request.settings.structureMinutes,
            entryMinutes: run.historical.request.settings.entryMinutes,
          } : undefined} />
      : <p role="status">Loading candles…</p>}
  </ModalFrame>
}

function metrics(run: SavedBacktest): string[] {
  const daily = new Map<string, number>()
  let sumR = 0
  let measured = 0
  for (const trade of run.trades) {
    const day = (trade.sessionDate ?? trade.closedAt).slice(0, 10)
    daily.set(day, (daily.get(day) ?? 0) + trade.netPnlCents)
    const replay = trade.replay
    if (!replay?.shares) continue
    const risk = Math.abs(replay.entryPrice - replay.stopPrice) * replay.shares * (replay.pointMultiplier ?? 1)
    if (risk <= 0) continue
    measured += 1
    sumR += trade.netPnlCents / 100 / risk
  }
  const { summary } = run
  const positiveDays = [...daily.values()].filter((net) => net > 0).sort((a, b) => b - a)
  const positiveTotal = positiveDays.reduce((total, value) => total + value, 0)
  const bestThree = positiveDays.slice(0, 3).reduce((total, value) => total + value, 0)
  return [
    run.dataset, summary.dataInstrument ?? 'Unknown', summary.executionInstrument ?? 'Unknown',
    summary.selectedMonths == null ? '—' : String(summary.selectedMonths), run.pnlBasis, String(summary.tradeCount), formatUsd(summary.netPnlCents / 100),
    measured && measured === run.trades.length ? `${(sumR / measured).toFixed(3)}R` : '—',
    formatUsd(summary.maxDrawdownCents / 100),
    positiveTotal ? `${(100 * bestThree / positiveTotal).toFixed(1)}%` : '—',
    run.sessions.length ? String(run.metrics.coveredSessions) : "—",
    run.sessions.length ? String(run.metrics.unavailableSessions) : "—",
  ]
}

const labels = ['Dataset', 'Price data', 'Sizing & costs', 'Selected months', 'P&L basis', 'Trades', 'P&L', 'Average P&L in R', 'Max drawdown',
  'Best 3 days’ share of positive daily P&L', 'Covered sessions', 'Unavailable sessions']

const signed = (value: number, format: (value: number) => string) =>
  `${value > 0 ? '+' : ''}${format(value)}`
const usd = (cents: number) => formatUsd(cents / 100)
const statusLabels = { traded: 'Traded', skipped: 'Covered · no trade', unavailable: 'Data unavailable', unrecorded: 'Untested / no record' }
const nyClock = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'America/New_York', hour: '2-digit', minute: '2-digit', second: '2-digit',
})

function SessionCell({ session, run, date, side, onReplay }: {
  session: SessionChange['baseline']; run: SavedBacktest; date: string; side: ReplaySelection['side'];
  onReplay: (selection: ReplaySelection) => void
}) {
  return <td>
    <span>{statusLabels[session.status]}</span>
    {isCovered(session.status) && <strong className="comparison-cell-pnl">{usd(session.pnlCents)}</strong>}
    {session.trades.map(({ index, trade }, position) => trade.replay && <div className="comparison-trade" key={index}>
      <span className="panel-sub">{trade.replay.side} · {trade.replay.shares ?? '—'} × {trade.replay.entryPrice.toFixed(2)} → {trade.replay.exitPrice.toFixed(2)}</span>
      <span className="panel-sub">{nyClock.format((trade.replay.modeledEntryAt ?? trade.replay.entryTime) * 1000)} → {nyClock.format(new Date(trade.closedAt))} · {trade.replay.htf?.weekendExit ? 'Weekend cutoff' : exitLabels[trade.replay.exitKind]}</span>
      <button type="button" className="btn-link comparison-replay-link"
        aria-label={`${side} replay for ${date}${session.trades.length > 1 ? `, trade ${position + 1}` : ''}`}
        onClick={() => onReplay({ run, index, date, side })}>
        {session.trades.length > 1 ? `Replay ${position + 1}` : 'Replay'}
      </button>
    </div>)}
  </td>
}

function display(value: unknown): string {
  return value === undefined ? 'Unknown' : value === null ? 'Off' : String(value)
}

export function RunComparison({ run, runs, id, baseline, error, onBaseline, onSwap }: {
  run: SavedBacktest; runs: BacktestSummary[]; id: string;
  baseline?: SavedBacktest; error: string;
  onBaseline: (id: string) => void; onSwap: (baselineId: string) => void
}) {
  const choices = runs.filter((item) => item.id !== run.summary.id)
  const [inspection, setInspection] = useState<ReplaySelection>()
  const [filter, setFilter] = useState<'all' | SessionChange['kind']>('all')
  const [rowLimit, setRowLimit] = useState(30)
  const available = choices.some((item) => item.id === id)

  const candidate = run.summary
  const base = available && baseline?.summary.id === id ? baseline : undefined
  const sessions = useMemo(() => base ? compareSessions(base, run) : undefined, [base, run])
  const left = base && metrics(base)
  const right = metrics(run)
  const overlap = base && candidate.periodStart <= base.summary.periodEnd && base.summary.periodStart <= candidate.periodEnd
  const before = base ? runSettings(base) : {}
  const after = runSettings(run)
  const coverageKnown = !!base?.sessions.length && !!run.sessions.length
  const baselineArchive = base?.historical ?? base?.legacyQqq
  const candidateArchive = run.historical ?? run.legacyQqq
  const sameArchive = baselineArchive && candidateArchive
    ? baselineArchive.request.datasetId === candidateArchive.request.datasetId
      && baselineArchive.archiveModifiedAt === candidateArchive.archiveModifiedAt
      && baselineArchive.archiveSizeBytes === candidateArchive.archiveSizeBytes
    : null
  const comparableBasis = !!base && base.pnlBasis === run.pnlBasis && run.pnlBasis !== 'unknown'
  const delta = new Map<string, string>()
  if (base) {
    delta.set('Trades', signed(candidate.tradeCount - base.summary.tradeCount, String))
    if (comparableBasis) {
      delta.set('P&L', signed((candidate.netPnlCents - base.summary.netPnlCents) / 100, formatUsd))
      delta.set('Max drawdown', signed((candidate.maxDrawdownCents - base.summary.maxDrawdownCents) / 100, formatUsd))
    }
    if (coverageKnown) {
      delta.set('Covered sessions', signed(run.metrics.coveredSessions - base.metrics.coveredSessions, String))
      delta.set('Unavailable sessions', signed(run.metrics.unavailableSessions - base.metrics.unavailableSessions, String))
    }
  }
  const changed = changedSettings(before, after)
  const visible = !sessions ? [] : filter === 'all' ? sessions.changed : sessions.rows.filter(row => row.kind === filter)
  const filters = [['all', 'Changed'], ['gained', 'Gained'], ['lost', 'Lost'], ['fills', 'Fills / exits'],
    ['pnl', 'P&L only'], ['coverage', 'Coverage gaps']] as const

  return <section className="panel" aria-label="Compare runs">
    <div className="panel-header"><h2>Compare runs</h2>
      {base && <button className="btn btn-ghost btn-xs" type="button" onClick={() => onSwap(base.summary.id)}>Swap runs</button>}
    </div>
    <div className="field">
      <label htmlFor="baseline-run">Comparison baseline</label>
      <select id="baseline-run" value={available ? id : ''} onChange={(event) => { setRowLimit(30); setFilter('all'); onBaseline(event.target.value) }}>
        <option value="">Select a draft or saved run</option>
        {choices.map((item) => <option key={item.id} value={item.id}>
          {item.saved ? 'Saved' : 'Draft'} · {item.tradeCount} {item.tradeCount === 1 ? 'trade' : 'trades'} · {formatUsd(item.netPnlCents / 100)} · {item.periodStart} – {item.periodEnd} · {item.strategyName} · {item.settingsLabel?.replace('trend≤', 'move/range ≤ ') ?? item.id}
        </option>)}
      </select>
    </div>
    {!choices.length && <p className="panel-sub">A second run is needed for comparison.</p>}
    {error && <p className="form-error" role="alert">{error}</p>}
    {available && !base && !error && <p role="status">Loading baseline…</p>}
    {base && left && <>
      <p className="panel-sub">{overlap
        ? 'These date ranges overlap.'
        : 'Date ranges are separate. Check that the candidate dates were held out during development.'}</p>
      {(base.summary.dataInstrument !== candidate.dataInstrument ||
        base.summary.executionInstrument !== candidate.executionInstrument) &&
        <p className="panel-sub">These runs used different price instruments or execution sizing.</p>}
      {!comparableBasis && <p className="panel-sub">P&amp;L deltas require the same known cost basis.</p>}
      {!coverageKnown && <p className="panel-sub">At least one run has no session coverage log.</p>}
      {coverageKnown && !!sessions && (sessions.baselineOnly > 0 || sessions.selectedOnly > 0) &&
        <p className="panel-sub">The two runs cover different session dates.</p>}
      {sameArchive === false && <p className="panel-sub">These runs used different archives or different versions of an archive.</p>}
      {sameArchive === null && <p className="panel-sub">At least one run has no recorded archive fingerprint.</p>}
      {sessions && coverageKnown && <div className="comparison-recap" role="status">
        {comparisonSummary(sessions).map(line => <p key={line}>{line}</p>)}
      </div>}
      <details className="desk-details"><summary>Full-run metrics and coverage</summary>
      <div className="table-wrap"><table className="data-table">
        <thead><tr><th>Metric</th><th>Baseline · {base.summary.periodStart} – {base.summary.periodEnd}</th>
          <th>Selected · {candidate.periodStart} – {candidate.periodEnd}</th><th>Selected − baseline</th></tr></thead>
        <tbody>{labels.map((label, index) => <tr key={label}><th scope="row">{label}</th>
          <td>{left[index]}</td><td>{right[index]}</td><td>{delta.get(label) ?? '—'}</td></tr>)}</tbody>
      </table></div>
      </details>
      {!!changed.length && <details className="desk-details" open><summary>{changed.length} {changed.length === 1 ? 'setting' : 'settings'} changed</summary>
        <div className="table-wrap"><table className="data-table">
          <thead><tr><th>Setting</th><th>Baseline</th><th>Selected</th></tr></thead>
          <tbody>{changed.map((key) => {
            const confirmation = key === 'entryConfirmation'
            const format = confirmation ? formatEntryConfirmation : display
            return <tr key={key}><th scope="row">{settingLabel(key)}</th>
              <td>{format(before[key])}</td><td>{format(after[key])}</td></tr>
          })}</tbody>
        </table></div>
      </details>}
      {sessions && <section aria-label="Changed New York sessions" className="comparison-sessions">
        <h3>{coverageKnown ? 'Session changes' : 'Recorded trade differences'} · New York</h3>
        <div className="filter-bar" role="group" aria-label="Session differences">
          {filters.map(([key, label]) => {
            const count = key === 'all' ? sessions.changed.length : sessions.rows.filter(row => row.kind === key).length
            return <button key={key} type="button" aria-pressed={key === filter}
              className={`filter-pill${filter === key ? ' filter-pill-active' : ''}`}
              onClick={() => { setFilter(key); setRowLimit(30) }}>{label} ({count})</button>
          })}
        </div>
        {filter === 'coverage' && <p className="panel-sub">Missing or untested dates have no like-for-like delta. Contributions count only the recorded side toward the full-run difference.</p>}
        {visible.length ? <div className="table-wrap"><table className="data-table">
          <thead><tr><th>Session (NY)</th><th>Change</th><th>Baseline</th><th>Selected</th><th>{filter === 'coverage' ? 'Contribution' : 'Selected − baseline'}</th></tr></thead>
          <tbody>{visible.slice(0, rowLimit).map((row) => <tr key={row.date}>
            <th scope="row" className="mono">{row.date}</th><td>{row.change}</td>
            <SessionCell session={row.baseline} run={base} date={row.date} side="Baseline" onReplay={setInspection} />
            <SessionCell session={row.selected} run={run} date={row.date} side="Selected" onReplay={setInspection} />
            <td className="mono">{row.kind === 'coverage' && comparableBasis && (isCovered(row.baseline.status) || isCovered(row.selected.status))
              ? signed(row.selected.pnlCents - row.baseline.pnlCents, usd)
              : row.deltaCents === null ? '—' : signed(row.deltaCents, usd)}</td>
          </tr>)}</tbody>
        </table></div> : <p className="panel-sub">No dates in this category.</p>}
        {visible.length > rowLimit && <button type="button" className="btn btn-ghost btn-xs" onClick={() => setRowLimit((value) => value + 30)}>Show more sessions</button>}
      </section>}
      <p className="panel-sub">A negative drawdown delta means the selected run had less drawdown. R uses each trade’s initial stop risk.</p>
    </>}
    {inspection && <ComparisonReplay selection={inspection} onClose={() => setInspection(undefined)} />}
  </section>
}
