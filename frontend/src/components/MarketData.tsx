import { useEffect, useState } from 'react'
import { api } from '../api'
import type { BacktestOptions } from '../types'

const points = { NQ: 20, MNQ: 2, ES: 50 }

export function MarketData({ fullPage = false }: { fullPage?: boolean }) {
  const [open, setOpen] = useState(false)
  const [options, setOptions] = useState<BacktestOptions>()
  const [error, setError] = useState(false)
  const [market, setMarket] = useState<keyof typeof points>('NQ')
  const [resolution, setResolution] = useState<'seconds' | 'minute'>('minute')

  useEffect(() => {
    if (!open && !fullPage) return
    const controller = new AbortController()
    setError(false)
    void api.backtestOptions(controller.signal).then(setOptions).catch(() => {
      if (!controller.signal.aborted) setError(true)
    })
    return () => controller.abort()
  }, [open, fullPage])

  const nq = options?.datasets.find(item => item.secondMonths && item.dataContracts.includes('NQ'))
    ?? options?.datasets.find(item => !item.paired && item.dataContracts.includes('NQ'))
  const es = options?.datasets.find(item => !item.paired && item.dataContracts.includes('ES'))
  const mnq = options?.datasets.find(item => !item.paired && item.dataContracts.includes('MNQ'))
  const spot = options?.spotDatasets ?? []
  const rows = [nq, mnq, es].flatMap(item => {
    if (!item) return []
    const months = item.months.filter(month => month.coverage !== 'outside-range')
    const source = item.secondMonths ? 'Seconds + minute fallback' : item.schemaType === 'ohlcv-1m' ? 'One minute' : 'One second'
    return [{ symbol: item.dataContracts.join(' / '), source, dates: `${months[0]?.month ?? '—'} to ${months.at(-1)?.month ?? '—'}`, use: 'Backtests' }]
  }).concat(spot.map(item => ({ symbol: item.symbol, source: 'Dukascopy · 1m bid', dates: `${item.firstDay} to ${item.lastDay}`, use: 'Data only' })))

  const inventory = error ? <p className="panel-sub">Market data is unavailable.</p>
      : !options ? <p className="panel-sub" role="status">Checking local data…</p>
        : rows.length ? <div className="table-wrap"><table className="data-table">
          <thead><tr><th scope="col">Market</th><th scope="col">Data</th><th scope="col">Archive span</th><th scope="col">Available for</th></tr></thead>
          <tbody>{rows.map(item => <tr key={item.symbol}>
            <th scope="row">{item.symbol}</th><td>{item.source}</td><td className="mono">{item.dates}</td><td>{item.use}</td>
          </tr>)}</tbody>
        </table></div> : <p className="panel-sub">No local replay archives found in Primus-data.</p>

  if (!fullPage) return <details className="panel desk-details" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>Market data</summary>{inventory}
  </details>

  const archive = market === 'ES' ? es : market === 'MNQ' ? mnq ?? nq : nq
  const months = resolution === 'minute' ? archive?.months
    : archive?.secondMonths ?? (archive?.schemaType === 'ohlcv-1s' ? archive.months : undefined)
  const counts = months?.reduce((total, row) => ({
    seen: total.seen + (row.estimatedSessions ?? 0), expected: total.expected + (row.expectedSessions ?? 0),
  }), { seen: 0, expected: 0 })
  const gaps = months?.filter(row => row.coverage !== 'in-range') ?? []
  const coverageMessage = error ? 'Could not load coverage' : options ? 'No archive at this resolution' : 'Checking local data…'
  return <div className="view-stack">
    <header className="view-header"><h1>Market data</h1></header>
    <section className="panel research-panel"><h2>Coverage</h2>
      <div className="form-grid-2">
        <label className="field">Contract<select value={market} onChange={event => setMarket(event.target.value as keyof typeof points)}>
          <option>NQ</option><option>MNQ</option><option>ES</option>
        </select></label>
        <label className="field">Entry timeframe<select value={resolution} onChange={event => setResolution(event.target.value as typeof resolution)}>
          <option value="minute">1 minute or longer</option><option value="seconds">Under 1 minute</option>
        </select></label>
      </div>
      <dl className="research-facts">
        <div><dt>Price series</dt><dd>{archive?.dataContracts.join(' / ') ?? '—'}</dd></div>
        <div><dt>Contract tick value</dt><dd>${(points[market] / 4).toFixed(2)} per 0.25 points</dd></div>
        <div><dt>Estimated coverage</dt><dd>{counts?.expected ? `${counts.seen.toLocaleString()} / ${counts.expected.toLocaleString()} sessions` : coverageMessage}</dd></div>
        <div><dt>Missing from estimate</dt><dd>{counts?.expected ? (counts.expected - counts.seen).toLocaleString() : '—'}</dd></div>
      </dl>
      <p className="panel-sub">Estimates use archive mappings and availability flags. Each run checks actual bars and reports missing sessions in Rules &amp; data.</p>
      {!!gaps.length && <details className="desk-details"><summary>Months with gaps ({gaps.length})</summary>
        <div className="table-wrap"><table className="data-table"><thead><tr><th>Month</th><th>Estimated sessions</th><th>Coverage</th></tr></thead>
          <tbody>{gaps.map(row => <tr key={row.month}><th scope="row">{row.month}</th><td>{row.estimatedSessions ?? '—'} / {row.expectedSessions ?? '—'}</td>
            <td>{row.coverage === 'partial' ? 'Partial' : 'Unavailable'}</td></tr>)}</tbody></table></div>
      </details>}
    </section>
    <section className="panel research-panel"><h2>Session and roll</h2>
      <dl className="research-facts"><div><dt>Clock</dt><dd>America/New_York</dd></div>
        <div><dt>Cash session</dt><dd>09:30–16:00 · early closes apply</dd></div>
        <div><dt>Electronic session</dt><dd>18:00–17:00 · holiday schedule applies</dd></div>
        <div><dt>Outright roll</dt><dd>Monday before quarterly third-Friday expiry</dd></div>
      </dl>
      <p className="panel-sub">Single-market strategies read their selected price series. SMT reads NQ and ES for sweeps and confirmation, then executes at NQ prices. MNQ may use NQ prices with MNQ sizing.</p>
    </section>
    <section className="panel research-panel"><h2>Local archives</h2>{inventory}</section>
  </div>
}
