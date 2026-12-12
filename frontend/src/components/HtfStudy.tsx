import { useState } from 'react'
import type { ClosedTrade, HtfSettings, SavedBacktest } from '../types'
import { formatUsd } from '../format'
import { groupStudy, studyGroups, studyKey, studyMetrics, type StudyGroup } from '../backtestResearch'

const money = (cents: number) => formatUsd(cents / 100)
const tone = (v: number) => v > 0 ? 'tone-green' : v < 0 ? 'tone-red' : ''
const percent = (n: number, count: number) => count ? (n * 100 / count).toFixed(1) + '%' : '—'
const eventNames = {
  taps: 'Levels touched', noSweep: 'Sweep missing', tooFew: 'Too few signals',
  weakBody: 'Weak shift', noGap: 'Gap unconfirmed', invalidated: 'Invalidated',
  armed: 'Entries armed', outside: 'Outside hours', bracket: 'Risk or target rejected',
}
export function SetupActivity({ sessions }: { sessions: SavedBacktest['sessions'] }) {
  const recorded = sessions.filter(x => x.htfStats != null)
  if (!recorded.length) return null
  return <details className="panel htf-activity">
    <summary>Setup activity <span>{recorded.length} {recorded.length === 1 ? 'session' : 'sessions'} with signal data</span></summary>
    <div className="htf-readings">{Object.entries(eventNames).map(([key, label]) =>
      <div key={key}><small>{label}</small>
        <strong>{recorded.reduce((sum, day) => sum + (day.htfStats?.[key] ?? 0), 0).toLocaleString()}</strong></div>)}</div>
    <p className="panel-sub">Counts cover the full session, including time spent in a position. A setup may fail several checks on different bars. Entries armed means the structure rules passed.</p>
  </details>
}

export type Trial = Partial<Pick<HtfSettings, 'confirmationMode' | 'weekendMode' | 'fillMode' | 'requireDisplacement'>>
function SingleChange({ s, edit }: { s: HtfSettings; edit: (change: Trial) => void }) {
  const [key, setKey] = useState('')
  const options: [string, string, Trial][] = []
  const n = [s.useMss, s.useCisd, s.useIfvg].filter(Boolean).length
  if (n > 1) options.push(s.confirmationMode === 'any'
    ? ['two', 'Require at least two signals', { confirmationMode: 'two' }]
    : ['any', 'Allow a single signal', { confirmationMode: 'any' }])
  if (s.entryModel !== 'cisd') {
    if (s.fillMode !== 'limit') options.push(['limit', 'Use a resting limit', { fillMode: 'limit' }])
    if (s.fillMode !== 'reaction') options.push(['reaction', 'Wait for a reaction', { fillMode: 'reaction' }])
    if (s.fillMode !== 'next') options.push(['next', 'Use the next open', { fillMode: 'next' }])
  }
  options.push(['displacement', s.requireDisplacement ? 'Remove displacement check' : 'Require displacement + FVG',
    { requireDisplacement: !s.requireDisplacement }])
  if (s.maxSessions > 1) options.push(s.weekendMode === 'flat'
    ? ['weekend', 'Allow weekend holds', { weekendMode: 'hold' }]
    : ['weekend', 'Close before the weekend', { weekendMode: 'flat' }])
  const selected = options.find(x => x[0] === key) ?? options[0]
  return <div className="htf-trial">
    <div><strong>Test one change</strong><p>Copies the full run and its original months. Review before running.</p></div>
    <select aria-label="Single change to test" value={selected[0]} onChange={e => setKey(e.target.value)}>
      {options.map(([value, label]) => <option value={value} key={value}>{label}</option>)}
    </select>
    <button className="btn btn-primary btn-sm" type="button" onClick={() => edit(selected[2])}>Open setup →</button>
  </div>
}

export function HtfStudy({ trades, settings, replay, edit }: {
  trades: ClosedTrade[]; settings: HtfSettings; replay: (index: number) => void; edit?: (trial: Trial) => void
}) {
  const [by, setBy] = useState<StudyGroup>('count')
  const [level, setLevel] = useState('')
  const [side, setSide] = useState('')
  const [focus, setFocus] = useState('')
  const [selected, setSelected] = useState(-1)
  const items = trades.map((trade, index) => ({ trade, index }))
  const levels = groupStudy(items, 'level')
  const subset = items.filter(({ trade }) => (!level || studyKey(trade, 'level') === level)
    && (!side || trade.replay?.side === side))
  const groups = groupStudy(subset, by)
  const max = Math.max(...groups.map(g => Math.abs(g.net)), 1)
  const active = groups.find(g => g.name === focus)
  const rows = active?.rows ?? subset
  const stats = active ?? studyMetrics(rows)
  const chosen = rows.find(x => x.index === selected) ?? stats.worst
  const clear = () => { setLevel(''); setSide(''); setFocus(''); setSelected(-1) }
  const selectRow = (name: string) => { setFocus(name === focus ? '' : name); setSelected(-1) }
  const sorted = rows.slice().sort((a, b) => a.trade.netPnlCents - b.trade.netPnlCents)
  return <section className="panel htf-study" aria-label="Setup explorer">
    <div className="panel-header">
      <div><h2>Setup explorer</h2>
        <p className="panel-sub">Select a row to inspect its trades. Results use recorded fills and costs.</p></div>
      <button type="button" className="btn btn-ghost btn-xs" onClick={clear}>Clear filters</button>
    </div>
    <div className="htf-study-filters">
      <label>Group by<select value={by} onChange={e => { setBy(e.target.value as StudyGroup); setFocus(''); setSelected(-1) }}>
        {Object.entries(studyGroups).map(([id, name]) => <option key={id} value={id}>{name}</option>)}
      </select></label>
      <label>Key level<select value={level} onChange={e => { setLevel(e.target.value); setFocus(''); setSelected(-1) }}>
        <option value="">All levels</option>{levels.map(g => <option key={g.name}>{g.name}</option>)}
      </select></label>
      <label>Side<select value={side} onChange={e => { setSide(e.target.value); setFocus(''); setSelected(-1) }}>
        <option value="">Both sides</option><option value="long">Long</option><option value="short">Short</option>
      </select></label>
    </div>
    {groups.length ? <>
      <div className="table-wrap">
        <table className="data-table htf-study-table">
          <thead><tr><th>{studyGroups[by]}</th><th>Trades</th><th>Won</th><th>Net P&amp;L</th><th>Per trade</th><th>Excl. best</th></tr></thead>
          <tbody>{groups.map(g => <tr key={g.name} className={active === g ? 'htf-highlight' : ''} onClick={() => selectRow(g.name)}>
            <th scope="row"><button type="button" aria-pressed={active === g}>{g.name}</button></th>
            <td>{g.count}</td><td>{percent(g.wins, g.count)}</td>
            <td className={tone(g.net)}><div className="htf-profit-bar" aria-hidden="true"><i style={{
              width: Math.abs(g.net / max) * 50 + '%', left: (g.net < 0 ? 50 + 50 * g.net / max : 50) + '%',
            }} /></div>{money(g.net)}</td>
            <td>{money(g.net / g.count)}</td><td>{g.withoutBest == null ? '—' : money(g.withoutBest)}</td>
          </tr>)}</tbody>
        </table>
      </div>
      <div className="htf-study-focus" aria-live="polite">
        <div><strong>{active?.name ?? 'All matching trades'}</strong> · {stats.count} of {trades.length}
          <span className={tone(stats.net)}>{money(stats.net)}</span></div>
        <span>Max closed drawdown <b>{money(stats.drawdown)}</b></span>
      </div>
      {!!stats.measured && <div className="htf-reach">
        <div>Best move in your favour <small>Before costs · {stats.measured} measured</small></div>
        {stats.reached.map((n, i) => <div key={i}><strong>{i + 1}R</strong> {percent(n, stats.measured)}
          <meter min="0" max={stats.measured} value={n} aria-label={(i + 1) + 'R reached'} /><small>{n} {n === 1 ? 'trade' : 'trades'}</small></div>)}
      </div>}
      {chosen && <div className="htf-study-detail">
        <button className="btn btn-ghost btn-xs" type="button" onClick={() => setSelected(stats.worst!.index)}>Worst</button>
        <button className="btn btn-ghost btn-xs" type="button" onClick={() => setSelected(stats.best!.index)}>Best</button>
        <select aria-label="Inspect matching trade" value={chosen.index} onChange={e => setSelected(Number(e.target.value))}>
          {sorted.map(({ trade, index }) => <option value={index} key={index}>
            {trade.sessionDate ?? trade.closedAt.slice(0, 10)} · {trade.replay?.side} · {trade.replay?.htf?.confirmation} · {money(trade.netPnlCents)}
          </option>)}
        </select>
        <button type="button" className="btn btn-ghost btn-xs" onClick={() => replay(chosen.index)}>Open replay ↗</button>
      </div>}
    </> : <p className="panel-sub">No trades match those filters. Choose another side or level.</p>}
    <p className="field-hint">These groups describe the recorded trades. A new run can admit different entries when the rules change.</p>
    {edit && <SingleChange s={settings} edit={edit} />}
  </section>
}
