import { useEffect, useRef, useState } from 'react'
import {
  CandlestickSeries, ColorType, LineSeries, LineStyle, LineType, createChart, createSeriesMarkers,
  type IPriceLine, type ISeriesApi, type SeriesMarker, type Time, type UTCTimestamp,
} from 'lightweight-charts'
import { formatUsd } from '../format'
import type { ClosedTrade, TradeReplay } from '../types'

const nyTime = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'America/New_York', hour: '2-digit', minute: '2-digit',
})
const nyTimeWithSeconds = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'America/New_York', hour: '2-digit', minute: '2-digit', second: '2-digit',
})
const utcDate = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'UTC', day: '2-digit', month: 'short',
})
const price = new Intl.NumberFormat('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })

function createDeskChart(container: HTMLDivElement) {
  const chart = createChart(container, { autoSize: true })
  function applyTheme() {
    const style = getComputedStyle(document.documentElement)
    const token = (key: string) => style.getPropertyValue(key).trim()
    chart.applyOptions({
      layout: {
        background: { type: ColorType.Solid, color: token('--primus-surface') },
        textColor: token('--primus-ink-2'), attributionLogo: true,
      },
      grid: {
        vertLines: { visible: false },
        horzLines: { color: token('--primus-border') },
      },
      rightPriceScale: { borderColor: token('--primus-border') },
      timeScale: { borderColor: token('--primus-border') },
    })
  }
  applyTheme()
  const observer = new MutationObserver(applyTheme)
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] })
  return { chart, dispose: () => { observer.disconnect(); chart.remove() } }
}

export function ChartCredit() {
  return <p className="backtest-chart-credit">
    TradingView Lightweight Charts™ · Copyright © 2025 <a href="https://www.tradingview.com/">TradingView, Inc.</a>
  </p>
}

export function EquityChart({ trades }: { trades: ClosedTrade[] }) {
  const container = useRef<HTMLDivElement>(null)
  const [view, setView] = useState<'equity' | 'drawdown'>('equity')
  useEffect(() => {
    if (!container.current || !trades.length) return
    const { chart, dispose } = createDeskChart(container.current)
    chart.applyOptions({
      localization: {
        priceFormatter: (value: number) => formatUsd(value),
        timeFormatter: (value: Time) => typeof value === 'number' ? utcDate.format(value * 1000) : String(value),
      },
    })
    const series = chart.addSeries(LineSeries, {
      color: view === 'equity' ? '#36a887' : '#d37570',
      lineType: LineType.WithSteps, lineWidth: 2, priceLineVisible: false,
    })
    const data = new Map<number, number>([[Math.floor(Date.parse(trades[0].closedAt) / 1000) - 1, 0]])
    let cumulative = 0
    let peak = 0
    for (const trade of trades) {
      cumulative += trade.netPnlCents
      peak = Math.max(peak, cumulative)
      data.set(Math.floor(Date.parse(trade.closedAt) / 1000), (view === 'equity' ? cumulative : cumulative - peak) / 100)
    }
    series.setData(Array.from(data, ([time, value]) => ({ time: time as UTCTimestamp, value })))
    chart.timeScale().fitContent()
    return dispose
  }, [trades, view])
  if (!trades.length) return null
  return <section className="panel">
    <div className="panel-header">
      <div><h2>Performance curve</h2><p className="panel-sub">Closed trades only · USD · dates in UTC</p></div>
      <div className="row-actions">
        <button type="button" className={`btn ${view === 'equity' ? 'btn-primary' : 'btn-ghost'}`}
          aria-pressed={view === 'equity'} onClick={() => setView('equity')}>Cumulative P&amp;L</button>
        <button type="button" className={`btn ${view === 'drawdown' ? 'btn-primary' : 'btn-ghost'}`}
          aria-pressed={view === 'drawdown'} onClick={() => setView('drawdown')}>Drawdown</button>
      </div>
    </div>
    <div className="backtest-chart" ref={container} role="img"
      aria-label={view === 'equity' ? 'Cumulative profit and loss at each trade close' : 'Drawdown from prior peaks at each trade close'} />
  </section>
}

type CandleChart = {
  series: ISeriesApi<'Candlestick', Time>
  markers: ReturnType<typeof createSeriesMarkers<Time>>
  fit: () => void
  stop?: IPriceLine
  target?: IPriceLine
}

const exitLabels = { timed: 'Time exit', stop: 'Stop exit', gap_stop: 'Stop gap', target: 'Target exit' }

export function TradeChart({ replay }: { replay: TradeReplay }) {
  const container = useRef<HTMLDivElement>(null)
  const instance = useRef<CandleChart | null>(null)
  const [cursor, setCursor] = useState(replay.bars.length - 1)
  const [playing, setPlaying] = useState(false)
  const last = replay.bars.length - 1
  const timestamp = replay.bars[cursor].time
  const entered = timestamp >= replay.entryTime
  const exited = timestamp >= replay.exitTime
  const isLong = replay.side === 'long'
  const showSeconds = replay.barIntervalSeconds === 5
  const clock = showSeconds ? nyTimeWithSeconds : nyTime
  const exitLabel = exitLabels[replay.exitKind]

  useEffect(() => {
    if (!container.current) return
    const { chart, dispose } = createDeskChart(container.current)
    const formatTime = (time: Time) => typeof time === 'number' ? clock.format(time * 1000) : String(time)
    chart.applyOptions({
      localization: { timeFormatter: formatTime },
      timeScale: { timeVisible: true, secondsVisible: showSeconds, tickMarkFormatter: formatTime },
    })
    const series = chart.addSeries(CandlestickSeries, {
      upColor: '#36a887', downColor: '#d37570', wickUpColor: '#36a887', wickDownColor: '#d37570',
      borderVisible: false, priceLineVisible: false, lastValueVisible: false,
    })
    instance.current = { series, markers: createSeriesMarkers(series), fit: () => chart.timeScale().fitContent() }
    return () => { instance.current = null; dispose() }
  }, [clock, showSeconds])

  useEffect(() => {
    const chart = instance.current
    if (!chart) return
    chart.series.setData(replay.bars.slice(0, cursor + 1).map((bar) => ({ ...bar, time: bar.time as UTCTimestamp })))
    const markers: SeriesMarker<Time>[] = []
    if (replay.signalTime != null && timestamp >= replay.signalTime) markers.push({
      time: replay.signalTime as UTCTimestamp, position: isLong ? 'aboveBar' : 'belowBar',
      color: '#467fbd', shape: 'square', text: 'Structure shift',
    })
    if (entered) markers.push({
      time: replay.entryTime as UTCTimestamp, position: isLong ? 'belowBar' : 'aboveBar',
      color: '#7772db', shape: isLong ? 'arrowUp' : 'arrowDown', text: isLong ? 'Long entry' : 'Short entry',
    })
    if (exited) markers.push({
      time: replay.exitTime as UTCTimestamp, position: isLong ? 'aboveBar' : 'belowBar',
      color: '#d17e39', shape: 'circle', text: exitLabel,
    })
    chart.markers.setMarkers(markers)
    if (entered && !chart.stop) {
      chart.stop = chart.series.createPriceLine({
        price: replay.stopPrice, title: 'Stop', color: '#d37570', lineStyle: LineStyle.Dashed, lineWidth: 1,
      })
    } else if (!entered && chart.stop) {
      chart.series.removePriceLine(chart.stop)
      chart.stop = undefined
    }
    if (entered && replay.targetPrice != null && !chart.target) {
      chart.target = chart.series.createPriceLine({
        price: replay.targetPrice, title: 'Target', color: '#36a887', lineStyle: LineStyle.Dashed, lineWidth: 1,
      })
    } else if (!entered && chart.target) {
      chart.series.removePriceLine(chart.target)
      chart.target = undefined
    }
    chart.fit()
  }, [replay, cursor, timestamp, entered, exited, isLong, exitLabel])

  useEffect(() => {
    if (!playing || cursor >= last) return
    const timer = window.setTimeout(() => {
      setCursor(cursor + 1)
      if (cursor + 1 === last) setPlaying(false)
    }, showSeconds ? 150 : 450)
    return () => window.clearTimeout(timer)
  }, [playing, cursor, last, showSeconds])

  function togglePlayback() {
    if (playing) setPlaying(false)
    else {
      if (cursor === last) setCursor(0)
      setPlaying(true)
    }
  }

  return <>
    <div className="replay-controls">
      <button className="btn btn-primary btn-sm" type="button" onClick={togglePlayback} disabled={last === 0}>
        {playing ? 'Pause replay' : cursor === last ? 'Replay trade' : 'Play replay'}
      </button>
      <button className="btn btn-ghost btn-sm" type="button" disabled={cursor === 0}
        onClick={() => { setPlaying(false); setCursor(cursor - 1) }}>Previous bar</button>
      <button className="btn btn-ghost btn-sm" type="button" disabled={cursor === last}
        onClick={() => { setPlaying(false); setCursor(cursor + 1) }}>Next bar</button>
      <button className="btn btn-ghost btn-sm" type="button" disabled={cursor === last}
        onClick={() => { setPlaying(false); setCursor(last) }}>Show full trade</button>
      <span className="panel-sub">{clock.format(timestamp * 1000)} New York · Bar {cursor + 1} of {last + 1}</span>
    </div>
    <div className="backtest-chart trade-candles" ref={container} role="img"
      aria-label={`${showSeconds ? 'Five-second' : 'One-minute'} candles with trade levels and fills`} />
    <dl className="backtest-metrics trade-price-summary">
      <div><dt>{isLong ? 'Long entry' : 'Short entry'}</dt><dd>{entered ? price.format(replay.entryPrice) : '—'}</dd></div>
      <div><dt>Stop level</dt><dd>{entered ? price.format(replay.stopPrice) : '—'}</dd></div>
      {replay.targetPrice != null && <div><dt>Target level</dt><dd>{entered ? price.format(replay.targetPrice) : '—'}</dd></div>}
      <div><dt>{exited ? exitLabel : 'Exit price'}</dt><dd>{exited ? price.format(replay.exitPrice) : '—'}</dd></div>
    </dl>
  </>
}
