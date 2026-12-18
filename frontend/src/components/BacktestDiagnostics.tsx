import { useMemo, useState } from 'react'
import { diagnosticGroups, regimeSummary, rollingExpectancy, tradedDays, ROLLING_TRADES, type DiagnosticBucket, type Grouping } from '../backtestDiagnostics'
import { formatUsd } from '../format'
import type { ClosedTrade, DiagnosticContext, SavedBacktest } from '../types'

const money = (cents: number) => formatUsd(cents / 100)
const tone = (cents: number) => cents > 0 ? 'tone-green' : cents < 0 ? 'tone-red' : ''
const baseGroups: [Grouping, string][] = [
  ['regime', 'Market regime (4-box)'], ['bias', 'Daily trend bias'],
  ['year', 'Year'], ['month', 'Month & year'], ['season', 'Month of year'], ['weekday', 'Day of week'],
  ['range', 'Opening range (points)'], ['ratio', 'Move / range (%)'], ['side', 'Long vs short'], ['exit', 'Exit type'], ['rate', 'Interest rates'],
]
const pivotGroups: [Grouping, string][] = [
  ['pivot', 'Weekly pivot level hit (P, S1–S3, R1–R3)'],
  ['pivot_reaction', 'Weekly pivot × Reaction (Rej / Acc)'],
  ['pivot_stop', 'Stop-loss source (Pivot snap vs M15 swing)'],
  ['pivot_target', 'Take-profit target (PDH/PWH/H4/Pivot)'],
]
const PIVOT_ORDER = ['R3', 'R2', 'R1', 'P', 'S1', 'S2', 'S3'] as const

function fmtPivotPrice(val: number, rep?: { entryPrice: number; pointMultiplier?: number | null } | null): string {
  const decimals = rep && rep.entryPrice < 20 ? 5 : rep?.pointMultiplier === 1 ? 3 : 2
  return val.toLocaleString('en-US', { minimumFractionDigits: decimals, maximumFractionDigits: decimals })
}

function ranked(rows: DiagnosticBucket[]) {
  return rows.filter((row) => row.trades > 0).sort((a, b) => b.pnl - a.pnl || a.key.localeCompare(b.key))
}

type Inspect = (name: string, indices: number[]) => void

function RollingExpectancy({ trades, pnlLabel, inspect }: { trades: ClosedTrade[]; pnlLabel: string; inspect: Inspect }) {
  const windows = useMemo(() => rollingExpectancy(trades), [trades])
  const latest = windows.at(-1)
  if (!latest) return <section className="panel">
    <h2>Rolling average trade</h2>
    <p className="panel-sub">Need {ROLLING_TRADES} closed trades in this selection for a rolling average.</p>
  </section>
  const wentNegative = windows.filter((row, index) => row.average < 0 && index > 0 && windows[index - 1].average >= 0).at(-1)
  const low = windows.reduce((worst, row) => row.average < worst.average ? row : worst, windows[0])
  const min = Math.min(0, low.average)
  const max = windows.reduce((high, row) => Math.max(high, row.average), 0)
  const width = 800
  const height = 125
  const y = (value: number) => 8 + (height - 16) * (max - value) / (max - min || 1)
  const stride = Math.max(1, Math.ceil(windows.length / 600))
  const points = windows.flatMap((row, index) => index % stride === 0 || index === windows.length - 1
    ? [`${(width * index / Math.max(1, windows.length - 1)).toFixed(2)},${y(row.average).toFixed(2)}`]
    : [])
  return <section className="panel diagnostics-rolling">
    <div className="panel-header">
      <div>
        <h2>Rolling average trade</h2>
        <p className="panel-sub">Rolling {ROLLING_TRADES}-trade average · {pnlLabel} per trade · Trade order on the horizontal axis</p>
      </div>
      <strong className={tone(latest.average)}>{money(latest.average)} latest</strong>
    </div>
    <svg viewBox={`0 0 ${width} ${height}`} role="img" aria-label={`Rolling average from ${windows[0].end} to ${latest.end}. Lowest average ${money(low.average)}.`}>
      <line x1="0" x2={width} y1={y(0)} y2={y(0)} stroke="var(--primus-muted)" strokeDasharray="5 5" opacity=".6" />
      <polyline points={points.join(' ')} fill="none" stroke="var(--primus-accent-text)" strokeWidth="2" />
    </svg>
    <div className="rolling-windows">
      {([['Lowest average', low], ['Last drop below zero', wentNegative], ['Latest', latest]] as const)
        .map(([title, window]) => window && <button type="button" key={title} className="runner-choice"
          onClick={() => inspect(title, Array.from({ length: ROLLING_TRADES }, (_, index) => window.firstIndex + index))}>
          {title} · <strong className={tone(window.average)}>{money(window.average)}</strong>
          <span>{window.start} – {window.end}</span>
          <span>Inspect {ROLLING_TRADES} trades →</span>
        </button>)}
    </div>
    <p className="panel-sub">Each window spans 20 consecutive trades and may cross untested months.
      {!wentNegative && ' No crossing from nonnegative to negative in this selection.'}</p>
  </section>
}

export function BacktestDiagnostics({
  run, trades, sessions, onInspectTrade, onMonth, onYear, context, contextError,
}: {
  run: SavedBacktest
  context?: DiagnosticContext
  contextError: string
  trades: ClosedTrade[]
  sessions: SavedBacktest['sessions']
  onInspectTrade: (index: number) => void
  onMonth: (month: string) => void
  onYear: (year: string) => void
}) {
  const hasHtfPivot = useMemo(() => trades.some((t) => Boolean(t.replay?.htfPivot)), [trades])
  const [pivotMode, setPivotMode] = useState<'level' | 'reaction' | 'stop' | 'target'>('level')
  const [group, setGroup] = useState<Grouping>('month')
  const [sort, setSort] = useState<'pnl' | 'average' | 'label'>('pnl')
  const [dayFilter, setDayFilter] = useState<'best' | 'worst'>('worst')
  const [inspection, setInspection] = useState<{ name: string; indices: number[] }>()
  const [limit, setLimit] = useState(30)
  const groups = useMemo(() => (hasHtfPivot ? [...pivotGroups, ...baseGroups] : baseGroups), [hasHtfPivot])
  const pivotRows = useMemo(() => {
    if (!hasHtfPivot) return []
    const map = new Map<string, {
      key: string; pivotName?: string; trades: number; wins: number; losses: number; pnl: number; winSum: number; lossSum: number; peak: number; maxDd: number; indices: number[]
    }>()
    trades.forEach((trade, idx) => {
      const hp = trade.replay?.htfPivot
      if (!hp) return
      const key = pivotMode === 'level'
        ? `Weekly ${hp.pivotName}`
        : pivotMode === 'reaction'
          ? `Weekly ${hp.pivotName} · ${hp.reactionKind}`
          : pivotMode === 'stop'
            ? hp.stopSource
            : hp.targetName
      const cur = map.get(key) ?? {
        key, pivotName: hp.pivotName, trades: 0, wins: 0, losses: 0, pnl: 0, winSum: 0, lossSum: 0, peak: 0, maxDd: 0, indices: [],
      }
      cur.trades += 1
      cur.pnl += trade.netPnlCents
      cur.peak = Math.max(cur.peak, cur.pnl)
      cur.maxDd = Math.max(cur.maxDd, cur.peak - cur.pnl)
      if (trade.netPnlCents > 0) { cur.wins += 1; cur.winSum += trade.netPnlCents }
      else if (trade.netPnlCents < 0) { cur.losses += 1; cur.lossSum -= trade.netPnlCents }
      cur.indices.push(idx)
      map.set(key, cur)
    })
    const rows = Array.from(map.values()).map((r) => ({
      ...r,
      winRate: r.trades > 0 ? (100 * r.wins) / r.trades : 0,
      pf: r.lossSum > 0 ? r.winSum / r.lossSum : (r.winSum > 0 ? Infinity : null),
    }))
    if (pivotMode === 'level') {
      return rows.sort((a, b) => {
        const ia = PIVOT_ORDER.indexOf((a.pivotName ?? '') as typeof PIVOT_ORDER[number])
        const ib = PIVOT_ORDER.indexOf((b.pivotName ?? '') as typeof PIVOT_ORDER[number])
        return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib)
      })
    }
    return rows.sort((a, b) => b.pnl - a.pnl || b.trades - a.trades)
  }, [trades, hasHtfPivot, pivotMode])
  const inspect: Inspect = (name, indices) => {
    setInspection({ name, indices })
    setLimit(30)
    requestAnimationFrame(() => {
      const panel = document.getElementById('diagnostic-inspection')
      panel?.focus({ preventScroll: true })
      panel?.scrollIntoView({ block: 'start' })
    })
  }
  const years = useMemo(() => ranked(diagnosticGroups(trades, sessions, undefined, 'year')), [trades, sessions])
  const months = useMemo(() => ranked(diagnosticGroups(trades, sessions, undefined, 'month')), [trades, sessions])
  const weekdays = useMemo(() => ranked(diagnosticGroups(trades, sessions, undefined, 'weekday')), [trades, sessions])
  const days = useMemo(() => tradedDays(trades), [trades])
  const buckets = useMemo(() => diagnosticGroups(trades, sessions, context, group).sort((a, b) => {
    if (sort === 'label') return a.key.localeCompare(b.key)
    if (sort === 'average') {
      if (a.trades === 0) return b.trades === 0 ? a.key.localeCompare(b.key) : 1
      if (b.trades === 0) return -1
      return b.pnl / b.trades - a.pnl / a.trades || a.key.localeCompare(b.key)
    }
    return b.pnl - a.pnl || a.key.localeCompare(b.key)
  }), [context, group, sessions, sort, trades])
  const sessionDates = useMemo(() => new Set([...sessions.map((session) => session.date), ...days.map((day) => day.date)]), [days, sessions])
  const referenceByDate = useMemo(() => new Map(context?.references.map((row) => [row.date, row])), [context])
  const rateByDate = useMemo(() => new Map(context?.rates.map((row) => [row.date, row])), [context])
  const pnlLabel = run.pnlBasis === 'net' ? 'Net P&L' : run.pnlBasis === 'gross' ? 'Gross P&L' : 'Reported P&L'
  const highlighted = [
    [years.length === 1 ? 'Only year' : 'Best year', years[0]], ['Worst year', years.length > 1 ? years.at(-1) : undefined],
    [months.length === 1 ? 'Only month' : 'Best month', months[0]], ['Worst month', months.length > 1 ? months.at(-1) : undefined],
    [weekdays.length === 1 ? 'Only weekday' : 'Best weekday', weekdays[0]], ['Worst weekday', weekdays.length > 1 ? weekdays.at(-1) : undefined],
  ] as const
  const visibleDays = dayFilter === 'best' ? days.slice(0, 8) : [...days].reverse().slice(0, 8)
  const ratesCovered = context?.rates.filter((rate) => sessionDates.has(rate.date)).length ?? 0
  const referenceCovered = context?.references.filter((row) => sessionDates.has(row.date)).length ?? 0
  const regimes = useMemo(() => regimeSummary(trades, sessions, context), [trades, sessions, context])
  const tradedGroups = group === 'side' || group === 'exit' || group === 'pivot' || group === 'pivot_reaction' || group === 'pivot_stop' || group === 'pivot_target'

  return <div className="view-stack">
    {hasHtfPivot && pivotRows.length > 0 && (
      <section className="panel" aria-label="Weekly pivot hit breakdown">
        <div className="panel-header">
          <div>
            <h2>Weekly pivot level hit breakdown</h2>
            <p className="panel-sub">Shows which exact weekly pivot (P, S1–S3, R1–R3) triggered each trade, whether via Rejection or Acceptance.</p>
          </div>
          <div className="seg-control" role="group" aria-label="Pivot breakdown mode">
            {([
              ['level', 'By pivot'],
              ['reaction', 'Pivot × Reaction'],
              ['stop', 'Stop source'],
              ['target', 'Target hit'],
            ] as const).map(([key, label]) => (
              <button
                key={key}
                type="button"
                className={`seg-btn${pivotMode === key ? ' seg-btn-active' : ''}`}
                aria-pressed={pivotMode === key}
                onClick={() => setPivotMode(key)}
              >{label}</button>
            ))}
          </div>
        </div>
        <div className="table-wrap diagnostics-table">
          <table className="data-table data-table-compact">
            <thead>
              <tr>
                <th scope="col">{pivotMode === 'level' ? 'Weekly pivot hit' : pivotMode === 'reaction' ? 'Pivot & Reaction' : pivotMode === 'stop' ? 'Stop-loss source' : 'Take-profit target'}</th>
                <th scope="col" className="num">Trades</th>
                <th scope="col" className="num">W / L</th>
                <th scope="col" className="num">Win rate</th>
                <th scope="col" className="num">PF</th>
                <th scope="col" className="num">{pnlLabel}</th>
                <th scope="col" className="num">Per trade</th>
                <th scope="col" className="num">Max DD</th>
                <th scope="col">Inspect</th>
              </tr>
            </thead>
            <tbody>
              {pivotRows.map((row) => (
                <tr key={row.key}>
                  <th scope="row">
                    <strong>{row.key}</strong>
                  </th>
                  <td className="num">{row.trades}{row.trades < 10 && <span className="panel-sub"> · small</span>}</td>
                  <td className="num mono muted">{row.wins} / {row.losses}</td>
                  <td className={`num mono ${row.winRate >= 40 ? 'tone-green' : row.winRate < 25 ? 'tone-red' : ''}`}>{row.winRate.toFixed(1)}%</td>
                  <td className="num mono">{row.pf == null ? '—' : !Number.isFinite(row.pf) ? '∞' : row.pf.toFixed(2)}</td>
                  <td className={`num mono ${tone(row.pnl)}`}><strong>{money(row.pnl)}</strong></td>
                  <td className={`num mono ${tone(row.pnl / row.trades)}`}>{money(row.pnl / row.trades)}</td>
                  <td className="num mono">{money(row.maxDd)}</td>
                  <td>
                    <button type="button" className="btn-link" onClick={() => inspect(row.key, row.indices)}>
                      Inspect {row.trades} {row.trades === 1 ? 'trade' : 'trades'} →
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    )}

    <section className="panel" aria-label="Market regime breakdown">
      <div className="panel-header">
        <div>
          <h2>Performance by market regime</h2>
          <p className="panel-sub">
            Grouped by the prior day’s NQ volatility and trend.
            {context?.regimeStatus === 'ready' && ` Matched ${regimes.matchedTrades}/${trades.length} trades across ${regimes.matchedSessions} sessions.`}
          </p>
        </div>
      </div>
      {!context ? (
        contextError ? <p className="panel-sub">Regime context unavailable. {contextError}</p> : <p role="status">Loading market regimes…</p>
      ) : context.regimeStatus !== 'ready' ? (
        <p className="panel-sub">Local daily NQ regime cache not built yet.</p>
      ) : (
        <div className="regime-xray-grid">
          {regimes.boxes.map((box) => {
            const wr = box.trades ? (100 * box.wins / box.trades).toFixed(1) + '%' : '—'
            const pf = box.profitFactor == null ? '—' : !Number.isFinite(box.profitFactor) ? '∞' : box.profitFactor.toFixed(2)
            return (
              <div key={box.code} className={`regime-box-card${box.trades > 0 ? (box.pnl > 0 ? ' regime-pos' : box.pnl < 0 ? ' regime-neg' : '') : ''}`}>
                <div className="regime-box-head">
                  <div>
                    <strong>{box.label}</strong>
                    <span className="regime-box-sub">{box.subtitle}</span>
                  </div>
                  <strong className={`mono ${tone(box.pnl)}`}>{box.trades ? money(box.pnl) : '—'}</strong>
                </div>
                <div className="regime-box-stats mono">
                  <span>{box.trades} trades · WR {wr}</span>
                  <span>PF {pf}</span>
                  <span>{box.trades ? `${money(box.pnl / box.trades)}/t` : '—'}</span>
                  <span>DD {box.trades ? money(box.maxDrawdown) : '—'}</span>
                </div>
                <div className="regime-box-foot">
                  <span className="panel-sub">{box.covered} covered sessions{box.trades > 0 && box.trades < 10 ? ' · small sample' : ''}</span>
                  {box.trades > 0 && (
                    <button type="button" className="btn-link" onClick={() => inspect(box.label, box.indices)}>
                      Inspect {box.trades} trades →
                    </button>
                  )}
                </div>
              </div>
            )
          })}
        </div>
      )}
    </section>

    <section className="panel">
      <div className="panel-header"><div>
        <h2>Best and worst periods</h2>
        <p className="panel-sub">Ranked by {pnlLabel.toLowerCase()} across periods with trades in your current selection.</p>
      </div></div>
      <dl className="diagnostics-highlights">
        {highlighted.map(([label, row]) => <div key={label}>
          <dt>{label}</dt>
          <dd>{row ? <button type="button" className="btn-link" onClick={() => inspect(row.key, row.indices)}>{row.key}</button> : '—'}</dd>
          {row && <>
            <span className={tone(row.pnl)}>{money(row.pnl)} · {row.trades} trades</span>
            <small>{money(row.pnl / row.trades)} / trade</small>
            <small>Drawdown {money(row.maxDrawdown)}</small>
          </>}
        </div>)}
      </dl>
    </section>

    <RollingExpectancy trades={trades} pnlLabel={pnlLabel} inspect={inspect} />

    {inspection && <section className="panel" id="diagnostic-inspection" tabIndex={-1}>
      <div className="panel-header">
        <h2>{inspection.name} · {inspection.indices.length} trades</h2>
        <button type="button" className="btn btn-ghost btn-xs" onClick={() => setInspection(undefined)}>Close inspection</button>
      </div>
      <div className="table-wrap trades-scroll-wrap"><table className="data-table data-table-compact">
        <thead><tr><th>Date</th><th>Side</th>{hasHtfPivot && <th>Weekly pivot hit</th>}<th>{pnlLabel}</th><th>Recorded reason</th><th>Inspect</th></tr></thead>
        <tbody>{inspection.indices.slice(0, limit).map(index => {
          const trade = trades[index]
          const hp = trade.replay?.htfPivot
          return <tr key={index}>
            <th scope="row">{(trade.sessionDate ?? trade.closedAt).slice(0, 10)}</th>
            <td>{trade.replay?.side ?? '—'}</td>
            {hasHtfPivot && (
              <td className="mono">
                {hp ? (
                  <span>
                    <strong style={{ color: '#f59e0b' }}>Weekly {hp.pivotName}</strong>
                    {' · '}{hp.reactionKind} @ {fmtPivotPrice(hp.pivotPrice, trade.replay)}
                  </span>
                ) : '—'}
              </td>
            )}
            <td className={tone(trade.netPnlCents)}>{money(trade.netPnlCents)}</td>
            <td>{trade.reason || '—'}</td>
            <td>{trade.replay ? <button type="button" className="btn-link" onClick={() => onInspectTrade(index)}>Open replay</button> : '—'}</td>
          </tr>
        })}</tbody>
      </table></div>
      {limit < inspection.indices.length && <button type="button" className="btn-link" onClick={() => setLimit(limit + 30)}>Show more trades</button>}
    </section>}

    <section className="panel">
      <div className="panel-header">
        <h2>Performance breakdown</h2>
        <div className="row-actions">
          <label className="field">Group by
            <select value={group} onChange={(event) => setGroup(event.target.value as Grouping)}>
              {groups.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
            </select>
          </label>
          <label className="field">Sort by
            <select value={sort} onChange={(event) => setSort(event.target.value as typeof sort)}>
              <option value="pnl">Total P&amp;L</option><option value="average">P&amp;L per trade</option><option value="label">Name / date</option>
            </select>
          </label>
        </div>
      </div>
      {(group === 'range' || group === 'ratio') && <p className="panel-sub">
        Uses {context?.referenceWindow ? `the ${context.referenceWindow} NY window` : 'the pre-entry reference window'}.
        {group === 'ratio' ? ' Absolute open-to-close move divided by high minus low. Zero-width ranges have no ratio.'
          : ' High minus low in points. Cutoffs are 25, 50 and 100 points.'}
        {context && ` Context available for ${referenceCovered} dates. Older runs may only have candles on traded days.`}
      </p>}
      {group === 'rate' && <p className="panel-sub">
        Effective federal funds rate from the latest ALFRED vintage available before each session date. Used for research comparison only.
        {context?.rateStatus === 'ready' && ` Matched ${ratesCovered} covered sessions in this selection.`}
        {context?.rateStatus === 'missing' && <> No local rate history is recorded.</>}
        {context?.rateStatus === 'invalid' && ' The local rate cache could not be read. Refresh it and try again.'}
      </p>}
      {(group === 'regime' || group === 'bias') && <p className="panel-sub">
        Prior-day NQ daily regime (20d ATR% vs 120d median and 20d Efficiency Ratio ≥ 0.30). Zero lookahead.
        {context?.regimeStatus === 'ready' && ` Matched ${regimes.matchedTrades}/${trades.length} trades in this selection.`}
      </p>}
      {(group === 'range' || group === 'ratio' || group === 'rate' || group === 'regime' || group === 'bias') && !context && (
        contextError ? <p className="panel-sub">Extra context unavailable. {contextError}</p> : <p role="status">Loading market context…</p>
      )}
      {buckets.length === 0 ? <p className="panel-sub">No trade or session records in this selection.</p> :
        <div className="table-wrap diagnostics-table"><table className="data-table data-table-compact">
          <thead><tr>
            <th scope="col">Group</th><th scope="col" className="num">Trades</th>
            {!tradedGroups && <th scope="col" className="num">Sessions</th>}
            <th scope="col" className="num">{pnlLabel}</th><th scope="col" className="num">Per trade</th>
            <th scope="col" className="num">Win rate</th><th scope="col" className="num">Drawdown</th><th scope="col">Inspect</th>
          </tr></thead>
          <tbody>{buckets.map((row) => <tr key={row.key}>
            <th scope="row">{row.key}</th>
            <td className="num">{row.trades}{row.trades > 0 && row.trades < 10 && <span className="panel-sub"> · small sample</span>}</td>
            {!tradedGroups && <td className="num">{sessions.length ? `${row.covered} covered${row.unavailable ? ` · ${row.unavailable} missing` : ''}` : '—'}</td>}
            <td className={`num mono ${tone(row.pnl)}`}>{row.trades || row.covered ? money(row.pnl) : '—'}</td>
            <td className="num mono">{row.trades ? money(row.pnl / row.trades) : '—'}</td>
            <td className="num mono">{row.trades ? `${(100 * row.wins / row.trades).toFixed(1)}%` : '—'}</td>
            <td className="num mono">{row.trades ? money(row.maxDrawdown) : '—'}</td>
            <td>
              {!!row.trades && <button type="button" className="btn-link" onClick={() => inspect(row.key, row.indices)}>Trades</button>}
              {(group === 'year' || group === 'month') && <button type="button" className="btn-link"
                onClick={() => group === 'year' ? onYear(row.key) : onMonth(row.key)}>Open period</button>}
            </td>
          </tr>)}</tbody>
        </table></div>}
      <p className="panel-sub">Drawdown follows closed trades within each group. Groups with fewer than 10 trades are flagged as small samples.</p>
    </section>

    <section className="panel">
      <div className="panel-header">
        <h2>Best and worst trade days</h2>
        <div className="seg-control" role="group" aria-label="Rank trade days">
          {(['best', 'worst'] as const).map((value) => <button type="button" key={value}
            className={`seg-btn${dayFilter === value ? ' seg-btn-active' : ''}`} aria-pressed={dayFilter === value}
            onClick={() => setDayFilter(value)}>{value === 'best' ? 'Best days' : 'Worst days'}</button>)}
        </div>
      </div>
      {visibleDays.length ? <div className="table-wrap"><table className="data-table data-table-compact">
        <thead><tr><th scope="col">Session</th><th scope="col" className="num">Trades</th><th scope="col" className="num">{pnlLabel}</th>
          <th scope="col">Reference window</th><th scope="col">Fed funds rate</th><th scope="col">Inspect</th></tr></thead>
        <tbody>{visibleDays.map((day) => {
          const reference = referenceByDate.get(day.date)
          const rate = rateByDate.get(day.date)
          return <tr key={day.date}>
            <th scope="row">{day.date}</th><td className="num">{day.count}</td>
            <td className={`num mono ${tone(day.pnl)}`}>{money(day.pnl)}</td>
            <td>{reference ? `${reference.rangePoints.toFixed(2)} pt range · ${reference.rangePoints ? (reference.moveToRange * 100).toFixed(1) + '%' : '—'} move/range` : 'Unknown'}</td>
            <td>{rate ? <span title={`Observed ${rate.observationDate}; available from ${rate.availableFrom}`}>{rate.percent.toFixed(2)}%</span> : '—'}</td>
            <td>{day.firstReplay !== null && <button type="button" className="btn-link" onClick={() => onInspectTrade(day.firstReplay!)}>Open replay</button>}</td>
          </tr>
        })}</tbody>
      </table></div> : <p className="panel-sub">No trade days in this selection.</p>}
    </section>
  </div>
}
