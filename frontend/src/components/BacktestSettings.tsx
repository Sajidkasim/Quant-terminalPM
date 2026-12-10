import { useEffect, useMemo, useState, type FormEvent, type MouseEvent } from 'react'
import { api, ApiError } from '../api'
import type {
  BacktestEngineId,
  BacktestOptions,
  BacktestSummary,
  ContractCode,
  DirectionFilter,
  HistoricalJob,
  MinStopMode,
  SavedBacktest,
  SizingMode,
  OpeningSettings,
  StopMode,
  StrategyCatalogEntry,
  TargetMode,
  TriggerInterval,
} from '../types'

const activeReplayKey = 'primus-active-replay'
const MAX_MONTHS = 300
const SHORT_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'] as const
const SEASONAL_SPANS = [
  { label: 'Last 3 yrs', years: 3 },
  { label: 'Last 5 yrs', years: 5 },
  { label: 'Last 10 yrs', years: 10 },
  { label: 'All yrs', years: null },
] as const
const monthFormatter = new Intl.DateTimeFormat('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' })
const shortMonthFormatter = new Intl.DateTimeFormat('en-US', { month: 'short', year: 'numeric', timeZone: 'UTC' })
export const monthLabel = (month: string) => monthFormatter.format(new Date(`${month}-01T00:00:00Z`))
const shortMonthLabel = (month: string) => shortMonthFormatter.format(new Date(`${month}-01T00:00:00Z`))
const errorMessage = (error: unknown) => error instanceof Error ? error.message : 'The backtest request failed.'
const optionalInt = (raw: string): number | null => {
  const trimmed = raw.trim()
  return trimmed ? Math.round(Number(trimmed)) : null
}
const optionalNum = (raw: string): number | null => {
  const trimmed = raw.trim()
  return trimmed ? Number(trimmed) : null
}
const ratioToPct = (ratio: number | null): string =>
  ratio != null ? String(Number((ratio * 100).toPrecision(15))) : ''
const pctToRatio = (raw: string, original?: number | null): number | null => {
  const trimmed = raw.trim()
  if (original != null && trimmed === ratioToPct(original)) return original
  return trimmed ? Number(trimmed) / 100 : null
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
  const [activeYear, setActiveYear] = useState('2026')
  const [anchorMonth, setAnchorMonth] = useState<string | null>(null)
  const [contract, setContract] = useState<ContractCode>('MNQ')
  const [allowProxy, setAllowProxy] = useState(false)
  const [sizingMode, setSizingMode] = useState<SizingMode>('risk_percent')
  const [contracts, setContracts] = useState('1')
  const [entryStart, setEntryStart] = useState('09:40')
  const [entryEnd, setEntryEnd] = useState('09:45')
  const [timedExit, setTimedExit] = useState('09:55')
  const [stopReference, setStopReference] = useState('09:35')
  const [triggerSeconds, setTriggerSeconds] = useState<TriggerInterval>(5)
  const [direction, setDirection] = useState<DirectionFilter>('both')
  const [stopMode, setStopMode] = useState<StopMode>('morning_extreme')
  const [targetMode, setTargetMode] = useState<TargetMode>('or_midpoint')
  const [targetRangePercent, setTargetRangePercent] = useState('50')
  const [targetRr, setTargetRr] = useState('1.5')
  const [minStopPoints, setMinStopPoints] = useState('15')
  const [minStopMode, setMinStopMode] = useState<MinStopMode>('skip')
  const [maxMovePct, setMaxMovePct] = useState('65')
  const [postExitMinutes, setPostExitMinutes] = useState('10')
  const [accountSizeUsd, setAccountSizeUsd] = useState('50000')
  const [riskPercent, setRiskPercent] = useState('1')
  const [maxContracts, setMaxContracts] = useState('')
  const [feeUsd, setFeeUsd] = useState('0.62')
  const [slippageTicks, setSlippageTicks] = useState('1')
  const [jobId, setJobId] = useState(() => sessionStorage.getItem(activeReplayKey) || '')
  const [job, setJob] = useState<HistoricalJob>()
  const [starting, setStarting] = useState(false)
  const [elapsedSec, setElapsedSec] = useState(0)
  const [error, setError] = useState('')
  const [restoreIssue, setRestoreIssue] = useState('')
  const engine = options?.engines.find((item) => item.id === engineId)
  const dataset = options?.datasets.find((item) => item.id === datasetId)
  const dataMatches = dataset?.dataContracts.includes(contract)
  const proxySource = !dataMatches && dataset?.dataContracts.length === 1 ? dataset.dataContracts[0] : null
  const instrumentReady = Boolean(dataMatches || (proxySource && allowProxy))
  const busy = starting || Boolean(jobId)

  useEffect(() => {
    if (!busy) {
      setElapsedSec(0)
      return
    }
    const startedAt = Date.now()
    setElapsedSec(0)
    const id = window.setInterval(() => {
      setElapsedSec(Math.floor((Date.now() - startedAt) / 1000))
    }, 500)
    return () => window.clearInterval(id)
  }, [busy])

  function selectDataset(item: BacktestOptions['datasets'][number] | undefined) {
    setRestoreIssue('')
    setAllowProxy(false)
    if (item?.dataContracts.length === 1) handleContractChange(item.dataContracts[0])
    setDatasetId(item?.id || '')
    const selectable = item?.months.filter(({ coverage }) => coverage !== 'outside-range') ?? []
    const full = selectable.filter(({ coverage }) => coverage === 'in-range')
    const latest = full.at(-1) ?? selectable.at(-1)
    setMonths(latest ? [latest.month] : [])
    setActiveYear(latest ? latest.month.slice(0, 4) : '2026')
    setAnchorMonth(latest ? latest.month : null)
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

  const currentYearUnavailable = useMemo(
    () => SHORT_MONTHS.filter((_, idx) => {
      const key = `${currentYear}-${String(idx + 1).padStart(2, '0')}`
      const cov = coverageByMonth.get(key)
      return !cov || cov === 'outside-range'
    }),
    [currentYear, coverageByMonth],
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

  function selectAllDataset() {
    const all = selectableMonths.slice(0, MAX_MONTHS)
    setMonths(all)
    setAnchorMonth(all.at(-1) ?? null)
  }

  function selectLastMonths(count: number) {
    const slice = selectableMonths.slice(-Math.min(count, MAX_MONTHS))
    setMonths(slice)
    setAnchorMonth(slice.at(-1) ?? null)
  }

  const selectedMonthNums = useMemo(
    () => Array.from(new Set(months.map((m) => m.slice(5, 7)))).sort(),
    [months],
  )
  const canRepeatSeasonal = selectedMonthNums.length >= 1 && selectedMonthNums.length <= 3
  const seasonalLabel = useMemo(
    () => selectedMonthNums.map((num) => SHORT_MONTHS[Number(num) - 1]).join(', '),
    [selectedMonthNums],
  )

  function seasonalMatches(yearLimit: number | null): string[] {
    if (!canRepeatSeasonal) return []
    const numSet = new Set(selectedMonthNums)
    const allMatches = selectableMonths.filter((m) => numSet.has(m.slice(5, 7)))
    if (yearLimit === null) return allMatches.slice(0, MAX_MONTHS)
    const matchedYears = Array.from(new Set(allMatches.map((m) => m.slice(0, 4)))).sort()
    const keepYears = new Set(matchedYears.slice(-yearLimit))
    return allMatches.filter((m) => keepYears.has(m.slice(0, 4))).slice(0, MAX_MONTHS)
  }

  function selectSameMonthsAcrossYears(yearLimit: number | null) {
    const next = seasonalMatches(yearLimit)
    if (!next.length) return
    setMonths(next)
    setAnchorMonth(next.at(-1) ?? null)
  }

  function isSeasonalSpanActive(yearLimit: number | null): boolean {
    if (!canRepeatSeasonal) return false
    const target = seasonalMatches(yearLimit)
    return target.length > 0 && target.length === months.length && target.every((m, i) => months[i] === m)
  }

  const isAllDatasetSelected =
    selectableMonths.length > 0 &&
    months.length === Math.min(selectableMonths.length, MAX_MONTHS) &&
    selectableMonths.slice(0, MAX_MONTHS).every((key) => months.includes(key))

  const isFullYearSelected =
    currentYearSelectable.length > 0 &&
    months.length === currentYearSelectable.length &&
    currentYearSelectable.every((key) => months.includes(key))

  function hydrateOpeningSettings(defaults: OpeningSettings) {
    setContract(defaults.contract)
    setAllowProxy(defaults.allowProxy ?? false)
    setSizingMode(defaults.sizingMode)
    setContracts(String(defaults.contracts))
    setEntryStart(defaults.entryStart)
    setEntryEnd(defaults.entryEnd)
    setTimedExit(defaults.timedExit)
    setStopReference(defaults.stopReference)
    setTriggerSeconds(defaults.triggerSeconds)
    setDirection(defaults.direction)
    setStopMode(defaults.stopMode)
    setTargetMode(defaults.targetMode)
    setTargetRangePercent(String(defaults.targetRangePercent))
    setTargetRr(defaults.targetMode === 'fixed_rr' && defaults.minRewardRisk > 0 ? String(defaults.minRewardRisk) : '1.5')
    setMinStopPoints(defaults.minStopPoints == null ? '' : String(defaults.minStopPoints))
    setMinStopMode(defaults.minStopMode ?? 'skip')
    setMaxMovePct(ratioToPct(defaults.maxMoveToRange))
    setPostExitMinutes(String(defaults.postExitMinutes))
    setAccountSizeUsd(String(defaults.accountSizeUsd))
    setMaxContracts(defaults.maxContracts == null ? '' : String(defaults.maxContracts))
    setRiskPercent(String(defaults.riskPercent))
    setFeeUsd((defaults.feeCentsPerContractPerSide / 100).toFixed(2))
    setSlippageTicks(String(defaults.slippageTicksPerSide))
  }

  function handleContractChange(next: ContractCode) {
    if (next === contract) return
    setContract(next)
    setAllowProxy(false)
    if (next === 'NQ' && feeUsd === '0.62') setFeeUsd('2.25')
    else if (next === 'MNQ' && feeUsd === '2.25') setFeeUsd('0.62')
  }

  useEffect(() => {
    if (!options) return
    if (preset) return
    const targetId = strategy?.id ?? 'default'
    if (hydratedStrategy !== targetId) {
      const defaults = strategy?.defaultSettings ?? options.settings
      const archive = dataset ?? options.datasets[0]
      hydrateOpeningSettings(defaults)
      if (archive?.dataContracts.length === 1 && archive.dataContracts[0] !== defaults.contract) {
        const native = archive.dataContracts[0]
        setContract(native)
        setAllowProxy(false)
        setFeeUsd(native === 'NQ' ? '2.25' : '0.62')
      }
      setHydratedStrategy(targetId)
    }
    if (!datasetId && options.datasets.length) {
      selectDataset(options.datasets[0])
    }
  }, [options, strategy, datasetId, hydratedStrategy, preset])

  useEffect(() => {
    if (!preset) {
      setRestoreIssue('')
      return
    }
    if (!options) return
    const { request } = preset
    setHydratedStrategy('')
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
    setTargetRangePercent('50')
    if (preset === 'or_midpoint') {
      setStopMode('morning_extreme')
      setTargetMode('or_midpoint')
      setMaxMovePct('65')
      setTimedExit('09:55')
      setSlippageTicks('1')
    } else if (preset === 'fixed_rr') {
      setStopMode('morning_extreme')
      setTargetMode('fixed_rr')
      setTargetRr('1.5')
      setMaxMovePct('65')
      setTimedExit('09:55')
      setSlippageTicks('1')
    } else {
      setStopMode('reference_candle')
      setStopReference('09:35')
      setTargetMode('nearest_swing')
      setMinStopPoints('')
      setMaxMovePct('')
      setTimedExit('09:45')
    }
  }

  function handleTargetModeChange(next: TargetMode) {
    setTargetMode(next)
    if (next === 'fixed_rr' && !(Number(targetRr) > 0)) {
      setTargetRr('1.5')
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
    if (busy || restoreIssue || !engine?.available || !datasetId || !months.length || !strategy?.runnable || !instrumentReady || !options) return
    const base = preset?.request.settings ?? strategy.defaultSettings ?? options.settings
    setStarting(true)
    setError('')
    try {
      const current = await api.launchBacktest({
        engine: engineId,
        strategy: strategy.id,
        datasetId,
        months,
        settings: {
          ...base,
          contract,
          allowProxy: Boolean(proxySource && allowProxy),
          entryStart,
          entryEnd,
          triggerSeconds,
          direction,
          stopMode,
          stopReference,
          targetMode,
          targetRangePercent: Number(targetRangePercent || 50),
          minRewardRisk: targetMode === 'fixed_rr' ? Number(targetRr || 1.5) : base.targetMode === 'fixed_rr' ? 0 : base.minRewardRisk,
          minStopPoints: optionalNum(minStopPoints),
          minStopMode,
          maxMoveToRange: pctToRatio(maxMovePct, preset?.request.settings.maxMoveToRange),
          timedExit,
          postExitMinutes: Number(postExitMinutes || 0),
          sizingMode,
          accountSizeUsd: Math.round(Number(accountSizeUsd || 50000)),
          maxContracts: optionalInt(maxContracts),
          riskPercent: Number(riskPercent || 1),
          contracts: Number(contracts),
          feeCentsPerContractPerSide: Math.round(Number(feeUsd || 0) * 100),
          slippageTicksPerSide: Math.round(Number(slippageTicks || 0)),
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
    sameNum(maxMovePct, 65)
  const isFiftyRange =
    sharedQuantFilters && targetMode === 'or_midpoint' && sameNum(targetRangePercent, 50)
  const isFixedRr = sharedQuantFilters && targetMode === 'fixed_rr' && sameNum(targetRr, 1.5)
  const isBaseline =
    stopMode === 'reference_candle' &&
    stopReference === '09:35' &&
    targetMode === 'nearest_swing' &&
    triggerSeconds === 5 &&
    direction === 'both' &&
    entryStart === '09:40' &&
    entryEnd === '09:45' &&
    timedExit === '09:45' &&
    sameNum(maxMovePct, null)

  return <section id="backtest-settings" className="panel runner-panel" hidden={!open} aria-label="Backtest Settings">
    <div className="panel-header">
      <div>
        <h2>{preset ? 'Edit Backtest' : 'Run Backtest'} · {strategy?.shortName ?? 'Strategy'}</h2>
        <p className="panel-sub">
          {preset
            ? 'Loaded from saved run — change any filter below and click Rerun backtest'
            : `${triggerSeconds}s Structure Shift · ${engine?.name ?? 'Engine'}`}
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
    {options && strategy?.runnable && !options.datasets.length && <p>No local NQ 1-second Databento archives found in your local data folder. Drop the download folder in <code>Primus-data</code>, then{' '}
      <button type="button" className="btn-link" onClick={onRetryOptions}>check again</button>.
    </p>}
    {options && strategy?.runnable && options.datasets.length > 0 && strategy.runnerKind === 'opening_structure_shift' && <form onSubmit={(event) => void run(event)}>
      <fieldset className="runner-fields" disabled={busy}>
        <div className="runner-section">
          <div className="runner-section-head">
            <div className="runner-section-title">1. Dataset &amp; Months</div>
            <span className={`month-counter mono${months.length >= MAX_MONTHS ? ' tone-amber' : ''}`}>
              {months.length} / {selectableMonths.length || MAX_MONTHS} months selected
              {months.length > 24 ? ` (${countByYear.size} yrs)` : ''}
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
                  {selectableMonths.length > 12 && (
                    <button
                      type="button"
                      className={`mini-chip${isAllDatasetSelected ? ' mini-chip-active' : ''}`}
                      onClick={selectAllDataset}
                    >
                      All dataset ({Math.min(selectableMonths.length, MAX_MONTHS)} mo)
                    </button>
                  )}
                  {selectableMonths.length > 36 && (
                    <button
                      type="button"
                      className={`mini-chip${months.length === 36 && selectableMonths.slice(-36).every((m) => months.includes(m)) ? ' mini-chip-active' : ''}`}
                      onClick={() => selectLastMonths(36)}
                    >
                      Last 3 yrs
                    </button>
                  )}
                  <button
                    type="button"
                    className={`mini-chip${isFullYearSelected ? ' mini-chip-active' : ''}`}
                    disabled={!currentYearSelectable.length}
                    onClick={() => selectFullYear(currentYear)}
                  >
                    Full {currentYear}
                  </button>
                  {canRepeatSeasonal && years.length > 1 && (
                    <>
                      <span className="seasonal-label mono">{seasonalLabel}:</span>
                      {SEASONAL_SPANS.map((span) => {
                        const target = seasonalMatches(span.years)
                        const active = isSeasonalSpanActive(span.years)
                        return (
                          <button
                            key={span.label}
                            type="button"
                            className={`mini-chip${active ? ' mini-chip-active' : ''}`}
                            disabled={!target.length}
                            title={`Select ${seasonalLabel} across ${span.years ? `the last ${span.years} available years` : 'all available years'} (${target.length} mo)`}
                            onClick={() => selectSameMonthsAcrossYears(span.years)}
                          >
                            {span.label} ({target.length})
                          </button>
                        )
                      })}
                    </>
                  )}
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
                          ? `${label} ${currentYear} — unavailable (no data in archive)`
                          : atCap
                            ? `Max ${MAX_MONTHS} months per run — deselect one or click Full ${currentYear}`
                            : isPartial
                              ? `${label} ${currentYear} — partial coverage (Shift+click for range)`
                              : `${label} ${currentYear} (Shift+click to select range)`
                      }
                      className={`month-tile${unavailable ? ' month-tile-unavailable' : ''}${selected ? ' month-tile-selected' : ''}${isPartial ? ' month-tile-partial' : ''}`}
                      onClick={(event) => handleMonthClick(key, event)}
                    >
                      <span>{label}</span>
                      {isPartial && <span className="partial-dot" aria-hidden="true" />}
                    </button>
                  )
                })}
              </div>
              <span className="field-hint">
                Click months to toggle, <strong>Shift+click</strong> for a range, or pick 1–3 months and repeat them across <strong>Last 3 / 5 / 10 / All yrs</strong> (amber dot = partial).
                {currentYearUnavailable.length > 0 && (
                  <> Blanked tiles ({currentYearUnavailable.join(', ')}) have no data in this archive and are skipped automatically.</>
                )}
              </span>
            </div>
          )}

          {months.length > 0 && (
            months.length <= 18 ? (
              <div className="row-actions runner-months">
                {months.map((month) => <button type="button" key={month} className="selected-month-chip mono"
                  aria-label={`Remove ${monthLabel(month)}`} onClick={() => setMonths(months.filter((value) => value !== month))}>
                  {shortMonthLabel(month)}{coverageByMonth.get(month) === 'partial' ? ' · partial' : ''} <span aria-hidden="true">×</span>
                </button>)}
              </div>
            ) : (
              <div className="row-actions runner-months">
                <span className="selected-month-chip mono">
                  {shortMonthLabel(months[0])} → {shortMonthLabel(months[months.length - 1])} · {months.length} months across {countByYear.size} years
                </span>
                {months.length > 36 && (
                  <span className="field-hint">
                    Full multi-year replay (~1–2 min with zero-lookahead check{engineId === 'lean' ? ' + year-chunked LEAN parity' : ''}).
                  </span>
                )}
              </div>
            )
          )}
        </div>

        <div className="runner-section">
          <div className="runner-section-head">
            <div className="runner-section-title">2. Contract &amp; Risk Sizing</div>
            <div className="seg-control" role="group" aria-label="Futures contract">
              <button
                type="button"
                className={`seg-btn${contract === 'MNQ' ? ' seg-btn-active' : ''}`}
                onClick={() => handleContractChange('MNQ')}
              >
                MNQ ($2/pt)
              </button>
              <button
                type="button"
                className={`seg-btn${contract === 'NQ' ? ' seg-btn-active' : ''}`}
                onClick={() => handleContractChange('NQ')}
              >
                NQ ($20/pt)
              </button>
            </div>
          </div>
          {proxySource && (
            <label className="runner-proxy">
              <input type="checkbox" checked={allowProxy} onChange={(event) => setAllowProxy(event.target.checked)} />
              Use {proxySource} prices with {contract} sizing and costs (research proxy)
            </label>
          )}
          {dataset && !dataMatches && !proxySource && <p className="form-error">Select a contract supported by this archive.</p>}
          <div className="runner-grid">
            <label className="field">
              Sizing method
              <select value={sizingMode} onChange={(event) => setSizingMode(event.target.value as SizingMode)}>
                <option value="risk_percent">Percent of account</option>
                <option value="fixed_contracts">Fixed contracts</option>
              </select>
            </label>
            {sizingMode === 'fixed_contracts' && <label className="field">
              Contracts
              <input type="number" min="1" max="1000" step="1" value={contracts}
                onChange={(event) => setContracts(event.target.value)} required />
            </label>}
            <label className="field">
              Account size (USD)
              <input name="accountSizeUsd" type="number" min="100" max="100000000" step="1"
                value={accountSizeUsd} onChange={(e) => setAccountSizeUsd(e.target.value)} required />
              <span className="field-hint">Reference balance for sizing</span>
            </label>
            <label className="field">
              Max contracts
              <input name="maxContracts" type="number" min="1" max="1000" step="1"
                value={maxContracts} onChange={(e) => setMaxContracts(e.target.value)} placeholder="Off" />
              <span className="field-hint">Optional hard contract cap (e.g. prop limit)</span>
            </label>
            {sizingMode === 'risk_percent' && <><label className="field">
              Risk per trade (%)
              <input name="riskPercent" type="number" min="0.01" max="25" step="any"
                value={riskPercent} onChange={(e) => setRiskPercent(e.target.value)} required />
              <span className="field-hint">Whole {contract} = floor(risk $ ÷ (stop pts × ${contract === 'NQ' ? 20 : 2}))</span>
            </label>
            <div className="field">
              <label>Risk budget / trade</label>
              <div className="risk-preview-pill mono">
                ${((Number(accountSizeUsd || 0) * Number(riskPercent || 0)) / 100).toLocaleString('en-US', { minimumFractionDigits: 0, maximumFractionDigits: 2 })} / trade
              </div>
              <span className="field-hint">At initial stop · {contract} tick = ${contract === 'NQ' ? '5.00' : '0.50'}</span>
            </div></>}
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
            {targetMode === 'fixed_rr' && (
              <label className="field">
                Target R:R multiple
                <input name="targetRr" type="number" min="0.1" max="10" step="any"
                  value={targetRr} onChange={(e) => setTargetRr(e.target.value)} required />
                <span className="field-hint">e.g. 1.5 = target is 1.5× initial stop</span>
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
            <div className="field">
              <div className="field-label-row">
                <label htmlFor="runner-min-stop">Min stop (pts)</label>
                {minStopPoints.trim() !== '' && (
                  <div className="mini-toggle" role="group" aria-label="If stop is below minimum">
                    <button
                      type="button"
                      className={`mini-toggle-btn${minStopMode === 'skip' ? ' mini-toggle-btn-active' : ''}`}
                      aria-pressed={minStopMode === 'skip'}
                      onClick={() => setMinStopMode('skip')}
                    >Skip</button>
                    <button
                      type="button"
                      className={`mini-toggle-btn${minStopMode === 'widen' ? ' mini-toggle-btn-active' : ''}`}
                      aria-pressed={minStopMode === 'widen'}
                      onClick={() => setMinStopMode('widen')}
                    >Widen</button>
                  </div>
                )}
              </div>
              <input id="runner-min-stop" name="minStopPoints" type="number" min="0.25" max="1000" step="any"
                value={minStopPoints} onChange={(e) => setMinStopPoints(e.target.value)} placeholder="Off" />
              <span className="field-hint">
                {minStopPoints.trim() === ''
                  ? 'Blank = no minimum stop'
                  : minStopMode === 'widen'
                    ? `Widen stops < ${minStopPoints} pt out to ${minStopPoints} pt`
                    : `Skip trades with stop < ${minStopPoints} pt`}
              </span>
            </div>
            <label className="field">
              Trigger candle
              <select value={triggerSeconds} onChange={(e) => setTriggerSeconds(Number(e.target.value) as TriggerInterval)}>
                <option value={5}>5 seconds</option>
                <option value={15}>15 seconds</option>
                <option value={30}>30 seconds</option>
                <option value={60}>60 seconds (1m)</option>
              </select>
              <span className="field-hint">Timeframe used to confirm swing break &amp; entry</span>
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
          </div>
        </div>

        <div className="runner-section">
          <div className="runner-section-title">4. Trend-Day Filter (leave blank to turn off)</div>
          <div className="runner-grid">
            <label className="field">
              Skip trend days above (%)
              <input name="maxMovePct" type="number" min="5" max="100" step="any"
                value={maxMovePct} onChange={(e) => setMaxMovePct(e.target.value)} placeholder="e.g. 65" />
              <span className="field-hint">65 = skip if 09:30–09:40 net move &gt; 65% of 10-min range</span>
            </label>
          </div>
        </div>

        <details className="desk-details">
          <summary>
            Costs &amp; post-exit replay (${Number(feeUsd || 0).toFixed(2)}/side · {slippageTicks || 0}t slip/side · +{postExitMinutes || 0}m replay)
          </summary>
          <div className="runner-grid optional-fields">
            <label className="field">Fee / contract / side (USD)<input name="feeUsd" type="number" min="0" max="100" step="0.01" value={feeUsd} onChange={(e) => setFeeUsd(e.target.value)} required /></label>
            <label className="field">Slippage / side (ticks)<input name="slippageTicks" type="number" min="0" max="40" step="1" value={slippageTicks} onChange={(e) => setSlippageTicks(e.target.value)} required /><span className="field-hint">1 tick = 0.25 pt (${contract === 'NQ' ? '5.00' : '0.50'}/side)</span></label>
            <label className="field">
              Post-exit replay (min)
              <input name="postExitMinutes" type="number" min="0" max="60" step="1"
                value={postExitMinutes} onChange={(e) => setPostExitMinutes(e.target.value)} required />
              <span className="field-hint">Extra candles shown after exit / SL</span>
            </label>
          </div>
        </details>
        {preset && <details className="desk-details">
          <summary>Additional rules from the saved run</summary>
          <dl className="rules-kv">
            <div><dt>Stop buffer</dt><dd>{preset.request.settings.stopBufferTicks} ticks</dd></div>
            <div><dt>Move stop to breakeven</dt><dd>{preset.request.settings.breakevenAtR ?? 'Off'}</dd></div>
            <div><dt>Minimum target</dt><dd>{preset.request.settings.minTargetPoints ?? 'Off'}</dd></div>
            <div><dt>Maximum stop</dt><dd>{preset.request.settings.maxStopPoints ?? 'Off'}</dd></div>
            <div><dt>Maximum stop / opening range</dt><dd>{preset.request.settings.maxStopRangeMultiple ?? 'Off'}</dd></div>
          </dl>
        </details>}
      </fieldset>
      <div className="runner-footer">
        <button type="submit" className="btn btn-primary" disabled={busy || !!restoreIssue || !engine?.available || !months.length || !instrumentReady}>
          {busy ? (
            <>
              <span className="btn-spinner" aria-hidden="true" />
              <span>Running…</span>
            </>
          ) : preset
            ? (months.length > 1 ? `Rerun backtest (${months.length} months)` : 'Rerun backtest')
            : (months.length > 1 ? `Run backtest (${months.length} months)` : 'Run backtest')}
        </button>
        {!busy && <span className="panel-sub">Results open as an <strong>unsaved draft</strong> — click <strong>Save run</strong> to keep them.</span>}
        {busy && (() => {
          const total = job?.totalSessions ?? 0
          const done = job?.sessionsRead ?? 0
          const hasProgress = total > 0 && done > 0
          const pct = hasProgress ? Math.min(100, Math.round((done / total) * 100)) : 0
          const msg = job?.message ?? 'Starting local replay…'
          const phaseLabel =
            msg.toLowerCase().includes('lean') ? 'LEAN ORDER REPLAY' :
            msg.toLowerCase().includes('preview') ? 'FINALIZING' :
            hasProgress ? 'REPLAYING SESSIONS' :
            'SEEKING ARCHIVE'
          const mins = Math.floor(elapsedSec / 60)
          const secs = String(elapsedSec % 60).padStart(2, '0')
          return (
            <div className="runner-loader" role="status" aria-live="polite">
              <div className="runner-loader-top">
                <div className="runner-loader-left">
                  <div className="loader-bars" aria-hidden="true">
                    <span /><span /><span /><span /><span />
                  </div>
                  <span className="loader-phase mono">{phaseLabel}</span>
                  <span className="loader-msg">{msg}</span>
                </div>
                <div className="runner-loader-meta mono">
                  {hasProgress && <span>{done}/{total} · {pct}%</span>}
                  <span>{contract} · {months.length}mo</span>
                  <span className="loader-clock">{mins}:{secs}</span>
                </div>
              </div>
              <div className="loader-track" aria-label="Backtest progress">
                {hasProgress ? (
                  <div className="loader-bar-fill" style={{ width: `${Math.max(4, pct)}%` }} />
                ) : (
                  <div className="loader-bar-indeterminate" />
                )}
              </div>
            </div>
          )
        })()}
      </div>
    </form>}
    {error && <p className="form-error" role="alert">{error}</p>}
  </section>
}
