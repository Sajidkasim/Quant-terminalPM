import { useEffect, useMemo, useRef, useState } from 'react'
import {
  AreaSeries, CandlestickSeries, ColorType, LineStyle, LineType, createChart, createSeriesMarkers,
  type IChartApi, type IPriceLine, type ISeriesApi, type SeriesMarker, type Time, type UTCTimestamp,
} from 'lightweight-charts'
import { formatUsd } from '../format'
import type { ClosedTrade, ReplayBar, TradeReplay } from '../types'

const SPEED_KEY = 'primus-replay-speed-ms'
const MIN_MS = 100
const MAX_MS = 3000
const DEFAULT_MS = 650

const SPEED_PRESETS = [
  { label: '0.25×', ms: 2400 },
  { label: '0.5×', ms: 1200 },
  { label: '1×', ms: 650 },
  { label: '2×', ms: 300 },
  { label: '4×', ms: 140 },
] as const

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

function loadSavedSpeed(): number {
  try {
    const raw = Number(localStorage.getItem(SPEED_KEY))
    if (Number.isFinite(raw) && raw >= MIN_MS && raw <= MAX_MS) return Math.round(raw / 50) * 50
  } catch {
    // Ignore storage errors
  }
  return DEFAULT_MS
}

function formatPace(ms: number): string {
  const sec = ms / 1000
  return sec >= 1 ? `${sec.toFixed(sec % 1 === 0 ? 1 : 2)}s/bar` : `${ms}ms/bar`
}

function createDeskChart(container: HTMLDivElement) {
  const chart = createChart(container, { autoSize: true })
  function applyTheme() {
    const style = getComputedStyle(document.documentElement)
    const token = (key: string) => style.getPropertyValue(key).trim()
    const isDark = document.documentElement.dataset.theme !== 'light'
    chart.applyOptions({
      layout: {
        background: { type: ColorType.Solid, color: token('--primus-chart-bg') || token('--primus-surface') },
        textColor: token('--primus-muted'),
        fontFamily: 'Inter, -apple-system, BlinkMacSystemFont, sans-serif',
        fontSize: 11,
        attributionLogo: true,
      },
      grid: {
        vertLines: { visible: true, color: isDark ? 'rgba(255,255,255,0.03)' : 'rgba(16,21,19,0.04)' },
        horzLines: { color: isDark ? 'rgba(255,255,255,0.055)' : 'rgba(16,21,19,0.06)' },
      },
      crosshair: {
        vertLine: { color: isDark ? 'rgba(200,241,105,0.28)' : 'rgba(34,88,60,0.28)', labelBackgroundColor: isDark ? '#1e2622' : '#101513' },
        horzLine: { color: isDark ? 'rgba(200,241,105,0.28)' : 'rgba(34,88,60,0.28)', labelBackgroundColor: isDark ? '#1e2622' : '#101513' },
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

function aggregateBars(bars: ReplayBar[], intervalSeconds: number): ReplayBar[] {
  const map = new Map<number, ReplayBar>()
  for (const bar of bars) {
    const bucket = bar.time - (bar.time % intervalSeconds)
    const existing = map.get(bucket)
    if (!existing) {
      map.set(bucket, { time: bucket, open: bar.open, high: bar.high, low: bar.low, close: bar.close })
    } else {
      existing.high = Math.max(existing.high, bar.high)
      existing.low = Math.min(existing.low, bar.low)
      existing.close = bar.close
    }
  }
  return Array.from(map.values()).sort((a, b) => a.time - b.time)
}

export function ChartCredit() {
  return <p className="backtest-chart-credit">
    TradingView Lightweight Charts™ · Copyright © 2025 <a href="https://www.tradingview.com/">TradingView, Inc.</a>
  </p>
}

export function EquityChart({
  trades,
  subtitle,
  startingBalanceUsd,
}: {
  trades: ClosedTrade[]
  subtitle?: string
  startingBalanceUsd?: number | null
}) {
  const container = useRef<HTMLDivElement>(null)
  const hasBalance = typeof startingBalanceUsd === 'number' && startingBalanceUsd > 0
  const [view, setView] = useState<'balance' | 'equity' | 'drawdown'>(hasBalance ? 'balance' : 'equity')
  const activeView = view === 'balance' && !hasBalance ? 'equity' : view
  const endingCents = useMemo(() => trades.reduce((sum, item) => sum + item.netPnlCents, 0), [trades])

  useEffect(() => {
    if (!container.current || !trades.length) return
    const { chart, dispose } = createDeskChart(container.current)
    chart.applyOptions({
      localization: {
        priceFormatter: (value: number) => formatUsd(value),
        timeFormatter: (value: Time) => typeof value === 'number' ? utcDate.format(value * 1000) : String(value),
      },
    })
    const positive = activeView !== 'drawdown' && endingCents >= 0
    const lineColor = positive ? '#34d399' : '#fb7185'
    const series = chart.addSeries(AreaSeries, {
      lineColor,
      topColor: positive ? 'rgba(52, 211, 153, 0.24)' : 'rgba(251, 113, 133, 0.22)',
      bottomColor: positive ? 'rgba(52, 211, 153, 0.01)' : 'rgba(251, 113, 133, 0.01)',
      lineType: LineType.WithSteps,
      lineWidth: 2,
      priceLineVisible: false,
    })
    const baseUsd = activeView === 'balance' && hasBalance ? startingBalanceUsd : 0
    const data = new Map<number, number>([[Math.floor(Date.parse(trades[0].closedAt) / 1000) - 1, baseUsd]])
    let cumulative = 0
    let peak = 0
    for (const trade of trades) {
      cumulative += trade.netPnlCents
      peak = Math.max(peak, cumulative)
      const val = activeView === 'drawdown' ? (cumulative - peak) / 100 : baseUsd + cumulative / 100
      data.set(Math.floor(Date.parse(trade.closedAt) / 1000), val)
    }
    series.setData(Array.from(data, ([time, value]) => ({ time: time as UTCTimestamp, value })))
    if (activeView === 'balance' && hasBalance) {
      series.createPriceLine({
        price: startingBalanceUsd,
        title: 'Start',
        color: '#8a9790',
        lineStyle: LineStyle.Dotted,
        lineWidth: 1,
      })
    }
    chart.timeScale().fitContent()
    return dispose
  }, [trades, activeView, endingCents, hasBalance, startingBalanceUsd])

  if (!trades.length) {
    return (
      <section className="panel chart-stage-card">
        <div className="panel-header">
          <div><h2>Performance curve</h2><p className="panel-sub">No closed trades recorded for this period.</p></div>
        </div>
      </section>
    )
  }

  return (
    <section className="panel chart-stage-card">
      <div className="panel-header">
        <div>
          <h2>Performance curve</h2>
          <p className="panel-sub">
            {subtitle ?? (hasBalance
              ? `$${startingBalanceUsd.toLocaleString('en-US')} reference account · closed trades · UTC`
              : 'Closed trades only · USD · dates in UTC')}
          </p>
        </div>
        <div className="seg-control" role="group" aria-label="Curve view">
          {hasBalance && (
            <button type="button" className={`seg-btn${activeView === 'balance' ? ' seg-btn-active' : ''}`}
              aria-pressed={activeView === 'balance'} onClick={() => setView('balance')}>Balance</button>
          )}
          <button type="button" className={`seg-btn${activeView === 'equity' ? ' seg-btn-active' : ''}`}
            aria-pressed={activeView === 'equity'} onClick={() => setView('equity')}>Net P&amp;L</button>
          <button type="button" className={`seg-btn${activeView === 'drawdown' ? ' seg-btn-active' : ''}`}
            aria-pressed={activeView === 'drawdown'} onClick={() => setView('drawdown')}>Drawdown</button>
        </div>
      </div>
      <div className="chart-canvas-frame">
        <div className="backtest-chart equity-canvas" ref={container} role="img"
          aria-label={activeView === 'balance' ? 'Account balance at each trade close' : activeView === 'equity' ? 'Cumulative profit and loss at each trade close' : 'Drawdown from prior peaks at each trade close'} />
      </div>
      <ChartCredit />
    </section>
  )
}

type CandleChart = {
  chart: IChartApi
  series: ISeriesApi<'Candlestick', Time>
  markers: ReturnType<typeof createSeriesMarkers<Time>>
  stop?: IPriceLine
  target?: IPriceLine
  entry?: IPriceLine
}

export const exitLabels: Record<TradeReplay['exitKind'], string> = {
  timed: 'Time exit',
  stop: 'Stop exit',
  gap_stop: 'Stop gap',
  target: 'Target exit',
  breakeven: 'Breakeven',
}

export function TradeChart({
  replay,
  onPlaybackPhase,
}: {
  replay: TradeReplay
  onPlaybackPhase?: (phase: { entered: boolean; exited: boolean }) => void
}) {
  const container = useRef<HTMLDivElement>(null)
  const instance = useRef<CandleChart | null>(null)
  const barLookup = useRef<Map<number, ReplayBar>>(new Map())
  const baseInterval = replay.barIntervalSeconds
  const isSubMinute = baseInterval < 60
  const [timeframe, setTimeframe] = useState<'base' | '1m'>(isSubMinute ? 'base' : '1m')
  const [zoomMode, setZoomMode] = useState<'aftermath' | 'trade' | 'session'>(isSubMinute ? 'aftermath' : 'session')
  const [stepMs, setStepMs] = useState<number>(loadSavedSpeed)
  const [hoveredBar, setHoveredBar] = useState<ReplayBar | null>(null)

  const bars = useMemo(
    () => (isSubMinute && timeframe === '1m' ? aggregateBars(replay.bars, 60) : replay.bars),
    [replay.bars, isSubMinute, timeframe],
  )

  useEffect(() => {
    const map = new Map<number, ReplayBar>()
    for (const bar of bars) map.set(bar.time, bar)
    barLookup.current = map
    setHoveredBar(null)
  }, [bars])

  const [cursor, setCursor] = useState(bars.length - 1)
  const [playing, setPlaying] = useState(false)

  useEffect(() => {
    setPlaying(false)
    setCursor(bars.length - 1)
  }, [bars])

  function updateSpeed(nextMs: number) {
    const clamped = Math.max(MIN_MS, Math.min(MAX_MS, Math.round(nextMs)))
    setStepMs(clamped)
    try {
      localStorage.setItem(SPEED_KEY, String(clamped))
    } catch {
      // Ignore storage errors
    }
  }

  const safeCursor = Math.min(cursor, bars.length - 1)
  const last = bars.length - 1
  const currentBar = bars[safeCursor] ?? bars[last]
  const displayBar = hoveredBar ?? currentBar
  const timestamp = currentBar.time
  const bucketSeconds = isSubMinute && timeframe === 'base' ? baseInterval : 60
  const alignTime = (t: number) => t - (t % bucketSeconds)
  const entryAligned = alignTime(replay.entryTime)
  const exitAligned = alignTime(replay.exitTime)
  const signalAligned = replay.signalTime != null ? alignTime(replay.signalTime) : null

  const entered = timestamp >= entryAligned
  const exited = timestamp >= exitAligned
  const isLong = replay.side === 'long'
  const showSeconds = isSubMinute && timeframe === 'base'
  const clock = showSeconds ? nyTimeWithSeconds : nyTime
  const exitLabel = exitLabels[replay.exitKind]

  useEffect(() => {
    onPlaybackPhase?.({ entered, exited })
  }, [entered, exited, onPlaybackPhase])

  const signalIdx = useMemo(
    () => (signalAligned != null ? bars.findIndex((b) => b.time === signalAligned) : -1),
    [bars, signalAligned],
  )
  const entryIdx = useMemo(() => bars.findIndex((b) => b.time === entryAligned), [bars, entryAligned])
  const exitIdx = useMemo(() => bars.findIndex((b) => b.time === exitAligned), [bars, exitAligned])
  const hasPostExit = exitIdx >= 0 && exitIdx < last
  const postExitSeconds = hasPostExit && safeCursor > exitIdx ? Math.max(0, timestamp - exitAligned) : 0
  const postExitTotalMin = hasPostExit ? Math.max(1, Math.round((bars[last].time - exitAligned) / 60)) : 0

  useEffect(() => {
    if (!container.current) return
    const { chart, dispose } = createDeskChart(container.current)
    const formatTime = (time: Time) => typeof time === 'number' ? clock.format(time * 1000) : String(time)
    chart.applyOptions({
      localization: { timeFormatter: formatTime },
      timeScale: {
        timeVisible: true,
        secondsVisible: showSeconds,
        tickMarkFormatter: formatTime,
        barSpacing: showSeconds ? 8 : 16,
        minBarSpacing: 2,
        rightOffset: 6,
      },
    })
    const series = chart.addSeries(CandlestickSeries, {
      upColor: '#34d399', downColor: '#fb7185', wickUpColor: '#34d399', wickDownColor: '#fb7185',
      borderVisible: false, priceLineVisible: false, lastValueVisible: true,
    })
    chart.subscribeCrosshairMove((param) => {
      if (typeof param.time === 'number') {
        const found = barLookup.current.get(param.time)
        setHoveredBar(found ?? null)
      } else {
        setHoveredBar(null)
      }
    })
    instance.current = { chart, series, markers: createSeriesMarkers(series) }
    return () => { instance.current = null; dispose() }
  }, [clock, showSeconds])

  useEffect(() => {
    const ref = instance.current
    if (!ref) return
    const visibleBars = bars.slice(0, safeCursor + 1)
    ref.series.setData(visibleBars.map((bar) => ({ ...bar, time: bar.time as UTCTimestamp })))

    const markerTimes = new Set(visibleBars.map((bar) => bar.time))
    const markers: SeriesMarker<Time>[] = []
    if (signalAligned != null && timestamp >= signalAligned && markerTimes.has(signalAligned)) {
      markers.push({
        time: signalAligned as UTCTimestamp, position: isLong ? 'aboveBar' : 'belowBar',
        color: '#60a5fa', shape: 'square', text: 'Shift',
      })
    }
    if (entered && markerTimes.has(entryAligned)) {
      markers.push({
        time: entryAligned as UTCTimestamp, position: isLong ? 'belowBar' : 'aboveBar',
        color: '#c8f169', shape: isLong ? 'arrowUp' : 'arrowDown', text: isLong ? 'Long' : 'Short',
      })
    }
    if (exited && markerTimes.has(exitAligned)) {
      markers.push({
        time: exitAligned as UTCTimestamp, position: isLong ? 'aboveBar' : 'belowBar',
        color: '#fbbf24', shape: 'circle', text: exitLabel,
      })
    }
    ref.markers.setMarkers(markers)

    if (ref.entry) {
      ref.series.removePriceLine(ref.entry)
      ref.entry = undefined
    }
    if (ref.stop) {
      ref.series.removePriceLine(ref.stop)
      ref.stop = undefined
    }
    if (ref.target) {
      ref.series.removePriceLine(ref.target)
      ref.target = undefined
    }
    if (entered) {
      ref.entry = ref.series.createPriceLine({
        price: replay.entryPrice, title: 'Entry', color: '#c8f169', lineStyle: LineStyle.Dotted, lineWidth: 1,
      })
      ref.stop = ref.series.createPriceLine({
        price: replay.stopPrice, title: 'Stop', color: '#fb7185', lineStyle: LineStyle.Dashed, lineWidth: 1,
      })
      if (replay.targetPrice != null) {
        ref.target = ref.series.createPriceLine({
          price: replay.targetPrice, title: 'Target', color: '#34d399', lineStyle: LineStyle.Dashed, lineWidth: 1,
        })
      }
    }
  }, [bars, safeCursor, timestamp, entered, exited, isLong, exitLabel, entryAligned, exitAligned, signalAligned, replay.entryPrice, replay.stopPrice, replay.targetPrice])

  useEffect(() => {
    const ref = instance.current
    if (!ref || !bars.length) return
    if (zoomMode === 'session' || bars.length <= 45) {
      ref.chart.timeScale().fitContent()
      return
    }
    const focusStart = (signalAligned ?? entryAligned) - 60
    const foundIdx = bars.findIndex((b) => b.time >= focusStart)
    const startIdx = foundIdx >= 0 ? foundIdx : Math.max(0, bars.length - 40)
    const endIdx = bars.length - 1
    if (zoomMode === 'trade' && exitIdx >= 0) {
      const padAfter = showSeconds ? Math.max(8, Math.round(120 / baseInterval)) : 3
      const toIdx = Math.min(endIdx, exitIdx + padAfter)
      const fromIdx = Math.max(0, Math.min(startIdx - 4, toIdx - 32))
      ref.chart.timeScale().setVisibleLogicalRange({ from: fromIdx, to: toIdx + 2 })
      return
    }
    // 'aftermath': show signal, entry, exit, AND full +10m post-exit candles
    const fromIdx = Math.max(0, Math.min(startIdx - 4, endIdx - 40))
    ref.chart.timeScale().setVisibleLogicalRange({ from: fromIdx, to: endIdx + 3 })
  }, [bars, zoomMode, signalAligned, entryAligned, exitIdx, showSeconds, baseInterval])

  useEffect(() => {
    if (!playing || safeCursor >= last) return
    const timer = window.setTimeout(() => {
      setCursor((prev) => {
        const next = Math.min(last, prev + 1)
        if (next === last) setPlaying(false)
        return next
      })
    }, stepMs)
    return () => window.clearTimeout(timer)
  }, [playing, safeCursor, last, stepMs])

  function togglePlayback() {
    if (playing) {
      setPlaying(false)
    } else {
      if (safeCursor === last) {
        const found = bars.findIndex((b) => b.time >= (signalAligned ?? entryAligned) - 60)
        const startIdx = zoomMode !== 'session' && found >= 0 ? found : 0
        setCursor(startIdx)
      }
      setPlaying(true)
    }
  }

  const sliderValue = MIN_MS + MAX_MS - stepMs
  const dotLeft = (idx: number) => (last > 0 && idx >= 0 ? `${(idx / last) * 100}%` : null)
  const barUp = displayBar.close >= displayBar.open

  return (
    <div className="replay-stage">
      <div className="replay-toolbar">
        <div className="replay-toolbar-group">
          <button className="btn btn-primary btn-sm" type="button" onClick={togglePlayback} disabled={last === 0}>
            {playing ? 'Pause' : safeCursor === last ? 'Replay trade' : 'Play'}
          </button>
          <button className="btn btn-ghost btn-xs" type="button" disabled={safeCursor === 0}
            title="Step back 1 candle"
            onClick={() => { setPlaying(false); setCursor(safeCursor - 1) }}>‹ Prev</button>
          <button className="btn btn-ghost btn-xs" type="button" disabled={safeCursor === last}
            title="Step forward 1 candle"
            onClick={() => { setPlaying(false); setCursor(safeCursor + 1) }}>Next ›</button>
          {hasPostExit && (
            <button className="btn btn-ghost btn-xs" type="button" disabled={safeCursor === exitIdx}
              title="Jump to exact exit candle"
              onClick={() => { setPlaying(false); setCursor(exitIdx) }}>At exit</button>
          )}
          <button className="btn btn-ghost btn-xs" type="button" disabled={safeCursor === last}
            onClick={() => { setPlaying(false); setCursor(last) }}>{hasPostExit ? `End (+${postExitTotalMin}m)` : 'End'}</button>
        </div>

        <div className="replay-toolbar-group">
          {isSubMinute && (
            <div className="seg-control" role="group" aria-label="Chart timeframe">
              <button type="button" className={`seg-btn${timeframe === 'base' ? ' seg-btn-active' : ''}`}
                onClick={() => setTimeframe('base')}>{baseInterval}s</button>
              <button type="button" className={`seg-btn${timeframe === '1m' ? ' seg-btn-active' : ''}`}
                onClick={() => setTimeframe('1m')}>1m</button>
            </div>
          )}
          {isSubMinute && timeframe === 'base' && (
            <div className="seg-control" role="group" aria-label="Chart zoom">
              <button type="button" className={`seg-btn${zoomMode === 'trade' ? ' seg-btn-active' : ''}`}
                onClick={() => setZoomMode('trade')}>Trade</button>
              {hasPostExit && (
                <button type="button" className={`seg-btn${zoomMode === 'aftermath' ? ' seg-btn-active' : ''}`}
                  onClick={() => setZoomMode('aftermath')}>+{postExitTotalMin}m</button>
              )}
              <button type="button" className={`seg-btn${zoomMode === 'session' ? ' seg-btn-active' : ''}`}
                onClick={() => setZoomMode('session')}>Morning</button>
            </div>
          )}
        </div>

        <div className="ohlc-ticker mono" aria-live="off">
          <span className="ohlc-time">{clock.format(displayBar.time * 1000)} NY</span>
          <span><em>O</em> {price.format(displayBar.open)}</span>
          <span><em>H</em> {price.format(displayBar.high)}</span>
          <span><em>L</em> {price.format(displayBar.low)}</span>
          <span className={barUp ? 'tone-green' : 'tone-red'}><em>C</em> {price.format(displayBar.close)}</span>
        </div>
      </div>

      <div className="chart-canvas-frame">
        <div className="backtest-chart trade-candles" ref={container} role="img"
          aria-label={`${showSeconds ? `${baseInterval}-second` : 'One-minute'} candles with trade levels and fills`} />
      </div>

      <div className="replay-scrubber">
        <div className="scrubber-track-wrap">
          <div className="scrubber-markers" aria-hidden="true">
            {hasPostExit && dotLeft(exitIdx) && (
              <span className="scrubber-aftermath" style={{ left: dotLeft(exitIdx)! }} />
            )}
            {dotLeft(signalIdx) && <span className="scrubber-dot scrubber-dot-signal" style={{ left: dotLeft(signalIdx)! }} title="Structure shift" />}
            {dotLeft(entryIdx) && <span className="scrubber-dot scrubber-dot-entry" style={{ left: dotLeft(entryIdx)! }} title="Entry" />}
            {dotLeft(exitIdx) && <span className="scrubber-dot scrubber-dot-exit" style={{ left: dotLeft(exitIdx)! }} title={exitLabel} />}
          </div>
          <input
            type="range"
            className="primus-slider"
            aria-label="Scrub replay candle"
            min={0}
            max={Math.max(0, last)}
            step={1}
            value={safeCursor}
            disabled={last === 0}
            onChange={(event) => {
              setPlaying(false)
              setCursor(Number(event.target.value))
            }}
          />
        </div>
        <span className="scrubber-count mono">
          Bar {safeCursor + 1}/{bars.length} · {clock.format(timestamp * 1000)}
          {postExitSeconds > 0 && ` (+${Math.floor(postExitSeconds / 60)}m${String(postExitSeconds % 60).padStart(2, '0')}s post-exit)`}
        </span>
      </div>

      <div className="replay-speedbar">
        <span className="speed-label mono">SPEED</span>
        <div className="seg-control" role="group" aria-label="Replay speed presets">
          {SPEED_PRESETS.map((preset) => (
            <button
              key={preset.label}
              type="button"
              className={`seg-btn${stepMs === preset.ms ? ' seg-btn-active' : ''}`}
              onClick={() => updateSpeed(preset.ms)}
            >
              {preset.label}
            </button>
          ))}
        </div>
        <div className="speed-slider-wrap">
          <span className="speed-end">Slow</span>
          <input
            type="range"
            className="primus-slider speed-slider"
            aria-label="Custom replay speed"
            min={MIN_MS}
            max={MAX_MS}
            step={50}
            value={sliderValue}
            onChange={(event) => updateSpeed(MIN_MS + MAX_MS - Number(event.target.value))}
          />
          <span className="speed-end">Fast</span>
        </div>
        <span className="speed-readout mono">{formatPace(stepMs)}</span>
      </div>
    </div>
  )
}
