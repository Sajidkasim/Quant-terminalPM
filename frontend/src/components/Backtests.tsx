import { useCallback, useEffect, useState, type FormEvent } from 'react'
import { api } from '../api'
import { formatUsd, formatUtcDateTime } from '../format'
import type { BacktestSummary, DataSource, SavedBacktest, Strategy, StrategySnapshot } from '../types'
import { ModalFrame } from './Modals'
import { ChartCredit, EquityChart, TradeChart } from './BacktestCharts'
import { BacktestSettings, monthLabel } from './BacktestSettings'

const dollars = (cents: number) => formatUsd(cents / 100)
const errorText = (error: unknown) => error instanceof Error ? error.message : 'The request could not be completed.'

export function Backtests({ strategies, datasets, initialRunId, initialStrategy, onPlanBot }: {
  strategies: Strategy[]
  datasets: DataSource[]
  initialRunId?: string
  initialStrategy?: Strategy
  onPlanBot: (run: BacktestSummary) => void
}) {
  const [runs, setRuns] = useState<BacktestSummary[]>()
  const [selected, setSelected] = useState(initialRunId ?? '')
  const [run, setRun] = useState<SavedBacktest>()
  const [listError, setListError] = useState('')
  const [detailError, setDetailError] = useState('')
  const [reload, setReload] = useState(0)
  const [importOpen, setImportOpen] = useState(Boolean(initialStrategy))
  const [settingsOpen, setSettingsOpen] = useState(() => Boolean(sessionStorage.getItem('primus-active-replay')))
  const batchId = runs?.find((item) => item.id === selected)?.batchId
  const months = batchId ? runs?.filter((item) => item.batchId === batchId)
    .sort((a, b) => a.periodStart.localeCompare(b.periodStart)) ?? [] : []

  const completed = useCallback((results: BacktestSummary[]) => {
    if (!results.length) return
    setRuns((items) => [...results, ...(items ?? []).filter((item) => !results.some((result) => result.id === item.id))])
    setSelected(results[0].id)
    setSettingsOpen(false)
    setReload((value) => value + 1)
  }, [])

  useEffect(() => {
    const controller = new AbortController()
    setListError('')
    void api.listBacktests(controller.signal).then((items) => {
      if (controller.signal.aborted) return
      setRuns(items)
      setSelected((id) => items.some((item) => item.id === id) ? id : items[0]?.id || '')
    }).catch((error) => {
      if (!controller.signal.aborted) setListError(errorText(error))
    })
    return () => controller.abort()
  }, [reload])

  useEffect(() => {
    if (!selected) return
    const controller = new AbortController()
    setDetailError('')
    void api.getBacktest(selected, controller.signal).then((item) => {
      if (!controller.signal.aborted) setRun(item)
    }).catch((error) => {
      if (!controller.signal.aborted) setDetailError(errorText(error))
    })
    return () => controller.abort()
  }, [selected, reload])

  function imported(item: SavedBacktest) {
    setRuns((items) => [item.summary, ...(items ?? []).filter((summary) => summary.id !== item.summary.id)])
    setRun(item)
    setSelected(item.summary.id)
    setImportOpen(false)
  }

  return (
    <div className="view-stack backtests">
      <div className="view-header">
        <div><h1>Backtests</h1><p className="view-sub">Run historical tests, compare months, and replay trades.</p></div>
        <div className="row-actions">
          {!!runs?.length && <button type="button" className="btn btn-ghost" onClick={() => setImportOpen(true)}>Import results</button>}
          <button type="button" className="btn btn-primary" aria-expanded={settingsOpen} aria-controls="backtest-settings"
            onClick={() => setSettingsOpen(!settingsOpen)}>Backtest Settings</button>
        </div>
      </div>
      <BacktestSettings open={settingsOpen} onComplete={completed} />
      {(listError || detailError) && <div className="alert-strip alert-danger" role="alert">
        <span>{listError || detailError}</span>
        <button type="button" className="btn-link" onClick={() => setReload((value) => value + 1)}>Retry</button>
      </div>}
      {!runs && !listError && <p role="status">Loading saved runs…</p>}
      {runs?.length === 0 && <section className="panel empty-panel">
        <h2>No backtests saved yet</h2>
        <p>Run QQQ from Backtest Settings or import a historical trade CSV.</p>
        <button type="button" className="btn btn-primary" onClick={() => setImportOpen(true)}>Import results</button>
      </section>}
      {!!runs?.length && (
        <>
          <div className="field backtest-selector">
            <label htmlFor="saved-run">Saved run</label>
            <select id="saved-run" value={selected} onChange={(event) => { setDetailError(''); setSelected(event.target.value) }}>
              {runs.map((item) => <option key={item.id} value={item.id}>
                {item.strategyName} · {item.strategyVersion} · {item.periodStart} to {item.periodEnd} · {formatUtcDateTime(item.createdAt)}
              </option>)}
            </select>
          </div>
          {!!months.length && <section className="panel" aria-label="Monthly comparison">
            <div className="panel-header"><div><h2>Monthly comparison</h2>
              <p className="panel-sub">Same settings across these months. Drawdown uses closed trades after costs.</p>
            </div></div>
            <div className="table-wrap"><table className="data-table">
              <thead><tr><th scope="col">Month</th><th scope="col">Trades</th><th scope="col">Win rate</th>
                <th scope="col">Gross P&amp;L</th><th scope="col">Net P&amp;L</th><th scope="col">Net drawdown</th>
                <th scope="col">Coverage</th></tr></thead>
              <tbody>{months.map((item) => {
                const complete = (item.coveredSessions ?? 0) > 0
                return <tr key={item.id}>
                  <td><button type="button" className="btn-link" aria-pressed={item.id === selected}
                    onClick={() => setSelected(item.id)}>{monthLabel(item.periodStart.slice(0, 7))}</button></td>
                  <td>{item.tradeCount}</td>
                  <td>{item.tradeCount && item.wins !== null ? `${(100 * item.wins / item.tradeCount).toFixed(1)}%` : '—'}</td>
                  <td>{complete ? moneyOrDash(item.grossPnlCents) : '—'}</td>
                  <td>{complete ? dollars(item.netPnlCents) : '—'}</td>
                  <td>{complete ? dollars(item.maxDrawdownCents) : '—'}</td>
                  <td>{item.coveredSessions ?? 0} covered{item.unavailableSessions ? ` · ${item.unavailableSessions} unavailable` : ''}</td>
                </tr>
              })}</tbody>
            </table></div>
          </section>}
          {run?.summary.id === selected ? <RunDetails key={selected} run={run} onPlanBot={() => onPlanBot(run.summary)} />
            : !detailError && <p role="status">Loading run…</p>}
        </>
      )}
      {importOpen && <ImportResults strategies={strategies} datasets={datasets} initialStrategy={initialStrategy}
        onSaved={imported} onClose={() => setImportOpen(false)} />}
    </div>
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
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [visible, setVisible] = useState(50)
  const [selectedTrade, setSelectedTrade] = useState(() => run.trades.findIndex((trade) => trade.replay))
  const simulation = latest ?? run.simulation
  const { summary, strategy, metrics } = run
  const trade = run.trades[selectedTrade]
  const pnlLabel = run.pnlBasis === 'gross' ? 'Gross P&L' : run.pnlBasis === 'net' ? 'Net P&L' : 'Reported P&L'
  const winRate = summary.tradeCount ? `${(100 * metrics.wins / summary.tradeCount).toFixed(1)}%` : '—'
  const replayOptions = run.trades.flatMap((item, index) => item.replay ? [{ item, index }] : [])
  const statistics = [
    ['Profit factor', ratio(metrics.profitFactor)], ['Sortino', ratio(metrics.sortino)],
    ['Average trade', moneyOrDash(metrics.averageTradeCents)],
    ['Positive trade P&L', dollars(metrics.positivePnlCents)], ['Trade losses', dollars(-metrics.negativePnlCents)],
    ['Winners / losers / flat', `${metrics.wins} / ${metrics.losses} / ${metrics.breakeven}`],
    ['Average win', moneyOrDash(metrics.averageWinCents)], ['Average loss', moneyOrDash(metrics.averageLossCents)],
    ['Best trade', moneyOrDash(metrics.bestTradeCents)], ['Worst trade', moneyOrDash(metrics.worstTradeCents)],
  ]

  async function simulate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy) return
    const fields = new FormData(event.currentTarget)
    setError('')
    setBusy(true)
    try {
      setLatest(await api.simulateBacktest(summary.id, Number(fields.get('trials')), Number(fields.get('seed'))))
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
          <h2>{strategy.name}</h2>
          <p className="panel-sub">{summary.periodStart} to {summary.periodEnd} · {summary.tradeCount} closed trades</p>
        </div>
        <button type="button" className="btn btn-ghost" onClick={onPlanBot}>Plan Bot Setup</button>
      </div>
      {run.pnlBasis === 'gross' && <p className="backtest-basis">Before fees and slippage</p>}
      <dl className="backtest-metrics backtest-key-metrics">
        <div><dt>{pnlLabel}</dt><dd className={summary.netPnlCents < 0 ? 'tone-red' : summary.netPnlCents > 0 ? 'tone-green' : ''}>{dollars(summary.netPnlCents)}</dd></div>
        <div><dt>Max closed-trade drawdown</dt><dd>{dollars(summary.maxDrawdownCents)}</dd></div>
        <div><dt>Win rate</dt><dd>{winRate}</dd></div>
        <div><dt>Sharpe</dt><dd>{ratio(metrics.sharpe)}</dd></div>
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
      <EquityChart trades={run.trades} />
      {run.trades.length > 0 && <ChartCredit />}
      <section className="panel">
        <div className="panel-header"><h2>Trade statistics</h2></div>
        <dl className="backtest-metrics backtest-statistics">
          {statistics.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}
        </dl>
        <details className="desk-details">
          <summary>How metrics are calculated</summary>
          <p className="panel-sub">Sharpe and Sortino use daily closed-trade P&amp;L at a fixed capital basis, a zero benchmark, and annualization by the square root of 252. Covered no-trade dates count as zero. Dates with unavailable data are excluded. A short sample can make both ratios unstable.</p>
          <p className="panel-sub">Win rate uses all closed trades. Profit factor is positive trade P&amp;L divided by absolute trade losses, and is undefined without losses. Drawdown uses closed trades only. Intratrade losses and starting-account percentage returns need additional data.</p>
        </details>
      </section>
    </>}

    {tab === 'trades' && <>
      {trade?.replay && <section className="panel" aria-label="Trade replay">
        <div className="panel-header">
          <div><h2>Trade replay</h2><p className="panel-sub">
            {trade.replay.barIntervalSeconds === 5 ? '5-second candles · 1-minute opening context' : '1-minute candles'} · New York time
          </p></div>
          <div className="field replay-selector">
            <label htmlFor="replay-trade">Select trade</label>
            <select id="replay-trade" value={selectedTrade} onChange={(event) => setSelectedTrade(Number(event.target.value))}>
              {replayOptions.map(({ item, index }) => <option key={index} value={index}>
                {item.closedAt.slice(0, 10)} · {item.symbol} · {item.replay?.side} · {dollars(item.netPnlCents)}
              </option>)}
            </select>
          </div>
        </div>
        <TradeChart key={selectedTrade} replay={trade.replay} />
        <ChartCredit />
      </section>}
      <section className="panel">
        <div className="panel-header"><h2>Closed trades</h2></div>
        {run.trades.length ? <>
          {!replayOptions.length && <p className="panel-sub">This run has a trade log. Candle replay requires saved market bars and fill prices.</p>}
          <div className="table-wrap">
            <table className="data-table">
              <thead><tr><th scope="col">Closed (UTC)</th><th scope="col">Symbol</th><th scope="col">{pnlLabel}</th><th scope="col">Reason</th>{!!replayOptions.length && <th scope="col">Chart</th>}</tr></thead>
              <tbody>{run.trades.slice(0, visible).map((item, index) => <tr key={index}>
                <td><time dateTime={item.closedAt}>{formatUtcDateTime(item.closedAt)}</time></td>
                <td>{item.symbol || '—'}</td><td className="mono">{dollars(item.netPnlCents)}</td><td>{item.reason || '—'}</td>
                {!!replayOptions.length && <td>{item.replay && <button type="button" className="btn btn-ghost btn-xs"
                  aria-label={`View chart for trade ${index + 1}`}
                  onClick={() => {
                    setSelectedTrade(index)
                    document.getElementById('replay-trade')?.focus()
                  }}>View chart</button>}</td>}
              </tr>)}</tbody>
            </table>
          </div>
          {visible < run.trades.length && <button className="btn btn-ghost" type="button" onClick={() => setVisible((count) => count + 50)}>Show 50 more</button>}
        </> : <p className="panel-sub">This run recorded no closed trades.</p>}
      </section>
    </>}

    {tab === 'simulation' && <section className="panel">
      <div className="panel-header"><h2>Trade-order Monte Carlo</h2></div>
      <p className="panel-sub">Reshuffle the same trades and compare drawdown. Ending P&amp;L stays the same.</p>
      {summary.tradeCount < 2 ? <p className="panel-sub">At least two closed trades are needed.</p> : (
        <form className="simulation-controls" onSubmit={(event) => void simulate(event)}>
          <div className="field"><label htmlFor="mc-trials">Trials</label><input id="mc-trials" name="trials" type="number" min="100" max="1000" defaultValue={simulation?.trials ?? 1000} required /></div>
          <div className="field"><label htmlFor="mc-seed">Seed</label><input id="mc-seed" name="seed" type="number" min="0" max="4294967295" defaultValue={simulation?.seed ?? 42} required /></div>
          <button type="submit" className="btn btn-primary" disabled={busy}>{busy ? 'Simulating…' : 'Run simulation'}</button>
        </form>
      )}
      {error && <p className="form-error" role="alert">{error}</p>}
      {simulation && <div className="simulation-result" aria-live="polite">
        <p className="panel-sub">{simulation.trials.toLocaleString()} shuffles · Seed {simulation.seed}</p>
        <dl className="backtest-metrics backtest-key-metrics">
          <div><dt>Historical drawdown</dt><dd>{dollars(summary.maxDrawdownCents)}</dd></div>
          <div><dt>Median shuffle</dt><dd>{dollars(simulation.medianDrawdownCents)}</dd></div>
          <div><dt>95th percentile</dt><dd>{dollars(simulation.p95DrawdownCents)}</dd></div>
          <div><dt>Worst sampled</dt><dd>{dollars(simulation.worstSampledDrawdownCents)}</dd></div>
        </dl>
        <h3 className="parameter-heading">Drawdown distribution</h3>
        <ul className="drawdown-bins">
          {simulation.bins.map((bin) => <li key={bin.fromCents}>
            <span>{dollars(bin.fromCents)}{bin.toCents > bin.fromCents && ` – ${dollars(bin.toCents)}`}</span>
            <meter min={0} max={simulation.trials} value={bin.count} aria-label="Trials in range" />
            <span>{bin.count}</span>
          </li>)}
        </ul>
        <p className="panel-sub">Trade shuffling breaks historical loss clustering. The distribution describes the saved trades only.</p>
      </div>}
    </section>}

    {tab === 'settings' && <>
      <section className="panel">
        <div className="panel-header"><h2>Strategy &amp; settings</h2></div>
        <dl className="run-settings">
          <div><dt>Strategy version</dt><dd>{strategy.version}</dd></div>
          {run.historical && <div><dt>Engine</dt><dd>{run.historical.request.engine === 'primus-python' ? 'Local Python' : run.historical.request.engine}</dd></div>}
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
        <div className="panel-header"><h2>Session log</h2></div>
        <div className="table-wrap"><table className="data-table">
          <thead><tr><th scope="col">Date</th><th scope="col">Outcome</th><th scope="col">Reason</th></tr></thead>
          <tbody>{run.sessions.map((session) => <tr key={session.date}>
            <td>{session.date}</td><td>{session.outcome}</td><td>{session.reason}</td>
          </tr>)}</tbody>
        </table></div>
      </section>}
    </>}
  </>
}
