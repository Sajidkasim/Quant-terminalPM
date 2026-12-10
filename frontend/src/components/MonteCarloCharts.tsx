import { useMemo, useState } from 'react'
import { formatUsd } from '../format'
import type { SavedBacktest, SimulationResult } from '../types'

const dollars = (cents: number) => formatUsd(cents / 100)

function buildEquityFan(sim: SimulationResult, accountSizeUsd: number | null) {
  const fan = sim.equityFan
  if (!fan) return null
  const baseUsd = accountSizeUsd ?? 0
  const usd = (path: number[]) => path.map((cents) => baseUsd + cents / 100)
  const actual = usd(fan.actual)
  const p05 = usd(fan.p05)
  const p50 = usd(fan.p50)
  const p95 = usd(fan.p95)
  const samples = fan.samples.map(usd)
  const all = [...actual, ...p05, ...p95, ...samples.flat()]
  return { indices: fan.indices, horizon: fan.indices.at(-1) ?? 0, actual, p05, p50, p95, samples,
    minVal: Math.min(...all), maxVal: Math.max(...all), baseUsd }
}

type FanData = NonNullable<ReturnType<typeof buildEquityFan>>

export function MonteCarloCharts({
  run,
  simulation,
  accountSizeUsd,
}: {
  run: SavedBacktest
  simulation: SimulationResult
  accountSizeUsd: number | null
}) {
  const [hoveredBin, setHoveredBin] = useState<number | null>(null)
  const fan = useMemo(() => buildEquityFan(simulation, accountSizeUsd), [simulation, accountSizeUsd])

  const histDd = run.summary.maxDrawdownCents
  const pctOfAcct = (cents: number) =>
    accountSizeUsd ? `${((cents / 100 / accountSizeUsd) * 100).toFixed(2)}% of $${(accountSizeUsd / 1000).toFixed(accountSizeUsd % 1000 === 0 ? 0 : 1)}k` : null

  // Histogram geometry
  const bins = simulation.bins
  const maxCount = Math.max(1, ...bins.map((b) => b.count))
  const minBin = bins.length ? bins[0].fromCents : 0
  const maxBin = bins.length ? Math.max(bins[bins.length - 1].toCents, minBin + 1) : 1
  const histW = 560
  const histH = 220
  const hPadL = 44
  const hPadR = 16
  const hPadT = 28
  const hPadB = 34
  const plotW = histW - hPadL - hPadR
  const plotH = histH - hPadT - hPadB
  const ddToX = (cents: number) => {
    const frac = Math.max(0, Math.min(1, (cents - minBin) / Math.max(1, maxBin - minBin)))
    return hPadL + frac * plotW
  }
  const activeBin = hoveredBin != null ? bins[hoveredBin] : null

  // Equity Fan geometry
  const fanW = 560
  const fanH = 220
  const fPadL = 62
  const fPadR = 16
  const fPadT = 18
  const fPadB = 28
  const fPlotW = fanW - fPadL - fPadR
  const fPlotH = fanH - fPadT - fPadB
  const toFanPts = (series: number[], f: FanData) =>
    series
      .map((val, idx) => {
        const x = fPadL + (f.indices[idx] / Math.max(1, f.horizon)) * fPlotW
        const y = fPadT + (1 - (val - f.minVal) / Math.max(1, f.maxVal - f.minVal)) * fPlotH
        return `${x.toFixed(1)},${y.toFixed(1)}`
      })
      .join(' ')

  const fanBandPath = useMemo(() => {
    if (!fan) return ''
    const top = fan.p95.map((val, idx) => {
      const x = fPadL + (fan.indices[idx] / Math.max(1, fan.horizon)) * fPlotW
      const y = fPadT + (1 - (val - fan.minVal) / Math.max(1, fan.maxVal - fan.minVal)) * fPlotH
      return `${idx === 0 ? 'M' : 'L'}${x.toFixed(1)},${y.toFixed(1)}`
    })
    const bot = [...fan.p05].reverse().map((val, revIdx) => {
      const idx = fan.indices.length - 1 - revIdx
      const x = fPadL + (fan.indices[idx] / Math.max(1, fan.horizon)) * fPlotW
      const y = fPadT + (1 - (val - fan.minVal) / Math.max(1, fan.maxVal - fan.minVal)) * fPlotH
      return `L${x.toFixed(1)},${y.toFixed(1)}`
    })
    return `${top.join(' ')} ${bot.join(' ')} Z`
  }, [fan, fPlotW, fPlotH])

  const yTicks = fan
    ? [0, 0.25, 0.5, 0.75, 1].map((t) => {
        const val = fan.minVal + t * (fan.maxVal - fan.minVal)
        const y = fPadT + (1 - t) * fPlotH
        return { val, y }
      })
    : []

  const compactUsd = (usd: number) => {
    const abs = Math.abs(usd)
    const sign = usd < 0 ? '-' : ''
    if (abs >= 10000) return `${sign}$${(abs / 1000).toFixed(1)}k`
    return `${sign}$${abs.toFixed(0)}`
  }

  return (
    <div className="simulation-result" aria-live="polite">
      <div className="mc-kpi-grid">
        <div className="mc-kpi mc-kpi-lime">
          <span className="mc-kpi-label">Historical drawdown</span>
          <strong className="mc-kpi-val mono">{dollars(histDd)}</strong>
          {pctOfAcct(histDd) && <span className="mc-kpi-sub mono">{pctOfAcct(histDd)}</span>}
        </div>
        <div className="mc-kpi mc-kpi-green">
          <span className="mc-kpi-label">Median sampled (P50)</span>
          <strong className="mc-kpi-val mono">{dollars(simulation.medianDrawdownCents)}</strong>
          {pctOfAcct(simulation.medianDrawdownCents) && <span className="mc-kpi-sub mono">{pctOfAcct(simulation.medianDrawdownCents)}</span>}
        </div>
        <div className="mc-kpi mc-kpi-amber">
          <span className="mc-kpi-label">95th percentile (P95)</span>
          <strong className="mc-kpi-val mono">{dollars(simulation.p95DrawdownCents)}</strong>
          {pctOfAcct(simulation.p95DrawdownCents) && <span className="mc-kpi-sub mono">{pctOfAcct(simulation.p95DrawdownCents)}</span>}
        </div>
        <div className="mc-kpi mc-kpi-red">
          <span className="mc-kpi-label">Worst sampled</span>
          <strong className="mc-kpi-val mono">{dollars(simulation.worstSampledDrawdownCents)}</strong>
          {pctOfAcct(simulation.worstSampledDrawdownCents) && <span className="mc-kpi-sub mono">{pctOfAcct(simulation.worstSampledDrawdownCents)}</span>}
        </div>
      </div>

      {simulation.medianEndingPnlCents != null && (
        <div className="mc-ending-strip mono">
          <span>Ending P&amp;L range:</span>
          <span className="tone-red">P05 {simulation.p05EndingPnlCents != null ? dollars(simulation.p05EndingPnlCents) : '—'}</span>
          <span>Median <strong>{dollars(simulation.medianEndingPnlCents)}</strong></span>
          <span className="tone-green">P95 {simulation.p95EndingPnlCents != null ? dollars(simulation.p95EndingPnlCents) : '—'}</span>
        </div>
      )}

      <div className="mc-visual-grid">
        <div className="mc-chart-card">
          <div className="mc-chart-head">
            <div>
              <h3>Drawdown distribution</h3>
              <p className="panel-sub mono">
                {activeBin
                  ? `${dollars(activeBin.fromCents)} – ${dollars(activeBin.toCents)} · ${activeBin.count} trials (${((activeBin.count / simulation.trials) * 100).toFixed(1)}%)`
                  : `${simulation.trials.toLocaleString()} trials · Seed ${simulation.seed} · Hover any bar for details`}
              </p>
            </div>
            <div className="mc-legend mono">
              <span><i className="mc-dot mc-dot-lime" /> Actual</span>
              <span><i className="mc-dot mc-dot-green" /> P50</span>
              <span><i className="mc-dot mc-dot-red" /> P95</span>
            </div>
          </div>

          <svg className="mc-svg" viewBox={`0 0 ${histW} ${histH}`} role="img" aria-label="Monte Carlo drawdown distribution histogram">
            {[0.25, 0.5, 0.75, 1].map((frac) => {
              const y = hPadT + (1 - frac) * plotH
              const countLbl = Math.round(frac * maxCount)
              return (
                <g key={frac}>
                  <line x1={hPadL} y1={y} x2={histW - hPadR} y2={y} stroke="rgba(255,255,255,0.06)" strokeDasharray="3 3" />
                  <text x={hPadL - 6} y={y + 3} textAnchor="end" className="mc-axis-text">{countLbl}</text>
                </g>
              )
            })}
            <line x1={hPadL} y1={hPadT + plotH} x2={histW - hPadR} y2={hPadT + plotH} stroke="rgba(255,255,255,0.14)" />

            {bins.map((bin, idx) => {
              const gap = 4
              const bw = Math.max(6, plotW / Math.max(1, bins.length) - gap)
              const x = hPadL + idx * (plotW / Math.max(1, bins.length)) + gap / 2
              const bh = (bin.count / maxCount) * plotH
              const y = hPadT + plotH - bh
              const mid = (bin.fromCents + bin.toCents) / 2
              const fill =
                mid <= simulation.medianDrawdownCents ? '#34d399' :
                mid <= simulation.p95DrawdownCents ? '#fbbf24' :
                '#fb7185'
              const isHover = hoveredBin === idx
              return (
                <g
                  key={bin.fromCents}
                  className="mc-bar-group"
                  onMouseEnter={() => setHoveredBin(idx)}
                  onMouseLeave={() => setHoveredBin(null)}
                >
                  <rect
                    x={x}
                    y={y}
                    width={bw}
                    height={Math.max(2, bh)}
                    rx={3}
                    fill={fill}
                    opacity={hoveredBin == null ? 0.84 : isHover ? 1 : 0.38}
                  />
                  {bin.count > 0 && (
                    <text x={x + bw / 2} y={Math.max(hPadT + 10, y - 4)} textAnchor="middle" className="mc-bar-count">
                      {bin.count}
                    </text>
                  )}
                  {(idx === 0 || idx === bins.length - 1 || idx === Math.floor(bins.length / 2)) && (
                    <text x={x + bw / 2} y={histH - 10} textAnchor="middle" className="mc-axis-text">
                      {compactUsd(bin.fromCents / 100)}
                    </text>
                  )}
                </g>
              )
            })}

            {[
              { val: histDd, color: '#c8f169', label: 'Actual', dy: 12 },
              { val: simulation.medianDrawdownCents, color: '#34d399', label: 'P50', dy: 22 },
              { val: simulation.p95DrawdownCents, color: '#fb7185', label: 'P95', dy: 12 },
            ].map((marker) => {
              const mx = ddToX(marker.val)
              return (
                <g key={marker.label}>
                  <line x1={mx} y1={hPadT - 4} x2={mx} y2={hPadT + plotH} stroke={marker.color} strokeWidth={1.5} strokeDasharray="4 3" />
                  <text x={Math.min(histW - 22, Math.max(hPadL + 16, mx))} y={marker.dy} textAnchor="middle" fill={marker.color} className="mc-marker-label">
                    {marker.label}
                  </text>
                </g>
              )
            })}
          </svg>
        </div>

        {!fan && <p className="panel-sub">Run the simulation again to show equity paths.</p>}
        {fan && (
          <div className="mc-chart-card">
            <div className="mc-chart-head">
              <div>
                <h3>Simulated equity paths</h3>
                <p className="panel-sub mono">
                  {simulation.method === 'trade-order-shuffle-v1'
                    ? `Reshuffled ${run.trades.length} trades · P05–P95 band + ${fan.samples.length} sample paths`
                    : `${simulation.blockSessions ?? 3}-session blocks · P05–P95 band + ${fan.samples.length} sample paths`}
                </p>
              </div>
              <div className="mc-legend mono">
                <span><i className="mc-dot mc-dot-lime" /> Actual</span>
                <span><i className="mc-dot mc-dot-green" /> Median</span>
                <span><i className="mc-dot mc-dot-band" /> P05–P95</span>
              </div>
            </div>

            <svg className="mc-svg" viewBox={`0 0 ${fanW} ${fanH}`} role="img" aria-label="Monte Carlo simulated equity curves">
              {yTicks.map((tick) => (
                <g key={tick.val}>
                  <line x1={fPadL} y1={tick.y} x2={fanW - fPadR} y2={tick.y} stroke="rgba(255,255,255,0.06)" strokeDasharray="3 3" />
                  <text x={fPadL - 6} y={tick.y + 3} textAnchor="end" className="mc-axis-text">
                    {compactUsd(tick.val)}
                  </text>
                </g>
              ))}
              {(() => {
                const by = fPadT + (1 - (fan.baseUsd - fan.minVal) / Math.max(1, fan.maxVal - fan.minVal)) * fPlotH
                return <line x1={fPadL} y1={by} x2={fanW - fPadR} y2={by} stroke="rgba(255,255,255,0.22)" strokeDasharray="2 3" />
              })()}

              <path d={fanBandPath} fill="rgba(52, 211, 153, 0.13)" />
              {fan.samples.map((path, idx) => (
                <polyline key={idx} points={toFanPts(path, fan)} fill="none" stroke="rgba(148, 163, 184, 0.22)" strokeWidth={1} />
              ))}
              <polyline points={toFanPts(fan.p50, fan)} fill="none" stroke="#34d399" strokeWidth={1.75} strokeDasharray="5 3" />
              <polyline points={toFanPts(fan.actual, fan)} fill="none" stroke="#c8f169" strokeWidth={2.5} strokeLinejoin="round" />

              <text x={fPadL} y={fanH - 8} textAnchor="start" className="mc-axis-text">Start</text>
              <text x={fanW - fPadR} y={fanH - 8} textAnchor="end" className="mc-axis-text">
                {simulation.method === 'session-block-bootstrap-v1' ? `Session ${fan.horizon}` : `Trade ${fan.horizon}`}
              </text>
            </svg>
          </div>
        )}
      </div>

      <p className="panel-sub">
        {simulation.method === 'trade-order-shuffle-v1'
          ? 'Trade shuffling breaks historical loss clustering while keeping ending P&L identical.'
          : 'Session blocks preserve within-day trade order, include zero-trade covered days, and split at data gaps.'}{' '}
        Both estimates use this historical sample.
      </p>
    </div>
  )
}
