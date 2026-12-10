import { useEffect, useState } from 'react'
import { api } from '../api'
import { formatUsd } from '../format'
import type { BacktestSummary, SavedBacktest } from '../types'

function metrics(run: SavedBacktest): string[] {
  const daily = new Map<string, number>()
  let sumR = 0
  let measured = 0
  for (const trade of run.trades) {
    const day = trade.closedAt.slice(0, 10)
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

const labels = ['Dataset', 'Price data', 'Execution sizing', 'Selected months', 'P&L basis', 'Trades', 'P&L', 'Average P&L in R', 'Max drawdown',
  'Best 3 days’ share of positive daily P&L', 'Covered sessions', 'Unavailable sessions']

function settings(run: SavedBacktest): Record<string, unknown> {
  const snapshot = run.historical ?? run.legacyQqq
  return snapshot
    ? { strategyVersion: run.strategy.version, engine: snapshot.request.engine, ...snapshot.request.settings }
    : { strategyVersion: run.strategy.version, ...run.strategy.parameters }
}

const signed = (value: number, format: (value: number) => string) =>
  `${value > 0 ? '+' : ''}${format(value)}`

function display(value: unknown): string {
  return value == null ? '—' : String(value)
}

export function RunComparison({ run, runs }: { run: SavedBacktest; runs: BacktestSummary[] }) {
  const choices = runs.filter((item) => item.saved && item.id !== run.summary.id)
  const [id, setId] = useState('')
  const [baseline, setBaseline] = useState<SavedBacktest>()
  const [error, setError] = useState('')
  const available = choices.some((item) => item.id === id)

  useEffect(() => {
    if (!id || !available) return
    const controller = new AbortController()
    setError('')
    void api.getBacktest(id, controller.signal).then((data) => {
      if (!controller.signal.aborted) setBaseline(data)
    }).catch((failure: unknown) => {
      if (!controller.signal.aborted) setError(failure instanceof Error ? failure.message : 'Could not load baseline.')
    })
    return () => controller.abort()
  }, [id, available])

  const candidate = run.summary
  const base = available && baseline?.summary.id === id ? baseline : undefined
  const left = base && metrics(base)
  const right = metrics(run)
  const overlap = base && candidate.periodStart <= base.summary.periodEnd && base.summary.periodStart <= candidate.periodEnd
  const before = base ? settings(base) : {}
  const after = settings(run)
  const coverageKnown = !!base?.sessions.length && !!run.sessions.length
  const coveredDates = (item: SavedBacktest) => item.sessions.filter((session) => session.outcome !== 'unavailable')
    .map((session) => session.date).sort().join(',')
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
  const changed = [...new Set([...Object.keys(before), ...Object.keys(after)])]
    .filter((key) => key !== 'entryLookaheadChecks' && before[key] !== after[key])

  return <section className="panel" aria-label="Compare runs">
    <div className="panel-header"><h2>Compare runs</h2></div>
    <div className="field">
      <label htmlFor="baseline-run">Saved baseline</label>
      <select id="baseline-run" value={available ? id : ''} onChange={(event) => setId(event.target.value)}>
        <option value="">Select a saved run</option>
        {choices.map((item) => <option key={item.id} value={item.id}>
          {item.periodStart} – {item.periodEnd} · {item.strategyName} · {item.settingsLabel ?? item.id}
        </option>)}
      </select>
    </div>
    {!choices.length && <p className="panel-sub">Save a different run before comparing it with this one.</p>}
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
      {coverageKnown && coveredDates(base) !== coveredDates(run) &&
        <p className="panel-sub">The two runs cover different session dates.</p>}
      {sameArchive === false && <p className="panel-sub">These runs used different archives or different versions of an archive.</p>}
      {sameArchive === null && <p className="panel-sub">At least one run has no recorded archive fingerprint.</p>}
      <div className="table-wrap"><table className="data-table">
        <thead><tr><th>Metric</th><th>Baseline · {base.summary.periodStart} – {base.summary.periodEnd}</th>
          <th>Selected · {candidate.periodStart} – {candidate.periodEnd}</th><th>Selected − baseline</th></tr></thead>
        <tbody>{labels.map((label, index) => <tr key={label}><th scope="row">{label}</th>
          <td>{left[index]}</td><td>{right[index]}</td><td>{delta.get(label) ?? '—'}</td></tr>)}</tbody>
      </table></div>
      {!!changed.length && <details><summary>{changed.length} settings changed</summary>
        <div className="table-wrap"><table className="data-table">
          <thead><tr><th>Setting</th><th>Baseline</th><th>Selected</th></tr></thead>
          <tbody>{changed.map((key) => <tr key={key}><th scope="row">{key}</th>
            <td>{display(before[key])}</td><td>{display(after[key])}</td></tr>)}</tbody>
        </table></div>
      </details>}
      <p className="panel-sub">A negative drawdown delta means the selected run had less drawdown. R uses each trade’s initial stop risk.</p>
    </>}
  </section>
}
