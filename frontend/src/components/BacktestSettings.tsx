import { useEffect, useState, type FormEvent } from 'react'
import { api, ApiError } from '../api'
import type { BacktestOptions, BacktestSummary, HistoricalJob } from '../types'

const activeReplayKey = 'primus-active-replay'
const january = '2025-01'
const monthFormatter = new Intl.DateTimeFormat('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' })
export const monthLabel = (month: string) => monthFormatter.format(new Date(`${month}-01T00:00:00Z`))
const errorMessage = (error: unknown) => error instanceof Error ? error.message : 'The backtest request failed.'

export function BacktestSettings({ open, onComplete }: { open: boolean; onComplete: (results: BacktestSummary[]) => void }) {
  const [options, setOptions] = useState<BacktestOptions>()
  const [datasetId, setDatasetId] = useState('')
  const [months, setMonths] = useState<string[]>([])
  const [nextMonth, setNextMonth] = useState('')
  const [jobId, setJobId] = useState(() => sessionStorage.getItem(activeReplayKey) || '')
  const [job, setJob] = useState<HistoricalJob>()
  const [starting, setStarting] = useState(false)
  const [error, setError] = useState('')
  const [optionsError, setOptionsError] = useState('')
  const dataset = options?.datasets.find((item) => item.id === datasetId)
  const busy = starting || Boolean(jobId)

  function selectDataset(item: BacktestOptions['datasets'][number] | undefined) {
    setDatasetId(item?.id || '')
    const selectable = item?.months.filter(({ coverage }) => coverage !== 'outside-range') ?? []
    const first = selectable.find(({ month }) => month === january) ?? selectable.at(-1)
    setMonths(first ? [first.month] : [])
    setNextMonth('')
  }

  useEffect(() => {
    if ((!open && !jobId) || options || optionsError) return
    const controller = new AbortController()
    void api.backtestOptions(controller.signal).then((result) => {
      if (controller.signal.aborted) return
      selectDataset(result.datasets.find((item) => item.months.some(({ month, coverage }) =>
        month === january && coverage === 'in-range')) ?? result.datasets[0])
      setOptions(result)
    }).catch((failure: unknown) => {
      if (!controller.signal.aborted) setOptionsError(errorMessage(failure))
    })
    return () => controller.abort()
  }, [open, jobId, options, optionsError])

  useEffect(() => {
    if (!jobId) return
    const controller = new AbortController()
    let timer: number | undefined
    function clearActive() {
      sessionStorage.removeItem(activeReplayKey)
      setJobId('')
    }
    async function poll() {
      try {
        const current = await api.backtestJob(jobId, controller.signal)
        if (controller.signal.aborted) return
        setJob(current)
        setError('')
        if (current.status === 'completed') {
          clearActive()
          onComplete(current.results)
          return
        }
        if (current.status === 'failed') {
          setError(current.message)
          clearActive()
          return
        }
      } catch (failure) {
        if (controller.signal.aborted) return
        setError(errorMessage(failure))
        if (failure instanceof ApiError && failure.status === 404) {
          clearActive()
          return
        }
      }
      timer = window.setTimeout(() => void poll(), 900)
    }
    void poll()
    return () => { controller.abort(); window.clearTimeout(timer) }
  }, [jobId, onComplete])

  async function run(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy || !datasetId || !months.length) return
    const fields = new FormData(event.currentTarget)
    const clock = (key: string) => String(fields.get(key) ?? '')
    setStarting(true)
    setError('')
    try {
      const current = await api.launchBacktest({
        engine: 'primus-python', strategy: 'qqq-opening-structure-shift-v1', datasetId, months,
        settings: {
          entryStart: clock('entryStart'), entryEnd: clock('entryEnd'), stopReference: clock('stopReference'),
          timedExit: clock('timedExit'), shares: Number(fields.get('shares')),
          feeCentsPerOrder: Math.round(Number(fields.get('feeUsd')) * 100),
          slippageCentsPerSharePerSide: Number(fields.get('slippage')),
        },
      })
      setJob(current)
      sessionStorage.setItem(activeReplayKey, current.id)
      setJobId(current.id)
    } catch (failure) {
      setError(errorMessage(failure))
    } finally {
      setStarting(false)
    }
  }

  const settings = options?.settings
  return <section id="backtest-settings" className="panel runner-panel" hidden={!open} aria-label="Backtest Settings">
    <div className="panel-header">
      <div><h2>Backtest Settings</h2><p className="panel-sub">QQQ Opening Reversal · 5s Structure Shift · Local Python</p></div>
    </div>
    {optionsError && <p className="form-error" role="alert">{optionsError}{' '}
      <button type="button" className="btn-link" onClick={() => setOptionsError('')}>Retry</button>
    </p>}
    {!options && !optionsError && open && <p role="status">Checking local datasets…</p>}
    {options && !options.datasets.length && <p>No local QQQ 1-second Databento archives found. Add the download in Market Data, then{' '}
      <button type="button" className="btn-link" onClick={() => setOptions(undefined)}>check again</button>.
    </p>}
    {settings && options.datasets.length > 0 && <form onSubmit={(event) => void run(event)}>
      <fieldset className="runner-fields" disabled={busy}>
        <div className="field">
          <label htmlFor="runner-dataset">Local QQQ dataset</label>
          <select id="runner-dataset" value={datasetId} onChange={(event) => selectDataset(options.datasets.find((item) => item.id === event.target.value))}>
            {options.datasets.map((item) => <option key={item.id} value={item.id}>{item.label}</option>)}
          </select>
        </div>
        <div className="field">
          <label htmlFor="runner-month">Test months</label>
          <div className="runner-month-picker">
            <select id="runner-month" value={nextMonth} onChange={(event) => setNextMonth(event.target.value)}>
              <option value="">Choose a month</option>
              {dataset?.months.map(({ month, coverage }) => <option key={month} value={month}
                disabled={months.includes(month) || coverage === 'outside-range'}>
                {monthLabel(month)}{coverage === 'partial' ? ' · partial archive range' : coverage === 'outside-range' ? ' · unavailable' : ''}
              </option>)}
            </select>
            <button type="button" className="btn btn-ghost" disabled={!nextMonth || months.length >= 12}
              onClick={() => { setMonths([...months, nextMonth].sort()); setNextMonth('') }}>Add month</button>
          </div>
          <div className="row-actions runner-months">
            {months.map((month) => <button type="button" key={month} className="btn btn-ghost btn-xs"
              aria-label={`Remove ${monthLabel(month)}`} onClick={() => setMonths(months.filter((value) => value !== month))}>
              {monthLabel(month)}{dataset?.months.find((item) => item.month === month)?.coverage === 'partial' ? ' · partial' : ''} ×
            </button>)}
          </div>
          <small className="panel-sub">Choose up to 12 months. The archive header indicates date coverage. Replay checks individual sessions.</small>
        </div>
        <div className="runner-grid">
          <label className="field">Entry window starts<input name="entryStart" type="time" min="09:40" max="15:59" defaultValue={settings.entryStart} required /></label>
          <label className="field">Entry window ends<input name="entryEnd" type="time" min="09:41" max="16:00" defaultValue={settings.entryEnd} required /></label>
          <label className="field">Stop reference candle<input name="stopReference" type="time" min="09:30" max="15:59" defaultValue={settings.stopReference} required /></label>
          <label className="field">Time exit<input name="timedExit" type="time" min="09:41" max="16:00" defaultValue={settings.timedExit} required /></label>
        </div>
        <p className="panel-sub">New York time. The 9:30–9:40 move sets direction. The stop uses the selected candle’s high for shorts or low for longs. The target is the nearest already-confirmed swing beyond the signal close.</p>
        <div className="runner-grid">
          <label className="field">Position size (shares)<input name="shares" type="number" min="1" max="100000" step="1" defaultValue={settings.shares} required /></label>
          <label className="field">Fee per order (USD)<input name="feeUsd" type="number" min="0" max="1000" step="0.01" defaultValue={settings.feeCentsPerOrder / 100} required /></label>
          <label className="field">Slippage per share per side (¢)<input name="slippage" type="number" min="0" max="10000" step="1" defaultValue={settings.slippageCentsPerSharePerSide} required /></label>
        </div>
      </fieldset>
      <div className="runner-footer">
        <button type="submit" className="btn btn-primary" disabled={busy || !months.length}>{busy ? 'Running…' : 'Run backtest'}</button>
        {busy && <div role="status">
          {job?.message ?? 'Starting local replay…'}
          {!!job?.totalSessions && <progress aria-label="Scheduled sessions checked" value={job.sessionsRead} max={job.totalSessions} />}
        </div>}
      </div>
    </form>}
    {error && <p className="form-error" role="alert">{error}</p>}
  </section>
}
