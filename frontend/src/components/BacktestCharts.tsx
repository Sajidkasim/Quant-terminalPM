import { useEffect, useMemo, useRef, useState } from 'react'
import {
  AreaSeries, BaselineSeries, CandlestickSeries, ColorType, LineSeries, LineStyle, LineType, createChart, createSeriesMarkers,
  type IChartApi, type IPriceLine, type ISeriesApi, type SeriesMarker, type Time, type UTCTimestamp,
} from 'lightweight-charts'
import { PIVOT_LABELS, formatUsd } from '../format'
import type { ClosedTrade, MacroSweepTrace, PivotLevel, ReplayBar, TradeReplay } from '../types'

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

const nyDateTime = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'America/New_York', day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit',
})

function formatIntervalLabel(seconds: number): string {
  if (seconds < 60) return `${seconds}s`
  const mins = seconds / 60
  if (mins === 1440) return '1D'
  if (mins >= 60 && mins % 60 === 0) return `${mins / 60}H`
  return `${mins}m`
}

function findBarIndex(bars: ReplayBar[], ts: number, bucketSeconds: number): number {
  if (!bars.length) return -1
  let lo = 0
  let hi = bars.length - 1
  let best = -1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    if (bars[mid].time <= ts) {
      best = mid
      lo = mid + 1
    } else {
      hi = mid - 1
    }
  }
  if (best >= 0 && ts - bars[best].time < bucketSeconds) return best
  return -1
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
  selectedDate,
  onSelectDate,
}: {
  trades: ClosedTrade[]
  subtitle?: string
  startingBalanceUsd?: number | null
  selectedDate?: string | null
  onSelectDate?: (date: string | null) => void
}) {
  const container = useRef<HTMLDivElement>(null)
  const markersRef = useRef<ReturnType<typeof createSeriesMarkers<Time>> | null>(null)
  const onSelectRef = useRef(onSelectDate)
  onSelectRef.current = onSelectDate
  const hasBalance = typeof startingBalanceUsd === 'number' && startingBalanceUsd > 0
  const [view, setView] = useState<'balance' | 'equity' | 'drawdown'>(hasBalance ? 'balance' : 'equity')
  const [hovered, setHovered] = useState<{
    date: string
    dayPnlCents: number
    dayCount: number
    valueUsd: number
  } | null>(null)
  const activeView = view === 'balance' && !hasBalance ? 'equity' : view
  const endingCents = useMemo(() => trades.reduce((sum, item) => sum + item.netPnlCents, 0), [trades])

  const model = useMemo(() => {
    if (!trades.length) return null
    const baseUsd = activeView === 'balance' && hasBalance ? startingBalanceUsd : 0
    const dayTotals = new Map<string, { pnlCents: number; count: number }>()
    for (const trade of trades) {
      const date = (trade.sessionDate ?? trade.closedAt).slice(0, 10)
      const prev = dayTotals.get(date) ?? { pnlCents: 0, count: 0 }
      dayTotals.set(date, { pnlCents: prev.pnlCents + trade.netPnlCents, count: prev.count + 1 })
    }
    const startTs = Math.floor(Date.parse(trades[0].closedAt) / 1000) - 1
    const data = new Map<number, number>([[startTs, baseUsd]])
    const pointByTime = new Map<number, { date: string; dayPnlCents: number; dayCount: number; valueUsd: number }>()
    const lastTimeByDate = new Map<string, number>()
    let cumulative = 0
    let peak = 0
    for (const trade of trades) {
      cumulative += trade.netPnlCents
      peak = Math.max(peak, cumulative)
      const val = activeView === 'drawdown' ? (cumulative - peak) / 100 : baseUsd + cumulative / 100
      const ts = Math.floor(Date.parse(trade.closedAt) / 1000)
      const date = (trade.sessionDate ?? trade.closedAt).slice(0, 10)
      const dayInfo = dayTotals.get(date) ?? { pnlCents: trade.netPnlCents, count: 1 }
      data.set(ts, val)
      pointByTime.set(ts, { date, dayPnlCents: dayInfo.pnlCents, dayCount: dayInfo.count, valueUsd: val })
      lastTimeByDate.set(date, ts)
    }
    const entries = Array.from(data.entries()).sort((a, b) => a[0] - b[0])
    const seriesData = entries.map(([time, value]) => ({ time: time as UTCTimestamp, value }))
    const times = entries.map(([time]) => time)
    const dateOptions = Array.from(lastTimeByDate.keys(), date => <option key={date}>{date}</option>)
    return { seriesData, pointByTime, lastTimeByDate, times, dateOptions }
  }, [trades, activeView, hasBalance, startingBalanceUsd])

  useEffect(() => {
    if (!container.current || !model) return
    const { chart, dispose } = createDeskChart(container.current)
    chart.applyOptions({
      timeScale: { lockVisibleTimeRangeOnResize: true },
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
    series.setData(model.seriesData)
    markersRef.current = createSeriesMarkers(series, [], { autoScale: false })
    if (activeView === 'balance' && hasBalance) {
      series.createPriceLine({
        price: startingBalanceUsd,
        title: 'Start',
        color: '#8a9790',
        lineStyle: LineStyle.Dotted,
        lineWidth: 1,
      })
    }

    const resolvePoint = (param: { time?: Time; logical?: number }) => {
      if (typeof param.time === 'number') {
        const exact = model.pointByTime.get(param.time)
        if (exact) return exact
      }
      if (typeof param.logical === 'number' && model.times.length > 1) {
        const idx = Math.max(1, Math.min(model.times.length - 1, Math.round(param.logical)))
        return model.pointByTime.get(model.times[idx]) ?? null
      }
      return null
    }

    chart.subscribeCrosshairMove((param) => {
      if (!param.point || param.point.x < 0 || param.point.y < 0) {
        setHovered(null)
        return
      }
      const pt = resolvePoint(param)
      setHovered(pt)
    })

    chart.subscribeClick((param) => {
      if (!onSelectRef.current || !param.point) return
      const pt = resolvePoint(param)
      if (pt) onSelectRef.current(pt.date)
    })

    chart.timeScale().fitContent()
    return () => {
      markersRef.current = null
      setHovered(null)
      dispose()
    }
  }, [model, activeView, endingCents, hasBalance, startingBalanceUsd])

  useEffect(() => {
    const markersApi = markersRef.current
    if (!markersApi || !model) return
    if (!selectedDate) {
      markersApi.setMarkers([])
      return
    }
    const ts = model.lastTimeByDate.get(selectedDate)
    if (ts == null) {
      markersApi.setMarkers([])
      return
    }
    const pt = model.pointByTime.get(ts)
    const win = (pt?.dayPnlCents ?? 0) >= 0
    markersApi.setMarkers([{
      time: ts as UTCTimestamp,
      position: 'aboveBar',
      color: win ? '#c8f169' : '#fb7185',
      shape: 'circle',
      size: 1.5,
      text: selectedDate.slice(5),
    }])
  }, [selectedDate, model])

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
    <section className="panel chart-stage-card equity-stage">
      <div className="panel-header equity-header">
        <h2>Performance curve</h2>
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
      <p className="panel-sub equity-readout" aria-label="Curve readout">
        {hovered ? <span className="mono equity-hover-readout">
          <strong>{hovered.date}</strong>
          {' · '}
          <span className={hovered.dayPnlCents > 0 ? 'tone-green' : hovered.dayPnlCents < 0 ? 'tone-red' : ''}>
            {hovered.dayPnlCents >= 0 ? '+' : ''}{formatUsd(hovered.dayPnlCents / 100)}
          </span>
          {` (${hovered.dayCount} ${hovered.dayCount === 1 ? 'trade' : 'trades'}) · `}
          {activeView === 'balance' ? 'Bal ' : activeView === 'drawdown' ? 'DD ' : 'Net '}
          {formatUsd(hovered.valueUsd)}
        </span> : <>
          {subtitle ?? 'Closed trades only · USD · dates in UTC'}
          {onSelectDate ? ' · Click a day to inspect' : ''}
        </>}
      </p>
      <div className={`chart-canvas-frame${onSelectDate ? ' equity-interactive' : ''}`}>
        <div className="backtest-chart equity-canvas" ref={container} role="img"
          aria-label={activeView === 'balance' ? 'Account balance at each trade close' : activeView === 'equity' ? 'Cumulative profit and loss at each trade close' : 'Drawdown from prior peaks at each trade close'} />
      </div>
      <div className="curve-tools">
        <ChartCredit />
        {model && onSelectDate && <label>Inspect day
          <select value={selectedDate ?? ''} onChange={(event) => onSelectDate(event.target.value || null)}>
            <option value="">Select date</option>
            {model.dateOptions}
          </select>
        </label>}
      </div>
    </section>
  )
}

type CandleChart = {
  chart: IChartApi
  keyZone: ISeriesApi<'Baseline', Time>
  rewardZone: ISeriesApi<'Baseline', Time>
  riskZone: ISeriesApi<'Baseline', Time>
  series: ISeriesApi<'Candlestick', Time>
  connector: ISeriesApi<'Line', Time>
  vwap: ISeriesApi<'Line', Time>
  markers: ReturnType<typeof createSeriesMarkers<Time>>
  stop?: IPriceLine
  target?: IPriceLine
  entry?: IPriceLine
  exitLine?: IPriceLine
}

export const exitLabels: Record<TradeReplay['exitKind'], string> = {
  timed: 'Time exit',
  stop: 'Stop exit',
  gap_stop: 'Stop gap',
  target: 'Target exit',
  breakeven: 'Breakeven',
}

export type HtfTimeframeHint = {
  keyMinutes: number
  structureMinutes: number
  entryMinutes: number
}

function sweepMarkers(trace: MacroSweepTrace, market: 'nq' | 'es', times: Set<number>): SeriesMarker<Time>[] {
  const info = trace[market]
  const position = trace.side === 'high' ? 'aboveBar' : 'belowBar'
  const color = '#fbbf24'
  const markers: SeriesMarker<Time>[] = []
  if (times.has(info.levelAt)) markers.push({
    time: info.levelAt as UTCTimestamp, position, color, shape: 'circle', text: `Prior ${trace.side}`,
  })
  if (times.has(trace.sweepAt)) markers.push({
    time: trace.sweepAt as UTCTimestamp, position, color, shape: 'square',
    text: `${market.toUpperCase()} ${info.swept ? 'sweep' : 'held'}`,
  })
  return markers
}

function EsSweepChart({ bars, trace }: { bars: ReplayBar[]; trace: MacroSweepTrace }) {
  const container = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!container.current) return
    const { chart, dispose } = createDeskChart(container.current)
    const formatTime = (time: Time) => typeof time === 'number' ? nyTime.format(time * 1000) : String(time)
    chart.applyOptions({
      localization: { timeFormatter: formatTime },
      timeScale: { timeVisible: true, secondsVisible: false, minBarSpacing: 0.4, tickMarkFormatter: formatTime },
    })
    const candles = chart.addSeries(CandlestickSeries, {
      upColor: '#34d399', downColor: '#fb7185', wickUpColor: '#34d399', wickDownColor: '#fb7185',
      borderVisible: false, priceLineVisible: false,
    })
    candles.setData(bars.map(bar => ({ ...bar, time: bar.time as UTCTimestamp })))
    candles.createPriceLine({
      price: trace.es.level, title: `ES prior ${trace.side}`, color: '#fbbf24', lineStyle: LineStyle.Dotted, lineWidth: 1,
    })
    createSeriesMarkers(candles, sweepMarkers(trace, 'es', new Set(bars.map(bar => bar.time))))
    chart.timeScale().fitContent()
    return dispose
  }, [bars, trace])
  return <div className="chart-canvas-frame">
    <div className="backtest-chart trade-candles" ref={container} role="img" aria-label="Full-day ES candles with the sweep reference" />
  </div>
}

export function TradeChart({
  replay,
  netPnlCents,
  onPlaybackPhase,
  htfTimeframes,
}: {
  replay: TradeReplay
  netPnlCents?: number
  onPlaybackPhase?: (phase: { entered: boolean; exited: boolean }) => void
  htfTimeframes?: HtfTimeframeHint
}) {
  const container = useRef<HTMLDivElement>(null)
  const instance = useRef<CandleChart | null>(null)
  const barLookup = useRef<Map<number, ReplayBar>>(new Map())
  const pendingFocus = useRef<{ targetTs: number; revealAll?: boolean; lookback?: number; lookahead?: number } | null>(null)
  const baseInterval = replay.barIntervalSeconds
  const isSubMinute = baseInterval < 60
  const h = replay.htf ?? null
  const macroSweep = replay.macroSweep
  const quadrant = replay.quadrant
  const asiaLondon = replay.asiaLondon ?? null
  const htfPivot = replay.htfPivot ?? null

  const isFxPrice = replay.entryPrice < 20
  const isGoldPrice = !isFxPrice && replay.pointMultiplier === 1
  const priceDecimals = isFxPrice ? 5 : isGoldPrice ? 3 : 2
  const priceFmt = useMemo(
    () => new Intl.NumberFormat('en-US', { minimumFractionDigits: priceDecimals, maximumFractionDigits: priceDecimals }),
    [priceDecimals],
  )
  const formatDist = (dist: number) =>
    isFxPrice ? `${(dist * 10000).toFixed(1)}pip` : isGoldPrice ? `$${dist.toFixed(2)}` : `${dist.toFixed(2)}pt`
  const unitTag = replay.pointMultiplier === 1 ? 'oz' : replay.pointMultiplier === 1000 ? 'μlot' : replay.pointMultiplier ? 'ct' : 'sh'

  const keySec = h ? (h.keyMinutes ?? htfTimeframes?.keyMinutes ?? 60) * 60 : htfPivot ? htfPivot.htfMinutes * 60 : null
  const structSec = h ? (h.structureMinutes ?? htfTimeframes?.structureMinutes ?? 5) * 60 : null
  const entrySec = h ? (h.entrySeconds ?? Math.round((htfTimeframes?.entryMinutes ?? 1) * 60)) : baseInterval

  const htfIntervals = useMemo(() => {
    if (htfPivot && keySec) {
      return replay.keyBars && replay.keyBars.length > 0 ? [baseInterval, keySec] : null
    }
    if (!h || !keySec || !structSec) return null
    const set = new Set<number>([baseInterval, entrySec, structSec, keySec])
    if (entrySec < 900 && keySec > 900) set.add(900) // handy 15m scan view
    if (entrySec < 300 && structSec > 300) set.add(300) // handy 5m scan view
    if (baseInterval < 60) set.add(60)
    return [...set].filter((s) => s >= baseInterval).sort((a, b) => a - b)
  }, [h, htfPivot, replay.keyBars, baseInterval, entrySec, structSec, keySec])

  const defaultInterval = h ? Math.max(baseInterval, Math.min(entrySec, structSec ?? entrySec)) : baseInterval
  const [selectedInterval, setSelectedInterval] = useState<number>(defaultInterval)
  const [zoomMode, setZoomMode] = useState<'aftermath' | 'trade' | 'session' | 'event'>(isSubMinute && !h ? 'aftermath' : 'session')
  const [stepMs, setStepMs] = useState<number>(loadSavedSpeed)
  const [hoveredBar, setHoveredBar] = useState<ReplayBar | null>(null)
  const indicators = replay.indicators
  const [showVwap, setShowVwap] = useState(indicators?.showVwap ?? false)
  const [showPivots, setShowPivots] = useState(indicators?.showPivots ?? false)
  const [showKey, setShowKey] = useState(true)
  const [showLeg, setShowLeg] = useState(false)
  const [showGap, setShowGap] = useState(false)
  const [showEs, setShowEs] = useState(false)

  const bucketSeconds = htfIntervals
    ? (htfIntervals.includes(selectedInterval) ? selectedInterval : defaultInterval)
    : (isSubMinute && selectedInterval === 60 ? 60 : baseInterval)

  const bars = useMemo(() => {
    if (htfPivot) {
      if (keySec && bucketSeconds === keySec && replay.keyBars && replay.keyBars.length > 0) {
        return replay.keyBars
      }
      return replay.bars
    }
    if (h) {
      if (keySec && bucketSeconds === keySec && replay.keyBars && replay.keyBars.length > 0) {
        return replay.keyBars
      }
      if (structSec && bucketSeconds === structSec && replay.structureBars && replay.structureBars.length > 0) {
        return replay.structureBars
      }
      if (bucketSeconds === baseInterval) return replay.bars
      if (structSec && bucketSeconds > structSec && replay.structureBars && replay.structureBars.length > 0 && bucketSeconds % structSec === 0) {
        return aggregateBars(replay.structureBars, bucketSeconds)
      }
      return aggregateBars(replay.bars, bucketSeconds)
    }
    return isSubMinute && bucketSeconds === 60 ? aggregateBars(replay.bars, 60) : replay.bars
  }, [h, htfPivot, replay.bars, replay.keyBars, replay.structureBars, baseInterval, isSubMinute, bucketSeconds, keySec, structSec])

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
    const pending = pendingFocus.current
    if (pending && bars.length > 0) {
      pendingFocus.current = null
      const idx = findBarIndex(bars, pending.targetTs, bucketSeconds)
      const safeTarget = idx >= 0 ? idx : bars.length - 1
      setCursor(pending.revealAll ? bars.length - 1 : safeTarget)
      setZoomMode('event')
      const back = pending.lookback ?? (bucketSeconds >= 3600 ? 22 : bucketSeconds >= 300 ? 36 : 55)
      const ahead = pending.lookahead ?? (bucketSeconds >= 3600 ? 10 : 12)
      requestAnimationFrame(() => instance.current?.chart.timeScale().setVisibleLogicalRange({
        from: Math.max(-1, safeTarget - back),
        to: Math.min(bars.length + 2, safeTarget + ahead),
      }))
      return
    }
    setCursor(bars.length - 1)
  }, [bars, bucketSeconds])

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
  const resolveTime = (ts: number) => {
    const idx = findBarIndex(bars, ts, bucketSeconds)
    return idx >= 0 ? bars[idx].time : ts - (ts % bucketSeconds)
  }
  const entryAligned = resolveTime(replay.modeledEntryAt ?? replay.entryTime)
  const exitAligned = resolveTime(replay.modeledExitAt ?? replay.exitTime)
  const signalAligned = h?.fillMode === 'limit' ? entryAligned : h && replay.signalConfirmedAt != null
    ? resolveTime(replay.signalConfirmedAt - 1) : replay.signalTime != null ? resolveTime(replay.signalTime) : null

  const entered = timestamp >= entryAligned
  const exited = timestamp >= exitAligned
  const isLong = replay.side === 'long'
  const showSeconds = bucketSeconds < 60
  const showDateInAxis = bucketSeconds >= 1800 || (bars.length > 1 && bars[last].time - bars[0].time > 18 * 3600)
  const clock = showSeconds ? nyTimeWithSeconds : showDateInAxis ? nyDateTime : nyTime
  const exitLabel = replay.htf?.weekendExit ? 'Weekend exit' : exitLabels[replay.exitKind]
  const vwapPoints = useMemo(() => {
    const byCandle = new Map<number, number>()
    for (const point of indicators?.vwap ?? []) {
      const time = Math.floor((point.confirmedAt - 1) / bucketSeconds) * bucketSeconds
      byCandle.set(time, point.value)
    }
    return [...byCandle].map(([time, value]) => ({ time: time as UTCTimestamp, value }))
  }, [indicators, bucketSeconds])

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
        minBarSpacing: macroSweep ? 0.4 : 2,
        rightOffset: 6,
      },
    })
    const chartPriceFormat = {
      type: 'price' as const,
      precision: priceDecimals,
      minMove: isFxPrice ? 0.00001 : isGoldPrice ? 0.001 : 0.25,
    }
    const keyZone = chart.addSeries(BaselineSeries, {
      baseValue: { type: 'price', price: h?.levelLow ?? htfPivot?.fibZoneLow ?? replay.entryPrice },
      topFillColor1: htfPivot ? 'rgba(167, 139, 250, 0.20)' : 'rgba(234, 179, 8, 0.22)',
      topFillColor2: htfPivot ? 'rgba(167, 139, 250, 0.06)' : 'rgba(234, 179, 8, 0.08)',
      topLineColor: htfPivot ? 'rgba(167, 139, 250, 0.65)' : 'rgba(234, 179, 8, 0.72)',
      lineWidth: 1,
      bottomFillColor1: 'rgba(234, 179, 8, 0)',
      bottomFillColor2: 'rgba(234, 179, 8, 0)',
      bottomLineColor: 'rgba(234, 179, 8, 0)',
      priceFormat: chartPriceFormat,
      priceLineVisible: false,
      lastValueVisible: false,
      crosshairMarkerVisible: false,
    })
    const rewardZone = chart.addSeries(BaselineSeries, {
      baseValue: { type: 'price', price: replay.entryPrice },
      topFillColor1: isLong ? 'rgba(52, 211, 153, 0.24)' : 'rgba(52, 211, 153, 0)',
      topFillColor2: isLong ? 'rgba(52, 211, 153, 0.08)' : 'rgba(52, 211, 153, 0)',
      topLineColor: isLong ? 'rgba(52, 211, 153, 0.82)' : 'rgba(52, 211, 153, 0)',
      lineWidth: 1,
      bottomFillColor1: isLong ? 'rgba(52, 211, 153, 0)' : 'rgba(52, 211, 153, 0.08)',
      bottomFillColor2: isLong ? 'rgba(52, 211, 153, 0)' : 'rgba(52, 211, 153, 0.24)',
      bottomLineColor: isLong ? 'rgba(52, 211, 153, 0)' : 'rgba(52, 211, 153, 0.82)',
      priceFormat: chartPriceFormat,
      priceLineVisible: false,
      lastValueVisible: false,
      crosshairMarkerVisible: false,
    })
    const riskZone = chart.addSeries(BaselineSeries, {
      baseValue: { type: 'price', price: replay.entryPrice },
      topFillColor1: isLong ? 'rgba(251, 113, 133, 0)' : 'rgba(251, 113, 133, 0.25)',
      topFillColor2: isLong ? 'rgba(251, 113, 133, 0)' : 'rgba(251, 113, 133, 0.09)',
      topLineColor: isLong ? 'rgba(251, 113, 133, 0)' : 'rgba(251, 113, 133, 0.82)',
      lineWidth: 1,
      bottomFillColor1: isLong ? 'rgba(251, 113, 133, 0.09)' : 'rgba(251, 113, 133, 0)',
      bottomFillColor2: isLong ? 'rgba(251, 113, 133, 0.25)' : 'rgba(251, 113, 133, 0)',
      bottomLineColor: isLong ? 'rgba(251, 113, 133, 0.82)' : 'rgba(251, 113, 133, 0)',
      priceFormat: chartPriceFormat,
      priceLineVisible: false,
      lastValueVisible: false,
      crosshairMarkerVisible: false,
    })
    const series = chart.addSeries(CandlestickSeries, {
      upColor: '#34d399', downColor: '#fb7185', wickUpColor: '#34d399', wickDownColor: '#fb7185',
      borderVisible: false, priceLineVisible: false, lastValueVisible: true, priceFormat: chartPriceFormat,
    })
    const connector = chart.addSeries(LineSeries, {
      color: '#c8f169',
      lineWidth: 2,
      lineStyle: LineStyle.Dashed,
      priceFormat: chartPriceFormat,
      priceLineVisible: false,
      lastValueVisible: false,
      crosshairMarkerVisible: false,
    })
    const vwap = chart.addSeries(LineSeries, {
      color: '#a78bfa', lineWidth: 2, title: 'VWAP', priceFormat: chartPriceFormat, priceLineVisible: false, lastValueVisible: false,
    })
    chart.subscribeCrosshairMove((param) => {
      if (typeof param.time === 'number') {
        const found = barLookup.current.get(param.time)
        setHoveredBar(found ?? null)
      } else {
        setHoveredBar(null)
      }
    })
    instance.current = { chart, keyZone, rewardZone, riskZone, series, connector, vwap, markers: createSeriesMarkers(series) }
    return () => { instance.current = null; dispose() }
  }, [clock, showSeconds, isLong, replay.entryPrice, h?.levelLow, htfPivot?.fibZoneLow, priceDecimals, isFxPrice, isGoldPrice])

  useEffect(() => {
    instance.current?.vwap.setData(showVwap ? vwapPoints.filter((point) => point.time <= timestamp) : [])
  }, [clock, showSeconds, isLong, replay.entryPrice, showVwap, timestamp, vwapPoints])

  useEffect(() => {
    const ref = instance.current
    if (!ref || !showPivots || !indicators?.priorSession) return
    const levels = indicators.priorSession.levels
    const lines = (Object.keys(PIVOT_LABELS) as PivotLevel[]).map((level) => ref.series.createPriceLine({
      price: levels[level], title: level === 'pivot' ? 'P' : PIVOT_LABELS[level],
      color: level === 'pivot' ? '#fbbf24' : '#94a3b8', lineStyle: LineStyle.Dotted, lineWidth: 1,
    }))
    return () => {
      if (instance.current === ref) lines.forEach((line) => ref.series.removePriceLine(line))
    }
  }, [clock, showSeconds, isLong, replay.entryPrice, showPivots, indicators])

  const macroSwing = replay.macroSwing
  useEffect(() => {
    const ref = instance.current
    if (!ref || !htfPivot) return
    const lines: IPriceLine[] = []
    const span = Math.max(
      Math.abs(replay.entryPrice - replay.stopPrice),
      replay.targetPrice != null ? Math.abs(replay.targetPrice - replay.entryPrice) : 0,
      Math.abs(htfPivot.fibZoneHigh - htfPivot.fibZoneLow),
    )
    const minVisible = Math.min(replay.entryPrice, replay.stopPrice, replay.targetPrice ?? replay.entryPrice, htfPivot.fibZoneLow) - span * 2
    const maxVisible = Math.max(replay.entryPrice, replay.stopPrice, replay.targetPrice ?? replay.entryPrice, htfPivot.fibZoneHigh) + span * 2
    for (const [name, pVal] of Object.entries(htfPivot.weeklyPivots)) {
      const isActive = name === htfPivot.pivotName
      if (!isActive && name !== 'P' && (pVal < minVisible || pVal > maxVisible)) continue
      lines.push(ref.series.createPriceLine({
        price: pVal,
        title: isActive ? `★ HIT: Weekly ${name} (${htfPivot.reactionKind})` : `Weekly ${name}`,
        color: isActive ? '#f59e0b' : name === 'P' ? '#fbbf24' : '#64748b',
        lineStyle: isActive ? LineStyle.Dashed : LineStyle.Dotted,
        lineWidth: isActive ? 2 : 1,
      }))
    }
    if (showKey && htfPivot.fibUsed !== false) {
      lines.push(ref.series.createPriceLine({
        price: htfPivot.fibZoneHigh,
        title: `Fib ${htfPivot.htfBias === 'bullish' ? htfPivot.fibMinPct : htfPivot.fibMaxPct}%`,
        color: '#a78bfa',
        lineStyle: LineStyle.Dotted,
        lineWidth: 1,
      }))
      lines.push(ref.series.createPriceLine({
        price: htfPivot.fibZoneLow,
        title: `Fib ${htfPivot.htfBias === 'bullish' ? htfPivot.fibMaxPct : htfPivot.fibMinPct}%`,
        color: '#a78bfa',
        lineStyle: LineStyle.Dotted,
        lineWidth: 1,
      }))
    }
    lines.push(ref.series.createPriceLine({
      price: htfPivot.mssLevel,
      title: 'M15 MSS',
      color: '#60a5fa',
      lineStyle: LineStyle.Dotted,
      lineWidth: 1,
    }))
    return () => {
      if (instance.current === ref) lines.forEach(line => ref.series.removePriceLine(line))
    }
  }, [clock, showSeconds, isLong, replay.entryPrice, replay.stopPrice, replay.targetPrice, htfPivot, showKey])

  useEffect(() => {
    const ref = instance.current
    if (!ref || !asiaLondon) return
    const lines: IPriceLine[] = [
      ref.series.createPriceLine({
        price: asiaLondon.asiaHigh, title: 'Asia High', color: '#f59e0b', lineStyle: LineStyle.Dotted, lineWidth: 1,
      }),
      ref.series.createPriceLine({
        price: asiaLondon.asiaLow, title: 'Asia Low', color: '#f59e0b', lineStyle: LineStyle.Dotted, lineWidth: 1,
      }),
      ref.series.createPriceLine({
        price: asiaLondon.confirmationLevel, title: `${asiaLondon.confirmationKind} level`, color: '#60a5fa', lineStyle: LineStyle.Dotted, lineWidth: 1,
      }),
    ]
    if (asiaLondon.tpMode === 'both_50_50' && asiaLondon.tp2Price != null) {
      lines.push(ref.series.createPriceLine({
        price: asiaLondon.tp1Price, title: `TP1 1:2 (${asiaLondon.tp1Qty ?? ''}ct)`, color: '#34d399', lineStyle: LineStyle.Dashed, lineWidth: 1,
      }))
    }
    return () => {
      if (instance.current === ref) lines.forEach(line => ref.series.removePriceLine(line))
    }
  }, [clock, showSeconds, isLong, replay.entryPrice, asiaLondon])
  useEffect(() => {
    const ref = instance.current
    if (!ref || !quadrant) return
    const levels = [
      { values: quadrant.lower, label: 'Lower quadrant', color: '#a78bfa' },
      { values: quadrant.upper, label: 'Upper quadrant', color: '#38bdf8' },
    ]
    const lines = levels.flatMap(({ values, label, color }) =>
      values.map((value, i) => ref.series.createPriceLine({
        price: value, title: i ? label : '', color, lineStyle: LineStyle.Dotted, lineWidth: 1,
      })),
    )
    return () => {
      if (instance.current === ref) lines.forEach(line => ref.series.removePriceLine(line))
    }
  }, [clock, showSeconds, isLong, replay.entryPrice, quadrant])
  const sweepKnown = !!macroSweep && timestamp >= macroSweep.sweepAt
  useEffect(() => {
    const ref = instance.current
    if (!ref || !macroSweep || !sweepKnown) return
    const line = ref.series.createPriceLine({
      price: macroSweep.nq.level, title: `NQ prior ${macroSweep.side}`, color: '#fbbf24',
      lineStyle: LineStyle.Dotted, lineWidth: 1,
    })
    return () => {
      if (instance.current === ref) ref.series.removePriceLine(line)
    }
  }, [clock, showSeconds, isLong, replay.entryPrice, macroSweep, sweepKnown])
  const macroSwingKnown = !!macroSwing && timestamp + bucketSeconds >= macroSwing.confirmedAt
  useEffect(() => {
    const ref = instance.current
    if (!ref || !macroSwing || !macroSwingKnown) return
    const line = ref.series.createPriceLine({
      price: macroSwing.price, title: isLong ? 'Swing high' : 'Swing low',
      color: '#60a5fa', lineStyle: LineStyle.Dotted, lineWidth: 1,
    })
    return () => {
      if (instance.current === ref) ref.series.removePriceLine(line)
    }
  }, [clock, showSeconds, isLong, replay.entryPrice, macroSwing, macroSwingKnown])

  const known = !!h && timestamp + bucketSeconds > h.knownAt
  const shifted = !!h && timestamp + bucketSeconds >= h.structureAt
  const verified = !!h?.gapAt && timestamp + bucketSeconds >= h.gapAt
  const keyTfLabel = keySec ? formatIntervalLabel(keySec) : 'HTF'
  const structTfLabel = structSec ? formatIntervalLabel(structSec) : 'Shift'
  const entryTfLabel = formatIntervalLabel(entrySec)
  useEffect(() => {
    const ref = instance.current
    if (!ref || !h) return
    const lines: IPriceLine[] = []
    const add = (level: number, title: string, color: string, label = true) => {
      lines.push(ref.series.createPriceLine({ price: level, title, color, lineStyle: LineStyle.Dotted,
        lineWidth: 1, axisLabelVisible: label }))
    }
    if (known && showKey) {
      add(h.levelLow, h.levelKind === 'Swing' ? `${keyTfLabel} Swing` : `${keyTfLabel} ${h.levelKind} low`, '#eab308')
      if (h.levelHigh !== h.levelLow) add(h.levelHigh, `${keyTfLabel} ${h.levelKind} high`, '#eab308')
    }
    if (showLeg && shifted) {
      for (const pct of [0, 25, 50, 75, 100]) {
        const px = Math.round(4 * (h.legLow + (h.legHigh - h.legLow) * pct / 100)) / 4
        add(px, `${structTfLabel} ${pct}%`, pct === 50 ? '#a78bfa' : '#9286b6', !entered || px !== replay.entryPrice)
      }
    }
    if (showGap && verified && h.gapLow != null && h.gapHigh != null) {
      add(h.gapLow, `${structTfLabel} FVG low`, '#2dd4bf')
      add(h.gapHigh, `${structTfLabel} FVG high`, '#2dd4bf')
    }
    return () => {
      if (instance.current === ref) lines.forEach(line => ref.series.removePriceLine(line))
    }
  }, [clock, showSeconds, isLong, replay.entryPrice, h, known, shifted, verified, entered, showKey, showLeg, showGap, keyTfLabel, structTfLabel])

  useEffect(() => {
    const ref = instance.current
    if (!ref) return
    const visibleBars = bars.slice(0, safeCursor + 1)
    ref.series.setData(visibleBars.map((bar) => ({ ...bar, time: bar.time as UTCTimestamp })))

    if (h && showKey && h.levelHigh > h.levelLow) {
      const zoneStart = h.levelOriginAt ?? h.knownAt
      let zoneBars = visibleBars.filter((bar) => bar.time + bucketSeconds > zoneStart)
      if (zoneBars.length === 1 && visibleBars.length >= 2) {
        zoneBars = visibleBars.slice(-2)
      }
      if (zoneBars.length >= 2) {
        ref.keyZone.setData(zoneBars.map((bar) => ({ time: bar.time as UTCTimestamp, value: h.levelHigh })))
      } else {
        ref.keyZone.setData([])
      }
    } else if (htfPivot && htfPivot.fibUsed !== false && showKey && htfPivot.fibZoneHigh > htfPivot.fibZoneLow && visibleBars.length >= 2) {
      ref.keyZone.setData(visibleBars.map((bar) => ({ time: bar.time as UTCTimestamp, value: htfPivot.fibZoneHigh })))
    } else {
      ref.keyZone.setData([])
    }

    const tradeSpan = visibleBars.filter((bar) => bar.time >= entryAligned && bar.time <= exitAligned)
    if (entered && tradeSpan.length >= 1) {
      let spanTimes = tradeSpan.map((bar) => bar.time)
      if (spanTimes.length === 1) {
        const nextBar = visibleBars.find((bar) => bar.time > spanTimes[0])
        if (nextBar) spanTimes = [spanTimes[0], nextBar.time]
      }
      if (spanTimes.length >= 2) {
        ref.riskZone.setData(spanTimes.map((t) => ({ time: t as UTCTimestamp, value: replay.stopPrice })))
        if (replay.targetPrice != null) {
          ref.rewardZone.setData(spanTimes.map((t) => ({ time: t as UTCTimestamp, value: replay.targetPrice! })))
        } else {
          ref.rewardZone.setData([])
        }
      } else {
        ref.riskZone.setData([])
        ref.rewardZone.setData([])
      }
    } else {
      ref.riskZone.setData([])
      ref.rewardZone.setData([])
    }

    const tradeWon = (replay.exitPrice - replay.entryPrice) * (isLong ? 1 : -1) > 0
    const tradeLost = (replay.exitPrice - replay.entryPrice) * (isLong ? 1 : -1) < 0
    if (exited && entryAligned < exitAligned) {
      ref.connector.applyOptions({
        color: tradeWon ? '#34d399' : tradeLost ? '#fb7185' : '#fbbf24',
      })
      ref.connector.setData([
        { time: entryAligned as UTCTimestamp, value: replay.entryPrice },
        { time: exitAligned as UTCTimestamp, value: replay.exitPrice },
      ])
    } else {
      ref.connector.setData([])
    }

    const exitMarkerColor =
      replay.exitKind === 'target' ? '#34d399' :
      replay.exitKind === 'stop' || replay.exitKind === 'gap_stop' ? '#fb7185' :
      '#fbbf24'
    const pnlTag = netPnlCents != null
      ? ` ${netPnlCents > 0 ? '+' : ''}${formatUsd(netPnlCents / 100)}`
      : ''

    const markerTimes = new Set(visibleBars.map((bar) => bar.time))
    const markers: SeriesMarker<Time>[] = []
    if (macroSweep && sweepKnown) markers.push(...sweepMarkers(macroSweep, 'nq', markerTimes))
    if (asiaLondon && markerTimes.has(asiaLondon.sweepAt)) markers.push({
      time: asiaLondon.sweepAt as UTCTimestamp,
      position: asiaLondon.sweptSide === 'high' ? 'aboveBar' : 'belowBar',
      color: '#f59e0b',
      shape: 'circle',
      text: `Asia ${asiaLondon.sweptSide} sweep`,
    })
    if (asiaLondon?.tp1ExitAt != null) {
      const tp1Aligned = resolveTime(asiaLondon.tp1ExitAt)
      if (markerTimes.has(tp1Aligned) && tp1Aligned !== exitAligned) markers.push({
        time: tp1Aligned as UTCTimestamp,
        position: isLong ? 'aboveBar' : 'belowBar',
        color: '#34d399',
        shape: 'circle',
        size: 1,
        text: `TP1 1:2 (${asiaLondon.tp1Qty ?? ''}ct)`,
      })
    }
    if (quadrant && markerTimes.has(quadrant.tapAt)) markers.push({
      time: quadrant.tapAt as UTCTimestamp, position: isLong ? 'belowBar' : 'aboveBar',
      color: '#a78bfa', shape: 'circle', text: `${quadrant.touchedZone === 'upper' ? 'Upper' : 'Lower'} quadrant tap`,
    })
    if (htfPivot) {
      const reactAligned = resolveTime(htfPivot.reactionAt)
      if (markerTimes.has(reactAligned)) markers.push({
        time: reactAligned as UTCTimestamp,
        position: isLong ? 'belowBar' : 'aboveBar',
        color: '#f59e0b',
        shape: 'circle',
        size: 1,
        text: `HIT · Weekly ${htfPivot.pivotName} (${htfPivot.reactionKind})`,
      })
    }
    const isKeyView = !!((h || htfPivot) && keySec && bucketSeconds >= keySec)
    if (replay.htf) {
      const ht = replay.htf
      const originTs = ht.levelOriginAt ?? (ht.knownAt - (keySec ?? 3600))
      const originIdx = findBarIndex(visibleBars, originTs, bucketSeconds)
      const tapIdx = findBarIndex(visibleBars, ht.tapAt, bucketSeconds)
      const shiftIdx = findBarIndex(visibleBars, ht.structureAt - 1, bucketSeconds)
      if (originIdx >= 0 && (tapIdx < 0 || visibleBars[originIdx].time < visibleBars[tapIdx].time)) {
        markers.push({
          time: visibleBars[originIdx].time as UTCTimestamp, position: isLong ? 'belowBar' : 'aboveBar',
          color: '#f59e0b', shape: 'circle', size: 1, text: `${keyTfLabel} ${ht.levelKind} formed`,
        })
      }
      if (tapIdx >= 0) markers.push({
        time: visibleBars[tapIdx].time as UTCTimestamp, position: isLong ? 'belowBar' : 'aboveBar',
        color: '#eab308', shape: 'circle', size: 1, text: `${keyTfLabel} ${ht.levelKind}${ht.sweepAt === ht.tapAt ? ' sweep' : ' tap'}`,
      })
      if (!isKeyView && ht.sweepAt != null) {
        const sweepIdx = findBarIndex(visibleBars, ht.sweepAt, bucketSeconds)
        if (sweepIdx >= 0 && sweepIdx !== tapIdx) markers.push({
          time: visibleBars[sweepIdx].time as UTCTimestamp, position: isLong ? 'belowBar' : 'aboveBar',
          color: '#eab308', shape: 'circle', size: 1, text: 'Sweep',
        })
      }
      if (!isKeyView && shiftIdx >= 0) markers.push({
        time: visibleBars[shiftIdx].time as UTCTimestamp, position: isLong ? 'aboveBar' : 'belowBar',
        color: '#a78bfa', shape: 'square', size: 1, text: `${structTfLabel} ${ht.confirmation}`,
      })
      if (!isKeyView && ht.gapAt) {
        const gapIdx = findBarIndex(visibleBars, ht.gapAt - 1, bucketSeconds)
        if (gapIdx >= 0) markers.push({
          time: visibleBars[gapIdx].time as UTCTimestamp, position: isLong ? 'belowBar' : 'aboveBar',
          color: '#2dd4bf', shape: 'square', size: 1, text: `${structTfLabel} FVG`,
        })
      }
    }
    if (!isKeyView && signalAligned != null && timestamp >= signalAligned && markerTimes.has(signalAligned) && replay.htf?.fillMode !== 'limit') {
      markers.push({
        time: signalAligned as UTCTimestamp, position: isLong ? 'aboveBar' : 'belowBar',
        color: '#60a5fa', shape: 'square', size: 1, text: htfPivot ? 'M15 MSS' : asiaLondon ? `1m ${asiaLondon.confirmationKind} close` : (quadrant?.confirmation ?? (macroSwing ? 'MSS close' : replay.htf?.entryModel ?? replay.signalKind ?? 'SHIFT')),
      })
    }
    if (entered && markerTimes.has(entryAligned)) {
      markers.push({
        time: entryAligned as UTCTimestamp, position: isLong ? 'belowBar' : 'aboveBar',
        color: '#c8f169', shape: isLong ? 'arrowUp' : 'arrowDown', size: 2,
        text: `${isLong ? 'LONG' : 'SHORT'} ${replay.htf?.fillMode === 'limit' ? 'LIMIT ' : ''}${priceFmt.format(replay.entryPrice)}`,
      })
    }
    if (exited && markerTimes.has(exitAligned)) {
      markers.push({
        time: exitAligned as UTCTimestamp, position: isLong ? 'aboveBar' : 'belowBar',
        color: exitMarkerColor, shape: 'circle', size: 2, text: `${exitLabel.toUpperCase()}${pnlTag}`,
      })
    }
    ref.markers.setMarkers(markers.sort((a, b) => Number(a.time) - Number(b.time)))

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
    if (ref.exitLine) {
      ref.series.removePriceLine(ref.exitLine)
      ref.exitLine = undefined
    }
    if (entered) {
      const unitMult = (replay.shares ?? 1) * (replay.pointMultiplier ?? 1)
      const stopPts = Math.abs(replay.entryPrice - replay.stopPrice)
      const stopUsd = stopPts * unitMult
      const qtyLabel = replay.shares ? ` · ${replay.shares} ${unitTag}` : ''
      ref.entry = ref.series.createPriceLine({
        price: replay.entryPrice,
        title: `ENTRY${qtyLabel}`,
        color: '#c8f169',
        lineStyle: LineStyle.Solid,
        lineWidth: 2,
      })
      ref.stop = ref.series.createPriceLine({
        price: replay.stopPrice,
        title: `${htfPivot ? `STOP (${htfPivot.stopSource})` : 'STOP'} -${formatDist(stopPts)} (-${formatUsd(stopUsd)})`,
        color: '#fb7185',
        lineStyle: LineStyle.Dashed,
        lineWidth: 2,
      })
      if (replay.targetPrice != null) {
        const tgtPts = Math.abs(replay.targetPrice - replay.entryPrice)
        const tgtUsd = tgtPts * unitMult
        ref.target = ref.series.createPriceLine({
          price: replay.targetPrice,
          title: `${htfPivot ? `TARGET (${htfPivot.targetName})` : 'TARGET'} +${formatDist(tgtPts)} (+${formatUsd(tgtUsd)})`,
          color: '#34d399',
          lineStyle: LineStyle.Dashed,
          lineWidth: 2,
        })
      }
      if (exited && replay.exitKind !== 'target' && replay.exitKind !== 'stop') {
        ref.exitLine = ref.series.createPriceLine({
          price: replay.exitPrice,
          title: exitLabel.toUpperCase(),
          color: exitMarkerColor,
          lineStyle: LineStyle.Dotted,
          lineWidth: 2,
        })
      }
    }
  }, [bars, safeCursor, timestamp, entered, exited, isLong, exitLabel, entryAligned, exitAligned, signalAligned, replay.htf, h, htfPivot, showKey, keySec, keyTfLabel, structTfLabel, bucketSeconds, macroSwing, macroSweep, sweepKnown, quadrant, replay.signalKind, replay.entryPrice, replay.stopPrice, replay.targetPrice, replay.exitPrice, replay.exitKind, replay.shares, replay.pointMultiplier, netPnlCents, priceFmt, unitTag])

  useEffect(() => {
    const ref = instance.current
    if (!ref || !bars.length || zoomMode === 'event') return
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

  const stopDist = Math.abs(replay.entryPrice - replay.stopPrice)
  const targetDist = replay.targetPrice != null ? Math.abs(replay.targetPrice - replay.entryPrice) : stopDist
  const totalSpan = Math.max(0.0001, stopDist + targetDist)
  const entryPct = Math.max(8, Math.min(92, (stopDist / totalSpan) * 100))
  const exitDelta = (replay.exitPrice - replay.entryPrice) * (isLong ? 1 : -1)
  const exitPct = Math.max(0, Math.min(100, ((stopDist + exitDelta) / totalSpan) * 100))
  const exitTone = exitDelta > 0 ? 'win' : exitDelta < 0 ? 'loss' : 'flat'

  function focusEvent(targetTs: number, targetInterval?: number, revealAll = false) {
    setPlaying(false)
    setHoveredBar(null)
    if (targetInterval && targetInterval !== bucketSeconds) {
      pendingFocus.current = { targetTs, revealAll }
      setSelectedInterval(targetInterval)
      return
    }
    const at = findBarIndex(bars, targetTs, bucketSeconds)
    if (at < 0) return
    setCursor(revealAll ? bars.length - 1 : at)
    setZoomMode('event')
    const back = bucketSeconds >= 3600 ? 22 : bucketSeconds >= 300 ? 36 : 55
    const ahead = bucketSeconds >= 3600 ? 10 : 8
    requestAnimationFrame(() => instance.current?.chart.timeScale().setVisibleLogicalRange({
      from: Math.max(-1, at - back), to: Math.min(bars.length + 2, at + ahead),
    }))
  }

  function jump(name: string, time: number) {
    const at = findBarIndex(bars, time, bucketSeconds)
    return <button className="btn btn-ghost btn-xs" key={name} type="button" disabled={at < 0}
      title={at < 0 ? 'Outside the recorded replay on this timeframe' : 'Show candles through ' + name.toLowerCase()}
      onClick={() => focusEvent(time)}>{name}</button>
  }

  const tfRoleTag = (sec: number) => {
    if (htfPivot) {
      return sec === keySec ? 'Bias' : 'MSS/Entry'
    }
    if (!h) return ''
    if (sec === keySec) return 'Key'
    if (sec === structSec && sec === entrySec) return 'Shift/Entry'
    if (sec === structSec) return 'Shift'
    if (sec === entrySec || (entrySec < baseInterval && sec === baseInterval)) return 'Entry'
    return ''
  }

  return (
    <div className="replay-stage">
      <div className="bracket-gauge" aria-label="Trade bracket position from stop to target">
        <div className="bracket-gauge-row mono">
          <span className="bracket-tag bracket-tag-stop">
            STOP <strong>{priceFmt.format(replay.stopPrice)}</strong> ({formatDist(stopDist)})
          </span>
          <span className="bracket-tag bracket-tag-entry">
            {isLong ? '▲ LONG' : '▼ SHORT'} <strong>{priceFmt.format(replay.entryPrice)}</strong>
          </span>
          {exited && (
            <span className={`bracket-tag bracket-tag-${exitTone}`}>
              {exitLabel.toUpperCase()} <strong>{priceFmt.format(replay.exitPrice)}</strong>
              {netPnlCents != null && ` (${netPnlCents > 0 ? '+' : ''}${formatUsd(netPnlCents / 100)})`}
            </span>
          )}
          {replay.targetPrice != null && (
            <span className="bracket-tag bracket-tag-target">
              TARGET <strong>{priceFmt.format(replay.targetPrice)}</strong> (+{formatDist(targetDist)})
            </span>
          )}
        </div>
        <div className="bracket-bar">
          <div className="bracket-bar-risk" style={{ width: `${entryPct}%` }} />
          <div className="bracket-bar-reward" style={{ left: `${entryPct}%`, width: `${100 - entryPct}%` }} />
          <span className="bracket-pin bracket-pin-entry" style={{ left: `${entryPct}%` }} title={`Entry ${priceFmt.format(replay.entryPrice)}`} />
          {exited && (
            <span className={`bracket-pin bracket-pin-exit bracket-pin-${exitTone}`} style={{ left: `${exitPct}%` }}
              title={`${exitLabel} ${priceFmt.format(replay.exitPrice)}`} />
          )}
        </div>
      </div>

      {htfPivot && <>
        <div className="htf-story" role="group" aria-label="HTF Weekly Pivot setup stages">
          <button type="button" className={`htf-stage-chip${keySec && bucketSeconds === keySec ? ' active' : ''}`}
            onClick={() => keySec && focusEvent(htfPivot.reactionAt, keySec, true)}>
            <span className="htf-stage-kicker">01 · {htfPivot.htfMinutes === 240 ? '4H' : '1D'} BIAS</span>
            <strong>{htfPivot.htfBias === 'bullish' ? 'Bullish BOS' : 'Bearish BOS'}</strong>
            <span className="mono">{priceFmt.format(htfPivot.legLow)}–{priceFmt.format(htfPivot.legHigh)}</span>
          </button>
          {htfPivot.fibUsed !== false && (
            <button type="button" className={`htf-stage-chip${showKey ? ' active' : ''}`}
              onClick={() => setShowKey((prev) => !prev)}>
              <span className="htf-stage-kicker">02 · FIB {htfPivot.fibMinPct}–{htfPivot.fibMaxPct}%</span>
              <strong>{priceFmt.format(htfPivot.fibZoneLow)}–{priceFmt.format(htfPivot.fibZoneHigh)}</strong>
              <span className="mono">{showKey ? 'Zone shown' : 'Click to show'}</span>
            </button>
          )}
          <button type="button" className="htf-stage-chip active"
            style={{ borderColor: '#f59e0b' }}
            onClick={() => focusEvent(htfPivot.reactionAt, baseInterval, true)}>
            <span className="htf-stage-kicker" style={{ color: '#f59e0b' }}>{htfPivot.fibUsed !== false ? '03' : '02'} · PIVOT HIT · WEEKLY {htfPivot.pivotName}</span>
            <strong>{htfPivot.reactionKind} @ {priceFmt.format(htfPivot.pivotPrice)}</strong>
            <span className="mono">{nyDateTime.format(htfPivot.reactionAt * 1000)} NY</span>
          </button>
          <button type="button" className={`htf-stage-chip${bucketSeconds === baseInterval ? ' active' : ''}`}
            onClick={() => focusEvent(replay.modeledEntryAt ?? replay.entryTime, baseInterval, true)}>
            <span className="htf-stage-kicker">{htfPivot.fibUsed !== false ? '04' : '03'} · M15 MSS → {htfPivot.targetName}</span>
            <strong>SL: {htfPivot.stopSource}</strong>
            <span className="mono">MSS {priceFmt.format(htfPivot.mssLevel)}</span>
          </button>
        </div>
        {Object.keys(htfPivot.weeklyPivots).length > 0 && (
          <div className="replay-indicators" aria-label="Weekly pivot levels ladder">
            <div className="row-actions mono" style={{ flexWrap: 'wrap', gap: 6, alignItems: 'center' }}>
              <span className="panel-sub" style={{ marginRight: 4 }}>Weekly pivots:</span>
              {(['R3', 'R2', 'R1', 'P', 'S1', 'S2', 'S3'] as const).map((lvl) => {
                const pVal = htfPivot.weeklyPivots[lvl]
                if (pVal == null) return null
                const isHit = lvl === htfPivot.pivotName
                const isSl = htfPivot.stopSource === `Weekly ${lvl} pivot`
                const isTp = htfPivot.targetName === `Weekly ${lvl}`
                return (
                  <span
                    key={lvl}
                    className="mini-chip"
                    style={
                      isHit
                        ? { borderColor: '#f59e0b', background: 'rgba(245, 158, 11, 0.16)', color: '#fbbf24', fontWeight: 700 }
                        : isTp
                          ? { borderColor: '#34d399', color: '#34d399' }
                          : isSl
                            ? { borderColor: '#fb7185', color: '#fb7185' }
                            : { opacity: 0.7 }
                    }
                  >
                    {isHit ? `★ ${lvl} HIT` : lvl} {priceFmt.format(pVal)}
                    {isHit ? ` (${htfPivot.reactionKind})` : ''}
                    {isSl ? ' · SL' : ''}
                    {isTp ? ' · TP' : ''}
                  </span>
                )
              })}
            </div>
          </div>
        )}
      </>}

      {quadrant && <section className="replay-indicators" aria-label="Rejection wick context">
        <div className="row-actions">
          <strong>{quadrant.keyMinutes === 1440 ? 'Daily' : '4-hour'} rejection wick</strong>
          <span className="panel-sub">Candle closed {nyDateTime.format(quadrant.wickKnownAt * 1000)} NY</span>
          {jump('Quadrant tap', quadrant.tapAt)}
        </div>
        <p className="field-hint mono">Wick base {price.format(quadrant.base)} · Tip {price.format(quadrant.tip)}
          {timestamp >= quadrant.tapAt && ` · ${quadrant.touchedZone} band tapped at ${nyTime.format(quadrant.tapAt * 1000)} NY`}
          {entered && ` · ${quadrant.confirmation} · Stop swing ${price.format(quadrant.swingPrice)}`}
        </p>
      </section>}
      {macroSweep && <section className="replay-indicators" aria-label="Sweep context">
        <div className="row-actions">
          <button className="btn btn-ghost btn-xs" type="button" onClick={() => {
            setPlaying(false)
            setCursor(last)
            setZoomMode('session')
            requestAnimationFrame(() => instance.current?.chart.timeScale().fitContent())
          }}>Full day</button>
          <button className="btn btn-ghost btn-xs" type="button"
            onClick={() => focusEvent(macroSweep.sweepAt, undefined, true)}>Jump to sweep</button>
          {!!replay.macroEsBars?.length && <button className="btn btn-ghost btn-xs" type="button"
            aria-pressed={showEs && safeCursor === last} onClick={() => {
              if (showEs && safeCursor === last) setShowEs(false)
              else {
                setPlaying(false)
                setCursor(last)
                setShowEs(true)
              }
            }}>{showEs && safeCursor === last ? 'Hide ES chart' : 'Show ES chart'}</button>}
          <span className="panel-sub">{nyTime.format(macroSweep.rangeStart * 1000)}–{nyTime.format(macroSweep.rangeEnd * 1000)} NY</span>
        </div>
        {sweepKnown && <div className="mono">
          <p className="field-hint">Sweep of the running {macroSweep.side} at {nyTime.format(macroSweep.sweepAt * 1000)} NY</p>
          {(['nq', 'es'] as const).map(market => {
            const info = macroSweep[market]
            return <p key={market} className="field-hint">
              <strong>{market.toUpperCase()} {info.swept ? 'swept' : 'held'}</strong> {price.format(info.level)}
              {' · '}formed at {nyTime.format(info.levelAt * 1000)} NY · sweep-minute wick {price.format(info.wick)}
            </p>
          })}
        </div>}
      </section>}

      {h && <div className="htf-story" role="group" aria-label="HTF setup stages">
        <button type="button" className={`htf-stage-chip${bucketSeconds === keySec ? ' active' : ''}`}
          onClick={() => focusEvent(h.tapAt, keySec ?? undefined, true)}>
          <span className="htf-stage-kicker">01 · {keyTfLabel} KEY</span>
          <strong>{h.levelKind} {h.levelLow === h.levelHigh ? price.format(h.levelLow) : `${price.format(h.levelLow)}–${price.format(h.levelHigh)}`}</strong>
          <span className="mono">{nyDateTime.format((h.levelOriginAt ?? h.knownAt) * 1000)} NY</span>
        </button>
        <button type="button" className={`htf-stage-chip${bucketSeconds === structSec ? ' active' : ''}`}
          onClick={() => focusEvent(h.tapAt, structSec ?? undefined, true)}>
          <span className="htf-stage-kicker">02 · TAP{h.sweepAt != null ? ' + SWEEP' : ''}</span>
          <strong>{h.levelKind} tapped</strong>
          <span className="mono">{nyDateTime.format(h.tapAt * 1000)} NY</span>
        </button>
        <button type="button" className={`htf-stage-chip${bucketSeconds === structSec ? ' active' : ''}`}
          onClick={() => { setShowLeg(true); if (h.gapAt) setShowGap(true); focusEvent(h.structureAt - 1, structSec ?? undefined, true) }}>
          <span className="htf-stage-kicker">03 · {structTfLabel} SHIFT</span>
          <strong>{h.confirmation}</strong>
          <span className="mono">{nyDateTime.format(h.structureAt * 1000)} NY</span>
        </button>
        <button type="button" className={`htf-stage-chip${bucketSeconds === Math.max(baseInterval, entrySec) ? ' active' : ''}`}
          onClick={() => focusEvent(replay.modeledEntryAt ?? replay.entryTime, Math.max(baseInterval, entrySec), true)}>
          <span className="htf-stage-kicker">04 · {entryTfLabel} ENTRY</span>
          <strong>{h.entryModel} · {price.format(replay.entryPrice)}</strong>
          <span className="mono">{nyDateTime.format((replay.modeledEntryAt ?? replay.entryTime) * 1000)} NY</span>
        </button>
      </div>}

      {h && <div className="htf-chart-tools">
        <div role="group" aria-label="Jump to setup event"><span>Jump to</span>
          {h.levelOriginAt != null && jump(`${keyTfLabel} Origin`, h.levelOriginAt)}
          {jump('Tap', h.tapAt)}
          {h.sweepAt != null && h.sweepAt !== h.tapAt && jump('Sweep', h.sweepAt)}
          {jump('Shift', h.structureAt - 1)}
          {h.gapAt != null && jump('FVG close', h.gapAt - 1)}
          {signalAligned != null && signalAligned !== entryAligned && jump('Trigger', signalAligned)}
          {jump('Entry', replay.modeledEntryAt ?? replay.entryTime)}{jump('Exit', replay.modeledExitAt ?? replay.exitTime)}
        </div>
        <div role="group" aria-label="HTF chart levels">
          <label><input type="checkbox" checked={showKey} onChange={e => setShowKey(e.target.checked)} />{keyTfLabel} key zone</label>
          <label><input type="checkbox" checked={showLeg} onChange={e => setShowLeg(e.target.checked)} />{structTfLabel} leg</label>
          {h.gapAt != null && <label><input type="checkbox" checked={showGap} onChange={e => setShowGap(e.target.checked)} />Shift FVG</label>}
        </div>
      </div>}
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
          {htfIntervals ? (
            <div className="seg-control" role="group" aria-label="HTF chart timeframe">
              {htfIntervals.map((sec) => {
                const role = tfRoleTag(sec)
                return (
                  <button key={sec} type="button"
                    className={`seg-btn${bucketSeconds === sec ? ' seg-btn-active' : ''}`}
                    title={role ? `${formatIntervalLabel(sec)} (${role} timeframe)` : `${formatIntervalLabel(sec)} candles`}
                    onClick={() => { setZoomMode('session'); setSelectedInterval(sec) }}>
                    {formatIntervalLabel(sec)}{role ? <span className="tf-role">{role}</span> : null}
                  </button>
                )
              })}
            </div>
          ) : isSubMinute && (
            <div className="seg-control" role="group" aria-label="Chart timeframe">
              <button type="button" className={`seg-btn${bucketSeconds === baseInterval ? ' seg-btn-active' : ''}`}
                onClick={() => setSelectedInterval(baseInterval)}>{baseInterval}s</button>
              <button type="button" className={`seg-btn${bucketSeconds === 60 ? ' seg-btn-active' : ''}`}
                onClick={() => setSelectedInterval(60)}>1m</button>
            </div>
          )}
          {(replay.htf || (isSubMinute && bucketSeconds === baseInterval)) && (
            <div className="seg-control" role="group" aria-label="Chart zoom">
              <button type="button" className={`seg-btn${zoomMode === 'trade' ? ' seg-btn-active' : ''}`}
                onClick={() => setZoomMode('trade')}>Trade</button>
              {hasPostExit && (
                <button type="button" className={`seg-btn${zoomMode === 'aftermath' ? ' seg-btn-active' : ''}`}
                  onClick={() => setZoomMode('aftermath')}>+{postExitTotalMin}m</button>
              )}
              <button type="button" className={`seg-btn${zoomMode === 'session' ? ' seg-btn-active' : ''}`}
                onClick={() => setZoomMode('session')}>{replay.htf ? 'Full setup' : 'Morning'}</button>
            </div>
          )}
        </div>

        <div className="ohlc-ticker mono" aria-live="off">
          <span className="ohlc-time">{clock.format(displayBar.time * 1000)} NY</span>
          <span><em>O</em> {priceFmt.format(displayBar.open)}</span>
          <span><em>H</em> {priceFmt.format(displayBar.high)}</span>
          <span><em>L</em> {priceFmt.format(displayBar.low)}</span>
          <span className={barUp ? 'tone-green' : 'tone-red'}><em>C</em> {priceFmt.format(displayBar.close)}</span>
        </div>
      </div>

      {indicators && <div className="replay-indicators">
        <div className="row-actions" role="group" aria-label="Chart indicators">
          <label><input type="checkbox" checked={showVwap && !!indicators.vwap.length} disabled={!indicators.vwap.length}
            onChange={(event) => setShowVwap(event.target.checked)} /> Bar-based VWAP</label>
          <label><input type="checkbox" checked={showPivots && !!indicators.priorSession} disabled={!indicators.priorSession}
            onChange={(event) => setShowPivots(event.target.checked)} /> Prior-session levels</label>
        </div>
        {indicators.priorSession && showPivots && <p className="field-hint">
          {indicators.priorSession.date} · 09:30–{nyTime.format(indicators.priorSession.closeTime * 1000)} NY · last print {price.format(indicators.priorSession.closePrice)}
        </p>}
        {indicators.priorSessionIssue && <p className="field-hint">{indicators.priorSessionIssue}</p>}
        {timestamp + bucketSeconds >= (replay.signalConfirmedAt ?? replay.entryTime) && <p className="field-hint">
          Signal close {price.format(indicators.signalClose)}
          {indicators.vwapAtSignal !== null && <> · VWAP {price.format(indicators.vwapAtSignal)}
            {indicators.vwapMaxDistancePoints !== null && <> ({Math.abs(indicators.signalClose - indicators.vwapAtSignal).toFixed(2)} pt from signal, limit {indicators.vwapMaxDistancePoints} pt)</>}</>}
          {indicators.pivotLevel && indicators.priorSession && <> · {PIVOT_LABELS[indicators.pivotLevel]} {price.format(indicators.priorSession.levels[indicators.pivotLevel])}
            {indicators.pivotMaxDistancePoints !== null && <> ({Math.abs(indicators.signalClose - indicators.priorSession.levels[indicators.pivotLevel]).toFixed(2)} pt from signal, limit {indicators.pivotMaxDistancePoints} pt)</>}</>}
          {indicators.showVwap && indicators.vwapAtSignal === null && ' · VWAP unavailable at signal close'}
        </p>}
      </div>}

      <div className="chart-canvas-frame">
        <div className="backtest-chart trade-candles" ref={container} role="img"
          aria-label={`${showSeconds ? `${baseInterval}-second` : formatIntervalLabel(bucketSeconds)} candles with trade levels and fills`} />
      </div>
      {showEs && macroSweep && safeCursor === last && !!replay.macroEsBars?.length &&
        <EsSweepChart bars={replay.macroEsBars} trace={macroSweep} />}
      {h && keySec && bucketSeconds >= keySec && (!replay.keyBars || replay.keyBars.length === 0) && bars.length <= 4 && (
        <p className="field-hint">
          This saved run was recorded before multi-timeframe candle history was added ({bars.length} {keyTfLabel} {bars.length === 1 ? 'bar' : 'bars'} available from its 1m replay). Run a fresh backtest to see full {keyTfLabel} and {structTfLabel} setup candles before the tap.
        </p>
      )}

      <div className="replay-scrubber">
        <div className="scrubber-track-wrap">
          <div className="scrubber-markers" aria-hidden="true">
            {hasPostExit && dotLeft(exitIdx) && (
              <span className="scrubber-aftermath" style={{ left: dotLeft(exitIdx)! }} />
            )}
            {dotLeft(signalIdx) && <span className="scrubber-dot scrubber-dot-signal" style={{ left: dotLeft(signalIdx)! }} title={replay.htf?.entryModel ?? replay.signalKind ?? 'Structure shift'} />}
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
