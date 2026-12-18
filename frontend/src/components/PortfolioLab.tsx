import { useEffect, useMemo, useRef, useState } from 'react'
import {
  AreaSeries,
  BaselineSeries,
  ColorType,
  createChart,
  type Time,
} from 'lightweight-charts'
import { api, ApiError } from '../api'
import { formatUsd } from '../format'
import { ResearchPlans } from './ResearchPlans'
import type {
  BacktestSummary,
  PortfolioBotInput,
  PortfolioEquityPoint,
  PortfolioSimulateResponse,
  RegimeCode,
  ResearchExperiment,
  ResearchLogResponse,
} from '../types'

const ALL_REGIMES: { code: RegimeCode; short: string; label: string }[] = [
  { code: 'low_vol_trend', short: 'LV Trend', label: 'Low-Vol Trend' },
  { code: 'high_vol_trend', short: 'HV Trend', label: 'High-Vol Trend' },
  { code: 'low_vol_chop', short: 'LV Chop', label: 'Low-Vol Chop' },
  { code: 'high_vol_chop', short: 'HV Chop', label: 'High-Vol Chop' },
]

const WEIGHT_OPTIONS = [0.25, 0.5, 1, 1.5]

type DatePreset = 'all' | 'is' | 'oos' | 'modern'

const DATE_PRESETS: { id: DatePreset; label: string; from: string | null; to: string | null }[] = [
  { id: 'all', label: 'Full history', from: null, to: null },
  { id: 'is', label: 'Through 2022', from: null, to: '2022-12-31' },
  { id: 'oos', label: '2023 onward', from: '2023-01-01', to: null },
  { id: 'modern', label: '2020 onward', from: '2020-01-01', to: null },
]

function centsToUsd(cents: number, signed = false): string {
  const val = cents / 100
  const prefix = signed && val > 0 ? '+' : ''
  return `${prefix}${formatUsd(val)}`
}

function fmtPf(pf: number | null | undefined): string {
  if (pf == null) return '—'
  return pf >= 99 ? '∞' : pf.toFixed(2)
}

function parseRegimeCsv(csv: string | null | undefined): RegimeCode[] | null {
  if (!csv) return null
  const valid = csv
    .split(',')
    .map((s) => s.trim())
    .filter((s): s is RegimeCode =>
      s === 'low_vol_trend' || s === 'high_vol_trend' || s === 'low_vol_chop' || s === 'high_vol_chop',
    )
  return valid.length > 0 && valid.length < 4 ? valid : null
}

function formatRegimeTags(allowed: RegimeCode[] | null): string {
  if (!allowed || allowed.length === 0 || allowed.length === 4) return 'All 4 regimes'
  return allowed.map((c) => ALL_REGIMES.find((r) => r.code === c)?.short ?? c).join(' + ')
}

function examplePortfolio(runs: BacktestSummary[]): PortfolioBotInput[] {
  if (runs.length === 0) return []
  const picked: PortfolioBotInput[] = []
  const used = new Set<string>()

  // 1. Trending specialist: SMT required 3R (or SMT/Macro 3R)
  const trendBot =
    runs.find((r) => /smt required/i.test(r.strategyName) && /3r/i.test(r.strategyName)) ??
    runs.find((r) => r.strategyVersion === 'nq-es-ny-smt-reversal-v1')
  if (trendBot) {
    picked.push({
      runId: trendBot.id,
      weight: 1,
      allowedRegimes: ['low_vol_trend', 'high_vol_trend'],
      enabled: true,
    })
    used.add(trendBot.id)
  }

  // 2. High-Vol Chop specialist A: Quadrant Daily opposite
  const quadBot =
    runs.find((r) => r.strategyVersion === 'nq-rejection-quadrant-v1' && /daily/i.test(r.strategyName) && /opposite/i.test(r.strategyName)) ??
    runs.find((r) => r.strategyVersion === 'nq-rejection-quadrant-v1' && !used.has(r.id))
  if (quadBot) {
    picked.push({
      runId: quadBot.id,
      weight: 1,
      allowedRegimes: ['high_vol_chop'],
      enabled: true,
    })
    used.add(quadBot.id)
  }

  // 3. High-Vol Chop specialist B: 11:20 Reversal
  const midBot = runs.find((r) => /11:20/i.test(r.strategyName) && !used.has(r.id))
  if (midBot) {
    picked.push({
      runId: midBot.id,
      weight: 0.5,
      allowedRegimes: ['high_vol_chop'],
      enabled: true,
    })
    used.add(midBot.id)
  }

  if (picked.length > 0) return picked
  return runs.slice(0, Math.min(2, runs.length)).map((r) => ({
    runId: r.id,
    weight: 1,
    allowedRegimes: null,
    enabled: true,
  }))
}

function PortfolioEquityChart({
  curve,
  startingBalanceUsd,
  mode,
}: {
  curve: PortfolioEquityPoint[]
  startingBalanceUsd: number
  mode: 'balance' | 'pnl' | 'drawdown'
}) {
  const containerRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    const el = containerRef.current
    if (!el || curve.length === 0) return

    const chart = createChart(el, {
      autoSize: true,
      height: 290,
      handleScroll: { mouseWheel: true, pressedMouseMove: true },
      handleScale: { mouseWheel: true, pinch: true },
    })

    function applyTheme() {
      const style = getComputedStyle(document.documentElement)
      const token = (k: string) => style.getPropertyValue(k).trim()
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
          vertLines: { color: isDark ? 'rgba(255,255,255,0.03)' : 'rgba(16,21,19,0.04)' },
          horzLines: { color: isDark ? 'rgba(255,255,255,0.055)' : 'rgba(16,21,19,0.06)' },
        },
        crosshair: {
          vertLine: { color: isDark ? 'rgba(200,241,105,0.28)' : 'rgba(34,88,60,0.28)' },
          horzLine: { color: isDark ? 'rgba(200,241,105,0.28)' : 'rgba(34,88,60,0.28)' },
        },
        rightPriceScale: { borderColor: token('--primus-border') },
        timeScale: { borderColor: token('--primus-border') },
      })
    }

    applyTheme()
    const observer = new MutationObserver(applyTheme)
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] })

    const dedup = new Map<string, PortfolioEquityPoint>()
    for (const pt of curve) dedup.set(pt.date, pt)
    const ordered = Array.from(dedup.values()).sort((a, b) => a.date.localeCompare(b.date))

    if (mode === 'drawdown') {
      const series = chart.addSeries(AreaSeries, {
        lineColor: '#e04f63',
        topColor: 'rgba(224, 79, 99, 0.04)',
        bottomColor: 'rgba(224, 79, 99, 0.34)',
        lineWidth: 2,
        priceFormat: { type: 'price', precision: 0, minMove: 1 },
      })
      series.setData(
        ordered.map((pt) => ({ time: pt.date as Time, value: -(pt.drawdownCents / 100) })),
      )
    } else {
      const baseValue = mode === 'balance' ? startingBalanceUsd : 0
      const series = chart.addSeries(BaselineSeries, {
        baseValue: { type: 'price', price: baseValue },
        topLineColor: '#36c98e',
        topFillColor1: 'rgba(54, 201, 142, 0.28)',
        topFillColor2: 'rgba(54, 201, 142, 0.02)',
        bottomLineColor: '#e04f63',
        bottomFillColor1: 'rgba(224, 79, 99, 0.02)',
        bottomFillColor2: 'rgba(224, 79, 99, 0.26)',
        lineWidth: 2,
        priceFormat: { type: 'price', precision: 0, minMove: 1 },
      })
      series.setData(
        ordered.map((pt) => ({
          time: pt.date as Time,
          value: mode === 'balance' ? pt.balanceCents / 100 : pt.cumulativePnlCents / 100,
        })),
      )
    }

    chart.timeScale().fitContent()

    return () => {
      observer.disconnect()
      chart.remove()
    }
  }, [curve, mode, startingBalanceUsd])

  return <div ref={containerRef} className="portfolio-chart-canvas" />
}

function buildPortfolioAiBrief(
  result: PortfolioSimulateResponse,
  bots: PortfolioBotInput[],
  runMap: Map<string, BacktestSummary>,
): string {
  const lines = [
    '# Primus Multi-Bot Portfolio Review',
    '',
    '## Desk Allocation',
    ...bots
      .filter((b) => b.enabled)
      .map((b) => {
        const name = runMap.get(b.runId)?.strategyName ?? b.runId
        return `- ${name} · weight ${b.weight}× · regimes: ${formatRegimeTags(b.allowedRegimes)}`
      }),
    '',
    '## Combined Performance',
    `- Starting balance: $${result.startingBalanceUsd.toLocaleString('en-US')} -> Ending: ${centsToUsd(result.endingBalanceCents)}`,
    `- Net P&L: ${centsToUsd(result.netPnlCents, true)} (Gross ${centsToUsd(result.grossPnlCents, true)}, friction ${centsToUsd(result.totalFrictionCents)})`,
    `- Trades: ${result.tradeCount} (blocked by daily cap: ${result.blockedByDailyLimit}) · Win rate ${result.winRatePct.toFixed(1)}% · Net PF ${fmtPf(result.profitFactor)}`,
    `- Combined Max DD: ${centsToUsd(result.maxDrawdownCents)} (${result.maxDrawdownPct.toFixed(1)}%) vs Sum Standalone DD ${centsToUsd(result.sumStandaloneDrawdownCents)} -> ${result.drawdownReductionPct.toFixed(1)}% DD reduction`,
    `- Through 2022: ${result.inSample.trades} trades · ${centsToUsd(result.inSample.netPnlCents, true)} · PF ${fmtPf(result.inSample.profitFactor)} · DD ${centsToUsd(result.inSample.maxDrawdownCents)}`,
    `- 2023 onward: ${result.outOfSample.trades} trades · ${centsToUsd(result.outOfSample.netPnlCents, true)} · PF ${fmtPf(result.outOfSample.profitFactor)} · DD ${centsToUsd(result.outOfSample.maxDrawdownCents)}`,
    `- Slippage cushion: ${result.breakEvenExtraTicks != null ? `+${result.breakEvenExtraTicks.toFixed(2)} ticks/side` : 'n/a'}`,
  ]
  if (result.monteCarlo) {
    lines.push(
      `- Session-block Monte Carlo (${result.monteCarlo.trials} trials): P05 ${centsToUsd(result.monteCarlo.p05EndingPnlCents, true)}, median ${centsToUsd(result.monteCarlo.medianEndingPnlCents, true)}, 95th-percentile drawdown ${centsToUsd(result.monteCarlo.p95DrawdownCents)} · simulated loss threshold ${centsToUsd(result.monteCarlo.recommendedKillSwitchCents)}`,
    )
  }
  lines.push('', '## Market regimes')
  for (const r of result.regimes) {
    lines.push(`- ${r.label}: ${r.trades}t · ${r.winRatePct.toFixed(1)}% WR · ${centsToUsd(r.netPnlCents, true)} · PF ${fmtPf(r.profitFactor)}`)
  }
  return lines.join('\n')
}

export function PortfolioLab({
  active,
  onOpenBacktest,
}: {
  active: boolean
  onOpenBacktest: (runId?: string) => void
}) {
  const [subTab, setSubTab] = useState<'portfolio' | 'research'>('portfolio')
  const [savedRuns, setSavedRuns] = useState<BacktestSummary[]>([])
  const [runsLoading, setRunsLoading] = useState(true)

  // Portfolio state
  const [bots, setBots] = useState<PortfolioBotInput[]>([])
  const [startingBalanceUsd, setStartingBalanceUsd] = useState(50000)
  const [dailyLossLimitText, setDailyLossLimitText] = useState('1500')
  const [openRiskText, setOpenRiskText] = useState('')
  const [datePreset, setDatePreset] = useState<DatePreset>('all')
  const [chartMode, setChartMode] = useState<'balance' | 'pnl' | 'drawdown'>('balance')
  const [simulation, setSimulation] = useState<{
    result: PortfolioSimulateResponse; bots: PortfolioBotInput[]; inputs: string
  }>()
  const [simBusy, setSimBusy] = useState(false)
  const [simError, setSimError] = useState('')
  const [copiedBrief, setCopiedBrief] = useState(false)
  const simResult = simulation?.result
  const portfolioInputs = JSON.stringify([bots, startingBalanceUsd, dailyLossLimitText, openRiskText, datePreset])
  const settingsChanged = simulation && portfolioInputs !== simulation.inputs

  // Research Gate Log state
  const [researchLog, setResearchLog] = useState<ResearchLogResponse | null>(null)
  const [researchBusy, setResearchBusy] = useState(false)
  const [researchError, setResearchError] = useState('')
  const [verdictFilter, setVerdictFilter] = useState<'all' | 'promoted' | 'rejected'>('all')
  const [evalRunId, setEvalRunId] = useState('')
  const [evalHypothesis, setEvalHypothesis] = useState('')
  const [evalChangedVar, setEvalChangedVar] = useState('')
  const [evalRegimes, setEvalRegimes] = useState<RegimeCode[] | null>(null)
  const [showEvalForm, setShowEvalForm] = useState(false)

  const runMap = useMemo(() => {
    const m = new Map<string, BacktestSummary>()
    for (const r of savedRuns) m.set(r.id, r)
    return m
  }, [savedRuns])

  async function runSimulation() {
    const enabled = bots.filter((b) => b.enabled)
    if (enabled.length === 0) {
      setSimError('Enable at least one saved run to simulate.')
      return
    }
    setSimBusy(true)
    setSimError('')
    try {
      const presetObj = DATE_PRESETS.find((p) => p.id === datePreset) ?? DATE_PRESETS[0]
      const parsedDaily = dailyLossLimitText.trim() ? Number(dailyLossLimitText.trim()) : null
      const maxOpenRisk = openRiskText.trim() ? Number(openRiskText) : null
      if (maxOpenRisk !== null && (!Number.isFinite(maxOpenRisk) || maxOpenRisk <= 0)) {
        setSimError('Enter a positive open-risk cap, or leave it blank.')
        return
      }
      const res = await api.simulatePortfolio({
        bots,
        startingBalanceUsd: Math.max(1000, Math.round(startingBalanceUsd || 50000)),
        dailyLossLimitUsd: parsedDaily && parsedDaily > 0 ? parsedDaily : null,
        maxOpenRiskUsd: maxOpenRisk,
        dateFrom: presetObj.from,
        dateTo: presetObj.to,
        monteCarloTrials: 1000,
        seed: 42,
      })
      setSimulation({ result: res, bots, inputs: portfolioInputs })
    } catch (err) {
      setSimError(err instanceof ApiError ? err.message : 'Unable to simulate portfolio.')
    } finally {
      setSimBusy(false)
    }
  }

  // Load saved runs & research log whenever view becomes active
  useEffect(() => {
    if (!active) return
    const controller = new AbortController()
    setRunsLoading(true)
    void Promise.all([
      api.listBacktests(controller.signal),
      api.getResearchLog(controller.signal).catch(() => null),
    ])
      .then(([runs, log]) => {
        if (controller.signal.aborted) return
        const historical = runs.filter(run => run.evidence !== 'forward_paper')
        setSavedRuns(historical)
        if (log) setResearchLog(log)
        if (!evalRunId && historical.length > 0) setEvalRunId(historical[0].id)
      })
      .catch(() => {
        // handled silently
      })
      .finally(() => {
        if (!controller.signal.aborted) setRunsLoading(false)
      })
    return () => controller.abort()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active])

  function loadExample() {
    setBots(examplePortfolio(savedRuns))
    setStartingBalanceUsd(50000)
    setDailyLossLimitText('1500')
    setOpenRiskText('')
    setDatePreset('all')
  }

  function handleAddBot() {
    if (savedRuns.length === 0 || bots.length >= 8) return
    const used = new Set(bots.map((b) => b.runId))
    const nextRun = savedRuns.find((r) => !used.has(r.id)) ?? savedRuns[0]
    setBots((prev) => [
      ...prev,
      { runId: nextRun.id, weight: 1, allowedRegimes: null, enabled: true },
    ])
  }

  function toggleBotRegime(idx: number, code: RegimeCode) {
    setBots((prev) =>
      prev.map((bot, i) => {
        if (i !== idx) return bot
        const current: RegimeCode[] = bot.allowedRegimes ?? ALL_REGIMES.map((r) => r.code)
        const has = current.includes(code)
        const next = has ? current.filter((c) => c !== code) : [...current, code]
        if (next.length === 0) return bot // keep at least 1 box selected
        return { ...bot, allowedRegimes: next.length === 4 ? null : next }
      }),
    )
  }

  function handleAddPromotedToPortfolio(exp: ResearchExperiment) {
    const regList = parseRegimeCsv(exp.allowedRegimes)
    const nextBots: PortfolioBotInput[] = [
      ...bots.filter((b) => !(b.runId === exp.runId && JSON.stringify(b.allowedRegimes) === JSON.stringify(regList))),
      { runId: exp.runId, weight: 1, allowedRegimes: regList, enabled: true },
    ].slice(0, 8)
    setBots(nextBots)
    setSubTab('portfolio')
  }

  async function handleAuditAll() {
    setResearchBusy(true)
    setResearchError('')
    try {
      const updated = await api.auditAllResearch()
      setResearchLog(updated)
    } catch (err) {
      setResearchError(err instanceof ApiError ? err.message : 'Unable to audit saved runs.')
    } finally {
      setResearchBusy(false)
    }
  }

  async function handleManualEvaluate(e: React.FormEvent) {
    e.preventDefault()
    if (!evalRunId || !evalHypothesis.trim() || !evalChangedVar.trim()) {
      setResearchError('Select a run and fill in both the hypothesis and the single changed variable.')
      return
    }
    setResearchBusy(true)
    setResearchError('')
    try {
      const updated = await api.evaluateResearch({
        runId: evalRunId,
        hypothesis: evalHypothesis.trim(),
        changedVariable: evalChangedVar.trim(),
        allowedRegimes: evalRegimes,
      })
      setResearchLog(updated)
      setEvalHypothesis('')
      setEvalChangedVar('')
      setShowEvalForm(false)
    } catch (err) {
      setResearchError(err instanceof ApiError ? err.message : 'Evaluation failed.')
    } finally {
      setResearchBusy(false)
    }
  }

  async function handleDeleteExperiment(expId: string) {
    setResearchBusy(true)
    setResearchError('')
    try {
      const updated = await api.deleteResearchExperiment(expId)
      setResearchLog(updated)
    } catch (err) {
      setResearchError(err instanceof ApiError ? err.message : 'Delete failed.')
    } finally {
      setResearchBusy(false)
    }
  }

  async function handleCopyBrief() {
    if (!simulation) return
    const text = buildPortfolioAiBrief(simulation.result, simulation.bots, runMap)
    try {
      await navigator.clipboard.writeText(text)
      setCopiedBrief(true)
      window.setTimeout(() => setCopiedBrief(false), 2000)
    } catch {
      // ignore clipboard restrictions
    }
  }

  const filteredExperiments = useMemo(() => {
    const list = researchLog?.experiments ?? []
    if (verdictFilter === 'all') return list
    return list.filter((e) => e.verdict === verdictFilter)
  }, [researchLog, verdictFilter])

  const corrColorClass = (val: number | null, isDiag: boolean): string => {
    if (isDiag) return 'corr-diag'
    if (val === null) return 'corr-na'
    const abs = Math.abs(val)
    if (abs < 0.15) return 'corr-low'
    if (abs < 0.45) return 'corr-mid'
    return 'corr-high'
  }

  return (
    <div className="view-stack portfolio-lab">
      <div className="view-header">
        <div>
          <h1>Portfolio &amp; Research Lab</h1>
        </div>
        <div className="header-actions">
          <div className="segmented-tabs" role="tablist" aria-label="Portfolio and research views">
            <button
              type="button"
              role="tab"
              aria-selected={subTab === 'portfolio'}
              className={`seg-tab${subTab === 'portfolio' ? ' seg-tab-active' : ''}`}
              onClick={() => setSubTab('portfolio')}
            >
              Portfolio
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={subTab === 'research'}
              className={`seg-tab${subTab === 'research' ? ' seg-tab-active' : ''}`}
              onClick={() => setSubTab('research')}
            >
              Research log
            </button>
          </div>
        </div>
      </div>

      {/* ============================ TAB 1: PORTFOLIO SIMULATOR ============================ */}
      {subTab === 'portfolio' && (
        <>
          <section className="panel portfolio-builder">
            <div className="panel-head">
              <div>
                <h2>Portfolio setup</h2>
                <p className="panel-sub">Combine saved backtest trades on one simulated account.</p>
              </div>
              <div className="row-actions">
                <button
                  type="button"
                  className="btn btn-ghost"
                  disabled={savedRuns.length === 0 || simBusy}
                  onClick={loadExample}
                >
                  Load example
                </button>
                <button
                  type="button"
                  className="btn btn-ghost"
                  disabled={savedRuns.length === 0 || bots.length >= 8}
                  onClick={handleAddBot}
                >
                  + Add run
                </button>
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={simBusy || bots.filter((b) => b.enabled).length === 0}
                  onClick={() => void runSimulation()}
                >
                  {simBusy ? 'Simulating…' : 'Simulate portfolio'}
                </button>
              </div>
            </div>

            {runsLoading ? (
              <p className="muted">Loading saved backtest runs…</p>
            ) : savedRuns.length === 0 ? (
              <div className="empty-row">
                <span>No saved backtest runs yet. Run and save at least one strategy in Backtests first.</span>
                <button type="button" className="btn btn-primary" onClick={() => onOpenBacktest()}>
                  Open Backtests
                </button>
              </div>
            ) : (
              <>
                {!bots.length && <p className="panel-sub">Add a saved run or load an example to get started.</p>}
                <div className="portfolio-bot-list">
                  {bots.map((bot, idx) => {
                    const activeBoxes = new Set<RegimeCode>(
                      bot.allowedRegimes ?? ALL_REGIMES.map((r) => r.code),
                    )
                    return (
                      <div
                        key={`${bot.runId}-${idx}`}
                        className={`portfolio-bot-row${bot.enabled ? '' : ' is-disabled'}`}
                      >
                        <label className="portfolio-bot-toggle" title="Enable or mute this bot">
                          <input
                            type="checkbox"
                            checked={bot.enabled}
                            onChange={(e) =>
                              setBots((prev) =>
                                prev.map((b, i) => (i === idx ? { ...b, enabled: e.target.checked } : b)),
                              )
                            }
                          />
                        </label>

                        <select
                          aria-label={`Bot ${idx + 1} saved backtest`}
                          className="portfolio-run-select"
                          value={bot.runId}
                          onChange={(e) =>
                            setBots((prev) =>
                              prev.map((b, i) => (i === idx ? { ...b, runId: e.target.value } : b)),
                            )
                          }
                        >
                          {savedRuns.map((run) => (
                            <option key={run.id} value={run.id}>
                              {run.strategyName} · {run.tradeCount}t · {centsToUsd(run.netPnlCents, true)}
                            </option>
                          ))}
                        </select>

                        <div className="portfolio-weight-group" aria-label="Risk weight">
                          {WEIGHT_OPTIONS.map((w) => (
                            <button
                              key={w}
                              type="button"
                              className={`mini-chip${bot.weight === w ? ' is-selected' : ''}`}
                              onClick={() =>
                                setBots((prev) =>
                                  prev.map((b, i) => (i === idx ? { ...b, weight: w } : b)),
                                )
                              }
                            >
                              {w}×
                            </button>
                          ))}
                        </div>

                        <div className="portfolio-regime-chips" aria-label="Allowed market regimes">
                          {ALL_REGIMES.map((reg) => {
                            const on = activeBoxes.has(reg.code)
                            return (
                              <button
                                key={reg.code}
                                type="button"
                                title={reg.label}
                                className={`regime-chip${on ? ' is-on' : ''}${reg.code === 'low_vol_chop' ? ' is-lvc' : ''}`}
                                onClick={() => toggleBotRegime(idx, reg.code)}
                              >
                                {reg.short}
                              </button>
                            )
                          })}
                        </div>

                        <button
                          type="button"
                          className="btn-link portfolio-remove-btn"
                          aria-label="Remove bot"
                          disabled={bots.length <= 1}
                          onClick={() => setBots((prev) => prev.filter((_, i) => i !== idx))}
                        >
                          Remove
                        </button>
                      </div>
                    )
                  })}
                </div>

                <div className="portfolio-controls-bar">
                  <label className="portfolio-field">
                    <span>Account size ($)</span>
                    <input
                      type="number"
                      min={1000}
                      step={5000}
                      value={startingBalanceUsd}
                      onChange={(e) => setStartingBalanceUsd(Number(e.target.value) || 50000)}
                    />
                  </label>
                  <label className="portfolio-field">
                    <span>Daily loss cap ($)</span>
                    <input
                      type="number"
                      min={0}
                      step={250}
                      placeholder="Off"
                      value={dailyLossLimitText}
                      onChange={(e) => setDailyLossLimitText(e.target.value)}
                    />
                  </label>
                  <div className="portfolio-field">
                    <span>Evaluation window</span>
                    <div className="filter-bar">
                      {DATE_PRESETS.map((p) => (
                        <button
                          key={p.id}
                          type="button"
                          className={`filter-pill${datePreset === p.id ? ' filter-pill-active' : ''}`}
                          aria-pressed={datePreset === p.id}
                          onClick={() => setDatePreset(p.id)}
                        >
                          {p.label}
                        </button>
                      ))}
                    </div>
                  </div>
                </div>
                <details className="desk-details research-record">
                  <summary>Shared open-risk cap {openRiskText && `· $${openRiskText}`}</summary>
                  <label className="portfolio-field">Maximum reserved risk (USD)
                    <input type="number" min={1} max={10000000} placeholder="Off" value={openRiskText}
                      onChange={event => setOpenRiskText(event.currentTarget.value)} />
                  </label>
                  <p className="panel-sub">Counts modeled resting entries and open positions at initial stop risk plus recorded costs.</p>
                </details>
              </>
            )}

            {simError && (
              <div className="alert-strip alert-danger" role="alert">
                {simError}
              </div>
            )}
          </section>

          {simResult && (
            <>
              {settingsChanged && <p className="panel-sub" role="status">Showing the last simulation. Run again to apply your changes.</p>}
              {/* KPI Summary Strip */}
              <section className="portfolio-kpi-grid" aria-label="Combined portfolio metrics">
                <div className="kpi-card">
                  <span className="kpi-label">Combined Net P&amp;L</span>
                  <strong className={`kpi-value mono ${simResult.netPnlCents >= 0 ? 'pos' : 'neg'}`}>
                    {centsToUsd(simResult.netPnlCents, true)}
                  </strong>
                  <span className="kpi-sub mono">
                    Ending {centsToUsd(simResult.endingBalanceCents)} · Gross {centsToUsd(simResult.grossPnlCents, true)}
                  </span>
                </div>

                <div className="kpi-card">
                  <span className="kpi-label">Combined Max DD</span>
                  <strong className="kpi-value mono neg">
                    -{centsToUsd(simResult.maxDrawdownCents)} ({simResult.maxDrawdownPct.toFixed(1)}%)
                  </strong>
                  <span className="kpi-sub mono">
                    {simResult.drawdownReductionPct > 0 ? (
                      <span className="pos">
                        -{simResult.drawdownReductionPct.toFixed(1)}% vs sum standalone ({centsToUsd(simResult.sumStandaloneDrawdownCents)})
                      </span>
                    ) : (
                      <>Standalone sum {centsToUsd(simResult.sumStandaloneDrawdownCents)}</>
                    )}
                  </span>
                </div>

                <div className="kpi-card">
                  <span className="kpi-label">Profit Factor &amp; Trades</span>
                  <strong className="kpi-value mono">
                    PF {fmtPf(simResult.profitFactor)} · {simResult.winRatePct.toFixed(1)}% WR
                  </strong>
                  <span className="kpi-sub mono">
                    {simResult.tradeCount} trades ({simResult.tradesPerMonth}/mo)
                    {simResult.blockedByDailyLimit > 0 ? ` · ${simResult.blockedByDailyLimit} capped` : ''}
                  </span>
                </div>

                <div className="kpi-card">
                  <span className="kpi-label">Profit factor by period</span>
                  <strong className="kpi-value mono">
                    <span className={simResult.inSample.netPnlCents >= 0 ? 'pos' : 'neg'}>
                      {fmtPf(simResult.inSample.profitFactor)}
                    </span>
                    {' → '}
                    <span className={simResult.outOfSample.netPnlCents >= 0 ? 'pos' : 'neg'}>
                      {fmtPf(simResult.outOfSample.profitFactor)}
                    </span>
                  </strong>
                  <span className="kpi-sub mono">
                    Through 2022 {centsToUsd(simResult.inSample.netPnlCents, true)} ({simResult.inSample.trades}t) · 2023 onward{' '}
                    {centsToUsd(simResult.outOfSample.netPnlCents, true)} ({simResult.outOfSample.trades}t)
                  </span>
                </div>

                <div className="kpi-card">
                  <span className="kpi-label">Slippage Cushion</span>
                  <strong className={`kpi-value mono ${(simResult.breakEvenExtraTicks ?? 0) >= 1 ? 'pos' : 'neg'}`}>
                    {simResult.breakEvenExtraTicks != null ? `+${simResult.breakEvenExtraTicks.toFixed(2)} t/side` : '—'}
                  </strong>
                  <span className="kpi-sub mono">
                    Sharpe {simResult.sharpe != null ? simResult.sharpe.toFixed(2) : '—'} · Sortino{' '}
                    {simResult.sortino != null ? simResult.sortino.toFixed(2) : '—'}
                  </span>
                </div>

                <div className="kpi-card">
                  <span className="kpi-label">Simulated loss threshold</span>
                  <strong className="kpi-value mono warn">
                    {simResult.monteCarlo ? centsToUsd(simResult.monteCarlo.recommendedKillSwitchCents) : '—'}
                  </strong>
                  <span className="kpi-sub mono">
                    {simResult.monteCarlo
                      ? `95th-pct MC DD (${simResult.monteCarlo.trials} block trials)`
                      : 'Need >=5 active days'}
                  </span>
                </div>
              </section>

              {/* Combined Performance Curve */}
              <section className="panel">
                <div className="panel-head">
                  <div>
                    <h2>Combined portfolio curve</h2>
                    <p className="panel-sub">
                      Daily aggregated equity across {simResult.botContributions.length} active specialist bot
                      {simResult.botContributions.length === 1 ? '' : 's'}.
                    </p>
                  </div>
                  <div className="row-actions">
                    <div className="segmented-tabs">
                      {(['balance', 'pnl', 'drawdown'] as const).map((m) => (
                        <button
                          key={m}
                          type="button"
                          className={`seg-tab${chartMode === m ? ' seg-tab-active' : ''}`}
                          onClick={() => setChartMode(m)}
                        >
                          {m === 'balance' ? 'Balance' : m === 'pnl' ? 'Net P&L' : 'Drawdown'}
                        </button>
                      ))}
                    </div>
                    <button type="button" className="btn btn-ghost" onClick={() => void handleCopyBrief()}>
                      {copiedBrief ? 'Copied!' : 'Copy brief for AI'}
                    </button>
                  </div>
                </div>
                <PortfolioEquityChart
                  curve={simResult.equityCurve}
                  startingBalanceUsd={simResult.startingBalanceUsd}
                  mode={chartMode}
                />
              </section>

              {simResult.openRisk && <section className="panel research-panel">
                <h2>Open risk</h2>
                <dl className="research-facts">
                  <div><dt>Peak reserved risk</dt><dd>{centsToUsd(simResult.openRisk.peakReservedRiskCents)}</dd></div>
                  <div><dt>Peak open / pending</dt><dd>{simResult.openRisk.peakOpenPositions} / {simResult.openRisk.peakPendingOrders}</dd></div>
                  <div><dt>Drawdown at observed marks</dt><dd>{centsToUsd(simResult.openRisk.markedDrawdownCents)}</dd></div>
                  <div><dt>Shared entry signals</dt><dd>{simResult.openRisk.overlappingEntrySignals}</dd></div>
                </dl>
                <p className="panel-sub">{simResult.openRisk.tradesWithMarks} of {simResult.openRisk.modeledTrades} candidate trades have intratrade closes. {simResult.openRisk.closeOnlyTrades} have closed results only. {simResult.openRisk.blockedByRiskCap + simResult.openRisk.blockedWithoutRiskData} blocked by the open-risk cap or missing risk data.</p>
                <p className="panel-sub">The replay uses recorded fills and completed candle closes. It can block new exposure, while admitted positions follow their recorded exits.</p>
              </section>}

              <details className="panel desk-details portfolio-breakdowns">
              <summary>Portfolio breakdowns</summary>
              <div className="portfolio-two-col">
                <section className="panel">
                  <div className="panel-head">
                    <div>
                      <h2>Performance by market regime</h2>
                      <p className="panel-sub">Grouped by the prior day’s NQ volatility and trend.</p>
                    </div>
                  </div>
                  <div className="table-wrap">
                    <table className="data-table">
                      <thead>
                        <tr>
                          <th>Market Regime</th>
                          <th>Trades</th>
                          <th>Win Rate</th>
                          <th>Net P&amp;L</th>
                          <th>PF</th>
                          <th>Max DD</th>
                        </tr>
                      </thead>
                      <tbody>
                        {simResult.regimes.map((r) => (
                          <tr key={r.code}>
                            <td className="cell-primary">{r.label}</td>
                            <td className="mono">{r.trades}</td>
                            <td className="mono">{r.trades ? `${r.winRatePct.toFixed(1)}%` : '—'}</td>
                            <td className={`mono ${r.netPnlCents > 0 ? 'pos' : r.netPnlCents < 0 ? 'neg' : 'muted'}`}>
                              {r.trades ? centsToUsd(r.netPnlCents, true) : '$0 (Stand aside)'}
                            </td>
                            <td className="mono">{fmtPf(r.profitFactor)}</td>
                            <td className="mono muted">{r.trades ? centsToUsd(r.maxDrawdownCents) : '—'}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </section>

                <section className="panel">
                  <div className="panel-head">
                    <div>
                      <h2>Bot-to-bot daily correlation</h2>
                      <p className="panel-sub">Each pair uses shared covered days, including covered days with zero trades. The smaller number is the sample size.</p>
                    </div>
                  </div>
                  <div className="table-wrap">
                    <table className="data-table corr-table">
                      <thead>
                        <tr>
                          <th>Bot</th>
                          {simResult.correlationMatrix.labels.map((lbl, i) => (
                            <th key={i} title={lbl} className="mono">
                              Bot {i + 1}
                            </th>
                          ))}
                        </tr>
                      </thead>
                      <tbody>
                        {simResult.correlationMatrix.labels.map((lbl, rIdx) => (
                          <tr key={rIdx}>
                            <td className="cell-primary corr-row-label" title={lbl}>
                              <span className="mono muted">B{rIdx + 1}</span> {lbl}
                            </td>
                            {simResult.correlationMatrix.values[rIdx].map((val, cIdx) => (
                              <td
                                key={cIdx}
                                className={`mono corr-cell ${corrColorClass(val, rIdx === cIdx)}`}
                              >
                                {val === null ? '—' : val.toFixed(2)}
                                <small className="corr-sample muted">{simResult.correlationMatrix.sampleSessions?.[rIdx]?.[cIdx]?.toLocaleString() ?? '—'} days</small>
                              </td>
                            ))}
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </section>
              </div>

              {/* Per-Bot Contribution Breakdown */}
              <section className="panel">
                <div className="panel-head">
                  <div>
                    <h2>Specialist bot contributions</h2>
                    <p className="panel-sub">Weighted net impact and standalone drawdown per active bot.</p>
                  </div>
                </div>
                <div className="table-wrap">
                  <table className="data-table">
                    <thead>
                      <tr>
                        <th>Bot</th>
                        <th>Weight</th>
                        <th>Regime Gate</th>
                        <th>Trades</th>
                        <th>WR</th>
                        <th>Net P&amp;L</th>
                        <th>PF</th>
                        <th>Avg Trade</th>
                        <th>Standalone DD</th>
                      </tr>
                    </thead>
                    <tbody>
                      {simResult.botContributions.map((c, idx) => (
                        <tr key={`${c.runId}-${idx}`}>
                          <td className="cell-primary">
                            <button
                              type="button"
                              className="btn-link"
                              onClick={() => onOpenBacktest(c.runId)}
                            >
                              {c.name}
                            </button>
                          </td>
                          <td className="mono">{c.weight}×</td>
                          <td className="muted">{formatRegimeTags(parseRegimeCsv(c.allowedRegimes))}</td>
                          <td className="mono">{c.trades}</td>
                          <td className="mono">{c.winRatePct.toFixed(1)}%</td>
                          <td className={`mono ${c.netPnlCents >= 0 ? 'pos' : 'neg'}`}>
                            {centsToUsd(c.netPnlCents, true)}
                          </td>
                          <td className="mono">{fmtPf(c.profitFactor)}</td>
                          <td className={`mono ${c.avgTradeCents >= 0 ? 'pos' : 'neg'}`}>
                            {centsToUsd(Math.round(c.avgTradeCents), true)}
                          </td>
                          <td className="mono neg">-{centsToUsd(c.standaloneDrawdownCents)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </section>

              {/* Monte Carlo + Yearly Breakdown */}
              <div className="portfolio-two-col">
                {simResult.monteCarlo && (
                  <section className="panel">
                    <div className="panel-head">
                      <div>
                        <h2>Session-block Monte Carlo</h2>
                        <p className="panel-sub">
                          {simResult.monteCarlo.trials} resampled {simResult.monteCarlo.blockSessions}-session blocks (seed {simResult.monteCarlo.seed}).
                          {' '}{simResult.commonCoveredSessions.toLocaleString()} sessions covered by all selected runs.
                        </p>
                      </div>
                    </div>
                    <div className="mc-summary-grid">
                      <div>
                        <span className="kpi-label">5th Pct Ending P&amp;L</span>
                        <strong className={`mono ${simResult.monteCarlo.p05EndingPnlCents >= 0 ? 'pos' : 'neg'}`}>
                          {centsToUsd(simResult.monteCarlo.p05EndingPnlCents, true)}
                        </strong>
                      </div>
                      <div>
                        <span className="kpi-label">Median Ending P&amp;L</span>
                        <strong className={`mono ${simResult.monteCarlo.medianEndingPnlCents >= 0 ? 'pos' : 'neg'}`}>
                          {centsToUsd(simResult.monteCarlo.medianEndingPnlCents, true)}
                        </strong>
                      </div>
                      <div>
                        <span className="kpi-label">95th Pct Ending P&amp;L</span>
                        <strong className="mono pos">
                          {centsToUsd(simResult.monteCarlo.p95EndingPnlCents, true)}
                        </strong>
                      </div>
                      <div>
                        <span className="kpi-label">Median Max DD</span>
                        <strong className="mono neg">-{centsToUsd(simResult.monteCarlo.medianDrawdownCents)}</strong>
                      </div>
                      <div>
                        <span className="kpi-label">95th Pct Max DD</span>
                        <strong className="mono warn">-{centsToUsd(simResult.monteCarlo.p95DrawdownCents)}</strong>
                      </div>
                      <div>
                        <span className="kpi-label">Worst Trial DD</span>
                        <strong className="mono neg">-{centsToUsd(simResult.monteCarlo.worstDrawdownCents)}</strong>
                      </div>
                    </div>
                  </section>
                )}

                <section className="panel">
                  <div className="panel-head">
                    <div>
                      <h2>Yearly net P&amp;L</h2>
                      <p className="panel-sub">
                        Calendar-year consistency ({simResult.yearly.filter((y) => y.netPnlCents > 0).length}/
                        {simResult.yearly.length} positive years).
                      </p>
                    </div>
                  </div>
                  <div className="yearly-pill-grid">
                    {simResult.yearly.map((y) => (
                      <div
                        key={y.year}
                        className={`yearly-pill ${y.netPnlCents >= 0 ? 'is-pos' : 'is-neg'}`}
                        title={`${y.year}: ${y.trades}t, ${y.winRatePct.toFixed(1)}% WR, Gross ${centsToUsd(y.grossPnlCents, true)}`}
                      >
                        <span className="mono yearly-yr">{y.year}</span>
                        <strong className={`mono ${y.netPnlCents >= 0 ? 'pos' : 'neg'}`}>
                          {centsToUsd(y.netPnlCents, true)}
                        </strong>
                        <span className="mono muted yearly-meta">{y.trades}t</span>
                      </div>
                    ))}
                  </div>
                </section>
              </div>
              </details>
            </>
          )}
        </>
      )}

      {/* ============================ TAB 2: RESEARCH GATE LOG ============================ */}
      {subTab === 'research' && (
        <>
          <ResearchPlans onOpenBacktest={onOpenBacktest} />
          <details className="panel desk-details research-panel">
            <summary>Practice in Primus</summary>
            <ol>
              <li><strong>Beginner · Probability and market mechanics.</strong> Learn expected value, conditional probability, sampling and tick costs. Use Python or SQL to reconcile a run’s average trade, costs and drawdown.</li>
              <li><strong>Intermediate · Research and execution.</strong> Study chronological validation, look-ahead bias, repeated testing, and bid/ask spreads. Test one rule on NQ and ES with a locked holdout, then check whether higher costs change the result.</li>
              <li><strong>Advanced · Portfolio construction.</strong> Study covariance, constrained risk allocation and joint bootstrapping. Combine runs with common coverage and compare overlapping entries, reserved risk and drawdown against forward paper results.</li>
            </ol>
          </details>
          <section className="panel">
            <div className="panel-head">
              <div>
                <h2>Saved-run checks</h2>
                <p className="panel-sub">
                  The checks select regimes using data through 2022 and evaluate them on 2023 onward. These are historical comparisons.
                </p>
              </div>
              <div className="row-actions">
                <button
                  type="button"
                  className="btn btn-ghost"
                  onClick={() => setShowEvalForm((v) => !v)}
                >
                  {showEvalForm ? 'Close evaluator' : '+ Log custom test'}
                </button>
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={researchBusy || savedRuns.length === 0}
                  onClick={() => void handleAuditAll()}
                >
                  {researchBusy ? 'Auditing saved runs…' : 'Audit all saved runs'}
                </button>
              </div>
            </div>

            {researchError && (
              <div className="alert-strip alert-danger" role="alert">
                {researchError}
              </div>
            )}

            {/* 4-Box Regime Coverage Status */}
            {researchLog && (
              <div className="regime-coverage-grid">
                {researchLog.coverage.map((slot) => (
                  <div key={slot.code} className={`coverage-card status-${slot.status}`}>
                    <div className="coverage-head">
                      <strong>{slot.label}</strong>
                      <span className={`tag tag-cov-${slot.status}`}>
                        {slot.status === 'covered'
                          ? `${slot.promotedCount} candidates`
                          : slot.status === 'cash'
                            ? 'CASH / SKIP'
                            : slot.status === 'candidate'
                              ? 'CANDIDATE'
                              : 'UNCOVERED'}
                      </span>
                    </div>
                    <p className="coverage-body">
                      {slot.bestBotName ?? 'No specialist assigned yet'}
                    </p>
                    {slot.bestPf != null && slot.bestNetPnlCents != null && (
                      <span className="mono muted coverage-meta">
                        PF {fmtPf(slot.bestPf)} · {centsToUsd(slot.bestNetPnlCents, true)}
                      </span>
                    )}
                  </div>
                ))}
              </div>
            )}

            {/* Collapsible Manual Evaluator Form */}
            {showEvalForm && (
              <form className="research-eval-form" onSubmit={(e) => void handleManualEvaluate(e)}>
                <div className="eval-form-grid">
                  <label className="portfolio-field">
                    <span>Saved run</span>
                    <select value={evalRunId} onChange={(e) => setEvalRunId(e.target.value)}>
                      {savedRuns.map((r) => (
                        <option key={r.id} value={r.id}>
                          {r.strategyName} ({r.tradeCount}t)
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="portfolio-field">
                    <span>Single changed variable</span>
                    <input
                      type="text"
                      placeholder="e.g. allowedRegimes = high_vol_chop"
                      value={evalChangedVar}
                      onChange={(e) => setEvalChangedVar(e.target.value)}
                      required
                    />
                  </label>
                </div>
                <label className="portfolio-field">
                  <span>Hypothesis (what you expect and why)</span>
                  <input
                    type="text"
                    placeholder="e.g. Gating Quadrant Daily opposite to High-Vol Chop removes trend stop-outs."
                    value={evalHypothesis}
                    onChange={(e) => setEvalHypothesis(e.target.value)}
                    required
                  />
                </label>
                <div className="eval-form-footer">
                  <div className="portfolio-regime-chips">
                    <span className="muted" style={{ fontSize: '0.78rem', marginRight: 6 }}>
                      Regime filter:
                    </span>
                    {ALL_REGIMES.map((reg) => {
                      const activeSet = new Set<RegimeCode>(evalRegimes ?? ALL_REGIMES.map((r) => r.code))
                      const on = activeSet.has(reg.code)
                      return (
                        <button
                          key={reg.code}
                          type="button"
                          className={`regime-chip${on ? ' is-on' : ''}`}
                          onClick={() => {
                            const cur = evalRegimes ?? ALL_REGIMES.map((r) => r.code)
                            const next = cur.includes(reg.code)
                              ? cur.filter((c) => c !== reg.code)
                              : [...cur, reg.code]
                            if (next.length === 0) return
                            setEvalRegimes(next.length === 4 ? null : next)
                          }}
                        >
                          {reg.short}
                        </button>
                      )
                    })}
                  </div>
                  <button type="submit" className="btn btn-primary" disabled={researchBusy}>
                    Run 5-Gate Check
                  </button>
                </div>
              </form>
            )}
          </section>

          {/* AI Next Experiment Proposals */}
          {researchLog && researchLog.proposals.length > 0 && (
            <section className="panel">
              <div className="panel-head">
                <div>
                  <h2>Experiments to test</h2>
                  <p className="panel-sub">
                    Generated from regime coverage gaps and failed gates — skips already-rejected hypotheses.
                  </p>
                </div>
              </div>
              <div className="proposal-grid">
                {researchLog.proposals.map((prop) => (
                  <div key={prop.id} className="proposal-card">
                    <div className="proposal-head">
                      <span className={`tag tag-prio-${prop.priority}`}>{prop.priority.toUpperCase()}</span>
                      <strong>{prop.title}</strong>
                    </div>
                    <p className="proposal-text">{prop.hypothesis}</p>
                    <div className="proposal-meta">
                      <span className="mono muted">Change: {prop.changedVariable}</span>
                      {prop.basedOnRunId && (
                        <button
                          type="button"
                          className="btn-link"
                          onClick={() => onOpenBacktest(prop.basedOnRunId ?? undefined)}
                        >
                          Open run →
                        </button>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            </section>
          )}

          {/* Experiment Audit Log */}
          <section className="panel">
            <div className="panel-head">
              <div>
                <h2>Experiment history</h2>
                <p className="panel-sub">
                  {researchLog
                    ? `${researchLog.promotedCount} passed · ${researchLog.rejectedCount} fell short across ${researchLog.experiments.length} experiments.`
                    : 'Click "Audit all saved runs" above to evaluate every saved backtest against all 5 gates.'}
                </p>
              </div>
              <div className="filter-bar">
                {(['all', 'promoted', 'rejected'] as const).map((f) => (
                  <button
                    key={f}
                    type="button"
                    className={`filter-pill${verdictFilter === f ? ' filter-pill-active' : ''}`}
                    onClick={() => setVerdictFilter(f)}
                  >
                    {f === 'all'
                      ? `All (${researchLog?.experiments.length ?? 0})`
                      : f === 'promoted'
                        ? `Candidates (${researchLog?.promotedCount ?? 0})`
                        : `Fell short (${researchLog?.rejectedCount ?? 0})`}
                  </button>
                ))}
              </div>
            </div>

            {filteredExperiments.length === 0 ? (
              <div className="empty-row">
                <span>
                  {researchLog && researchLog.experiments.length > 0
                    ? 'No logged experiments match this filter.'
                    : 'No research audits logged yet. Click "Audit all saved runs" to grade your saved backtests.'}
                </span>
              </div>
            ) : (
              <div className="experiment-list">
                {filteredExperiments.map((exp) => (
                  <article
                    key={exp.id}
                    className={`experiment-card verdict-${exp.verdict}`}
                  >
                    <div className="experiment-top">
                      <div className="experiment-title-group">
                        <span className={`tag ${exp.verdict === 'promoted' ? 'tag-pos' : 'tag-neg'}`}>
                          {exp.verdict === 'promoted' ? 'RESEARCH CANDIDATE' : `${exp.passedGates}/5 CHECKS`}
                        </span>
                        <strong>{exp.runName}</strong>
                        <span className="tag tag-neutral">
                          {formatRegimeTags(parseRegimeCsv(exp.allowedRegimes))}
                        </span>
                      </div>
                      <div className="row-actions">
                        {exp.verdict === 'promoted' && (
                          <button
                            type="button"
                            className="btn btn-primary btn-xs"
                            onClick={() => handleAddPromotedToPortfolio(exp)}
                          >
                            + Add to Portfolio
                          </button>
                        )}
                        <button
                          type="button"
                          className="btn-link"
                          onClick={() => onOpenBacktest(exp.runId)}
                        >
                          Inspect
                        </button>
                        <button
                          type="button"
                          className="btn-link muted"
                          onClick={() => void handleDeleteExperiment(exp.id)}
                        >
                          Delete
                        </button>
                      </div>
                    </div>

                    <p className="experiment-hyp">{exp.hypothesis}</p>

                    <div className="experiment-metrics mono">
                      <span>
                        Net:{' '}
                        <strong className={exp.netPnlCents >= 0 ? 'pos' : 'neg'}>
                          {centsToUsd(exp.netPnlCents, true)}
                        </strong>
                      </span>
                      <span>PF: <strong>{fmtPf(exp.profitFactor)}</strong></span>
                      <span>Trades: <strong>{exp.trades}</strong></span>
                      <span>
                        IS: <strong>{fmtPf(exp.isProfitFactor)}</strong> ({exp.isTrades}t)
                      </span>
                      <span>
                        OOS: <strong>{fmtPf(exp.oosProfitFactor)}</strong> ({exp.oosTrades}t)
                      </span>
                      <span>Max DD: <strong>{centsToUsd(exp.maxDrawdownCents)}</strong></span>
                      <span>
                        Slippage:{' '}
                        <strong>
                          {exp.breakEvenExtraTicks != null ? `+${exp.breakEvenExtraTicks.toFixed(2)}t` : 'n/a'}
                        </strong>
                      </span>
                    </div>

                    <div className="gate-pill-row">
                      {exp.gates.map((g) => (
                        <div
                          key={g.id}
                          className={`gate-pill ${g.passed ? 'gate-pass' : 'gate-fail'}`}
                          title={`${g.detail} (Threshold: ${g.threshold})`}
                        >
                          <span className="gate-icon">{g.passed ? '✓' : '✕'}</span>
                          <span>{g.label}</span>
                          <span className="mono gate-measured">{g.measured}</span>
                        </div>
                      ))}
                    </div>
                  </article>
                ))}
              </div>
            )}
          </section>
        </>
      )}
    </div>
  )
}
