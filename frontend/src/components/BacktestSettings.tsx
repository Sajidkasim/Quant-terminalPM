import { flushSync } from 'react-dom'
import { useEffect, useMemo, useRef, useState, type FormEvent, type MouseEvent, type ReactNode } from 'react'
import { HtfControls, htfSummary } from './HtfPrecision'
import type { Trial } from './HtfStudy'
import { changedSettings, macroWindows, settingLabel } from '../backtestResearch'
import { REGIME_META, REGIME_ORDER } from '../backtestDiagnostics'
import { api, ApiError } from '../api'
import { ENTRY_CONFIRMATION_LABELS, PIVOT_LABELS, formatUsd } from '../format'
import { experimentMetrics, experimentValue } from '../researchProtocol'
import type {
  BacktestEngineId,
  BacktestDataset,
  BacktestOptions,
  BacktestSummary,
  ContractCode,
  ConfirmationMode,
  DirectionFilter,
  ExperimentMetric,
  HistoricalJob,
  MinStopMode,
  RegimeCode,
  ResearchPlan,
  SavedBacktest,
  SizingMode,
  OpeningSettings,
  HtfSettings,
  MacroSettings,
  QuadrantSettings,
  AsiaLondonSettings,
  AsiaLondonConfirmation,
  AsiaLondonTpMode,
  HtfPivotSettings,
  HtfPivotReactionMode,
  HtfPivotTargetMode,
  HtfPivotHoldMode,
  PivotLevel,
  StopMode,
  StrategyCatalogEntry,
  TargetMode,
  TriggerInterval,
} from '../types'

const SPOT_CONTRACTS: readonly ContractCode[] = ['XAUUSD', 'EURUSD', 'GBPUSD']
const BATCH_CONTRACTS: readonly ContractCode[] = ['MNQ', 'ES', 'XAUUSD', 'EURUSD', 'GBPUSD']
const isSpotContract = (c: ContractCode) => SPOT_CONTRACTS.includes(c)
const CONTRACT_POINT_VALUES: Record<ContractCode, number> = { MNQ: 2, NQ: 20, ES: 50, XAUUSD: 1, EURUSD: 1000, GBPUSD: 1000 }
const CONTRACT_TICK_USD: Record<ContractCode, number> = { MNQ: 0.5, NQ: 5, ES: 12.5, XAUUSD: 0.1, EURUSD: 0.1, GBPUSD: 0.1 }
const CONTRACT_TICK_LABEL: Record<ContractCode, string> = {
  MNQ: '0.25 pt ($0.50/side)',
  NQ: '0.25 pt ($5.00/side)',
  ES: '0.25 pt ($12.50/side)',
  XAUUSD: '$0.10 pip ($0.10/oz/side)',
  EURUSD: '1 pip / 0.0001 ($0.10/micro-lot)',
  GBPUSD: '1 pip / 0.0001 ($0.10/micro-lot)',
}
const CONTRACT_DEFAULT_FEE_USD: Record<ContractCode, string> = {
  MNQ: '0.62', NQ: '2.25', ES: '2.25', XAUUSD: '0.04', EURUSD: '0.04', GBPUSD: '0.04',
}

const activeReplayKey = 'primus-active-replay'
const startKey = 'primus-replay-start'
const phases = {
  queued: 'Queued', metadata: 'Reading metadata', archive: 'Seeking archive',
  sessions: 'Checking sessions', lean: 'LEAN order replay', preview: 'Preparing draft',
  completed: 'Complete', failed: 'Failed',
}

function JobProgress({ job, start }: { job?: HistoricalJob; start: number }) {
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    const interval = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(interval)
  }, [])
  const elapsed = Math.max(0, Math.floor((now - start) / 1000))
  const done = job?.sessionsRead ?? 0
  const total = job?.totalSessions ?? 0
  const phase = job ? phases[job.phase ?? (job.status === 'running' ? 'sessions' : job.status)] ?? 'Running' : 'Starting'
  return <div className="runner-loader">
    <div className="runner-loader-top">
      <div className="runner-loader-left" role="status">
        <span className="loader-phase">{phase}</span>
        <span className="loader-msg">{job?.message ?? 'Checking the selected local archive…'}</span>
      </div>
      <div className="runner-loader-meta mono">
        {total > 0 && <span>{done}/{total} sessions · {Math.floor(100 * done / total)}%</span>}
        <span className="loader-clock">{Math.floor(elapsed / 60)}:{String(elapsed % 60).padStart(2, '0')} elapsed</span>
      </div>
    </div>
    <progress aria-label="Completed sessions" max={total || 1} value={total ? done : undefined} />
  </div>
}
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
const ENTRY_TRIGGERS = [
  ['mss', 'Market structure shift'], ['cisd', 'CISD'], ['ifvg', 'IFVG'],
] as const
type EntryTrigger = typeof ENTRY_TRIGGERS[number][0]
const ENTRY_MODES: readonly { mode: ConfirmationMode; triggers: readonly EntryTrigger[]; either?: true }[] = [
  { mode: 'mss_only', triggers: ['mss'] },
  { mode: 'cisd_only', triggers: ['cisd'] },
  { mode: 'ifvg_only', triggers: ['ifvg'] },
  { mode: 'cisd', triggers: ['mss', 'cisd'] },
  { mode: 'ifvg', triggers: ['mss', 'ifvg'] },
  { mode: 'both', triggers: ['mss', 'cisd', 'ifvg'] },
  { mode: 'either', triggers: ['mss', 'cisd', 'ifvg'], either: true },
  { mode: 'cisd_ifvg_both', triggers: ['cisd', 'ifvg'] },
  { mode: 'cisd_ifvg_either', triggers: ['cisd', 'ifvg'], either: true },
]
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

function archiveLabel(archive: BacktestDataset) {
  if (archive.isSpot) return archive.label
  if (archive.paired || archive.label.includes('· SMT')) return 'NQ + ES · 1m'
  const markets = archive.dataContracts.join(' / ')
  if (archive.secondMonths) return `${markets} · 1s with 1m fallback`
  const covered = archive.months.filter(month => month.coverage !== 'outside-range')
  const first = covered[0]?.month
  const last = covered.at(-1)?.month
  const dates = first && last ? ` · ${shortMonthLabel(first)}–${shortMonthLabel(last)}` : ''
  return `${markets} · ${archive.schemaType === 'ohlcv-1m' ? '1m' : '1s'}${dates}`
}

const advancedSections = [
  ['rules', 'Stops & targets'], ['risk', 'Risk & sizing'], ['costs', 'Costs & replay'], ['indicators', 'Indicators'],
] as const
type AdvancedSection = typeof advancedSections[number][0]

function RunnerSection({ id, title, overview, shown, children }: {
  id: string; title: string; overview?: string; shown: boolean; children: ReactNode
}) {
  return <section id={`runner-${id}`} className="runner-option-panel" hidden={!shown} aria-label={title}>
    {overview && <p className="panel-sub">{overview}</p>}
    {children}
  </section>
}

function RunnerChoices<T extends string>({ label, value, choices, choose, disabled }: {
  label: string; value: T; choices: readonly (readonly [T, string])[]; choose: (value: T) => void; disabled?: boolean
}) {
  return <div className="field runner-choice-field" role="group" aria-label={label}>
    <span>{label}</span>
    <div className="runner-choice-buttons">
      {choices.map(([key, name]) => <button key={key} type="button" className="runner-choice"
        aria-pressed={key === value} disabled={disabled} onClick={() => choose(key)}>{name}</button>)}
    </div>
  </div>
}

export function BacktestSettings({
  open,
  newSetupNumber,
  strategy,
  preset,
  frozenRunId,
  options,
  optionsError,
  onRetryOptions,
  onStrategyChange,
  onComplete,
}: {
  open: boolean
  newSetupNumber: number
  strategy: StrategyCatalogEntry | undefined
  preset?: NonNullable<SavedBacktest['historical']> & { trial?: Trial }
  frozenRunId?: string
  options: BacktestOptions | undefined
  optionsError: string
  onRetryOptions: () => void
  onStrategyChange: (id: string) => void
  onComplete: (results: BacktestSummary[]) => void
}) {
  const [profile, setProfile] = useState<HtfSettings | QuadrantSettings>()
  const [macroProfile, setMacroProfile] = useState<MacroSettings>()
  const [asiaLondonProfile, setAsiaLondonProfile] = useState<AsiaLondonSettings>()
  const [htfPivotProfile, setHtfPivotProfile] = useState<HtfPivotSettings>()
  const [macroBreakeven, setMacroBreakeven] = useState('')
  const isHtf = strategy?.runnerKind === 'htf_precision'
  const isQuadrant = strategy?.id === 'nq-rejection-quadrant-v1'
  const isMacro = strategy?.runnerKind === 'macro_reversal'
  const isAsiaLondon = strategy?.runnerKind === 'asia_london'
  const isHtfPivot = strategy?.runnerKind === 'htf_pivot_m15'
  const isSmt = strategy?.id === 'nq-es-ny-smt-reversal-v1'
  const macro = isMacro ? macroProfile ?? strategy.defaultMacro : null
  const asiaLondon = isAsiaLondon ? asiaLondonProfile ?? strategy.defaultAsiaLondon : null
  const htfPivot = isHtfPivot ? htfPivotProfile ?? strategy.defaultHtfPivot : null
  const oldMacroEngine = isMacro && (!strategy.defaultMacro?.entryModel || strategy.defaultMacro.entryModel === 'next_open')
  const strictMacro = macro?.entryModel === 'pullback_fvg_retest'
  const displacementMacro = macro?.entryModel === 'displacement_fvg_retest'
  const supportsStrictMacro = strategy?.defaultMacro?.entryModel === 'pullback_fvg_retest'
  const fvgMacro = strictMacro || displacementMacro || macro?.entryModel === 'fvg_retest'
  const supportsMacroBreakeven = !!strategy?.defaultMacro && 'breakevenAtR' in strategy.defaultMacro
  const oldEngine = isHtf && strategy.defaultHtf && !strategy.defaultHtf.fillMode
  const htf = isHtf ? profile ?? strategy.defaultQuadrant ?? strategy.defaultHtf : null
  const openingPreset = preset && 'entryStart' in preset.request.settings ? preset.request.settings : undefined
  const [hydratedStrategy, setHydratedStrategy] = useState('')
  const [engineId, setEngineId] = useState<BacktestEngineId>('primus-python')
  const [datasetId, setDatasetId] = useState('')
  const [months, setMonths] = useState<string[]>([])
  const [activeYear, setActiveYear] = useState('2026')
  const [anchorMonth, setAnchorMonth] = useState<string | null>(null)
  const [contract, setContract] = useState<ContractCode>('MNQ')
  const [allowProxy, setAllowProxy] = useState(true)
  const [contractPanel, setContractPanel] = useState<'data' | 'months' | null>(null)
  const [advancedPanel, setAdvancedPanel] = useState<AdvancedSection | null>(null)
  const validating = useRef(false)
  const [sizingMode, setSizingMode] = useState<SizingMode>('risk_percent')
  const [contracts, setContracts] = useState('1')
  const [entryStart, setEntryStart] = useState('09:40')
  const [entryEnd, setEntryEnd] = useState('09:45')
  const [timedExit, setTimedExit] = useState('09:55')
  const [stopReference, setStopReference] = useState('09:35')
  const [triggerSeconds, setTriggerSeconds] = useState<TriggerInterval>(5)
  const [entryConfirmation, setEntryConfirmation] = useState<ConfirmationMode | null>('mss_only')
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
  const [showSessionVwap, setShowSessionVwap] = useState(false)
  const [vwapDistance, setVwapDistance] = useState('')
  const [showPriorPivots, setShowPriorPivots] = useState(false)
  const [pivotLevel, setPivotLevel] = useState<PivotLevel>('pivot')
  const [pivotDistance, setPivotDistance] = useState('')
  const [allowedRegimes, setAllowedRegimes] = useState<RegimeCode[]>([...REGIME_ORDER])
  const [jobId, setJobId] = useState(() => sessionStorage.getItem(activeReplayKey) || '')
  const [job, setJob] = useState<HistoricalJob>()
  const [starting, setStarting] = useState(false)
  const [batchState, setBatchState] = useState<{
    index: number
    total: number
    market: ContractCode
    completed: BacktestSummary[]
    failed: string[]
  } | null>(null)
  const batchCancelRef = useRef(false)
  const resumed = useRef(Boolean(jobId))
  const launchLock = useRef(false)
  const [startedAt, setStartedAt] = useState(() => Number(sessionStorage.getItem(startKey)) || Date.now())
  const [error, setError] = useState('')
  const [restoreIssue, setRestoreIssue] = useState('')
  const [lockedPlan, setLockedPlan] = useState<ResearchPlan>()
  const [primaryMetric, setPrimaryMetric] = useState<ExperimentMetric>('net_per_session')
  useEffect(() => { setLockedPlan(undefined); setPrimaryMetric('net_per_session') }, [preset, frozenRunId, newSetupNumber])
  const strategyDefaults = strategy?.defaultSettings ?? options?.settings
  const referenceStart = strategy?.referenceStart ?? '09:30'
  const referenceEnd = strategy?.referenceEnd ?? '09:40'
  const engine = options?.engines.find((item) => item.id === engineId)
  const availableDatasets = useMemo(() => options?.datasets.filter(item => {
    if (item.isSpot) return Boolean(strategy?.supportsSpot)
    return (item.paired ?? item.schemaType === 'ohlcv-1m') === isSmt
  }) ?? [], [options, isSmt, strategy?.supportsSpot])
  const dataset = availableDatasets.find((item) => item.id === datasetId)
  const minuteReplay = engineId === 'primus-python' && (isHtfPivot || isAsiaLondon || (macro?.triggerSeconds ?? (htf ? htf.entryMinutes * 60 : triggerSeconds)) >= 60)
  const sourceMonths = minuteReplay ? dataset?.months : dataset?.secondMonths ?? dataset?.months
  const dataResolutionReady = Boolean(dataset && (minuteReplay || dataset.schemaType !== 'ohlcv-1m') &&
    (engineId === 'primus-python' || !dataset.secondMonths && contract !== 'ES' && !isSpotContract(contract)))
  const pointValue = CONTRACT_POINT_VALUES[contract]
  const tickValueUsd = CONTRACT_TICK_USD[contract]
  const dataSummary = dataset?.isSpot ? '1m Spot' : dataset?.secondMonths ? (minuteReplay ? '1s + 1m fallback' : '1s bars') : dataset?.schemaType === 'ohlcv-1m' ? '1m bars' : dataset ? '1s bars' : 'No archive'
  const testAfter = frozenRunId ? preset?.request.months.at(-1) : undefined
  const dataMatches = dataset?.dataContracts.includes(contract)
  const proxyContract = contract === 'MNQ' ? 'NQ' : contract === 'NQ' ? 'MNQ' : null
  const proxySource = !dataMatches && proxyContract && dataset?.dataContracts.includes(proxyContract) ? proxyContract : null
  const proxyAllowed = Boolean(proxySource && allowProxy)
  const instrumentReady = Boolean(dataMatches || proxyAllowed)
  const busy = starting || Boolean(jobId) || Boolean(batchState)
  const entryMode = ENTRY_MODES.find(({ mode }) => mode === entryConfirmation)
  const selectedTriggers = entryMode?.triggers ?? []
  const hasBothExtras = selectedTriggers.includes('cisd') && selectedTriggers.includes('ifvg')
  const compatible = compatibleArchives(contract, minuteReplay, engineId)
  const archiveChoices = dataset && !compatible.includes(dataset) ? [dataset, ...compatible] : compatible
  const engineChoices = options?.engines.filter(item => item.id === engineId || (
    item.available && !isHtf && !isMacro && !isAsiaLondon && !isHtfPivot && contract !== 'ES' && !isSpotContract(contract)
  )) ?? []

  function updateEntryTriggers(triggers: readonly EntryTrigger[], allowEither: boolean) {
    const either = allowEither && triggers.includes('cisd') && triggers.includes('ifvg')
    const selection = ENTRY_MODES.find((item) => Boolean(item.either) === either &&
      item.triggers.length === triggers.length && item.triggers.every((trigger) => triggers.includes(trigger)))
    setEntryConfirmation(selection?.mode ?? null)
  }

  function compatibleArchives(requested: ContractCode, useMinutes: boolean, runner: BacktestEngineId) {
    const proxy = requested === 'MNQ' ? 'NQ' : requested === 'NQ' ? 'MNQ' : null
    return availableDatasets.filter(item =>
      (item.dataContracts.includes(requested) || (proxy && item.dataContracts.includes(proxy))) &&
      (useMinutes || item.schemaType !== 'ohlcv-1m') && (runner === 'primus-python' || !item.secondMonths))
  }

  function selectDataset(item: BacktestDataset | undefined, useMinutes = minuteReplay) {
    setRestoreIssue('')
    setDatasetId(item?.id || '')
    const source = useMinutes ? item?.months : item?.secondMonths ?? item?.months
    const selectable = source?.filter(({ coverage }) => coverage !== 'outside-range') ?? []
    const full = selectable.filter(({ coverage }) => coverage === 'in-range')
    const latest = full.at(-1) ?? selectable.at(-1)
    const retained = months.filter(month => selectable.some(item => item.month === month))
    const first = retained[0] ?? latest?.month
    setMonths(retained.length ? retained : first ? [first] : [])
    setActiveYear(first?.slice(0, 4) ?? '2026')
    setAnchorMonth(first ?? null)
  }

  const coverageByMonth = useMemo(() => {
    const map = new Map<string, 'in-range' | 'partial' | 'outside-range'>()
    if (dataResolutionReady) sourceMonths?.forEach((item) => map.set(item.month, item.coverage))
    return map
  }, [sourceMonths, dataResolutionReady])

  const selectableMonths = useMemo(
    () => Array.from(coverageByMonth).filter(([month, coverage]) => coverage !== 'outside-range' && (!testAfter || month > testAfter))
      .map(([month]) => month).sort(),
    [coverageByMonth, testAfter],
  )
  const runMonths = months.filter(month => selectableMonths.includes(month))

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

  function addMonths(additions: string[]) {
    setMonths((picked) => Array.from(new Set([...picked, ...additions])).slice(0, MAX_MONTHS).sort())
    setAnchorMonth(additions.at(-1) ?? null)
  }

  function toggleCurrentYear() {
    if (isFullYearSelected) {
      setMonths((picked) => picked.filter((month) => !month.startsWith(`${currentYear}-`)))
      setAnchorMonth(null)
    } else {
      addMonths(currentYearSelectable)
    }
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

  const latestMonths = selectableMonths.slice(-36)
  const isAllDatasetSelected = selectableMonths.length > 0 && selectableMonths.every((key) => months.includes(key))
  const isLatestSelected = latestMonths.length > 0 && latestMonths.every((key) => months.includes(key))
  const selectedInCurrentYear = countByYear.get(currentYear) ?? 0
  const isFullYearSelected = currentYearSelectable.length > 0 && selectedInCurrentYear === currentYearSelectable.length
  const wouldExceedCap = months.length - selectedInCurrentYear + currentYearSelectable.length > MAX_MONTHS

  function hydrateSettings(defaults: OpeningSettings | HtfSettings | MacroSettings | AsiaLondonSettings | HtfPivotSettings) {
    setContract(defaults.contract)
    setAllowProxy(defaults.allowProxy ?? false)
    setSizingMode(defaults.sizingMode)
    setContracts(String(defaults.contracts))
    setAccountSizeUsd(String(defaults.accountSizeUsd))
    setFeeUsd((defaults.feeCentsPerContractPerSide / 100).toFixed(2))
    setSlippageTicks(String(defaults.slippageTicksPerSide))
    const parsedRegimes = defaults.allowedRegimes
      ? defaults.allowedRegimes.split(',').map((s) => s.trim()).filter((s): s is RegimeCode => (REGIME_ORDER as readonly string[]).includes(s))
      : []
    setAllowedRegimes(parsedRegimes.length > 0 ? parsedRegimes : [...REGIME_ORDER])
    if ('htfMinutes' in defaults && 'pivotReaction' in defaults) {
      setHtfPivotProfile(defaults)
      setAsiaLondonProfile(undefined)
      setMacroProfile(undefined)
      setProfile(undefined)
      setPostExitMinutes(String(defaults.postExitMinutes))
      setMaxContracts(defaults.maxContracts == null ? '' : String(defaults.maxContracts))
      setRiskPercent(String(defaults.riskPercent))
      setEngineId('primus-python')
      setEntryConfirmation('mss_only')
      setAdvancedPanel(null)
      return
    }
    setHtfPivotProfile(undefined)
    if ('tpMode' in defaults && 'sessionTimezone' in defaults) {
      setAsiaLondonProfile(defaults)
      setMacroProfile(undefined)
      setProfile(undefined)
      setPostExitMinutes(String(defaults.postExitMinutes))
      setMaxContracts(defaults.maxContracts == null ? '' : String(defaults.maxContracts))
      setRiskPercent(String(defaults.riskPercent))
      setEngineId('primus-python')
      setEntryConfirmation('mss_only')
      setAdvancedPanel(null)
      return
    }
    setAsiaLondonProfile(undefined)
    if ('macroStart' in defaults) {
      setMacroProfile(defaults)
      setMacroBreakeven(defaults.breakevenAtR?.toString() ?? '')
      setRiskPercent(String(defaults.riskPercent ?? 1))
      setEngineId('primus-python')
      setEntryConfirmation('mss_only')
      setAdvancedPanel(null)
      return
    }
    setMacroProfile(undefined)
    setPostExitMinutes(String(defaults.postExitMinutes))
    setMaxContracts(defaults.maxContracts == null ? '' : String(defaults.maxContracts))
    setRiskPercent(String(defaults.riskPercent))
    if ('keyMinutes' in defaults) {
      setProfile(defaults)
      setEntryConfirmation('mss_only')
      setEngineId('primus-python')
      setAdvancedPanel(null)
      return
    }
    setProfile(undefined)
    setEntryStart(defaults.entryStart)
    setEntryEnd(defaults.entryEnd)
    setTimedExit(defaults.timedExit)
    setStopReference(defaults.stopReference)
    setTriggerSeconds(defaults.triggerSeconds)
    setEntryConfirmation(defaults.entryConfirmation ?? 'mss_only')
    setDirection(defaults.direction)
    setStopMode(defaults.stopMode)
    setTargetMode(defaults.targetMode)
    setTargetRangePercent(String(defaults.targetRangePercent))
    setTargetRr(defaults.targetMode === 'fixed_rr' && defaults.minRewardRisk > 0 ? String(defaults.minRewardRisk) : '1.5')
    setMinStopPoints(defaults.minStopPoints == null ? '' : String(defaults.minStopPoints))
    setMinStopMode(defaults.minStopMode ?? 'skip')
    setMaxMovePct(ratioToPct(defaults.maxMoveToRange))
    setShowSessionVwap(defaults.showSessionVwap ?? false)
    setVwapDistance(defaults.vwapMaxDistancePoints?.toString() ?? '')
    setShowPriorPivots(defaults.showPriorPivots ?? false)
    setPivotLevel(defaults.pivotLevel ?? 'pivot')
    setPivotDistance(defaults.pivotMaxDistancePoints?.toString() ?? '')
  }

  function handleContractChange(next: ContractCode) {
    if (next === contract) return
    setContract(next)
    setAllowProxy(next === 'MNQ')
    if (['0.62', '2.25', '0.04'].includes(feeUsd)) {
      setFeeUsd(CONTRACT_DEFAULT_FEE_USD[next])
    }
    if (isSpotContract(next)) {
      setEngineId('primus-python')
      setMaxContracts('')
      if (asiaLondon?.esSmtConfirm) {
        setAsiaLondonProfile({ ...asiaLondon, esSmtConfirm: false })
      }
      const spotSources = compatibleArchives(next, true, 'primus-python')
      selectDataset(spotSources.find(item => item.dataContracts.includes(next)) ?? spotSources[0], true)
    } else if (next === 'ES') {
      setEngineId('primus-python')
      if (macro) setMacroProfile({ ...macro, triggerSeconds: 60 })
      else if (htf && htf.entryMinutes < 1) setProfile({ ...htf, entryMinutes: 1 })
      else if (!htf && !htfPivot && !asiaLondon) setTriggerSeconds(60)
      selectDataset(compatibleArchives(next, true, 'primus-python')[0], true)
    } else if (!dataset?.dataContracts.includes(next) && !(next === 'MNQ' && dataset?.dataContracts.includes('NQ'))) {
      const sources = compatibleArchives(next, minuteReplay, engineId)
      const preferred = isHtfPivot
        ? (sources.find(item => item.schemaType === 'ohlcv-1m' && !item.isSpot) ?? sources[0])
        : (sources.find(item => item.dataContracts.includes(next)) ?? sources[0])
      selectDataset(preferred)
    }
  }

  function revealInvalidSetting(event: FormEvent<HTMLFormElement>) {
    if (validating.current || !(event.target instanceof HTMLInputElement)) return
    validating.current = true
    window.requestAnimationFrame(() => { validating.current = false })
    const advanced = event.target.closest<HTMLDetailsElement>('details.htf-advanced')
    if (advanced) advanced.open = true
    const panel = event.target.closest<HTMLElement>('.runner-option-panel')
    if (panel?.hidden) {
      const section = advancedSections.find(([id]) => panel.id === `runner-${id}`)
      if (section) flushSync(() => setAdvancedPanel(section[0]))
    }
  }

  useEffect(() => {
    if (!options || preset || busy) return
    const targetId = `${strategy?.id ?? 'default'}:${newSetupNumber}`
    if (hydratedStrategy !== targetId) {
      const defaults = strategy?.defaultHtfPivot ?? strategy?.defaultAsiaLondon ?? strategy?.defaultMacro ?? strategy?.defaultQuadrant ?? strategy?.defaultHtf ?? strategy?.defaultSettings ?? options.settings
      hydrateSettings({ ...defaults, contract: 'MNQ', allowProxy: true, feeCentsPerContractPerSide: 62 })
      const useMinutes = ('entryMinutes' in defaults ? defaults.entryMinutes * 60 : defaults.triggerSeconds) >= 60
      const sources = compatibleArchives('MNQ', useMinutes, 'primus-python')
      const preferred = strategy?.runnerKind === 'htf_pivot_m15'
        ? (sources.find(item => item.schemaType === 'ohlcv-1m' && !item.isSpot) ?? sources[0])
        : (sources.find(item => item.dataContracts.includes('MNQ')) ?? sources[0])
      selectDataset(preferred ?? availableDatasets[0], useMinutes)
      setEngineId('primus-python')
      setContractPanel(null)
      setHydratedStrategy(targetId)
    } else if (!dataset && (datasetId || availableDatasets.length)) {
      selectDataset(compatibleArchives(contract, minuteReplay, engineId)[0] ?? availableDatasets[0])
    }
  }, [options, strategy, dataset, datasetId, availableDatasets, hydratedStrategy, preset, busy, newSetupNumber, contract, minuteReplay, engineId])

  useEffect(() => {
    if (!preset) {
      setRestoreIssue('')
      return
    }
    if (!options) return
    const { request } = preset
    setHydratedStrategy('')
    hydrateSettings('keyMinutes' in request.settings ? { ...request.settings, ...preset.trial } : request.settings)
    setEngineId(request.engine)
    const archive = availableDatasets.find((item) => item.id === request.datasetId)
    const interval = 'entryMinutes' in request.settings ? request.settings.entryMinutes * 60 : request.settings.triggerSeconds
    const source = interval >= 60 ? archive?.months : archive?.secondMonths ?? archive?.months
    const eligible = new Set(source?.filter(({ coverage }) => coverage !== 'outside-range').map(({ month }) => month))
    const selectedMonths = request.months.filter((month) => eligible.has(month))
    const missing = request.months.filter((month) => !eligible.has(month))
    const changed = archive && (archive.archiveSizeBytes !== preset.archiveSizeBytes ||
      archive.archiveModifiedAt !== preset.archiveModifiedAt)
    setRestoreIssue(!archive ? (testAfter ? 'The frozen archive is unavailable.' : 'The saved archive is unavailable. Choose a replacement archive to continue.') :
      [changed ? 'The archive has changed since this run.' : '',
        missing.length ? `Saved months unavailable: ${missing.join(', ')}.` : ''].filter(Boolean).join(' '))
    setDatasetId(archive?.id ?? '')
    setMonths(testAfter ? [] : selectedMonths)
    const firstLaterMonth = testAfter && source?.find(({ month, coverage }) => month > testAfter && coverage !== 'outside-range')?.month
    setActiveYear((testAfter ? firstLaterMonth : selectedMonths[0])?.slice(0, 4) ?? '2025')
    setAnchorMonth(null)
  }, [preset, options, availableDatasets, testAfter])

  function applyPreset(preset: 'or_midpoint' | 'fixed_rr' | 'baseline') {
    if (!strategyDefaults) return
    setEntryStart(strategyDefaults.entryStart)
    setEntryEnd(strategyDefaults.entryEnd)
    setTriggerSeconds(strategyDefaults.triggerSeconds)
    setDirection('both')
    setTargetRangePercent('50')
    if (preset === 'or_midpoint') {
      setStopMode('morning_extreme')
      setTargetMode('or_midpoint')
      setMaxMovePct('65')
      setTimedExit(strategyDefaults.timedExit)
      setSlippageTicks('1')
    } else if (preset === 'fixed_rr') {
      setStopMode('morning_extreme')
      setTargetMode('fixed_rr')
      setTargetRr('1.5')
      setMaxMovePct('65')
      setTimedExit(strategyDefaults.timedExit)
      setSlippageTicks('1')
    } else {
      setStopMode('reference_candle')
      setStopReference(strategyDefaults.stopReference)
      setTargetMode('nearest_swing')
      setMinStopPoints('')
      setMaxMovePct('')
      setTimedExit(strategyDefaults.entryEnd)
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
      sessionStorage.removeItem(startKey)
      launchLock.current = false
      resumed.current = false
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
        setError(failure instanceof ApiError && failure.status === 404 ? failure.message :
          `Status unavailable. Retrying automatically. ${errorMessage(failure)}`)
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

  const regimeGateValue = allowedRegimes.length === REGIME_ORDER.length ? null : REGIME_ORDER.filter((code) => allowedRegimes.includes(code)).join(',')
  const common = {
      contract, allowProxy: Boolean(proxySource && proxyAllowed),
      postExitMinutes: Number(postExitMinutes), sizingMode,
      accountSizeUsd: Number(accountSizeUsd), maxContracts: optionalInt(maxContracts),
      riskPercent: Number(riskPercent || 1), contracts: Number(contracts || 1),
      feeCentsPerContractPerSide: Math.round(Number(feeUsd) * 100),
      slippageTicksPerSide: Number(slippageTicks),
      allowedRegimes: regimeGateValue,
  }
  const proposed = htf && { ...htf, ...common }
  const quadrant = isQuadrant && proposed && strategy.defaultQuadrant ? { ...strategy.defaultQuadrant, ...proposed } : null
  const quadrantValid = !quadrant || [
    quadrant.useMss, quadrant.useCisd, quadrant.useIfvg,
  ].filter(Boolean).length >= (quadrant.confirmationMode === 'all' ? 3 : quadrant.confirmationMode === 'two' ? 2 : 1)
  const quadrantInterval = quadrant?.entryMinutes === 0.25 ? '15s' : quadrant?.entryMinutes === 0.5 ? '30s' : '1m'
  const quadrantSummary = quadrant && `${quadrant.keyMinutes === 1440 ? 'Daily' : '4h'} wick · ${quadrantInterval} confirmation · 09:30–11:30 NY · ${quadrant.quadrantTarget === 'opposite' ? 'Opposite quadrant' : quadrant.quadrantTarget.toUpperCase()}`
  const macroBreakevenAtR = macroBreakeven.trim() ? Number(macroBreakeven) : null
  const invalidMacroBreakeven = macro && supportsMacroBreakeven && macroBreakevenAtR !== null
    && !(macroBreakevenAtR > 0 && macroBreakevenAtR < macro.targetR)
  const macroSettings = macro && {
    ...macro, contract, allowProxy: common.allowProxy,
    accountSizeUsd: common.accountSizeUsd, feeCentsPerContractPerSide: common.feeCentsPerContractPerSide,
    slippageTicksPerSide: common.slippageTicksPerSide,
    allowedRegimes: regimeGateValue,
    ...(supportsMacroBreakeven ? { breakevenAtR: macroBreakevenAtR } : {}),
  }
  const macroChoices = macroWindows(macro?.macroSchedule === 'extended').map(
    ([start, end]) => [start, `${start}–${end}`] as const,
  )
  const macroWindow = macro?.macroStart === '09:30' ? '09:30–14:00' : macro?.macroStart === 'both'
    ? macroChoices.map(([, label]) => label).join(' + ')
    : macroChoices.find(([start]) => start === macro?.macroStart)?.[1]
  const mssLabel = displacementMacro ? 'displacement' : strictMacro ? 'pullback' : 'classic'
  const macroSummary = macro && `${macroWindow} NY · ${isSmt ? `1m ${mssLabel}` : `${macro.triggerSeconds}s`} MSS${fvgMacro ? ' + FVG tap · 1% risk' : ''}${isSmt ? ` · SMT ${macro.smtMode}` : ''} · ${macro.targetR}R${supportsMacroBreakeven && macroBreakevenAtR !== null && !invalidMacroBreakeven ? ` · Break-even at ${macroBreakevenAtR}R` : ''} · Exit 16:00 NY`
  const asiaLondonUseMss = asiaLondon ? (asiaLondon.useMss ?? asiaLondon.entryConfirmation === 'mss') : true
  const asiaLondonUseIfvg = asiaLondon ? (asiaLondon.useIfvg ?? asiaLondon.entryConfirmation === 'ifvg') : false
  const asiaLondonUseCisd = asiaLondon ? (asiaLondon.useCisd ?? asiaLondon.entryConfirmation === 'cisd') : false
  const asiaLondonEnabledList = [
    asiaLondonUseMss ? 'MSS' : '',
    asiaLondonUseIfvg ? 'IFVG' : '',
    asiaLondonUseCisd ? 'CISD' : '',
  ].filter(Boolean)
  const asiaLondonConfMode = asiaLondon?.confirmationMode ?? 'any'
  const asiaLondonConfValid = !asiaLondon || (
    asiaLondonEnabledList.length >= 1 && (asiaLondonConfMode !== 'two' || asiaLondonEnabledList.length >= 2)
  )
  const asiaLondonSettings: AsiaLondonSettings | null = asiaLondon ? {
    ...asiaLondon,
    ...common,
    useMss: asiaLondonUseMss,
    useIfvg: asiaLondonUseIfvg,
    useCisd: asiaLondonUseCisd,
    confirmationMode: asiaLondonConfMode,
    esSmtConfirm: Boolean(asiaLondon.esSmtConfirm),
    entryConfirmation: asiaLondonUseMss ? 'mss' : asiaLondonUseIfvg ? 'ifvg' : 'cisd',
    triggerSeconds: 60,
  } : null
  const asiaLondonMaxR = asiaLondon?.tpMode === '1:2' ? 2 : 3
  const invalidAsiaLondonBe = Boolean(
    asiaLondon && asiaLondon.breakevenAtR != null && !(asiaLondon.breakevenAtR > 0 && asiaLondon.breakevenAtR < asiaLondonMaxR),
  )
  const asiaLondonConfLabel = asiaLondonEnabledList.length > 1
    ? `${asiaLondonEnabledList.join('+')} (${asiaLondonConfMode})`
    : (asiaLondonEnabledList[0] ?? 'MSS')
  const asiaLondonSummary = asiaLondon && `Asia ${asiaLondon.asiaStart}–${asiaLondon.asiaEnd} · London ${asiaLondon.londonStart}–${asiaLondon.londonEnd} (${asiaLondon.sessionTimezone === 'America/New_York' ? 'NY' : asiaLondon.sessionTimezone}) · 1m ${asiaLondonConfLabel}${asiaLondon.esSmtConfirm ? ' · ES SMT' : ''} · ${asiaLondon.tpMode === 'both_50_50' ? '50/50 (1:2 + 1:3)' : `${asiaLondon.tpMode} RR`}${asiaLondon.breakevenAtR != null && !invalidAsiaLondonBe ? ` · BE @ ${asiaLondon.breakevenAtR}R` : ''}${asiaLondon.oneTradePerSession ? ' · 1 trade/session' : ''}`
  const htfPivotSettings: HtfPivotSettings | null = htfPivot ? {
    ...htfPivot,
    ...common,
    entryMode: htfPivot.entryMode ?? 'next_open',
    retracePct: htfPivot.retracePct ?? 38,
    retraceMaxBars: htfPivot.retraceMaxBars ?? 8,
    requireFib: Boolean(htfPivot.requireFib),
    triggerSeconds: 900,
  } : null
  const invalidHtfPivotFib = Boolean(htfPivot && htfPivot.requireFib && htfPivot.fibMinPct >= htfPivot.fibMaxPct)
  const invalidHtfPivotBe = Boolean(htfPivot && htfPivot.breakevenAtR != null && !(htfPivot.breakevenAtR > 0 && htfPivot.breakevenAtR <= 10))
  const htfPivotSummary = htfPivot && `${htfPivot.htfMinutes === 240 ? '4H' : 'Daily'} bias · ${htfPivot.requireFib ? `Fib ${htfPivot.fibMinPct}–${htfPivot.fibMaxPct}%` : 'Fib off'} · Weekly Pivot (${htfPivot.pivotReaction === 'both' ? 'Rej/Acc' : htfPivot.pivotReaction}) · M15 MSS ${htfPivot.entryMode === 'retrace_limit' ? `→ ${htfPivot.retracePct ?? 38}% retrace limit (≤${htfPivot.retraceMaxBars ?? 8}b)` : '(next open)'} · SL snap ${htfPivot.pivotSnapPct}% · TP ${htfPivot.targetMode === 'nearest' ? 'Nearest Liq/Pivot' : htfPivot.targetMode} ≥${htfPivot.minRewardRisk}R${htfPivot.breakevenAtR != null && !invalidHtfPivotBe ? ` · BE @ ${htfPivot.breakevenAtR}R` : ''} · ${htfPivot.holdMode === 'overnight_flat_weekend' ? `Overnight ≤${htfPivot.maxSessions}d` : 'Intraday 16:00 NY'}`
  const prior = preset?.request.settings
  const edits = proposed && prior && 'keyMinutes' in prior && !testAfter
    ? [...changedSettings(prior, proposed).map(key => {
      const k = key as keyof HtfSettings
      return settingLabel(k) + ' · ' + String(prior[k]) + ' → ' + String(proposed[k])
    }), ...(months.join() !== preset.request.months.join() ? ['Month selection changed'] : []),
      ...(datasetId !== preset.request.datasetId ? ['Archive changed'] : [])] : null

  async function run(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (launchLock.current || busy || restoreIssue || !engine?.available || !datasetId || !runMonths.length || !strategy?.runnable || !instrumentReady || !options || !entryConfirmation) return
    if ((isHtf && !htf) || invalidMacroBreakeven || invalidAsiaLondonBe || !asiaLondonConfValid || !quadrantValid || invalidHtfPivotFib || invalidHtfPivotBe) return
    const base = openingPreset ?? strategy.defaultSettings ?? options.settings
    launchLock.current = true
    const start = Date.now()
    setStartedAt(start)
    setJob(undefined)
    setStarting(true)
    setError('')
    try {
      if (frozenRunId && !lockedPlan) {
        const fields = new FormData(event.currentTarget)
        const plan = await api.lockResearchPlan({
          baselineRunId: frozenRunId, months: runMonths, hypothesis: String(fields.get('hypothesis') ?? '').trim(),
          metric: primaryMetric, minimumValue: Number(fields.get('minimumValue')),
          minimumTrades: Number(fields.get('minimumTrades')), minimumCoveragePct: Number(fields.get('minimumCoveragePct')),
        })
        setLockedPlan(plan)
        launchLock.current = false
        return
      }
      const current = await (lockedPlan ? api.runResearchPlan(lockedPlan.experiment.id) : api.launchBacktest({
        engine: engineId,
        strategy: strategy.id,
        datasetId,
        months: runMonths,
        settings: htfPivotSettings ?? asiaLondonSettings ?? macroSettings ?? quadrant ?? proposed ?? {
          ...base, ...common,
          entryStart,
          entryEnd,
          triggerSeconds,
          entryConfirmation,
          showSessionVwap,
          vwapMaxDistancePoints: optionalNum(vwapDistance),
          showPriorPivots,
          pivotLevel,
          pivotMaxDistancePoints: optionalNum(pivotDistance),
          direction,
          stopMode,
          stopReference,
          targetMode,
          targetRangePercent: Number(targetRangePercent || 50),
          minRewardRisk: targetMode === 'fixed_rr' ? Number(targetRr || 1.5) : base.targetMode === 'fixed_rr' ? 0 : base.minRewardRisk,
          minStopPoints: optionalNum(minStopPoints),
          minStopMode,
          maxMoveToRange: pctToRatio(maxMovePct, openingPreset?.maxMoveToRange),
          timedExit,
        },
      }))
      setJob(current)
      sessionStorage.setItem(startKey, String(start))
      sessionStorage.setItem(activeReplayKey, current.id)
      setJobId(current.id)
    } catch (failure) {
      launchLock.current = false
      setError(failure instanceof ApiError ? failure.message :
        'Connection lost during submission. Check Run history for a draft before trying again.')
    } finally {
      setStarting(false)
    }
  }

  const batchMarkets = useMemo(() => {
    if (!strategy?.runnable || testAfter || !runMonths.length || isSmt) return []
    const items: { contract: ContractCode; dataset: BacktestDataset; months: string[]; allowProxy: boolean }[] = []
    for (const c of BATCH_CONTRACTS) {
      if (isSpotContract(c) && !strategy.supportsSpot) continue
      const useMinutes = minuteReplay || c === 'ES' || isSpotContract(c)
      const sources = compatibleArchives(c, useMinutes, 'primus-python')
      if (!sources.length) continue
      const preferred = isSpotContract(c)
        ? sources[0]
        : isHtfPivot
          ? (sources.find((item) => item.schemaType === 'ohlcv-1m' && !item.isSpot) ?? sources[0])
          : (sources.find((item) => item.dataContracts.includes(c)) ?? sources[0])
      const srcMonths = useMinutes ? preferred.months : preferred.secondMonths ?? preferred.months
      const eligible = new Set(srcMonths.filter(({ coverage }) => coverage !== 'outside-range').map(({ month }) => month))
      const overlap = runMonths.filter((m) => eligible.has(m))
      if (!overlap.length) continue
      const nativeMatch = preferred.dataContracts.includes(c)
      const proxyCode = c === 'MNQ' ? 'NQ' : c === 'NQ' ? 'MNQ' : null
      const needsProxy = !nativeMatch && Boolean(proxyCode && preferred.dataContracts.includes(proxyCode))
      items.push({ contract: c, dataset: preferred, months: overlap, allowProxy: needsProxy })
    }
    return items
  }, [strategy, testAfter, runMonths, isSmt, minuteReplay, isHtfPivot, availableDatasets])

  async function runAllMarkets() {
    if (launchLock.current || busy || restoreIssue || !strategy?.runnable || !options || !entryConfirmation || batchMarkets.length < 2) return
    if ((isHtf && !htf) || invalidMacroBreakeven || invalidAsiaLondonBe || !asiaLondonConfValid || !quadrantValid || invalidHtfPivotFib || invalidHtfPivotBe) return
    const base = openingPreset ?? strategy.defaultSettings ?? options.settings
    const baseSettings = htfPivotSettings ?? asiaLondonSettings ?? macroSettings ?? quadrant ?? proposed ?? {
      ...base, ...common,
      entryStart,
      entryEnd,
      triggerSeconds,
      entryConfirmation,
      showSessionVwap,
      vwapMaxDistancePoints: optionalNum(vwapDistance),
      showPriorPivots,
      pivotLevel,
      pivotMaxDistancePoints: optionalNum(pivotDistance),
      direction,
      stopMode,
      stopReference,
      targetMode,
      targetRangePercent: Number(targetRangePercent || 50),
      minRewardRisk: targetMode === 'fixed_rr' ? Number(targetRr || 1.5) : base.targetMode === 'fixed_rr' ? 0 : base.minRewardRisk,
      minStopPoints: optionalNum(minStopPoints),
      minStopMode,
      maxMoveToRange: pctToRatio(maxMovePct, openingPreset?.maxMoveToRange),
      timedExit,
    }
    launchLock.current = true
    batchCancelRef.current = false
    setError('')
    const collected: BacktestSummary[] = []
    const failed: string[] = []
    try {
      for (let i = 0; i < batchMarkets.length; i++) {
        if (batchCancelRef.current) break
        const target = batchMarkets[i]
        const start = Date.now()
        setStartedAt(start)
        setJob(undefined)
        setBatchState({ index: i + 1, total: batchMarkets.length, market: target.contract, completed: [...collected], failed: [...failed] })
        const nativeFeeCents = Math.round(Number(CONTRACT_DEFAULT_FEE_USD[target.contract]) * 100)
        const marketSettings = {
          ...baseSettings,
          contract: target.contract,
          allowProxy: target.allowProxy,
          feeCentsPerContractPerSide: nativeFeeCents,
          ...(isSpotContract(target.contract) ? { maxContracts: null } : {}),
          ...(target.contract === 'ES' && 'entryMinutes' in baseSettings && Number(baseSettings.entryMinutes) < 1 ? { entryMinutes: 1 } : {}),
          ...(target.contract === 'ES' && 'triggerSeconds' in baseSettings && Number(baseSettings.triggerSeconds) < 60 ? { triggerSeconds: 60 } : {}),
        }
        try {
          const launched = await api.launchBacktest({
            engine: 'primus-python',
            strategy: strategy.id,
            datasetId: target.dataset.id,
            months: target.months,
            settings: marketSettings as typeof baseSettings,
          })
          setJob(launched)
          let current = launched
          while (current.status !== 'completed' && current.status !== 'failed') {
            await new Promise((resolve) => window.setTimeout(resolve, 900))
            current = await api.backtestJob(launched.id)
            setJob(current)
          }
          if (current.status === 'completed' && current.results.length) {
            collected.push(...current.results)
          } else {
            failed.push(`${target.contract}: ${current.message || 'failed'}`)
          }
        } catch (failure) {
          failed.push(`${target.contract}: ${failure instanceof ApiError ? failure.message : errorMessage(failure)}`)
        }
      }
      if (failed.length && !collected.length) {
        setError(`Batch failed: ${failed.join(' · ')}`)
      } else if (collected.length) {
        if (failed.length) setError(`Completed ${collected.length}/${batchMarkets.length} markets (${failed.join(' · ')})`)
        onComplete(collected)
      }
    } finally {
      launchLock.current = false
      batchCancelRef.current = false
      setBatchState(null)
      setJob(undefined)
    }
  }

  const sharedQuantFilters =
    stopMode === 'morning_extreme' &&
    triggerSeconds === 5 &&
    direction === 'both' &&
    entryStart === strategyDefaults?.entryStart &&
    entryEnd === strategyDefaults?.entryEnd &&
    timedExit === strategyDefaults?.timedExit &&
    sameNum(maxMovePct, 65)
  const isFiftyRange =
    sharedQuantFilters && targetMode === 'or_midpoint' && sameNum(targetRangePercent, 50)
  const isFixedRr = sharedQuantFilters && targetMode === 'fixed_rr' && sameNum(targetRr, 1.5)
  const isBaseline =
    stopMode === 'reference_candle' &&
    stopReference === strategyDefaults?.stopReference &&
    targetMode === 'nearest_swing' &&
    triggerSeconds === 5 &&
    direction === 'both' &&
    entryStart === strategyDefaults?.entryStart &&
    entryEnd === strategyDefaults?.entryEnd &&
    timedExit === strategyDefaults?.entryEnd &&
    sameNum(maxMovePct, null)

  const monthCount = `${runMonths.length} ${runMonths.length === 1 ? 'month' : 'months'}`
  const monthOverview = !runMonths.length ? 'Select months' : runMonths.length === 1
    ? shortMonthLabel(runMonths[0])
    : `${monthCount} selected · ${shortMonthLabel(runMonths[0])} to ${shortMonthLabel(runMonths[runMonths.length - 1])}`
  const riskBudget = Number(accountSizeUsd) * Number(riskPercent) / 100
  const sizingOverview = [
    sizingMode === 'risk_percent' ? `${riskPercent || '—'}% risk · ${formatUsd(riskBudget)} per trade` : `${contracts || '—'} fixed contracts`,
    `${accountSizeUsd ? formatUsd(Number(accountSizeUsd)) : '—'} account`,
    maxContracts ? `${maxContracts} max` : 'No contract cap',
  ].join(' · ')
  const targetOverview = {
    or_midpoint: `${targetRangePercent || '—'}% range target`,
    fixed_rr: `${targetRr || '—'}R target`,
    opening_open: `${referenceStart} open target`,
    nearest_swing: `${triggerSeconds}s swing target`,
  }[targetMode]
  const stopOverview = {
    morning_extreme: 'Window extreme stop',
    structure_swing: 'Swing stop',
    reference_candle: `${stopReference || '—'} candle stop`,
  }[stopMode]
  const guardOverview = [
    minStopPoints ? `${minStopPoints} pt min stop (${minStopMode})` : 'No min stop',
    maxMovePct ? `${maxMovePct}% move/range cap` : 'Move/range filter off',
  ].join(' · ')
  const instrumentOverview = proxySource && proxyAllowed ? `${proxySource} prices → ${contract} sizing & costs` : contract
  const triggerOverview = entryConfirmation ? `${triggerSeconds}s · ${ENTRY_CONFIRMATION_LABELS[entryConfirmation]}` : 'Choose an entry trigger'
  const runnableStrategies = options?.strategies.filter((item) => item.runnable) ?? []
  const indicatorOverview = [
    showSessionVwap && 'VWAP on chart', vwapDistance && `VWAP ≤ ${vwapDistance} pt`,
    showPriorPivots && 'Pivots on chart', pivotDistance && `${PIVOT_LABELS[pivotLevel]} ≤ ${pivotDistance} pt`,
  ].filter(Boolean).join(' · ') || 'Off'

  if (!open || (busy && resumed.current)) return <>
    {busy && <JobProgress job={job} start={startedAt} />}
    {error && <p className="form-error" role="alert">{error}</p>}
  </>

  const executionControls = <>
    {(htf || asiaLondon || htfPivot) && <h3>Risk &amp; sizing</h3>}
    <RunnerSection id="risk" title="Risk & sizing" shown={!!htf || !!asiaLondon || !!htfPivot || advancedPanel === 'risk'} overview={sizingOverview}>
      <div className="runner-grid">
        <RunnerChoices label="Sizing method" value={sizingMode} choose={setSizingMode}
          choices={[["risk_percent", 'Percent of account'], ["fixed_contracts", isSpotContract(contract) ? 'Fixed units' : 'Fixed contracts']]} />
        {sizingMode === 'fixed_contracts' && <label className="field">
          {contract === 'XAUUSD' ? 'Ounces (0.01 lot = 1 oz)' : isSpotContract(contract) ? 'Micro-lots (0.01 lot)' : 'Contracts'}
          <input type="number" min="1" max="100000" step="1" value={contracts}
            onChange={(event) => setContracts(event.target.value)} required />
        </label>}
        <label className="field">
          Account size (USD)
          <input name="accountSizeUsd" type="number" min="100" max="100000000" step="1"
            value={accountSizeUsd} onChange={(e) => setAccountSizeUsd(e.target.value)} required />
          <span className="field-hint">Reference balance for sizing</span>
        </label>
        <label className="field">
          {isSpotContract(contract) ? 'Max units (oz / micro-lots)' : 'Max contracts'}
          <input name="maxContracts" type="number" min="1" max="100000" step="1"
            value={maxContracts} onChange={(e) => setMaxContracts(e.target.value)} placeholder="Off" />
          <span className="field-hint">{isSpotContract(contract) ? 'Leave blank for uncapped 1% risk sizing' : 'Optional hard contract cap (e.g. prop limit)'}</span>
        </label>
        {sizingMode === 'risk_percent' && <><label className="field">
          Risk per trade (%)
          <input name="riskPercent" type="number" min="0.01" max="25" step="any"
            value={riskPercent} onChange={(e) => setRiskPercent(e.target.value)} required />
          <span className="field-hint">{isQuadrant ? 'Whole contracts sized from the swing stop and modeled round-trip costs.'
            : isSpotContract(contract)
              ? (contract === 'XAUUSD' ? 'Whole oz = floor(risk $ ÷ stop $)' : 'Whole micro-lots (0.01) = floor(risk $ ÷ (stop pips × $0.10))')
              : `Whole ${contract} = floor(risk $ ÷ (stop pts × $${pointValue}))`}</span>
        </label>
        <div className="field">
          <label>Risk budget / trade</label>
          <div className="risk-preview-pill mono">
            {formatUsd(riskBudget)} / trade
          </div>
          <span className="field-hint">At initial stop · {contract} tick = ${tickValueUsd.toFixed(2)}</span>
        </div></>}
      </div>
    </RunnerSection>
    {(htf || asiaLondon || htfPivot) && <h3>Costs &amp; replay</h3>}
    <RunnerSection id="costs" title="Costs & replay" shown={!!htf || !!asiaLondon || !!htfPivot || advancedPanel === 'costs'}
      overview={`$${Number(feeUsd || 0).toFixed(2)} fee/side · ${slippageTicks || 0}t slip/side · +${postExitMinutes || 0}m replay`}>
      <div className="runner-grid optional-fields">
        <label className="field">
          {isSpotContract(contract) ? `Fee / ${contract === 'XAUUSD' ? 'oz' : 'micro-lot'} / side (USD)` : 'Fee / contract / side (USD)'}
          <input name="feeUsd" type="number" min="0" max="100" step="0.01" value={feeUsd} onChange={(e) => setFeeUsd(e.target.value)} required />
          {isSpotContract(contract) && <span className="field-hint">$0.04/unit = $4.00 per standard lot per side</span>}
        </label>
        <label className="field">Slippage / side ({isSpotContract(contract) ? 'pips' : 'ticks'})<input name="slippageTicks" type="number" min="0" max="40" step="1" value={slippageTicks} onChange={(e) => setSlippageTicks(e.target.value)} required /><span className="field-hint">1 {isSpotContract(contract) ? 'pip' : 'tick'} = {CONTRACT_TICK_LABEL[contract]}</span></label>
        <label className="field">
          Post-exit replay (min)
          <input name="postExitMinutes" type="number" min="0" max={isHtfPivot ? 240 : 60} step="1"
            value={postExitMinutes} onChange={(e) => setPostExitMinutes(e.target.value)} required />
          <span className="field-hint">Extra candles shown after exit / SL</span>
        </label>
      </div>
    </RunnerSection>
  </>

  return <section id="backtest-settings" className="panel runner-panel" hidden={!open} aria-label="Backtest Settings">
    <div className="panel-header">
      <div>
        <h2>{testAfter ? 'Plan a holdout' : preset ? 'Edit backtest setup' : 'Backtest setup'}</h2>
        <p className="panel-sub">
          {testAfter ? `Settings frozen from the saved tuning run. Select months after ${monthLabel(testAfter)}.` : preset
            ? 'Loaded from selected run'
            : isHtfPivot ? 'Higher-Timeframe Structure · Weekly Pivots (P, S1–S3, R1–R3) · Fib 62%–79% · Mandatory M15 MSS · All Datasets'
            : isAsiaLondon ? 'ICT Asia Range Sweep → London Killzone Reversal · 1-minute execution · Futures & Spot'
            : isQuadrant ? 'Daily or 4-hour rejection wicks · 09:30–11:30 New York'
            : isHtf ? 'Full electronic session · New York time · Primus Python'
              : isSmt ? 'Pair one-minute NQ and ES bars for the extended window or New York macros.'
              : isMacro ? 'Trade a confirmed reversal after a high or low sweep inside the selected New York macro.'
                : `Fade the ${referenceStart}–${referenceEnd} New York move.`}
        </p>
      </div>
    </div>
    {optionsError && <p className="form-error" role="alert">{optionsError}{' '}
      <button type="button" className="btn-link" onClick={onRetryOptions}>Retry</button>
    </p>}
    {!options && !optionsError && open && <p role="status">Checking local datasets…</p>}
    {!!runnableStrategies.length && <label className="field runner-strategy-select">Strategy
      <select value={strategy?.id ?? ''} disabled={busy || !!testAfter} onChange={event => onStrategyChange(event.target.value)}>
        {runnableStrategies.map(item => <option key={item.id} value={item.id}>{item.shortName.replace(/^NQ \/ MNQ /, '')}</option>)}
      </select>
    </label>}
    {options && strategy && !strategy.runnable && (
      <p className="panel-sub">
        <strong>{strategy.name}</strong> is currently a CLI script (<code className="mono">{strategy.modulePath}</code>) and cannot be launched from the web runner yet.
      </p>
    )}
    {options && strategy?.runnable && !availableDatasets.length && <p>No local {isSmt ? 'paired NQ / ES one-minute' : 'NQ one-second'} Databento archives found. Drop the download folder in <code>Primus-data</code>, then{' '}
      <button type="button" className="btn-link" onClick={onRetryOptions}>check again</button>.
    </p>}
    {(oldEngine || oldMacroEngine) && <p className="form-error" role="status">
      This server uses an earlier version of the strategy. Save any drafts in Results before restarting Primus.
    </p>}
    {options && !oldEngine && strategy?.runnable && availableDatasets.length > 0 && (strategy.runnerKind === 'opening_structure_shift' || htf || macro || asiaLondon || htfPivot) && <form onSubmit={(event) => void run(event)} onInvalidCapture={revealInvalidSetting}>
      <fieldset className="runner-fields" disabled={busy || Boolean(lockedPlan)}>
        <div className="runner-section runner-period">
          <div className="runner-section-title">Market &amp; period</div>
          <div className="runner-contract">
            <span id="runner-contract-label" className="sr-only">Contract</span>
            <div className="seg-control" role="group" aria-labelledby="runner-contract-label">
              <button
                type="button"
                className={`seg-btn${contract === 'MNQ' ? ' seg-btn-active' : ''}`}
                aria-pressed={contract === 'MNQ'}
                disabled={!!testAfter}
                onClick={() => handleContractChange('MNQ')}
              >
                MNQ ($2/pt)
              </button>
              <button
                type="button"
                className={`seg-btn${contract === 'NQ' ? ' seg-btn-active' : ''}`}
                aria-pressed={contract === 'NQ'}
                disabled={!!testAfter}
                onClick={() => handleContractChange('NQ')}
              >
                NQ ($20/pt)
              </button>
              {!isSmt && availableDatasets.some(item => item.dataContracts.includes('ES')) && <button
                type="button" className={`seg-btn${contract === 'ES' ? ' seg-btn-active' : ''}`}
                aria-pressed={contract === 'ES'} disabled={!!testAfter} onClick={() => handleContractChange('ES')}>
                ES ($50/pt)
              </button>}
              {strategy.supportsSpot && (['XAUUSD', 'GBPUSD', 'EURUSD'] as const).map((sym) =>
                availableDatasets.some(item => item.dataContracts.includes(sym)) ? (
                  <button
                    key={sym}
                    type="button"
                    className={`seg-btn${contract === sym ? ' seg-btn-active' : ''}`}
                    aria-pressed={contract === sym}
                    disabled={!!testAfter}
                    onClick={() => handleContractChange(sym)}
                  >
                    {sym === 'XAUUSD' ? 'XAUUSD (Gold)' : sym}
                  </button>
                ) : null,
              )}
            </div>
          </div>
          {proxyAllowed && <p className="runner-proxy field-hint">{proxySource} prices · {contract} sizing and costs</p>}
          <div className="runner-section-switches" role="group" aria-label="Contract and period settings">
            <button type="button" className="runner-choice" aria-expanded={contractPanel === 'months'} aria-controls="runner-months"
              onClick={() => setContractPanel((panel) => panel === 'months' ? null : 'months')}>
              {testAfter ? 'Test months' : 'Months'} <span>{monthOverview}</span>
            </button>
            <button type="button" className="runner-choice" aria-expanded={contractPanel === 'data'} aria-controls="runner-data"
              onClick={() => setContractPanel((panel) => panel === 'data' ? null : 'data')}>
              Data source <span>{dataSummary}</span>
            </button>
          </div>
          <RunnerSection id="data" title="Data source" shown={contractPanel === 'data'}>
            <div className="runner-data-current">
              <strong>{isSmt ? 'NQ and ES' : dataset?.dataContracts.join(' / ') ?? contract} · {dataset?.isSpot ? 'Dukascopy Spot' : 'Databento'}</strong>
              <p className="field-hint">{isSmt ? `Signal NQ + ES · SMT ${macro?.smtMode === 'required' ? 'required' : 'off'} · NQ prices` :
                `Signal and confirmation from ${proxySource ?? contract} prices`} · Size as {contract}.</p>
              <p className="field-hint">{isSmt ? 'Paired one-minute candles.' : dataset?.secondMonths && minuteReplay
                ? 'Uses seconds where available and whole one-minute sessions to fill gaps.'
                : dataset?.schemaType === 'ohlcv-1m' ? 'One-minute candles. Available for entries of 1m or longer.'
                  : 'One-second bars. Sessions with missing data are skipped.'} {engine?.name}.</p>
            </div>
            <details className="desk-details runner-data-options" key={newSetupNumber}>
              <summary>Archive options</summary>
              <label className="field">Price archive
                <select value={datasetId} disabled={!!testAfter} onChange={event => selectDataset(availableDatasets.find(item => item.id === event.target.value))}>
                  {!dataset && <option value="">Select an archive</option>}
                  {archiveChoices.map(item => <option key={item.id} value={item.id}>{archiveLabel(item)}</option>)}
                </select>
              </label>
              {dataset?.label.endsWith('.zst') && <small className="field-hint runner-data-filename">{dataset.label}</small>}
              {engineChoices.length > 1 && <label className="field">Engine
                <select value={engineId} disabled={!!testAfter} onChange={event => {
                  const id = event.target.value as BacktestEngineId
                  setEngineId(id)
                  const sources = compatibleArchives(contract, minuteReplay && id === 'primus-python', id)
                  if (dataset && !sources.includes(dataset)) selectDataset(sources[0], false)
                }}>
                  {engineChoices.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
                </select>
              </label>}
              {proxySource && <label className="runner-proxy-option">
                <input type="checkbox" checked={proxyAllowed} disabled={!!testAfter} onChange={event => setAllowProxy(event.target.checked)} />
                Allow {proxySource} prices with {contract} sizing and costs
              </label>}
            </details>
          </RunnerSection>
          {dataset && !dataResolutionReady && <p className="form-error">Choose a compatible engine and archive. Sub-minute backtests require one-second data.</p>}
          {runMonths.length !== months.length && dataResolutionReady && <p className="field-hint">{months.length - runMonths.length} selected month(s) will be skipped for this resolution.</p>}
          {dataset && !dataMatches && !proxySource && <p className="form-error">Select a contract supported by this archive.</p>}
          {proxySource && !proxyAllowed && <p className="form-error">Enable {proxySource} prices in Data source, or select a native {contract} archive.</p>}
          {restoreIssue && <p className="form-error" role="alert">{restoreIssue}{' '}
            {dataset && !testAfter && <button type="button" className="btn-link" onClick={() => setRestoreIssue('')}>
              Use current archive and available months
            </button>}
          </p>}
          {testAfter && !selectableMonths.length && <p className="panel-sub">No later months are available in this archive. Choose a tuning run that ends earlier.</p>}
          <RunnerSection id="months" title={testAfter ? 'Test months' : 'Months'} shown={contractPanel === 'months'}>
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
                        disabled={months.length >= MAX_MONTHS && !isAllDatasetSelected}
                        onClick={() => addMonths(selectableMonths)}
                      >
                        All dataset ({Math.min(selectableMonths.length, MAX_MONTHS)} mo)
                      </button>
                    )}
                    {selectableMonths.length > 36 && (
                      <button
                        type="button"
                        className={`mini-chip${isLatestSelected ? ' mini-chip-active' : ''}`}
                        disabled={months.length >= MAX_MONTHS && !isLatestSelected}
                        title="Add the latest 36 available months"
                        onClick={() => addMonths(latestMonths)}
                      >
                        Last 3 yrs
                      </button>
                    )}
                    <button
                      type="button"
                      className={`mini-chip${isFullYearSelected ? ' mini-chip-active' : ''}`}
                      disabled={!currentYearSelectable.length || wouldExceedCap}
                      onClick={toggleCurrentYear}
                    >
                      {isFullYearSelected ? 'Remove' : 'Add'} {currentYear}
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
                  const tooEarly = !!testAfter && key <= testAfter
                  const unavailable = !coverage || coverage === 'outside-range' || tooEarly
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
                        tooEarly ? `${label} ${currentYear} — falls within or before the tuning period`
                          : unavailable
                            ? `${label} ${currentYear} — unavailable (no data in archive)`
                            : atCap
                              ? `Max ${MAX_MONTHS} months per run — deselect a month to add another`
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
                  Use <strong>Add</strong> or <strong>Remove</strong> to change the displayed year’s selection while keeping your other years.
                  Click individual months to toggle them, or <strong>Shift+click</strong> for a range. An amber dot marks partial coverage.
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
                </div>
              )
            )}
          </RunnerSection>
        </div>

        {edits && <aside className="htf-edits" aria-live="polite">
          <strong>{edits.length === 0 ? 'Original settings' : edits.length === 1 ? 'One change' : edits.length + ' changes'}</strong>
          <span>{edits.length ? edits.join(' · ') : 'This rerun matches the original configuration.'}</span>
          {edits.length > 0 && preset && <button type="button" className="btn btn-ghost btn-xs"
            onClick={() => { hydrateSettings(preset.request.settings); setMonths(preset.request.months); setDatasetId(preset.request.datasetId) }}>Restore original</button>}
        </aside>}
        {!testAfter && (quadrant ? <>
          <section className="runner-section">
            <div className="runner-section-title">Rejection wick</div>
            <div className="runner-grid">
              <RunnerChoices label="Wick timeframe" value={String(quadrant.keyMinutes)} disabled={!!testAfter}
                choices={[[ '240', '4-hour' ], [ '1440', 'Daily' ]]}
                choose={value => setProfile({ ...quadrant, keyMinutes: Number(value) })} />
            </div>
            <p className="field-hint">Wick only · Lower band 0.21–0.38 · Upper band 0.62–0.79 · 09:30–11:30 New York</p>
          </section>
          <section className="runner-section">
            <div className="runner-section-title">Confirmation &amp; target</div>
            <div className="runner-grid">
              <RunnerChoices label="Confirmation candle" value={quadrantInterval} disabled={!!testAfter}
                choices={[[ '15s', '15s' ], [ '30s', '30s' ], [ '1m', '1m' ]]}
                choose={interval => setProfile({ ...quadrant, entryMinutes: interval === '15s' ? 0.25 : interval === '30s' ? 0.5 : 1 })} />
              <div className="field" role="group" aria-label="Entry confirmations">
                <span>Entry confirmations</span>
                <div className="runner-choice-buttons">
                  {([['useMss', 'MSS'], ['useCisd', 'CISD'], ['useIfvg', 'IFVG']] as const).map(([key, label]) =>
                    <button key={key} type="button" className="runner-choice" aria-pressed={quadrant[key]} disabled={!!testAfter}
                      onClick={() => setProfile({ ...quadrant, [key]: !quadrant[key] })}>{label}</button>)}
                </div>
              </div>
              <RunnerChoices label="Confirmations required" value={quadrant.confirmationMode} disabled={!!testAfter}
                choices={[[ 'any', 'Any selected' ], [ 'two', 'At least two' ], [ 'all', 'All three' ]]}
                choose={confirmationMode => setProfile({
                  ...quadrant, confirmationMode,
                  ...(confirmationMode === 'all' ? { useMss: true, useCisd: true, useIfvg: true } : {}),
                })} />
              <RunnerChoices label="Target" value={quadrant.quadrantTarget} disabled={!!testAfter}
                choices={[[ '2r', '2R' ], [ '3r', '3R' ], [ 'opposite', 'Opposite quadrant' ]]}
                choose={quadrantTarget => setProfile({ ...quadrant, quadrantTarget })} />
            </div>
            {!quadrantValid && <p className="form-error" role="alert">Select enough signals for the required confirmation count.</p>}
            <p className="field-hint">Displacement required. Stop one tick beyond the confirmation swing. Exit by the cash close.</p>
          </section>
          {!testAfter && <details className="runner-section desk-details htf-advanced">
            <summary>Advanced · Wick size, displacement, risk &amp; costs</summary>
            <div className="runner-grid">
              <RunnerChoices label="Direction" value={quadrant.direction}
                choices={[[ 'both', 'Both' ], [ 'long_only', 'Long' ], [ 'short_only', 'Short' ]]}
                choose={direction => setProfile({ ...quadrant, direction })} />
              <label className="field">Minimum wick (% of candle)
                <input required type="number" min="1" max="100" value={Number.isNaN(quadrant.minWickPct) ? '' : quadrant.minWickPct}
                  onChange={e => setProfile({ ...quadrant, minWickPct: e.currentTarget.valueAsNumber })} />
              </label>
              <label className="field">Minimum wick length (points)
                <input required type="number" min="0.25" max="10000" step="any" value={Number.isNaN(quadrant.minWickPoints) ? '' : quadrant.minWickPoints}
                  onChange={e => setProfile({ ...quadrant, minWickPoints: e.currentTarget.valueAsNumber })} />
              </label>
              <label className="field">Minimum signal body (% of candle)
                <input required type="number" min="1" max="100" value={Number.isNaN(quadrant.displacementBodyPct) ? '' : quadrant.displacementBodyPct}
                  onChange={e => setProfile({ ...quadrant, displacementBodyPct: e.currentTarget.valueAsNumber })} />
                <span className="field-hint">At 60%, the candle body must fill at least 60% of its high-to-low range.</span>
              </label>
              <label className="field">Minimum signal body vs. recent candles (×)
                <input required type="number" min="0" max="10" step="any" value={Number.isNaN(quadrant.displacementMultiple) ? '' : quadrant.displacementMultiple}
                  onChange={e => setProfile({ ...quadrant, displacementMultiple: e.currentTarget.valueAsNumber })} />
                <span className="field-hint">1.25× means 25% larger than the average body of the last 10 candles.</span>
              </label>
            </div>
            {executionControls}
          </details>}
        </> : proposed && <HtfControls key={preset?.batchId ?? newSetupNumber} value={proposed} change={setProfile} frozen={!!testAfter}>
          {executionControls}
        </HtfControls>)}
        {testAfter ? <div className="runner-section">
          <div className="runner-section-title">Frozen settings</div>
          {htfPivot && <span className="panel-sub">{htfPivotSummary}</span>}
          {asiaLondon && <span className="panel-sub">{asiaLondonSummary}</span>}
          {macro && <span className="panel-sub">{macroSummary}</span>}
          {!htf && !macro && !asiaLondon && !htfPivot && <><span className="panel-sub">{triggerOverview} · {entryStart}–{entryEnd} NY · Exit {timedExit} NY</span>
          <span className="panel-sub">{stopOverview} · {targetOverview} · {guardOverview}</span></>}
          <span className="panel-sub">{sizingOverview} · {formatUsd(Number(feeUsd))} fee/side · {slippageTicks}t slip/side</span>
          {!htf && !macro && !asiaLondon && !htfPivot && <span className="panel-sub">Indicators · {indicatorOverview}</span>}
        </div> : htfPivot ? <>
          <section className="runner-section">
            <div className="runner-section-title">1. Higher-timeframe structure &amp; Fibonacci zone</div>
            <div className="runner-grid">
              <RunnerChoices<'240' | '1440'>
                label="HTF directional bias timeframe"
                value={String(htfPivot.htfMinutes) as '240' | '1440'}
                choices={[['240', '4-Hour (H4)'], ['1440', 'Daily (1D)']]}
                choose={val => setHtfPivotProfile({ ...htfPivot, htfMinutes: val === '1440' ? 1440 : 240 })}
              />
              <label className="field">
                HTF swing strength (bars each side)
                <input type="number" min="1" max="5" step="1" required
                  value={Number.isNaN(htfPivot.htfSwingStrength) ? '' : htfPivot.htfSwingStrength}
                  onChange={e => setHtfPivotProfile({ ...htfPivot, htfSwingStrength: Math.max(1, Math.min(5, Number(e.target.value) || 2)) })} />
                <span className="field-hint">Strict {htfPivot.htfMinutes === 240 ? 'H4' : 'Daily'} swing BOS sets bias &amp; active impulse leg</span>
              </label>
              <RunnerChoices<'off' | 'on'>
                label="Fibonacci retracement filter"
                value={htfPivot.requireFib ? 'on' : 'off'}
                choices={[['off', 'Off (Weekly Pivot only)'], ['on', 'Require Fib zone']]}
                choose={val => setHtfPivotProfile({ ...htfPivot, requireFib: val === 'on' })}
              />
              {htfPivot.requireFib && (
                <div className="field runner-choice-field" role="group" aria-label="Fibonacci retracement presets">
                  <span>Fib retracement zone (%)</span>
                  <div className="runner-choice-buttons">
                    <button type="button" className="runner-choice"
                      aria-pressed={htfPivot.fibMinPct === 62 && htfPivot.fibMaxPct === 79}
                      onClick={() => setHtfPivotProfile({ ...htfPivot, fibMinPct: 62, fibMaxPct: 79 })}>62%–79% (Core)</button>
                    <button type="button" className="runner-choice"
                      aria-pressed={htfPivot.fibMinPct === 50 && htfPivot.fibMaxPct === 79}
                      onClick={() => setHtfPivotProfile({ ...htfPivot, fibMinPct: 50, fibMaxPct: 79 })}>50%–79% (Wide)</button>
                  </div>
                  <div style={{ display: 'flex', gap: 8, marginTop: 6 }}>
                    <input type="number" aria-label="Fib min %" min="25" max="85" step="1" style={{ width: 82 }}
                      value={Number.isNaN(htfPivot.fibMinPct) ? '' : htfPivot.fibMinPct}
                      onChange={e => setHtfPivotProfile({ ...htfPivot, fibMinPct: Number(e.target.value) })} />
                    <span style={{ alignSelf: 'center', opacity: 0.65 }}>to</span>
                    <input type="number" aria-label="Fib max %" min="50" max="95" step="1" style={{ width: 82 }}
                      value={Number.isNaN(htfPivot.fibMaxPct) ? '' : htfPivot.fibMaxPct}
                      onChange={e => setHtfPivotProfile({ ...htfPivot, fibMaxPct: Number(e.target.value) })} />
                  </div>
                  {invalidHtfPivotFib && <span className="form-error">Min % must be below Max %.</span>}
                </div>
              )}
              <RunnerChoices<DirectionFilter>
                label="Direction"
                value={htfPivot.direction}
                choices={[['both', 'Both'], ['long_only', 'Long only'], ['short_only', 'Short only']]}
                choose={direction => setHtfPivotProfile({ ...htfPivot, direction })}
              />
            </div>
          </section>

          <section className="runner-section">
            <div className="runner-section-title">2. Weekly Pivots (P, S1–S3, R1–R3) &amp; mandatory M15 MSS</div>
            <div className="runner-grid">
              <RunnerChoices<HtfPivotReactionMode>
                label="Weekly pivot reaction"
                value={htfPivot.pivotReaction}
                choices={[['both', 'Rejection or Acceptance'], ['rejection', 'Rejection only'], ['acceptance', 'Acceptance only']]}
                choose={pivotReaction => setHtfPivotProfile({ ...htfPivot, pivotReaction })}
              />
              <label className="field">
                M15 MSS pivot length (bars each side)
                <input type="number" min="1" max="10" step="1" required
                  value={Number.isNaN(htfPivot.m15PivotLength) ? '' : htfPivot.m15PivotLength}
                  onChange={e => setHtfPivotProfile({ ...htfPivot, m15PivotLength: Math.max(1, Math.min(10, Number(e.target.value) || 2)) })} />
                <span className="field-hint">Mandatory M15 candle close beyond confirmed M15 swing</span>
              </label>
              <label className="field">
                Confluence window (M15 bars)
                <input type="number" min="2" max="48" step="1" required
                  value={Number.isNaN(htfPivot.pivotLookbackBars) ? '' : htfPivot.pivotLookbackBars}
                  onChange={e => setHtfPivotProfile({ ...htfPivot, pivotLookbackBars: Math.max(2, Math.min(48, Number(e.target.value) || 12)) })} />
                <span className="field-hint">Max bars between pivot reaction &amp; M15 MSS (12 = 3h)</span>
              </label>
              <RunnerChoices<'next_open' | 'retrace_limit'>
                label="Entry after M15 MSS"
                value={htfPivot.entryMode ?? 'next_open'}
                choices={[['next_open', 'Next M15 open'], ['retrace_limit', 'Retrace 25–50% limit']]}
                choose={entryMode => setHtfPivotProfile({ ...htfPivot, entryMode })}
              />
              {(htfPivot.entryMode ?? 'next_open') === 'retrace_limit' && <>
                <div className="field runner-choice-field" role="group" aria-label="MSS retracement depth">
                  <span>Retracement of MSS structure (%)</span>
                  <div className="runner-choice-buttons">
                    {([25, 38, 50] as const).map((pct) => (
                      <button key={pct} type="button" className="runner-choice"
                        aria-pressed={(htfPivot.retracePct ?? 38) === pct}
                        onClick={() => setHtfPivotProfile({ ...htfPivot, retracePct: pct })}>
                        {pct}%{pct === 38 ? ' (Mid)' : ''}
                      </button>
                    ))}
                    <input type="number" aria-label="Custom retracement %" min="10" max="75" step="1" style={{ width: 78 }}
                      value={Number.isNaN(htfPivot.retracePct ?? 38) ? '' : (htfPivot.retracePct ?? 38)}
                      onChange={e => setHtfPivotProfile({ ...htfPivot, retracePct: Math.max(10, Math.min(75, Number(e.target.value) || 38)) })} />
                  </div>
                  <span className="field-hint">Resting limit at {htfPivot.retracePct ?? 38}% pullback of the M15 MSS leg (swing → MSS high/low)</span>
                </div>
                <label className="field">
                  Max wait for pullback (M15 bars)
                  <input type="number" min="1" max="32" step="1" required
                    value={Number.isNaN(htfPivot.retraceMaxBars ?? 8) ? '' : (htfPivot.retraceMaxBars ?? 8)}
                    onChange={e => setHtfPivotProfile({ ...htfPivot, retraceMaxBars: Math.max(1, Math.min(32, Number(e.target.value) || 8)) })} />
                  <span className="field-hint">Cancels limit if price hits target/stop first or doesn’t pull back within {htfPivot.retraceMaxBars ?? 8} bars</span>
                </label>
              </>}
            </div>
            <p className="field-hint">
              Rejection = wick/test within 0.25× M15 ATR of a weekly pivot + M15 close away on bias side. Acceptance = 2 consecutive M15 closes holding beyond a broken weekly pivot.
            </p>
          </section>

          <section className="runner-section">
            <div className="runner-section-title">3. Stop-loss, liquidity targets &amp; holding</div>
            <div className="runner-grid">
              <label className="field">
                SL pivot snap threshold (%)
                <input type="number" min="0" max="100" step="5" required
                  value={Number.isNaN(htfPivot.pivotSnapPct) ? '' : htfPivot.pivotSnapPct}
                  onChange={e => setHtfPivotProfile({ ...htfPivot, pivotSnapPct: Math.max(0, Math.min(100, Number(e.target.value) || 0)) })} />
                <span className="field-hint">If a weekly pivot sits beyond the M15 swing within {htfPivot.pivotSnapPct}% of swing SL, snap SL to the exact pivot (zero extra buffer)</span>
              </label>
              <label className="field">
                M15 swing stop buffer ({isSpotContract(contract) ? 'pips' : 'ticks'})
                <input type="number" min="0" max="200" step="1" required
                  value={Number.isNaN(htfPivot.stopBufferTicks) ? '' : htfPivot.stopBufferTicks}
                  onChange={e => setHtfPivotProfile({ ...htfPivot, stopBufferTicks: Math.max(0, Math.min(200, Number(e.target.value) || 0)) })} />
                <span className="field-hint">Applied only when SL uses the M15 swing (never added beyond a snapped weekly pivot)</span>
              </label>
              <RunnerChoices<HtfPivotTargetMode>
                label="Take-profit target pool"
                value={htfPivot.targetMode}
                choices={[
                  ['nearest', 'Nearest liquidity / pivot'],
                  ['next_pivot', 'Next Weekly Pivot'],
                  ['prior_day', 'PDH / PDL'],
                  ['prior_week', 'PWH / PWL'],
                  ['htf_swing', `${htfPivot.htfMinutes === 240 ? 'H4' : '1D'} Swing`],
                ]}
                choose={targetMode => setHtfPivotProfile({ ...htfPivot, targetMode })}
              />
              <label className="field">
                Minimum R:R filter
                <input type="number" min="0.5" max="10" step="0.1" required
                  value={Number.isNaN(htfPivot.minRewardRisk) ? '' : htfPivot.minRewardRisk}
                  onChange={e => setHtfPivotProfile({ ...htfPivot, minRewardRisk: Math.max(0.5, Math.min(10, Number(e.target.value) || 1.5)) })} />
                <span className="field-hint">Skips setups if no target in the pool meets ≥ {htfPivot.minRewardRisk}R</span>
              </label>
              <div className="field runner-choice-field" role="group" aria-label="Move stop to break-even">
                <span>Move stop to break-even (R)</span>
                <div className="runner-choice-buttons">
                  <button type="button" className="runner-choice"
                    aria-pressed={htfPivot.breakevenAtR == null}
                    onClick={() => setHtfPivotProfile({ ...htfPivot, breakevenAtR: null })}>Off</button>
                  <button type="button" className="runner-choice"
                    aria-pressed={htfPivot.breakevenAtR === 1}
                    onClick={() => setHtfPivotProfile({ ...htfPivot, breakevenAtR: 1 })}>1:1 (1R)</button>
                  <button type="button" className="runner-choice"
                    aria-pressed={htfPivot.breakevenAtR === 2}
                    onClick={() => setHtfPivotProfile({ ...htfPivot, breakevenAtR: 2 })}>1:2 (2R)</button>
                  <input type="number" aria-label="Custom break-even R" min="0.25" max="10" step="any" placeholder="Custom R" style={{ width: 92 }}
                    value={htfPivot.breakevenAtR == null ? '' : String(htfPivot.breakevenAtR)}
                    onChange={e => {
                      const raw = e.target.value.trim()
                      setHtfPivotProfile({ ...htfPivot, breakevenAtR: raw === '' ? null : Number(raw) })
                    }} />
                </div>
                {invalidHtfPivotBe && <span className="form-error">Enter a positive R value (≤ 10).</span>}
              </div>
              <RunnerChoices<HtfPivotHoldMode>
                label="Holding window"
                value={htfPivot.holdMode}
                choices={[['overnight_flat_weekend', 'Overnight · Flat weekend'], ['intraday_cash', 'Intraday · 16:00 NY']]}
                choose={holdMode => setHtfPivotProfile({ ...htfPivot, holdMode })}
              />
              {htfPivot.holdMode === 'overnight_flat_weekend' && (
                <label className="field">
                  Max hold (sessions)
                  <input type="number" min="1" max="10" step="1" required
                    value={Number.isNaN(htfPivot.maxSessions) ? '' : htfPivot.maxSessions}
                    onChange={e => setHtfPivotProfile({ ...htfPivot, maxSessions: Math.max(1, Math.min(10, Number(e.target.value) || 5)) })} />
                  <span className="field-hint">Always closes flat before Friday close / quarterly roll</span>
                </label>
              )}
            </div>
          </section>

          <details className="runner-section desk-details htf-advanced">
            <summary>Advanced · Risk sizing, cap &amp; costs</summary>
            {executionControls}
          </details>
        </> : asiaLondon ? <>
          <section className="runner-section">
            <div className="runner-section-title">Sessions &amp; timezone</div>
            <div className="runner-grid">
              <label className="field">
                Session timezone
                <select
                  value={['America/New_York', 'Europe/London', 'UTC', 'America/Chicago'].includes(asiaLondon.sessionTimezone) ? asiaLondon.sessionTimezone : '__custom__'}
                  onChange={e => {
                    if (e.target.value !== '__custom__') {
                      setAsiaLondonProfile({ ...asiaLondon, sessionTimezone: e.target.value })
                    }
                  }}
                >
                  <option value="America/New_York">America/New_York (NY)</option>
                  <option value="Europe/London">Europe/London (UK)</option>
                  <option value="UTC">UTC</option>
                  <option value="America/Chicago">America/Chicago (CME)</option>
                </select>
              </label>
              <label className="field">
                Asia start
                <input type="time" required value={asiaLondon.asiaStart}
                  onChange={e => setAsiaLondonProfile({ ...asiaLondon, asiaStart: e.target.value })} />
                <span className="field-hint">Times &gt; Asia end start on the prior evening</span>
              </label>
              <label className="field">
                Asia end
                <input type="time" required value={asiaLondon.asiaEnd}
                  onChange={e => setAsiaLondonProfile({ ...asiaLondon, asiaEnd: e.target.value })} />
              </label>
              <label className="field">
                London Killzone start
                <input type="time" required value={asiaLondon.londonStart}
                  onChange={e => setAsiaLondonProfile({ ...asiaLondon, londonStart: e.target.value })} />
              </label>
              <label className="field">
                London Killzone end
                <input type="time" required value={asiaLondon.londonEnd}
                  onChange={e => setAsiaLondonProfile({ ...asiaLondon, londonEnd: e.target.value })} />
              </label>
              <label className="field">
                Timed exit cutoff
                <input type="time" required value={asiaLondon.timedExit}
                  onChange={e => setAsiaLondonProfile({ ...asiaLondon, timedExit: e.target.value })} />
                <span className="field-hint">Default 16:00 cash close</span>
              </label>
            </div>
            <p className="field-hint">
              Tracks absolute Asia High &amp; Low ({asiaLondon.asiaStart}–{asiaLondon.asiaEnd}). First London sweep locks directional bias and continuously tracks the sweep wick as the stop extreme.
            </p>
          </section>

          <section className="runner-section">
            <div className="runner-section-title">1-minute entry confirmation, ES SMT &amp; take profit</div>
            <div className="runner-grid">
              <div className="field runner-choice-field" role="group" aria-label="Entry confirmations (1m candle close)">
                <span>Entry confirmations (1m close — select 1, 2, or all 3)</span>
                <div className="runner-choice-buttons">
                  {([
                    ['useMss', 'MSS (Swing Pivot)', asiaLondonUseMss],
                    ['useIfvg', 'IFVG (Inverse FVG)', asiaLondonUseIfvg],
                    ['useCisd', 'CISD (Expansion Open)', asiaLondonUseCisd],
                  ] as const).map(([key, label, active]) => (
                    <button
                      key={key}
                      type="button"
                      className="runner-choice"
                      aria-pressed={active}
                      onClick={() => {
                        const next = {
                          ...asiaLondon,
                          useMss: asiaLondonUseMss,
                          useIfvg: asiaLondonUseIfvg,
                          useCisd: asiaLondonUseCisd,
                          [key]: !active,
                        }
                        const count = Number(next.useMss) + Number(next.useIfvg) + Number(next.useCisd)
                        if (count === 0) return // keep at least 1 selected
                        const nextMode = next.confirmationMode === 'two' && count < 2 ? 'any' : (next.confirmationMode ?? 'any')
                        setAsiaLondonProfile({
                          ...next,
                          confirmationMode: nextMode,
                          entryConfirmation: next.useMss ? 'mss' : next.useIfvg ? 'ifvg' : 'cisd',
                        })
                      }}
                    >
                      {label}
                    </button>
                  ))}
                </div>
                <span className="field-hint">Select multiple to test which signal or combination has the strongest win rate in Results.</span>
              </div>

              {asiaLondonEnabledList.length >= 2 && (
                <RunnerChoices<'any' | 'two' | 'all'>
                  label="Confirmation match rule"
                  value={asiaLondonConfMode}
                  choices={[
                    ['any', 'Any selected'],
                    ...(asiaLondonEnabledList.length === 3 ? [['two', 'At least 2'] as const] : []),
                    ['all', `All ${asiaLondonEnabledList.length} selected`],
                  ]}
                  choose={confirmationMode => setAsiaLondonProfile({ ...asiaLondon, confirmationMode })}
                />
              )}

              <RunnerChoices<'off' | 'on'>
                label="ES SMT (Simultaneous ES 1m MSS)"
                value={asiaLondon.esSmtConfirm ? 'on' : 'off'}
                choices={[['off', 'Off'], ['on', 'Require ES 1m MSS']]}
                disabled={isSpotContract(contract)}
                choose={val => setAsiaLondonProfile({ ...asiaLondon, esSmtConfirm: val === 'on' })}
              />

              {(asiaLondonUseMss || asiaLondon.esSmtConfirm) && (
                <label className="field">
                  Swing pivot length (bars each side)
                  <input type="number" min="1" max="20" step="1" required
                    value={Number.isNaN(asiaLondon.pivotLength) ? '' : asiaLondon.pivotLength}
                    onChange={e => setAsiaLondonProfile({ ...asiaLondon, pivotLength: Math.max(1, Math.min(20, Number(e.target.value) || 3)) })} />
                  <span className="field-hint">Confirmed strictly after {asiaLondon.pivotLength} right-hand 1m candles close (used for NQ{asiaLondon.esSmtConfirm ? ' & ES' : ''})</span>
                </label>
              )}
              {asiaLondonUseIfvg && (
                <label className="field">
                  Opposing FVG lookback (1m bars)
                  <input type="number" min="1" max="60" step="1" required
                    value={Number.isNaN(asiaLondon.ifvgLookback) ? '' : asiaLondon.ifvgLookback}
                    onChange={e => setAsiaLondonProfile({ ...asiaLondon, ifvgLookback: Math.max(1, Math.min(60, Number(e.target.value) || 10)) })} />
                  <span className="field-hint">Closes through the far edge of an opposing FVG formed within the last {asiaLondon.ifvgLookback} bars</span>
                </label>
              )}
              <RunnerChoices<AsiaLondonTpMode>
                label="Take profit model"
                value={asiaLondon.tpMode}
                choices={[['1:2', '1:2 RR (100%)'], ['1:3', '1:3 RR (100%)'], ['both_50_50', 'Both (50/50 Split)']]}
                choose={tpMode => {
                  const nextMax = tpMode === '1:2' ? 2 : 3
                  const nextBe = asiaLondon.breakevenAtR != null && asiaLondon.breakevenAtR >= nextMax ? null : asiaLondon.breakevenAtR
                  setAsiaLondonProfile({ ...asiaLondon, tpMode, breakevenAtR: nextBe })
                }}
              />
              <div className="field runner-choice-field" role="group" aria-label="Move stop to break-even">
                <span>Move stop to break-even (R)</span>
                <div className="runner-choice-buttons">
                  <button
                    type="button"
                    className="runner-choice"
                    aria-pressed={asiaLondon.breakevenAtR == null}
                    onClick={() => setAsiaLondonProfile({ ...asiaLondon, breakevenAtR: null })}
                  >Off</button>
                  <button
                    type="button"
                    className="runner-choice"
                    aria-pressed={asiaLondon.breakevenAtR === 1}
                    onClick={() => setAsiaLondonProfile({ ...asiaLondon, breakevenAtR: 1 })}
                  >1:1 (1R)</button>
                  <button
                    type="button"
                    className="runner-choice"
                    aria-pressed={asiaLondon.breakevenAtR === 2}
                    disabled={asiaLondon.tpMode === '1:2'}
                    title={asiaLondon.tpMode === '1:2' ? 'Requires 1:3 or Both (50/50 Split) take profit' : 'Move runner stop to entry once 1:2 RR is reached'}
                    onClick={() => setAsiaLondonProfile({ ...asiaLondon, breakevenAtR: 2 })}
                  >1:2 (2R)</button>
                  <input
                    type="number"
                    aria-label="Custom break-even R"
                    min="0.25"
                    max={asiaLondonMaxR - 0.05}
                    step="any"
                    placeholder="Custom R"
                    style={{ width: 96 }}
                    value={asiaLondon.breakevenAtR == null ? '' : String(asiaLondon.breakevenAtR)}
                    onChange={e => {
                      const raw = e.target.value.trim()
                      setAsiaLondonProfile({ ...asiaLondon, breakevenAtR: raw === '' ? null : Number(raw) })
                    }}
                  />
                </div>
                <span className={invalidAsiaLondonBe ? 'form-error' : 'field-hint'}>
                  {invalidAsiaLondonBe
                    ? `Enter an R value above 0 and below ${asiaLondonMaxR}R.`
                    : asiaLondon.breakevenAtR == null
                      ? 'Off — stop stays at the sweep extreme until TP or SL.'
                      : asiaLondon.tpMode === 'both_50_50' && asiaLondon.breakevenAtR === 2
                        ? 'Closes 50% at 1:2 RR and moves the remaining 50% runner stop to entry.'
                        : `Moves stop to entry on the next bar after reaching ${asiaLondon.breakevenAtR}R.`}
                </span>
              </div>
              <label className="field">
                Stop loss buffer (ticks)
                <input type="number" min="0" max="200" step="1" required
                  value={Number.isNaN(asiaLondon.stopBufferTicks) ? '' : asiaLondon.stopBufferTicks}
                  onChange={e => setAsiaLondonProfile({ ...asiaLondon, stopBufferTicks: Math.max(0, Math.min(200, Number(e.target.value) || 0)) })} />
                <span className="field-hint">Added beyond the tracked sweep extreme wick (1 tick = 0.25 pt)</span>
              </label>
              <RunnerChoices<DirectionFilter>
                label="Direction"
                value={asiaLondon.direction}
                choices={[['both', 'Both'], ['long_only', 'Long only'], ['short_only', 'Short only']]}
                choose={direction => setAsiaLondonProfile({ ...asiaLondon, direction })}
              />
              <label className="runner-proxy">
                <input type="checkbox" checked={asiaLondon.oneTradePerSession}
                  onChange={e => setAsiaLondonProfile({ ...asiaLondon, oneTradePerSession: e.target.checked })} />
                Limit execution to 1 trade per London session
              </label>
            </div>
            <p className="field-hint">
              {asiaLondon.esSmtConfirm
                ? 'ES SMT enabled: trade only triggers when ES also closes beyond its own confirmed 1-minute swing pivot on the exact same candle.'
                : 'Every enabled confirmation requires a completed 1-minute candle close; entries execute on the next 1-minute candle open.'}
            </p>
          </section>

          <details className="runner-section desk-details htf-advanced">
            <summary>Advanced · Risk sizing, contract cap &amp; costs</summary>
            {executionControls}
          </details>
        </> : macro ? <section className="runner-section">
          <div className="runner-section-title">Sweep &amp; entry</div>
          <div className="runner-grid">
            <RunnerChoices<MacroSettings['macroStart']> label="Entry window (New York)" value={macro.macroStart}
              choices={[
                ...(isSmt ? [['09:30', '09:30–14:00'] as const] : []),
                ...macroChoices,
                ...(strategy.defaultMacro?.dayAnchor ? [['both', 'Both macros'] as const] : []),
              ]}
              choose={macroStart => setMacroProfile({ ...macro, macroStart })} />
            {isSmt ? <>
              <RunnerChoices<'required' | 'off'> label="ES / NQ divergence" value={macro.smtMode ?? 'required'}
                choices={[[ 'required', 'Require SMT' ], [ 'off', 'SMT off' ]]}
                choose={smtMode => setMacroProfile({ ...macro, smtMode })} />
              <RunnerChoices<'displacement_fvg_retest' | 'fvg_retest' | 'pullback_fvg_retest'> label="1-minute market structure"
                value={displacementMacro ? 'displacement_fvg_retest' : strictMacro ? 'pullback_fvg_retest' : 'fvg_retest'}
                choices={[[ 'displacement_fvg_retest', 'Displacement MSS' ], [ 'fvg_retest', 'Classic MSS' ], [ 'pullback_fvg_retest', 'Pullback MSS' ]]}
                choose={entryModel => setMacroProfile({ ...macro, entryModel })} />
              </> : <RunnerChoices label="MSS candle" value={String(macro.triggerSeconds)} choices={[[ '15', '15s' ], [ '30', '30s' ], [ '60', '1m' ]]}
                choose={value => setMacroProfile({ ...macro, triggerSeconds: value === '15' ? 15 : value === '30' ? 30 : 60 })} />}
            <RunnerChoices label="Target" value={String(macro.targetR)} choices={[[ '2', '2R' ], [ '3', '3R' ]]}
              choose={value => setMacroProfile({ ...macro, targetR: value === '3' ? 3 : 2 })} />
            {supportsMacroBreakeven && <label className="field">Move stop to break-even at (R)
              <input type="number" step="any" inputMode="decimal" placeholder="Off" value={macroBreakeven}
                aria-invalid={!!invalidMacroBreakeven} aria-describedby="macro-breakeven-hint"
                onChange={event => setMacroBreakeven(event.target.value)} />
              <span id="macro-breakeven-hint" className={invalidMacroBreakeven ? 'form-error' : 'field-hint'}>
                {invalidMacroBreakeven ? `Enter a value above 0 and below the ${macro.targetR}R target.` : 'Example 1R or 2R. Leave blank for off.'}
              </span>
            </label>}
          </div>
          {isSmt && <p className="field-hint">Running highs and lows start at {macro.dayAnchor === '00:00' ? '00:00 NY (midnight)' : '20:00 NY the previous evening'}.</p>}
          {isSmt && (macro.dayAnchor !== '00:00' || macro.macroSchedule !== 'extended') &&
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => setMacroProfile({
              ...macro, dayAnchor: '00:00', macroSchedule: 'extended',
              macroStart: macro.macroStart === '09:50' ? '09:45' : macro.macroStart === '10:50' ? '10:45' : macro.macroStart,
            })}>Use midnight range and 30-minute macros</button>}
          {isSmt && <p className="field-hint">Require SMT when one market sweeps its running high or low and the other holds the corresponding side in the same minute. SMT off allows either or both to sweep.</p>}
          <p className="field-hint">{displacementMacro
            ? 'After the sweep minute closes, a candle body must cross the last confirmed swing wick and form the middle candle of an FVG. Enter on the first later tap inside the selected window.'
            : strictMacro
            ? 'After the sweep, wait for a pullback swing. A candle body must break its wick level with an FVG spanning the break. Enter on the gap retest.'
            : fvgMacro
            ? 'Wait for a close through the last confirmed swing with a directional FVG, then enter on the first tap inside the selected window.'
            : macro.dayAnchor === 'futures'
              ? 'Saved setup uses the 18:00 NY overnight anchor.'
              : 'Saved setup uses the 09:30 NY cash open.'}</p>
          {!oldMacroEngine && !strictMacro && (supportsStrictMacro || !fvgMacro) && <button type="button" className="btn btn-ghost btn-sm"
            onClick={() => {
              setMacroProfile({ ...macro, dayAnchor: '20:00', entryModel: supportsStrictMacro ? 'pullback_fvg_retest' : 'fvg_retest', sizingMode: 'risk_percent',
                riskPercent: 1, londonStart: null, londonEnd: null, asiaStart: null, asiaEnd: null })
              setSizingMode('risk_percent')
              setRiskPercent('1')
            }}>{supportsStrictMacro ? 'Use confirmed pullback swing' : 'Use 20:00 range, FVG retest and 1% risk'}</button>}
          {fvgMacro && <div className="runner-grid">
            <label className="field">Account size (USD)<input type="number" min="100" max="100000000" step="1" required
              value={accountSizeUsd} onChange={event => setAccountSizeUsd(event.target.value)} /></label>
            <div><strong>{formatUsd(Number(accountSizeUsd) / 100)}</strong><p className="field-hint">1% planned risk per trade</p></div>
          </div>}
          <p className="field-hint">{isSmt
            ? 'Stop one tick beyond the NQ wick in the sweep minute. The 1% risk budget sets whole contracts after costs.'
            : `${fvgMacro ? 'Whole contracts sized from the stop and costs.' : 'One contract per macro.'} Stop one tick beyond the sweep.`} Time exit 16:00 NY.</p>
          <details className="htf-advanced">
            <summary>{fvgMacro ? 'Costs' : 'London, Asia & costs'}</summary>
            {!fvgMacro && <><div className="runner-grid">
              <label className="field">London start ({macro.londonTimezone === 'America/New_York' ? 'NY' : macro.londonTimezone})<input type="time" value={macro.londonStart ?? ''} required={!!macro.londonEnd}
                onChange={event => setMacroProfile({ ...macro, londonStart: event.target.value || null })} /></label>
              <label className="field">London end ({macro.londonTimezone === 'America/New_York' ? 'NY' : macro.londonTimezone})<input type="time" value={macro.londonEnd ?? ''} required={!!macro.londonStart}
                onChange={event => setMacroProfile({ ...macro, londonEnd: event.target.value || null })} /></label>
              {(macro.londonTimezone !== 'America/New_York' || macro.londonStart !== '02:00' || macro.londonEnd !== '07:00') &&
                <button type="button" className="btn btn-ghost btn-sm"
                  onClick={() => setMacroProfile({ ...macro, londonStart: '02:00', londonEnd: '07:00', londonTimezone: 'America/New_York' })}>
                  Use 02:00–07:00 NY
                </button>}
              {strategy.defaultMacro?.dayAnchor && <><label className="field">Asia start (NY)<input type="time" value={macro.asiaStart ?? ''} required={!!macro.asiaEnd}
                onChange={event => setMacroProfile({ ...macro, asiaStart: event.target.value || null })} /></label>
              <label className="field">Asia end (NY)<input type="time" value={macro.asiaEnd ?? ''} required={!!macro.asiaStart}
                onChange={event => setMacroProfile({ ...macro, asiaEnd: event.target.value || null })} /></label></>}
            </div>
            {strategy.defaultMacro?.dayAnchor && <p className="field-hint">Evening Asia times (18:00 or later) are on the previous date. Each completed range can be used as a separate sweep level.</p>}</>}
            <div className="runner-grid">
              <label className="field">Fee per contract per side ($)<input type="number" min="0" max="100" step=".01" required value={feeUsd}
                onChange={event => setFeeUsd(event.target.value)} /></label>
              <label className="field">Slippage ticks per side<input type="number" min="0" max="40" step="1" required value={slippageTicks}
                onChange={event => setSlippageTicks(event.target.value)} /></label>
            </div>
          </details>
        </section> : !htf && <>
        <div className="runner-section">
          <div className="runner-section-title">Entry &amp; timing <span>New York time</span></div>
          <fieldset className="entry-triggers" aria-describedby={entryConfirmation === null ? 'entry-trigger-help' : undefined}>
            <legend>Entry triggers</legend>
            <div className="entry-trigger-choices">
              {ENTRY_TRIGGERS.map(([trigger, label]) => (
                <label key={trigger}>
                  <input type="checkbox" checked={selectedTriggers.includes(trigger)}
                    onChange={(event) => updateEntryTriggers(event.target.checked
                      ? [...selectedTriggers, trigger] : selectedTriggers.filter((value) => value !== trigger), Boolean(entryMode?.either))} />
                  {label}
                </label>
              ))}
            </div>
            {hasBothExtras && <div className="entry-trigger-match" role="group" aria-label="CISD and IFVG match rule">
              <label><input type="radio" name="confirmationMatch" checked={!entryMode?.either}
                onChange={() => updateEntryTriggers(selectedTriggers, false)} /> Require both</label>
              <label><input type="radio" name="confirmationMatch" checked={Boolean(entryMode?.either)}
                onChange={() => updateEntryTriggers(selectedTriggers, true)} /> Allow either</label>
            </div>}
            {entryConfirmation === null && <span id="entry-trigger-help" className="field-hint">Tick at least one entry trigger.</span>}
          </fieldset>
          <div className="runner-grid runner-timing-grid">
            <div className="field">
              <span id="trigger-interval-label">Trigger candle</span>
              <div className="seg-control runner-segments" role="group" aria-labelledby="trigger-interval-label">
                {([5, 15, 30, 60] as const).map((seconds) => <button key={seconds} type="button"
                  className={`seg-btn${triggerSeconds === seconds ? ' seg-btn-active' : ''}`} aria-pressed={triggerSeconds === seconds}
                  onClick={() => setTriggerSeconds(seconds)}>{seconds === 60 ? '1m' : `${seconds}s`}</button>)}
              </div>
            </div>
            <div className="field">
              <span id="entry-direction-label">Direction</span>
              <div className="seg-control runner-segments" role="group" aria-labelledby="entry-direction-label">
                {([['both', 'Both'], ['long_only', 'Long'], ['short_only', 'Short']] as const).map(([value, label]) =>
                  <button key={value} type="button" className={`seg-btn${direction === value ? ' seg-btn-active' : ''}`}
                    aria-pressed={direction === value} onClick={() => setDirection(value)}>{label}</button>)}
              </div>
            </div>
            <label className="field">
              Entry starts
              <input name="entryStart" type="time" min={referenceEnd} max="15:59"
                value={entryStart} onChange={(e) => setEntryStart(e.target.value)} required />
            </label>
            <label className="field">
              Entry ends
              <input name="entryEnd" type="time" min={entryStart || referenceEnd} max="16:00"
                value={entryEnd} onChange={(e) => setEntryEnd(e.target.value)} required />
            </label>
            <label className="field">
              Time exit
              <input name="timedExit" type="time" min={entryEnd || referenceEnd} max="16:00"
                value={timedExit} onChange={(e) => setTimedExit(e.target.value)} required />
            </label>
          </div>
        </div>

        <section className="runner-section" aria-label="Strategy settings">
          <div className="runner-section-switches" role="group" aria-label="Strategy settings sections">
            {advancedSections.map(([id, title]) => <button key={id} type="button" className="runner-choice"
              aria-expanded={advancedPanel === id} aria-controls={`runner-${id}`}
              onClick={() => setAdvancedPanel((panel) => panel === id ? null : id)}>{title}</button>)}
          </div>
          <RunnerSection id="rules" title="Stops & targets" shown={advancedPanel === 'rules'}
            overview={`${stopOverview} · ${targetOverview} · ${guardOverview}`}>
            <div className="row-actions" role="group" aria-label="Rule presets">
              <button type="button" className={`mini-chip${isFiftyRange ? ' mini-chip-active' : ''}`}
                disabled={busy} onClick={() => applyPreset('or_midpoint')}>50% Range Target</button>
              <button type="button" className={`mini-chip${isFixedRr ? ' mini-chip-active' : ''}`}
                disabled={busy} onClick={() => applyPreset('fixed_rr')}>Fixed 1.5R</button>
              <button type="button" className={`mini-chip${isBaseline ? ' mini-chip-active' : ''}`}
                disabled={busy} onClick={() => applyPreset('baseline')}>Fixed stop · {strategyDefaults?.stopReference}</button>
            </div>
            <div className="runner-grid">
              <RunnerChoices label="Target rule" value={targetMode} choose={handleTargetModeChange}
                choices={[["or_midpoint", 'Range %'], ["fixed_rr", 'Fixed R:R'], ["opening_open", `${referenceStart} open`],
                  ["nearest_swing", `Nearest ${triggerSeconds}s swing`]]} />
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
              <RunnerChoices label="Stop rule" value={stopMode} choose={setStopMode}
                choices={[["morning_extreme", 'Window extreme'], ["structure_swing", `Recent ${triggerSeconds}s swing`],
                  ["reference_candle", 'Fixed minute candle']]} />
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
              {stopMode === 'reference_candle' && (
                <label className="field">
                  Stop candle
                  <input name="stopReference" type="time" min={referenceStart} max="15:59"
                    value={stopReference} onChange={(e) => setStopReference(e.target.value)} required />
                </label>
              )}
              <label className="field">
                Skip move/range above (%)
                <input name="maxMovePct" type="number" min="5" max="100" step="any"
                  value={maxMovePct} onChange={(e) => setMaxMovePct(e.target.value)} placeholder="e.g. 65" />
                <span className="field-hint">Blank turns it off. Compares the {referenceStart}–{referenceEnd} net move with its range.</span>
              </label>
            </div>
            {openingPreset && <details className="desk-details">
              <summary>Additional rules from the saved run</summary>
              <dl className="rules-kv">
                <div><dt>Stop buffer</dt><dd>{openingPreset.stopBufferTicks} ticks</dd></div>
                <div><dt>Move stop to breakeven</dt><dd>{openingPreset.breakevenAtR ?? 'Off'}</dd></div>
                <div><dt>Minimum target</dt><dd>{openingPreset.minTargetPoints ?? 'Off'}</dd></div>
                <div><dt>Maximum stop</dt><dd>{openingPreset.maxStopPoints ?? 'Off'}</dd></div>
                <div><dt>Maximum stop / opening range</dt><dd>{openingPreset.maxStopRangeMultiple ?? 'Off'}</dd></div>
              </dl>
            </details>}
          </RunnerSection>
          {executionControls}
          <RunnerSection id="indicators" title="Indicators" shown={advancedPanel === 'indicators'} overview={indicatorOverview}>
            <div className="runner-grid indicator-settings">
              <fieldset>
                <legend>Session VWAP</legend>
                <label className="runner-proxy"><input type="checkbox" checked={showSessionVwap}
                  onChange={(event) => setShowSessionVwap(event.target.checked)} /> Show VWAP on chart</label>
                <label className="field">Max distance from VWAP (pts)
                  <input name="vwapMaxDistancePoints" type="number" min="0" max="10000" step="any" placeholder="Off"
                    value={vwapDistance} onChange={(event) => setVwapDistance(event.target.value)} />
                </label>
                <span className="field-hint">09:30 NY anchor · source-bar (high + low + close) ÷ 3 weighted by volume.</span>
              </fieldset>
              <fieldset>
                <legend>Prior-session levels</legend>
                <label className="runner-proxy"><input type="checkbox" checked={showPriorPivots}
                  onChange={(event) => setShowPriorPivots(event.target.checked)} /> Show pivots on chart</label>
                <RunnerChoices label="Level used by filter" value={pivotLevel} choose={setPivotLevel}
                  choices={Object.entries(PIVOT_LABELS) as [PivotLevel, string][]} />
                <label className="field">Max distance from prior-session level (pts)
                  <input name="pivotMaxDistancePoints" type="number" min="0" max="10000" step="any" placeholder="Off"
                    value={pivotDistance} onChange={(event) => setPivotDistance(event.target.value)} />
                </label>
                <span className="field-hint">Previous regular session (09:30 to scheduled NY close). Close is the last print before closing time.</span>
              </fieldset>
            </div>
            <p className="field-hint">Distance filters use the signal candle’s close. Leave a distance blank to turn that filter off.</p>
          </RunnerSection>
        </section>
        </>}
        {!testAfter && <details className="runner-section regime-gate-bar desk-details" key={newSetupNumber}>
          <summary>Market regime filter <span className="muted">{regimeGateValue === null ? '· Off' : `· ${allowedRegimes.length} selected`}</span></summary>
          <div className="regime-gate-controls">
            <div className="htf-chips" role="group" aria-label="Allowed market regimes">
              {REGIME_ORDER.map((code) => {
                const active = allowedRegimes.includes(code)
                return (
                  <button
                    key={code}
                    type="button"
                    aria-pressed={active}
                    disabled={active && allowedRegimes.length === 1}
                    onClick={() => setAllowedRegimes((prev) => (
                      prev.includes(code)
                        ? (prev.length > 1 ? prev.filter((item) => item !== code) : prev)
                        : REGIME_ORDER.filter((item) => item === code || prev.includes(item))
                    ))}
                  >
                    {REGIME_META[code].label}
                  </button>
                )
              })}
            </div>
            <div className="row-actions" role="group" aria-label="Regime presets">
              <button type="button" className={`mini-chip${regimeGateValue === null ? ' mini-chip-active' : ''}`}
                onClick={() => setAllowedRegimes([...REGIME_ORDER])}>All 4</button>
              <button type="button" className={`mini-chip${regimeGateValue === 'low_vol_trend,high_vol_trend' ? ' mini-chip-active' : ''}`}
                onClick={() => setAllowedRegimes(['low_vol_trend', 'high_vol_trend'])}>Trending</button>
              <button type="button" className={`mini-chip${regimeGateValue === 'high_vol_chop' ? ' mini-chip-active' : ''}`}
                onClick={() => setAllowedRegimes(['high_vol_chop'])}>High-Vol Chop</button>
              <button type="button" className={`mini-chip${regimeGateValue === 'low_vol_trend,high_vol_trend,high_vol_chop' ? ' mini-chip-active' : ''}`}
                onClick={() => setAllowedRegimes(['low_vol_trend', 'high_vol_trend', 'high_vol_chop'])}>Skip Low-Vol Chop</button>
            </div>
          </div>
          <p className="field-hint">
            {regimeGateValue === null
              ? 'All 4 market regimes active (gate off).'
              : `Only trades sessions whose prior-day NQ regime matches: ${allowedRegimes.map((c) => REGIME_META[c].label).join(', ')}.`}
          </p>
        </details>}
      </fieldset>
      {testAfter && !lockedPlan && <section className="runner-section research-panel" aria-label="Experiment criteria">
        <h3>What would count as a pass?</h3>
        <label className="field">Hypothesis<textarea name="hypothesis" rows={2} minLength={8} maxLength={600} required
          placeholder="I expect the setup to remain profitable after costs in the later period." /></label>
        <div className="experiment-inputs">
          <label className="field">Primary metric<select value={primaryMetric} onChange={event => setPrimaryMetric(event.target.value as ExperimentMetric)}>
            {Object.entries(experimentMetrics).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select></label>
          <label className="field">Minimum {primaryMetric === 'profit_factor' ? 'profit factor' : 'value (USD)'}
            <input name="minimumValue" type="number" step="any" defaultValue={0} required /></label>
          <label className="field">Minimum trades<input name="minimumTrades" type="number" min={1} step={1} defaultValue={30} required /></label>
          <label className="field">Minimum coverage (%)<input name="minimumCoveragePct" type="number" min={1} max={100} step={1} defaultValue={90} required /></label>
        </div>
        <p className="field-hint">Lock the baseline, test months, market, costs and pass criteria before running the test.</p>
      </section>}
      {lockedPlan && <section className="runner-section research-panel" aria-label="Locked experiment">
        <h3>Experiment locked</h3>
        <p>{lockedPlan.experiment.hypothesis}</p>
        <p className="panel-sub">{experimentMetrics[lockedPlan.experiment.metric]} ≥ {experimentValue(lockedPlan.experiment.metric, lockedPlan.experiment.minimumValue)} · {lockedPlan.experiment.minimumTrades} trades minimum · {lockedPlan.experiment.minimumCoveragePct}% coverage minimum</p>
        <p className="field-hint">This plan is saved in the Research log. Run it here or return to it later.</p>
      </section>}
      <div className="runner-footer">
        <div className="row-actions">
          <button type="submit" className="btn btn-primary" disabled={busy || !!restoreIssue || !engine?.available || !runMonths.length || !instrumentReady || !entryConfirmation || !!invalidMacroBreakeven || invalidAsiaLondonBe || !asiaLondonConfValid || !quadrantValid || invalidHtfPivotFib || invalidHtfPivotBe}>
            {busy ? (
              <>
                <span className="btn-spinner" aria-hidden="true" />
                <span>{batchState ? `Running ${batchState.market} (${batchState.index}/${batchState.total})…` : testAfter && !lockedPlan ? 'Locking…' : 'Running…'}</span>
              </>
            ) : testAfter ? (lockedPlan ? 'Run locked test' : 'Lock experiment') : preset
              ? (runMonths.length > 1 ? `Rerun backtest (${monthCount})` : 'Rerun backtest')
              : (runMonths.length > 1 ? `Run backtest (${monthCount})` : 'Run backtest')}
          </button>
          {!testAfter && batchMarkets.length > 1 && !busy && (
            <button
              type="button"
              className="btn btn-ghost"
              title={`Run the same settings sequentially across ${batchMarkets.map((m) => m.contract).join(', ')} using each market's native archive and default fee`}
              disabled={!!restoreIssue || !runMonths.length || !entryConfirmation || !!invalidMacroBreakeven || invalidAsiaLondonBe || !asiaLondonConfValid || !quadrantValid || invalidHtfPivotFib || invalidHtfPivotBe}
              onClick={() => void runAllMarkets()}
            >
              Run all markets ({batchMarkets.length})
            </button>
          )}
          {batchState && (
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={() => { batchCancelRef.current = true }}
            >
              Stop after {batchState.market}
            </button>
          )}
        </div>
        {!busy && <span className="runner-run-summary">
          {strategy.shortName} · {monthOverview} · {instrumentOverview} · {htfPivotSummary ?? asiaLondonSummary ?? macroSummary ?? (quadrantSummary || (htf ? htfSummary(htf) : `${triggerOverview} · Exit ${timedExit} NY`))}
        </span>}
        {batchState && <p className="panel-sub" role="status">
          Multi-market batch · Market {batchState.index}/{batchState.total}: <strong>{batchState.market}</strong>
          {batchState.completed.length > 0 && ` · Done: ${batchState.completed.map((r) => r.executionInstrument ?? r.strategyName).join(', ')}`}
        </p>}
        {busy && <JobProgress job={job} start={startedAt} />}
        {error && <p className="form-error" role="alert">{error}</p>}
      </div>
    </form>}
    {(!options || !availableDatasets.length) && <>
      {busy && <JobProgress job={job} start={startedAt} />}
      {error && <p className="form-error" role="alert">{error}</p>}
    </>}
  </section>
}
