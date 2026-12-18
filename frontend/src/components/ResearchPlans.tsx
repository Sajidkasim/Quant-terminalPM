import { useEffect, useRef, useState } from 'react'
import { api } from '../api'
import { formatUsd, formatUtcDateTime } from '../format'
import { experimentMetrics, experimentValue } from '../researchProtocol'
import type { HistoricalJob, ResearchPlan } from '../types'

const activePlanJob = 'primus-active-experiment-job'

export function ResearchPlans({ onOpenBacktest }: { onOpenBacktest: (id?: string) => void }) {
  const [plans, setPlans] = useState<ResearchPlan[]>()
  const [jobId, setJobId] = useState(() => sessionStorage.getItem(activePlanJob) ?? '')
  const [job, setJob] = useState<HistoricalJob>()
  const [error, setError] = useState('')
  const [reload, setReload] = useState(0)
  const [starting, setStarting] = useState(false)
  const requested = useRef(false)

  useEffect(() => {
    const controller = new AbortController()
    void api.listResearchPlans(controller.signal).then(setPlans).catch(failure => {
      if (!controller.signal.aborted) setError(String(failure.message ?? failure))
    })
    return () => controller.abort()
  }, [reload])

  useEffect(() => {
    if (!jobId) return
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout>
    async function poll() {
      try {
        const next = await api.backtestJob(jobId, controller.signal)
        if (controller.signal.aborted) return
        setJob(next)
        if (next.status === 'queued' || next.status === 'running') {
          timer = setTimeout(() => void poll(), 900)
          return
        }
        if (next.status === 'failed') setError(next.message)
      } catch (failure) {
        if (controller.signal.aborted) return
        setError(failure instanceof Error ? failure.message : 'Replay status is unavailable.')
      }
      sessionStorage.removeItem(activePlanJob)
      setJobId('')
    }
    void poll()
    return () => { controller.abort(); clearTimeout(timer) }
  }, [jobId])

  async function run(id: string) {
    if (requested.current || jobId) return
    requested.current = true
    setStarting(true)
    setError('')
    try {
      const accepted = await api.runResearchPlan(id)
      sessionStorage.setItem(activePlanJob, accepted.id)
      setJob(accepted)
      setJobId(accepted.id)
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'Could not start the locked test.')
    } finally {
      requested.current = false
      setStarting(false)
    }
  }

  const draft = job?.status === 'completed' ? job.results[0] : undefined
  return <section className="panel research-panel">
    <div className="panel-header"><h2>Locked experiments</h2>
      {error && <button type="button" className="btn-link" onClick={() => { setError(''); setReload(value => value + 1) }}>Refresh</button>}
    </div>
    {error && <p className="form-error" role="alert">{error}</p>}
    {jobId && <p className="panel-sub" role="status">{job?.message ?? 'Checking the locked replay…'}</p>}
    {draft && <div className="row-actions"><span className="panel-sub">Replay complete. Save the draft to record the outcome.</span>
      <button type="button" className="btn btn-primary btn-sm" onClick={() => onOpenBacktest(draft.id)}>Open result draft</button></div>}
    {!plans && !error && <p className="panel-sub" role="status">Loading locked experiments…</p>}
    {plans?.length === 0 && <p className="panel-sub">Open a saved backtest and choose More analysis → Robustness → Plan holdout.</p>}
    {plans?.map(plan => {
      const rule = plan.experiment
      return <details key={rule.id} className="desk-details research-record">
        <summary>{plan.baselineName} <span className="muted">· {plan.result ? plan.result.passed === null ? 'Inconclusive' : plan.result.passed ? 'Passed' : 'Below target' : 'Ready to run'}</span></summary>
        <p>{rule.hypothesis}</p>
        <dl className="research-facts">
          <div><dt>Locked</dt><dd>{formatUtcDateTime(rule.lockedAt)}</dd></div>
          <div><dt>Markets</dt><dd>{rule.markets.signal.join(' + ')} signal · {rule.markets.execution} sizing</dd></div>
          <div><dt>Baseline</dt><dd>{plan.baseline.months[0]} to {plan.baseline.months.at(-1)} · {plan.baseline.tradeCount} trades</dd></div>
          <div><dt>Test months</dt><dd>{plan.request.months.join(', ')}</dd></div>
          <div><dt>Costs per side</dt><dd>{formatUsd(plan.request.settings.feeCentsPerContractPerSide / 100)} fee · {plan.request.settings.slippageTicksPerSide} slip ticks</dd></div>
          <div><dt>Pass rule</dt><dd>{experimentMetrics[rule.metric]} ≥ {experimentValue(rule.metric, rule.minimumValue)} · {rule.minimumTrades} trades · {rule.minimumCoveragePct}% coverage</dd></div>
        </dl>
        {plan.result ? <div className="row-actions"><span className="panel-sub">
          {experimentValue(rule.metric, plan.result.measuredValue)} · {plan.result.trades.toLocaleString()} trades
          {plan.result.coveragePct !== null && ` · ${plan.result.coveragePct}% coverage`} · {plan.result.reason}</span>
          {plan.resultRunId && <button type="button" className="btn btn-ghost btn-sm" onClick={() => onOpenBacktest(plan.resultRunId!)}>Open saved result</button>}
        </div> : <button type="button" className="btn btn-primary btn-sm" disabled={starting || !!jobId}
          onClick={() => void run(rule.id)}>Run locked test</button>}
      </details>
    })}
  </section>
}
