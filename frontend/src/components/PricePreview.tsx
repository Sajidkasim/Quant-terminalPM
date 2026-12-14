import { useState } from 'react'
import type { HtfSettings } from '../types'
import { formatUsd } from '../format'
import { previewBracket } from '../htfPreview'

const defaults = { low: '20000', high: '20100', entry: '20050', longEdge: '19995', shortEdge: '20105', up: '20200', down: '19900' }
const price = (n: number) => n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
export function PricePreview({ settings: s }: { settings: HtfSettings }) {
  const [example, setExample] = useState(defaults)
  const [long, setLong] = useState(true)
  const [gap, setGap] = useState(30)
  const side = s.direction === 'long_only' || (s.direction === 'both' && long) ? 1 : -1
  const edge = side === 1 ? 'longEdge' : 'shortEdge'
  const target = side === 1 ? 'up' : 'down'
  const result = previewBracket(s, side, {
    low: Number(example.low), high: Number(example.high), entry: Number(example.entry),
    edge: Number(example[edge]), target: Number(example[target]), gap,
  })
  const field = (key: keyof typeof defaults, label: string) =>
    <label className="field">{label}
      <input inputMode="decimal" type="text" value={example[key]} onKeyDown={e => { if (e.key === 'Enter') e.preventDefault() }}
        onChange={e => setExample({ ...example, [key]: e.target.value })} />
    </label>
  return <details className="htf-advanced htf-preview">
    <summary>Price &amp; risk preview <span>Try example prices without changing the backtest</span></summary>
    <div className="htf-more">
      <div className="htf-preview-head">
        <div className="htf-chips" role="group" aria-label="Preview direction">
          <button type="button" aria-pressed={side === 1} disabled={s.direction === 'short_only'} onClick={() => setLong(true)}>Long</button>
          <button type="button" aria-pressed={side === -1} disabled={s.direction === 'long_only'} onClick={() => setLong(false)}>Short</button>
        </div>
        <p>Hypothetical {s.contract} trade · {s.sizingMode === 'risk_percent' ? formatUsd(s.accountSizeUsd * s.riskPercent / 100) + ' initial budget' : s.contracts + ' fixed contracts'}</p>
        <button type="button" className="btn btn-ghost btn-xs" onClick={() => { setExample(defaults); setGap(30) }}>Reset prices</button>
      </div>
      <div className="htf-row">
        {(s.entryModel === 'quadrant' || s.stopMode === 'structure') && <>{field('low', 'Structure leg low')}{field('high', 'Structure leg high')}</>}
        {s.entryModel !== 'quadrant' && field('entry', 'Example fill')}
        {field(edge, 'Key level far edge')}
        {s.targetMode !== 'fixed_rr' && field(target, 'Opposing target')}
      </div>
      {'error' in result ? <p role="status">{result.error}</p> : <>
        <div className="htf-bracket" aria-live="polite">
          <div><span>Stop · {result.risk.toFixed(2)} pts</span><strong>{price(result.stop)}</strong>
            <b className="tone-red">{formatUsd(result.stopNet)}</b></div>
          <div><span>Assumed fill · {result.size} {s.contract}</span><strong>{price(result.entry)}</strong>
            <b>{formatUsd(result.cost)} costs</b></div>
          <div><span>Target · {(result.reward / result.risk).toFixed(2)}R</span><strong>{price(result.target)}</strong>
            <b className="tone-green">{formatUsd(result.targetNet)}</b></div>
        </div>
        <div className="htf-distance" aria-hidden="true"><i style={{width: 100 * result.risk / (result.risk + result.reward) + '%'}} /></div>
        <label className="htf-shock">Gap through stop · {gap} pts
          <input type="range" min={0} max={300} step={1} value={gap} onChange={e => setGap(e.target.valueAsNumber)} />
          <strong className="tone-red">{formatUsd(result.gapNet)}</strong>
        </label>
        <p>Includes round-trip fees and slippage. The bar compares stop and target distances.
          {s.entryModel === 'quadrant' && ' The preview assumes an exact leg fill. Actual next-open prices can differ.'}</p>
      </>}
    </div>
  </details>
}
