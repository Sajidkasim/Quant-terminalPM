import { useEffect, useMemo, useState } from 'react'
import { api } from '../api'
import { formatUsd } from '../format'
import type { ClosedTrade, QuoteSample, SavedBacktest, TradeReplay } from '../types'

const nyTime = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'America/New_York', hour: '2-digit', minute: '2-digit', second: '2-digit', day: 'numeric', month: 'short',
})
const dollars = (cents: number) => formatUsd(cents / 100)
const time = (stamp?: number | null) => stamp != null ? `${nyTime.format(stamp * 1000)} NY` : 'Unrecorded'

export function FillAudit({ trade, replay, sourceSeconds }: { trade: ClosedTrade; replay: TradeReplay; sourceSeconds?: number | null }) {
  const [open, setOpen] = useState(false)
  const [quote, setQuote] = useState<QuoteSample | null>()
  const [quoteError, setQuoteError] = useState(false)
  const contract = trade.symbol.match(/(?:^|\()((?:MNQ|NQ|ES)[HMUZ]\d{1,2})\)?$/)?.[1]
  const filled = replay.modeledEntryAt ?? replay.entryTime
  const resting = replay.entryOrder === 'resting_limit' || replay.htf?.fillMode === 'limit'
  const eligible = replay.eligibleEntryAt ?? (resting ? replay.htf?.readyAt : null)
  const confirmed = resting && replay.htf ? replay.htf.structureAt : replay.signalConfirmedAt
  const signal = replay.htf?.confirmation ?? replay.quadrant?.confirmation ?? replay.signalKind ?? 'Recorded trigger'

  useEffect(() => {
    setQuote(undefined)
    setQuoteError(false)
    if (!open || !contract) return
    const controller = new AbortController()
    void api.executionQuote(contract, filled, controller.signal).then(value => {
      if (!controller.signal.aborted) setQuote(value)
    }).catch(() => { if (!controller.signal.aborted) setQuoteError(true) })
    return () => controller.abort()
  }, [contract, filled, open])

  return <details className="panel desk-details research-panel" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>Fill audit</summary>
    <dl className="research-facts">
      <div><dt>Signal</dt><dd>{signal} · {time(confirmed)}</dd></div>
      <div><dt>First eligible fill</dt><dd>{time(eligible)}</dd></div>
      <div><dt>Modeled fill</dt><dd>{replay.entryPrice.toFixed(2)} · {time(filled)}</dd></div>
      <div><dt>Source resolution</dt><dd>{sourceSeconds ? `${sourceSeconds}s source bars` : 'Source resolution unrecorded'} · {replay.barIntervalSeconds}s replay</dd></div>
      <div><dt>Bid / ask sample</dt><dd>{quote ? `${quote.bid.toFixed(2)} / ${quote.ask.toFixed(2)} · ${time(quote.observedAt)}`
        : quoteError ? 'Quote lookup failed' : contract && quote === undefined ? 'Checking local quote samples…' : 'No matching quote sample'}</dd></div>
      <div><dt>Competing stop and target</dt><dd>{replay.competingLevels ? 'Both reached in the source bar · stop won'
        : replay.competingLevels === false ? 'No same-bar tie recorded' : 'Tie status unrecorded'}</dd></div>
    </dl>
    <p className="panel-sub">The bracket checks the open first for gaps. If both levels are reachable within one bar, the stop takes priority. A resting entry uses the close to verify a favorable move when the touch could occur after the bar’s high or low.</p>
    {quote && <p className="panel-sub">Observed quote at or before modeled entry. It measures the nearby spread and does not recreate queue position.</p>}
  </details>
}

function entryType(trade: ClosedTrade) {
  const replay = trade.replay
  if (replay?.htf?.fillMode === 'reaction') return 'Reaction close'
  if (replay?.entryOrder === 'resting_limit' || replay?.htf?.fillMode === 'limit' || trade.reason.includes('confirmed at') && trade.reason.includes('tapped at')) return 'Resting limit'
  if (replay?.entryOrder === 'next_open' || replay?.htf?.fillMode === 'next' || replay?.quadrant) return 'Next open'
  return 'Unclassified'
}

function stopWidth(trade: ClosedTrade) {
  if (!trade.replay) return 'Unrecorded'
  const width = Math.abs(trade.replay.entryPrice - trade.replay.stopPrice)
  return width < 5 ? 'Under 5 pt' : width < 10 ? '5 to <10 pt' : width < 20 ? '10 to <20 pt' : '20+ pt'
}

export function ExecutionCosts({ run, onInspect }: { run: SavedBacktest; onInspect?: (index: number) => void }) {
  const [groupBy, setGroupBy] = useState<'entry' | 'stop'>('entry')
  const rows = useMemo(() => {
    const groups = new Map<string, { trades: number; costs: number; net: number; extra: number }>()
    for (const trade of run.trades) {
      const size = trade.replay?.shares
      const pointValue = trade.replay?.pointMultiplier
      if (!size || !pointValue || trade.grossPnlCents === null) continue
      const key = groupBy === 'entry' ? entryType(trade) : stopWidth(trade)
      const group = groups.get(key) ?? { trades: 0, costs: 0, net: 0, extra: 0 }
      group.trades++
      group.costs += trade.grossPnlCents - trade.netPnlCents
      group.net += trade.netPnlCents
      group.extra += 2 * 25 * size * pointValue
      groups.set(key, group)
    }
    return Array.from(groups).sort(([a], [b]) => a.localeCompare(b, 'en', { numeric: true }))
  }, [run.trades, groupBy])
  const samples = useMemo(() => {
    const indices = run.trades.flatMap((trade, i) => trade.replay ? [i] : [])
    return Array.from(new Set([indices[0], indices[Math.floor(indices.length / 2)], indices.at(-1)])).filter((i): i is number => i !== undefined)
  }, [run.trades])
  if (run.pnlBasis !== 'net' || !rows.length) return null
  return <details className="panel desk-details research-panel">
    <summary>Fill samples and costs by setup</summary>
    <label className="field">Group cost stress by<select value={groupBy} onChange={event => setGroupBy(event.target.value as typeof groupBy)}>
      <option value="entry">Entry type</option><option value="stop">Initial stop width</option>
    </select></label>
    <div className="table-wrap"><table className="data-table">
      <thead><tr><th>Group</th><th className="num">Trades</th><th className="num">Recorded costs</th><th className="num">Net P&amp;L</th>
        <th className="num">With +1 tick/side</th><th className="num">With +2 ticks/side</th></tr></thead>
      <tbody>{rows.map(([label, row]) => <tr key={label}>
        <th scope="row">{label}</th><td className="num">{row.trades}</td><td className="num">{dollars(row.costs)}</td>
        <td className="num">{dollars(row.net)}</td><td className="num">{dollars(row.net - row.extra)}</td><td className="num">{dollars(row.net - 2 * row.extra)}</td>
      </tr>)}</tbody>
    </table></div>
    <p className="panel-sub">Reprices recorded fills and quantities. {rows.reduce((sum, [, row]) => sum + row.trades, 0)} of {run.summary.tradeCount} trades have the required fields.</p>
    {!!onInspect && !!samples.length && <div className="row-actions">
      {samples.map(index => <button type="button" key={index} className="btn btn-ghost btn-sm" onClick={() => onInspect(index)}>
        Replay {run.trades[index].sessionDate ?? run.trades[index].closedAt.slice(0, 10)}
      </button>)}
    </div>}
  </details>
}
