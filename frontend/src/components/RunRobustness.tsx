import { useMemo } from 'react'
import { costStress } from '../backtestResearch'
import { formatUsd } from '../format'
import type { HoldoutBaseline, SavedBacktest } from '../types'

const usd = (cents: number) => formatUsd(cents / 100)

function periodRow(label: string, months: string[], metrics: Omit<HoldoutBaseline, 'runId' | 'months'>) {
  return <tr>
    <th scope="row">{label}</th>
    <td><details className="desk-details">
      <summary>{months.length} mo. · {months[0]}{months.length > 1 ? ` to ${months.at(-1)}` : ''}</summary>
      <span className="panel-sub">{months.join(', ')}</span>
    </details></td>
    <td>{metrics.tradeCount}</td><td>{usd(metrics.netPnlCents)}</td>
    <td>{metrics.tradeCount ? usd(metrics.netPnlCents / metrics.tradeCount) : '—'}</td>
    <td>{usd(metrics.maxDrawdownCents)}</td><td>{metrics.coveredSessions ?? '—'} covered · {metrics.unavailableSessions ?? '—'} unavailable</td>
  </tr>
}

export function RunRobustness({ run, onTestLater }: { run: SavedBacktest; onTestLater?: () => void }) {
  const stress = useMemo(() => costStress(run), [run])
  const snapshot = run.historical
  const baseline = snapshot?.holdoutBaseline
  const settings = snapshot?.request.settings
  return <div className="robustness-stack">
    <section className="panel" aria-label="Slippage stress test">
      <h2>Fixed-fill cost stress · {run.summary.tradeCount} trades</h2>
      <p className="panel-sub">Full run · Entry prices, exits and quantities stay fixed. Only the cost per side changes.</p>
      {stress && settings ? <>
        <p className="panel-sub">{settings.contract} costs · {stress.contracts.toLocaleString('en-US')} round-trip contracts · {usd(settings.feeCentsPerContractPerSide)} fee and {settings.slippageTicksPerSide} slip tick(s) per contract per side</p>
        <div className="table-wrap"><table className="data-table">
          <thead><tr><th>Scenario</th><th>Total costs</th><th>Net P&amp;L</th><th>Per trade</th></tr></thead>
          <tbody>{[0, 1, 2].map((extra) => <tr key={extra}>
            <th scope="row">{extra === 0 ? 'Recorded costs' : `+${extra} ${extra === 1 ? 'tick' : 'ticks'} per side`}</th>
            <td>{usd(stress.currentCostsCents + extra * stress.extraTickCents)}</td>
            <td className="mono">{usd(stress.currentNetCents - extra * stress.extraTickCents)}</td>
            <td>{run.summary.tradeCount ? usd((stress.currentNetCents - extra * stress.extraTickCents) / run.summary.tradeCount) : '—'}</td>
          </tr>)}</tbody>
        </table></div>
        <p><strong>Break-even extra cost</strong>{' · '}
          {stress.breakEvenTicks !== null ? `${stress.breakEvenTicks.toFixed(3)} ticks (${usd(stress.breakEvenTicks * stress.tickCents)}) per contract per side`
            : stress.contracts ? 'The recorded net P&L is already below zero.' : 'No trades in this run.'}
        </p>
      </> : <p className="panel-sub">Cost stress needs recorded NQ or MNQ sizes, point value, and reconcilable net costs.</p>}
    </section>
    <section className="panel" aria-label="Out-of-sample test">
      <div className="panel-header"><h2>Out-of-sample test</h2>
        {onTestLater && !baseline && <button className="btn btn-primary btn-xs" type="button" onClick={onTestLater}>Test later months</button>}
      </div>
      {snapshot && baseline ? <>
        <p className="panel-sub">Frozen settings from a saved tuning run · {snapshot.request.engine} · {run.dataset}</p>
        <div className="table-wrap"><table className="data-table">
          <thead><tr><th>Period</th><th>Selected months</th><th>Trades</th><th>Net P&amp;L</th><th>P&amp;L per trade</th><th>Max drawdown</th><th>Coverage</th></tr></thead>
          <tbody>
            {periodRow('Tuning', baseline.months, baseline)}
            {periodRow('Held-out test', snapshot.request.months, run.summary)}
          </tbody>
        </table></div>
        {!run.summary.saved && <p className="panel-sub">Save this draft to keep the test results and frozen settings.</p>}
      </> : <p className="panel-sub">{!snapshot ? 'A historical run with recorded settings is required.'
        : !run.summary.saved ? 'Save the tuning run first.'
        : 'No held-out result attached. Freeze this saved run and choose months later than its last tuning month. Use months you haven’t already tuned on.'}</p>}
    </section>
  </div>
}
