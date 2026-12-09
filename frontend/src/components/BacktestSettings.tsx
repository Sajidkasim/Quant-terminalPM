import { useEffect, useMemo, useState, type FormEvent, type MouseEvent } from 'react'
import { api, ApiError } from '../api'
import type {
  BacktestEngineId,
  BacktestOptions,
  BacktestSummary,
  DirectionFilter,
  HistoricalJob,
  SavedBacktest,
  OpeningSettings,
  SizingMode,
  StopMode,
  StrategyCatalogEntry,
  TargetMode,
  TriggerInterval,
} from '../types'

const activeReplayKey = 'primus-active-replay'
const january = '2025-01'
const MAX_MONTHS = 12
const SHORT_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'] as const
const QUARTERS = [
  { label: 'Q1', nums: ['01', '02', '03'] },
  { label: 'Q2', nums: ['04', '05', '06'] },
  { label: 'Q3', nums: ['07', '08', '09'] },
  { label: 'Q4', nums: ['10', '11', '12'] },
] as const
const monthFormatter = new Intl.DateTimeFormat('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' })
const shortMonthFormatter = new Intl.DateTimeFormat('en-US', { month: 'short', year: 'numeric', timeZone: 'UTC' })
export const monthLabel = (month: string) => monthFormatter.format(new Date(`${month}-01T00:00:00Z`))
const shortMonthLabel = (month: string) => shortMonthFormatter.format(new Date(`${month}-01T00:00:00Z`))
const errorMessage = (error: unknown) => error instanceof Error ? error.message : 'The backtest request failed.'
const optionalNumber = (raw: string): number | null => {
  const trimmed = raw.trim()
  return trimmed ? Number(trimmed) : null
}
const optionalInt = (raw: string): number | null => {
  const trimmed = raw.trim()
  return trimmed ? Math.round(Number(trimmed)) : null
}
const ratioToPct = (ratio: number | null): string =>
  ratio != null ? String(Number((ratio * 100).toPrecision(15))) : ''
const pctToRatio = (raw: string, original?: number | null): number | null => {
  const trimmed = raw.trim()
  if (original != null && trimmed === ratioToPct(original)) return original
  return trimmed ? Number(trimmed) / 100 : null
}
const optionalCents = (raw: string): number | null => {
  const trimmed = raw.trim()
  return trimmed ? Math.round(Number(trimmed) * 100) : null
}
const sameNum = (raw: string, expected: number | null) =>
  expected === null ? !raw.trim() : raw.trim() !== '' && Number(raw) === expected

export function BacktestSettings({
  open,
  strategy,
  preset,
  options,
  optionsError,
  onRetryOptions,
  onClose,
  onComplete,
}: {
  open: boolean
  strategy: StrategyCatalogEntry | undefined
  preset?: NonNullable<SavedBacktest['historical']>
  options: BacktestOptions | undefined
  optionsError: string
  onRetryOptions: () => void
  onClose: () => void
  onComplete: (results: BacktestSummary[]) => void
}) {
  const [hydratedStrategy, setHydratedStrategy] = useState('')
  const [engineId, setEngineId] = useState<BacktestEngineId>('primus-python')
  const [datasetId, setDatasetId] = useState('')
  const [months, setMonths] = useState<string[]>([])
  const [activeYear, setActiveYear] = useState('2025')
  const [anchorMonth, setAnchorMonth] = useState<string | null>(null)
  const [entryStart, setEntryStart] = useState('09:40')
  const [entryEnd, setEntryEnd] = useState('09:45')
  const [timedExit, setTimedExit] = useState('09:55')
  const [stopReference, setStopReference] = useState('09:35')
  const [stopBufferCents, setStopBufferCents] = useState('0')
  const [triggerSeconds, setTriggerSeconds] = useState<TriggerInterval>(5)
  const [direction, setDirection] = useState<DirectionFilter>('both')
  const [stopMode, setStopMode] = useState<StopMode>('morning_extreme')
  const [targetMode, setTargetMode] = useState<TargetMode>('or_midpoint')
  const [targetRangePercent, setTargetRangePercent] = useState('50')
  const [breakevenAtR, setBreakevenAtR] = useState('')
  const [minRewardRisk, setMinRewardRisk] = useState('0.5')
  const [minTargetCents, setMinTargetCents] = useState('8')
  const [maxStopRangePct, setMaxStopRangePct] = useState('75')
  const [maxStopUsd, setMaxStopUsd] = useState('')
  const [maxMovePct, setMaxMovePct] = useState('65')
  const [postExitMinutes, setPostExitMinutes] = useState('10')
  const [sizingMode, setSizingMode] = useState<SizingMode>('risk_percent')
  const [accountSizeUsd, setAccountSizeUsd] = useState('50000')
  const [riskPercent, setRiskPercent] = useState('1')
  const [buyingPowerUsd, setBuyingPowerUsd] = useState('')
  const [shares, setShares] = useState('1')
  const [feeUsd, setFeeUsd] = useState('0')
  const [slippage, setSlippage] = useState('1')
  const [jobId, setJobId] = useState(() => sessionStorage.getItem(activeReplayKey) || '')
  const [job, setJob] = useState<HistoricalJob>()
  const [starting, setStarting] = useState(false)
  const [error, setError] = useState('')
  const [restoreIssue, setRestoreIssue] = useState('')
  const engine = options?.engines.find((item) => item.id === engineId)
  const dataset = options?.datasets.find((item) => item.id === datasetId)
  const busy = starting || Boolean(jobId)

  function selectDataset(item: BacktestOptions['datasets'][number] | undefined) {
    setRestoreIssue('')
    setDatasetId(item?.id || '')
    const selectable = item?.months.filter(({ coverage }) => coverage !== 'outside-range') ?? []
    const first = selectable.find(({ month }) => month === january) ?? selectable.at(-1)
    setMonths(first ? [first.month] : [])
    setActiveYear(first ? first.month.slice(0, 4) : '2025')
    setAnchorMonth(first ? first.month : null)
  }

  const coverageByMonth = useMemo(() => {
    const map = new Map<string, 'in-range' | 'partial' | 'outside-range'>()
    dataset?.months.forEach((item) => map.set(item.month, item.coverage))
    return map
  }, [dataset])

  const selectableMonths = useMemo(
    () => (dataset?.months.filter(({ coverage }) => coverage !== 'outside-range').map((item) => item.month).sort() ?? []),
    [dataset],
  )

  const years = useMemo(
    () => Array.from(new Set(selectableMonths.map((month) => month.slice(0, 4)))).sort(),
    [selectableMonths],
  )

  const currentYear = years.includes(activeYear) ? activeYear : (years.at(-1) ?? '')

  const currentYearSelectable = useMemo(
    () => selectableMonths.filter((month) => month.startsWith(`${currentYear}-`)),
    [selectableMonths, currentYear],
  )

  const countByYear = useMemo(() => {
    const counts = new Map<string, number>()
    for (const month of months) {
      const y = month.slice(0, 4)
      counts.set(y, (counts.get(y) ?? 0) + 1)
    }
    return counts
  }, [months])

  function handleMonthClick(key: string, event: MouseEvent<HTMLButtonElement>) {
    if (event.shiftKey && anchorMonth && selectableMonths.includes(anchorMonth)) {
      const a = selectableMonths.indexOf(anchorMonth)
      const b = selectableMonths.indexOf(key)
      if (a >= 0 && b >= 0) {
        const range = a <= b
          ? selectableMonths.slice(a, b + 1)
          : selectableMonths.slice(b, a + 1).reverse()
        const next = new Set(months)
        for (const item of range) {
          if (next.size >= MAX_MONTHS) break
          next.add(item)
        }
        setMonths(Array.from(next).sort())
        setAnchorMonth(key)
        return
      }
    }
    if (months.includes(key)) {
      setMonths(months.filter((value) => value !== key))
    } else if (months.length < MAX_MONTHS) {
      setMonths([...months, key].sort())
    }
    setAnchorMonth(key)
  }

  function selectFullYear(year: string) {
    const all = selectableMonths.filter((month) => month.startsWith(`${year}-`)).slice(0, MAX_MONTHS)
    setMonths(all)
    setAnchorMonth(all.at(-1) ?? null)
  }

  function toggleQuarter(nums: readonly string[]) {
    const targets = nums
      .map((num) => `${currentYear}-${num}`)
      .filter((key) => {
        const cov = coverageByMonth.get(key)
        return cov !== undefined && cov !== 'outside-range'
      })
    if (!targets.length) return
    const allPicked = targets.every((key) => months.includes(key))
    if (allPicked) {
      setMonths(months.filter((key) => !targets.includes(key)))
      return
    }
    const merged = Array.from(new Set([...months, ...targets])).sort()
    setMonths(merged.length <= MAX_MONTHS ? merged : targets)
    setAnchorMonth(targets.at(-1) ?? null)
  }

  const isFullYearSelected =
    currentYearSelectable.length > 0 &&
    months.length === currentYearSelectable.length &&
    currentYearSelectable.every((key) => months.includes(key))

  function hydrateOpeningSettings(defaults: OpeningSettings) {
    setEntryStart(defaults.entryStart)
    setEntryEnd(defaults.entryEnd)
    setTimedExit(defaults.timedExit)
    setStopReference(defaults.stopReference)
    setStopBufferCents(String(defaults.stopBufferCents))
    setTriggerSeconds(defaults.triggerSeconds)
    setDirection(defaults.direction)
    setStopMode(defaults.stopMode)
    setTargetMode(defaults.targetMode)
    setTargetRangePercent(String(defaults.targetRangePercent))
    setBreakevenAtR(defaults.breakevenAtR !== null ? String(defaults.breakevenAtR) : '')
    setMinRewardRisk(String(defaults.minRewardRisk))
    setMinTargetCents(defaults.minTargetCents !== null ? String(defaults.minTargetCents) : '')
    setMaxStopRangePct(ratioToPct(defaults.maxStopRangeMultiple))
    setMaxStopUsd(defaults.maxStopCents !== null ? (defaults.maxStopCents / 100).toFixed(2) : '')
    setMaxMovePct(ratioToPct(defaults.maxMoveToRange))
    setPostExitMinutes(String(defaults.postExitMinutes))
    setSizingMode(defaults.sizingMode)
    setAccountSizeUsd(String(defaults.accountSizeUsd))
    setBuyingPowerUsd(defaults.buyingPowerUsd == null ? '' : String(defaults.buyingPowerUsd))
    setRiskPercent(String(defaults.riskPercent))
    setShares(String(defaults.shares))
    setFeeUsd(String(defaults.feeCentsPerOrder / 100))
    setSlippage(String(defaults.slippageCentsPerSharePerSide))
  }

  useEffect(() => {
    if (!options) return
    if (!preset && !datasetId && options.datasets.length) {
      selectDataset(options.datasets.find((item) => item.months.some(({ month, coverage }) =>
        month === january && coverage === 'in-range')) ?? options.datasets[0])
    }
    const targetId = strategy?.id ?? 'default'
    if (hydratedStrategy !== targetId) {
      hydrateOpeningSettings(strategy?.defaultSettings ?? options.settings)
      setHydratedStrategy(targetId)
    }
  }, [options, strategy, datasetId, hydratedStrategy, preset])

  useEffect(() => {
    if (!preset || !options) return
    const { request } = preset
    hydrateOpeningSettings(request.settings)
    setEngineId(request.engine)
    const archive = options.datasets.find((item) => item.id === request.datasetId)
    const eligible = new Set(archive?.months.filter(({ coverage }) => coverage !== 'outside-range').map(({ month }) => month))
    const selectedMonths = request.months.filter((month) => eligible.has(month))
    const missing = request.months.filter((month) => !eligible.has(month))
    const changed = archive && (archive.archiveSizeBytes !== preset.archiveSizeBytes ||
      archive.archiveModifiedAt !== preset.archiveModifiedAt)
    setRestoreIssue(!archive ? 'The saved archive is unavailable. Choose a replacement archive to continue.' :
      [changed ? 'The archive has changed since this run.' : '',
        missing.length ? `Saved months unavailable: ${missing.join(', ')}.` : ''].filter(Boolean).join(' '))
    setDatasetId(archive?.id ?? '')
    setMonths(selectedMonths)
    setActiveYear(selectedMonths[0]?.slice(0, 4) ?? '2025')
    setAnchorMonth(null)
  }, [preset, options])

  function applyPreset(preset: 'or_midpoint' | 'fixed_rr' | 'baseline') {
    setEntryStart('09:40')
    setEntryEnd('09:45')
    setTriggerSeconds(5)
    setDirection('both')
    setStopBufferCents('0')
    setTargetRangePercent('50')
    setBreakevenAtR('')
    if (preset === 'or_midpoint') {
      setStopMode('morning_extreme')
      setTargetMode('or_midpoint')
      setMinRewardRisk('0.5')
      setMinTargetCents('8')
      setMaxStopRangePct('75')
      setMaxStopUsd('')
      setMaxMovePct('65')
      setTimedExit('09:55')
      setSlippage('1')
    } else if (preset === 'fixed_rr') {
      setStopMode('morning_extreme')
      setTargetMode('fixed_rr')
      setMinRewardRisk('1.5')
      setMinTargetCents('8')
      setMaxStopRangePct('75')
      setMaxStopUsd('')
      setMaxMovePct('65')
      setTimedExit('09:55')
      setSlippage('1')
    } else {
      setStopMode('reference_candle')
      setStopReference('09:35')
      setTargetMode('nearest_swing')
      setMinRewardRisk('0')
      setMinTargetCents('')
      setMaxStopRangePct('')
      setMaxStopUsd('')
      setMaxMovePct('')
      setTimedExit('09:45')
    }
  }

  function handleTargetModeChange(next: TargetMode) {
    setTargetMode(next)
    if (next === 'fixed_rr' && !(Number(minRewardRisk) > 0)) {
      setMinRewardRisk('1.5')
    }
  }

  useEffect(() => {
    if (!jobId) return
    const controller = new AbortController()
    let timer: number | undefined
    function clearActive() {
      sessionStorage.removeItem(activeReplayKey)
      setJobId('')
    }
    async function poll() {
      try {
        const current = await api.backtestJob(jobId, controller.signal)
        if (controller.signal.aborted) return
        setJob(current)
        setError('')
        if (current.status === 'completed') {
          clearActive()
          onComplete(current.results)
          return
        }
        if (current.status === 'failed') {
          setError(current.message)
          clearActive()
          return
        }
      } catch (failure) {
        if (controller.signal.aborted) return
        setError(errorMessage(failure))
        if (failure instanceof ApiError && failure.status === 404) {
          clearActive()
          return
        }
      }
      timer = window.setTimeout(() => void poll(), 900)
    }
    void poll()
    return () => { controller.abort(); window.clearTimeout(timer) }
  }, [jobId, onComplete])

  async function run(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy || restoreIssue || !engine?.available || !datasetId || !months.length || !strategy?.runnable) return
    setStarting(true)
    setError('')
    try {
      const current = await api.launchBacktest({
        engine: engineId,
        strategy: strategy.id,
        datasetId,
        months,
        settings: {
          entryStart,
          entryEnd,
          triggerSeconds,
          direction,
          stopMode,
          stopReference,
          stopBufferCents: Number(stopBufferCents || 0),
          targetMode,
          targetRangePercent: Number(targetRangePercent || 50),
          breakevenAtR: optionalNumber(breakevenAtR),
          minRewardRisk: Number(minRewardRisk || 0),
          minTargetCents: optionalNumber(minTargetCents),
          maxStopCents: optionalCents(maxStopUsd),
          maxStopRangeMultiple: pctToRatio(maxStopRangePct, preset?.request.settings.maxStopRangeMultiple),
          maxMoveToRange: pctToRatio(maxMovePct, preset?.request.settings.maxMoveToRange),
          timedExit,
          postExitMinutes: Number(postExitMinutes || 0),
          sizingMode,
          accountSizeUsd: Math.round(Number(accountSizeUsd || 50000)),
          buyingPowerUsd: optionalInt(buyingPowerUsd),
          riskPercent: Number(riskPercent || 1),
          shares: Number(shares || 1),
          feeCentsPerOrder: Math.round(Number(feeUsd || 0) * 100),
          slippageCentsPerSharePerSide: Number(slippage || 0),
        },
      })
      setJob(current)
      sessionStorage.setItem(activeReplayKey, current.id)
      setJobId(current.id)
    } catch (failure) {
      setError(errorMessage(failure))
    } finally {
      setStarting(false)
    }
  }

  const sharedQuantFilters =
    stopMode === 'morning_extreme' &&
    triggerSeconds === 5 &&
    direction === 'both' &&
    entryStart === '09:40' &&
    entryEnd === '09:45' &&
    timedExit === '09:55' &&
    sameNum(stopBufferCents, 0) &&
    sameNum(breakevenAtR, null) &&
    sameNum(minTargetCents, 8) &&
    sameNum(maxStopRangePct, 75) &&
    sameNum(maxStopUsd, null) &&
    sameNum(maxMovePct, 65)
  const isFiftyRange =
    sharedQuantFilters && targetMode === 'or_midpoint' && sameNum(targetRangePercent, 50) && sameNum(minRewardRisk, 0.5)
  const isFixedRr = sharedQuantFilters && targetMode === 'fixed_rr' && sameNum(minRewardRisk, 1.5)
  const isBaseline =
    stopMode === 'reference_candle' &&
    stopReference === '09:35' &&
    targetMode === 'nearest_swing' &&
    triggerSeconds === 5 &&
    direction === 'both' &&
    entryStart === '09:40' &&
    entryEnd === '09:45' &&
    timedExit === '09:45' &&
    sameNum(stopBufferCents, 0) &&
    sameNum(breakevenAtR, null) &&
    sameNum(minRewardRisk, 0) &&
    sameNum(minTargetCents, null) &&
    sameNum(maxStopRangePct, null) &&
    sameNum(maxStopUsd, null) &&
    sameNum(maxMovePct, null)

  return <section id="backtest-settings" className="panel runner-panel" hidden={!open} aria-label="Backtest Settings">
    <div className="panel-header">
      <div>
        <h2>Run Backtest · {strategy?.shortName ?? 'Strategy'}</h2>
        <p className="panel-sub">
          <span className="mono">{strategy?.id ?? '—'}</span> · {triggerSeconds}s Structure Shift · {engine?.name ?? 'Engine'} · Preview only (nothing saved until you click Save)
        </p>
      </div>
      <div className="row-actions" role="group" aria-label="Rule presets">
        {strategy?.runnerKind === 'opening_structure_shift' && <>
          <button type="button" className={`mini-chip${isFiftyRange ? ' mini-chip-active' : ''}`}
            disabled={busy} onClick={() => applyPreset('or_midpoint')}>50% Range Target</button>
          <button type="button" className={`mini-chip${isFixedRr ? ' mini-chip-active' : ''}`}
            disabled={busy} onClick={() => applyPreset('fixed_rr')}>Fixed 1.5R</button>
          <button type="button" className={`mini-chip${isBaseline ? ' mini-chip-active' : ''}`}
            disabled={busy} onClick={() => applyPreset('baseline')}>Original 09:35</button>
        </>}
        <button type="button" className="btn btn-ghost btn-xs" disabled={busy} onClick={onClose}>Close</button>
      </div>
    </div>
    {optionsError && <p className="form-error" role="alert">{optionsError}{' '}
      <button type="button" className="btn-link" onClick={onRetryOptions}>Retry</button>
    </p>}
    {!options && !optionsError && open && <p role="status">Checking local datasets…</p>}
    {options && strategy && !strategy.runnable && (
      <p className="panel-sub">
        <strong>{strategy.name}</strong> is currently a CLI script (<code className="mono">{strategy.modulePath}</code>) and cannot be launched from the web runner yet.
      </p>
    )}
    {options && strategy?.runnable && !options.datasets.length && <p>No local QQQ 1-second Databento archives found. Add the download in Market Data, then{' '}
      <button type="button" className="btn-link" onClick={onRetryOptions}>check again</button>.
    </p>}
    {options && strategy?.runnable && options.datasets.length > 0 && strategy.runnerKind === 'opening_structure_shift' && <form onSubmit={(event) => void run(event)}>
      <fieldset className="runner-fields" disabled={busy}>
        <div className="runner-section">
          <div className="runner-section-head">
            <div className="runner-section-title">1. Dataset &amp; Months</div>
            <span className={`month-counter mono${months.length >= MAX_MONTHS ? ' tone-amber' : ''}`}>
              {months.length} / {MAX_MONTHS} selected{months.length >= MAX_MONTHS ? ' (max)' : ''}
            </span>
          </div>
          <div className="runner-grid">
            <label className="field">
              Engine
              <select id="runner-engine" value={engineId} onChange={(event) => setEngineId(event.target.value as BacktestEngineId)}>
                {options.engines.map((item) => <option key={item.id} value={item.id}>
                  {item.name}{item.available ? '' : ' (unavailable)'}
                </option>)}
              </select>
              <span className="field-hint">{engine?.detail}</span>
            </label>
            <label className="field">
              Local {strategy.symbol} archive
              <select id="runner-dataset" value={datasetId} onChange={(event) => selectDataset(options.datasets.find((item) => item.id === event.target.value))}>
                <option value="" disabled>Select a local archive</option>
                {options.datasets.map((item) => <option key={item.id} value={item.id}>{item.label}</option>)}
              </select>
            </label>
          </div>

          {restoreIssue && <p className="form-error" role="alert">{restoreIssue}{' '}
            {dataset && <button type="button" className="btn-link" onClick={() => setRestoreIssue('')}>
              Use current archive and available months
            </button>}
          </p>}
          {years.length > 0 && (
            <div className="month-picker-box">
              <div className="month-picker-bar">
                <div className="year-tabs" role="tablist" aria-label="Archive years">
                  {years.map((year) => {
                    const picked = countByYear.get(year) ?? 0
                    const active = year === currentYear
                    return (
                      <button
                        key={year}
                        type="button"
                        role="tab"
                        aria-selected={active}
                        className={`year-tab mono${active ? ' year-tab-active' : ''}${picked > 0 ? ' year-tab-has' : ''}`}
                        onClick={() => setActiveYear(year)}
                      >
                        {year}
                        {picked > 0 && <span className="year-count">{picked}</span>}
                      </button>
                    )
                  })}
                </div>
                <div className="month-quick-actions" role="group" aria-label="Quick range presets">
                  <button
                    type="button"
                    className={`mini-chip${isFullYearSelected ? ' mini-chip-active' : ''}`}
                    disabled={!currentYearSelectable.length}
                    onClick={() => selectFullYear(currentYear)}
                  >
                    Full {currentYear}
                  </button>
                  {QUARTERS.map((q) => {
                    const qMonths = q.nums
                      .map((num) => `${currentYear}-${num}`)
                      .filter((key) => {
                        const cov = coverageByMonth.get(key)
                        return cov !== undefined && cov !== 'outside-range'
                      })
                    const active = qMonths.length > 0 && qMonths.every((key) => months.includes(key))
                    return (
                      <button
                        key={q.label}
                        type="button"
                        className={`mini-chip${active ? ' mini-chip-active' : ''}`}
                        disabled={!qMonths.length}
                        onClick={() => toggleQuarter(q.nums)}
                      >
                        {q.label}
                      </button>
                    )
                  })}
                  <button
                    type="button"
                    className="btn btn-ghost btn-xs"
                    disabled={!months.length}
                    onClick={() => { setMonths([]); setAnchorMonth(null) }}
                  >
                    Clear
                  </button>
                </div>
              </div>

              <div className="month-grid" role="group" aria-label={`Months in ${currentYear}`}>
                {SHORT_MONTHS.map((label, idx) => {
                  const key = `${currentYear}-${String(idx + 1).padStart(2, '0')}`
                  const coverage = coverageByMonth.get(key)
                  const unavailable = !coverage || coverage === 'outside-range'
                  const selected = months.includes(key)
                  const atCap = !selected && months.length >= MAX_MONTHS
                  const isPartial = coverage === 'partial'
                  return (
                    <button
                      key={key}
                      type="button"
                      aria-pressed={selected}
                      disabled={unavailable || atCap}
                      title={
                        unavailable
                          ? `${label} ${currentYear} — outside archive range`
                          : atCap
                            ? `Max ${MAX_MONTHS} months per run — deselect one or click Full ${currentYear}`
                            : isPartial
                              ? `${label} ${currentYear} — partial coverage (Shift+click for range)`
                              : `${label} ${currentYear} (Shift+click to select range)`
                      }
                      className={`month-tile${selected ? ' month-tile-selected' : ''}${isPartial ? ' month-tile-partial' : ''}`}
                      onClick={(event) => handleMonthClick(key, event)}
                    >
                      <span>{label}</span>
                      {isPartial && <span className="partial-dot" aria-hidden="true" />}
                    </button>
                  )
                })}
              </div>
              <span className="field-hint">
                Click months to toggle, <strong>Shift+click</strong> to select a range, or pick a quarter / full year (amber dot = partial month).
              </span>
            </div>
          )}

          {months.length > 0 && (
            <div className="row-actions runner-months">
              {months.map((month) => <button type="button" key={month} className="selected-month-chip mono"
                aria-label={`Remove ${monthLabel(month)}`} onClick={() => setMonths(months.filter((value) => value !== month))}>
                {shortMonthLabel(month)}{coverageByMonth.get(month) === 'partial' ? ' · partial' : ''} <span aria-hidden="true">×</span>
              </button>)}
            </div>
          )}
        </div>

        <div className="runner-section">
          <div className="runner-section-head">
            <div className="runner-section-title">2. Account &amp; Risk Sizing</div>
            <div className="seg-control" role="group" aria-label="Position sizing mode">
              <button
                type="button"
                className={`seg-btn${sizingMode === 'risk_percent' ? ' seg-btn-active' : ''}`}
                onClick={() => setSizingMode('risk_percent')}
              >
                % Risk (Account)
              </button>
              <button
                type="button"
                className={`seg-btn${sizingMode === 'fixed_shares' ? ' seg-btn-active' : ''}`}
                onClick={() => setSizingMode('fixed_shares')}
              >
                Fixed shares
              </button>
            </div>
          </div>
          <div className="runner-grid">
            {sizingMode === 'risk_percent' ? <>
              <label className="field">
                Account size (USD)
                <input name="accountSizeUsd" type="number" min="100" max="100000000" step="1"
                  value={accountSizeUsd} onChange={(e) => setAccountSizeUsd(e.target.value)} required />
                <span className="field-hint">Reference balance for sizing</span>
              </label>
              <label className="field">
                Buying power (USD)
                <input name="buyingPowerUsd" type="number" min="1" max="100000000" step="1"
                  value={buyingPowerUsd} onChange={(e) => setBuyingPowerUsd(e.target.value)} placeholder="Off" />
                <span className="field-hint">Optional maximum opening position value.</span>
              </label>
              <label className="field">
                Risk per trade (%)
                <input name="riskPercent" type="number" min="0.01" max="25" step="any"
                  value={riskPercent} onChange={(e) => setRiskPercent(e.target.value)} required />
                <span className="field-hint">Whole shares = floor(risk $ ÷ stop width)</span>
              </label>
              <div className="field">
                <label>Risk budget / trade</label>
                <div className="risk-preview-pill mono">
                  ${((Number(accountSizeUsd || 0) * Number(riskPercent || 0)) / 100).toLocaleString('en-US', { minimumFractionDigits: 0, maximumFractionDigits: 2 })} / trade
                </div>
                <span className="field-hint">At the initial stop, before costs and gaps</span>
              </div>
            </> : <>
              <label className="field">
                Fixed shares per trade
                <input name="shares" type="number" min="1" max="100000" step="1"
                  value={shares} onChange={(e) => setShares(e.target.value)} required />
                <span className="field-hint">Requested shares, subject to buying power</span>
              </label>
              <label className="field">
                Buying power (USD)
                <input name="buyingPowerUsd" type="number" min="1" max="100000000" step="1"
                  value={buyingPowerUsd} onChange={(e) => setBuyingPowerUsd(e.target.value)} placeholder="Off" />
                <span className="field-hint">Optional maximum opening position value.</span>
              </label>
            </>}
          </div>
        </div>

        <div className="runner-section">
          <div className="runner-section-title">3. Entry, Stop &amp; Target Bracket (New York Time)</div>
          <div className="runner-grid">
            <label className="field">
              Target rule
              <select value={targetMode} onChange={(e) => handleTargetModeChange(e.target.value as TargetMode)}>
                <option value="or_midpoint">Opening range % (default 50%)</option>
                <option value="fixed_rr">Fixed R:R multiple</option>
                <option value="opening_open">09:30 opening price</option>
                <option value="nearest_swing">Nearest {triggerSeconds}s swing</option>
              </select>
            </label>
            {targetMode === 'or_midpoint' && (
              <label className="field">
                Target % of 10-min range
                <input name="targetRangePercent" type="number" min="1" max="200" step="any"
                  value={targetRangePercent} onChange={(e) => setTargetRangePercent(e.target.value)} required />
                <span className="field-hint">50 = midpoint · 100 = opposite edge</span>
              </label>
            )}
            <label className="field">
              Stop rule
              <select value={stopMode} onChange={(e) => setStopMode(e.target.value as StopMode)}>
                <option value="morning_extreme">Morning extreme (09:30–signal)</option>
                <option value="structure_swing">Recent {triggerSeconds}s structure swing</option>
                <option value="reference_candle">Fixed minute candle</option>
              </select>
            </label>
            <label className="field">
              Trigger candle
              <select value={triggerSeconds} onChange={(e) => setTriggerSeconds(Number(e.target.value) as TriggerInterval)}>
                <option value={5}>5 seconds</option>
                <option value={15}>15 seconds</option>
                <option value={30}>30 seconds</option>
                <option value={60}>60 seconds (1m)</option>
              </select>
            </label>
            <label className="field">
              Direction
              <select value={direction} onChange={(e) => setDirection(e.target.value as DirectionFilter)}>
                <option value="both">Both (Long &amp; Short)</option>
                <option value="long_only">Long only (fade down)</option>
                <option value="short_only">Short only (fade up)</option>
              </select>
            </label>
          </div>

          <div className="runner-grid">
            <label className="field">
              Entry starts
              <input name="entryStart" type="time" min="09:40" max="15:59"
                value={entryStart} onChange={(e) => setEntryStart(e.target.value)} required />
            </label>
            <label className="field">
              Entry ends
              <input name="entryEnd" type="time" min="09:41" max="16:00"
                value={entryEnd} onChange={(e) => setEntryEnd(e.target.value)} required />
            </label>
            <label className="field">
              Time exit
              <input name="timedExit" type="time" min="09:41" max="16:00"
                value={timedExit} onChange={(e) => setTimedExit(e.target.value)} required />
            </label>
            {stopMode === 'reference_candle' && (
              <label className="field">
                Stop candle
                <input name="stopReference" type="time" min="09:30" max="15:59"
                  value={stopReference} onChange={(e) => setStopReference(e.target.value)} required />
              </label>
            )}
            <label className="field">
              Stop cushion (¢)
              <input name="stopBufferCents" type="number" min="0" max="500" step="1"
                value={stopBufferCents} onChange={(e) => setStopBufferCents(e.target.value)} required />
              <span className="field-hint">Extra ¢ past stop to avoid wick-outs</span>
            </label>
            <label className="field">
              Breakeven at (R)
              <input name="breakevenAtR" type="number" min="0.1" max="10" step="any"
                value={breakevenAtR} onChange={(e) => setBreakevenAtR(e.target.value)} placeholder="blank = off" />
              <span className="field-hint">Move stop to entry after +X R</span>
            </label>
          </div>
        </div>

        <div className="runner-section">
          <div className="runner-section-title">4. Optional Filters (leave blank to turn off)</div>
          <div className="runner-grid">
            <label className="field">
              {targetMode === 'fixed_rr' ? 'Target reward : risk' : 'Min reward : risk'}
              <input name="minRewardRisk" type="number" min={targetMode === 'fixed_rr' ? '0.1' : '0'} max="10" step="any"
                value={minRewardRisk} onChange={(e) => setMinRewardRisk(e.target.value)} required />
              <span className="field-hint">
                {targetMode === 'fixed_rr' ? 'e.g. 1.5 = target is 1.5× stop' : '0 = off · 0.5 = reward ≥ half stop'}
              </span>
            </label>
            <label className="field">
              Min profit target (¢)
              <input name="minTargetCents" type="number" min="1" max="10000" step="1"
                value={minTargetCents} onChange={(e) => setMinTargetCents(e.target.value)} placeholder="e.g. 8" />
              <span className="field-hint">Skip tiny targets · 8 = $0.08</span>
            </label>
            <label className="field">
              Max stop (% of 10-min range)
              <input name="maxStopRangePct" type="number" min="0" max="500" step="any"
                value={maxStopRangePct} onChange={(e) => setMaxStopRangePct(e.target.value)} placeholder="e.g. 75" />
              <span className="field-hint">75 = 75% of 09:30–09:40 range · 100 = full</span>
            </label>
            <label className="field">
              Skip trend days above (%)
              <input name="maxMovePct" type="number" min="5" max="100" step="any"
                value={maxMovePct} onChange={(e) => setMaxMovePct(e.target.value)} placeholder="e.g. 65" />
              <span className="field-hint">65 = skip if 10-min move &gt; 65% of range</span>
            </label>
          </div>
        </div>

        <details className="desk-details">
          <summary>
            Costs, post-exit replay &amp; dollar stop cap (${Number(feeUsd || 0).toFixed(2)} fee · {slippage || 0}¢ slip/side · +{postExitMinutes || 0}m replay{maxStopUsd.trim() ? ` · $${Number(maxStopUsd).toFixed(2)} max stop` : ''})
          </summary>
          <div className="runner-grid optional-fields">
            <label className="field">Fee per order (USD)<input name="feeUsd" type="number" min="0" max="1000" step="0.01" value={feeUsd} onChange={(e) => setFeeUsd(e.target.value)} required /></label>
            <label className="field">Slippage / share / side (¢)<input name="slippage" type="number" min="0" max="10000" step="1" value={slippage} onChange={(e) => setSlippage(e.target.value)} required /></label>
            <label className="field">
              Post-exit replay (min)
              <input name="postExitMinutes" type="number" min="0" max="60" step="1"
                value={postExitMinutes} onChange={(e) => setPostExitMinutes(e.target.value)} required />
              <span className="field-hint">Extra candles shown after exit / SL</span>
            </label>
            <label className="field">
              Max fixed stop (USD)
              <input name="maxStopUsd" type="number" min="0.01" max="100" step="0.01"
                value={maxStopUsd} onChange={(e) => setMaxStopUsd(e.target.value)} placeholder="e.g. 1.00" />
              <span className="field-hint">Dollar cap per share (blank = off)</span>
            </label>
          </div>
        </details>
      </fieldset>
      <div className="runner-footer">
        <button type="submit" className="btn btn-primary" disabled={busy || !!restoreIssue || !engine?.available || !months.length}>
          {busy ? 'Running…' : months.length > 1 ? `Run backtest (${months.length} months)` : 'Run backtest'}
        </button>
        {!busy && <span className="panel-sub">Results open as an <strong>unsaved draft</strong> — click <strong>Save run</strong> to keep them.</span>}
        {busy && <div role="status">
          {job?.message ?? 'Starting local replay…'}
          {!!job?.totalSessions && <progress aria-label="Scheduled sessions checked" value={job.sessionsRead} max={job.totalSessions} />}
        </div>}
      </div>
    </form>}
    {error && <p className="form-error" role="alert">{error}</p>}
  </section>
}
