import { flushSync } from 'react-dom'
import { useEffect, useMemo, useRef, useState, type FormEvent, type MouseEvent, type ReactNode } from 'react'
import { HtfControls, htfSummary } from './HtfPrecision'
import type { Trial } from './HtfStudy'
import { changedSettings, settingLabel } from '../backtestResearch'
import { api, ApiError } from '../api'
import { ENTRY_CONFIRMATION_LABELS, PIVOT_LABELS, formatUsd } from '../format'
import type {
  BacktestEngineId,
  BacktestOptions,
  BacktestSummary,
  ContractCode,
  ConfirmationMode,
  DirectionFilter,
  HistoricalJob,
  MinStopMode,
  SavedBacktest,
  SizingMode,
  OpeningSettings,
  HtfSettings,
  PivotLevel,
  StopMode,
  StrategyCatalogEntry,
  TargetMode,
  TriggerInterval,
} from '../types'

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
  const [profile, setProfile] = useState<HtfSettings>()
  const isHtf = strategy?.runnerKind === 'htf_precision'
  const oldEngine = isHtf && strategy.defaultHtf && !strategy.defaultHtf.fillMode
  const htf = isHtf ? profile ?? strategy.defaultHtf : null
  const openingPreset = preset && !('keyMinutes' in preset.request.settings) ? preset.request.settings : undefined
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
  const [jobId, setJobId] = useState(() => sessionStorage.getItem(activeReplayKey) || '')
  const [job, setJob] = useState<HistoricalJob>()
  const [starting, setStarting] = useState(false)
  const resumed = useRef(Boolean(jobId))
  const launchLock = useRef(false)
  const [startedAt, setStartedAt] = useState(() => Number(sessionStorage.getItem(startKey)) || Date.now())
  const [error, setError] = useState('')
  const [restoreIssue, setRestoreIssue] = useState('')
  const strategyDefaults = strategy?.defaultSettings ?? options?.settings
  const referenceStart = strategy?.referenceStart ?? '09:30'
  const referenceEnd = strategy?.referenceEnd ?? '09:40'
  const engine = options?.engines.find((item) => item.id === engineId)
  const dataset = options?.datasets.find((item) => item.id === datasetId)
  const testAfter = frozenRunId ? preset?.request.months.at(-1) : undefined
  const dataMatches = dataset?.dataContracts.includes(contract)
  const proxySource = !dataMatches && dataset?.dataContracts.length === 1 ? dataset.dataContracts[0] : null
  const proxyAllowed = Boolean(proxySource && allowProxy)
  const instrumentReady = Boolean(dataMatches || proxyAllowed)
  const busy = starting || Boolean(jobId)
  const entryMode = ENTRY_MODES.find(({ mode }) => mode === entryConfirmation)
  const selectedTriggers = entryMode?.triggers ?? []
  const hasBothExtras = selectedTriggers.includes('cisd') && selectedTriggers.includes('ifvg')

  function updateEntryTriggers(triggers: readonly EntryTrigger[], allowEither: boolean) {
    const either = allowEither && triggers.includes('cisd') && triggers.includes('ifvg')
    const selection = ENTRY_MODES.find((item) => Boolean(item.either) === either &&
      item.triggers.length === triggers.length && item.triggers.every((trigger) => triggers.includes(trigger)))
    setEntryConfirmation(selection?.mode ?? null)
  }

  function selectDataset(item: BacktestOptions['datasets'][number] | undefined) {
    setRestoreIssue('')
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
    () => (dataset?.months.filter(({ coverage, month }) => coverage !== 'outside-range' && (!testAfter || month > testAfter))
      .map((item) => item.month).sort() ?? []),
    [dataset, testAfter],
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

  function hydrateSettings(defaults: OpeningSettings | HtfSettings) {
    setContract(defaults.contract)
    setAllowProxy(defaults.allowProxy ?? false)
    setSizingMode(defaults.sizingMode)
    setContracts(String(defaults.contracts))
    setPostExitMinutes(String(defaults.postExitMinutes))
    setAccountSizeUsd(String(defaults.accountSizeUsd))
    setMaxContracts(defaults.maxContracts == null ? '' : String(defaults.maxContracts))
    setRiskPercent(String(defaults.riskPercent))
    setFeeUsd((defaults.feeCentsPerContractPerSide / 100).toFixed(2))
    setSlippageTicks(String(defaults.slippageTicksPerSide))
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
    if (next === 'NQ' && feeUsd === '0.62') setFeeUsd('2.25')
    else if (next === 'MNQ' && feeUsd === '2.25') setFeeUsd('0.62')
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
      const defaults = strategy?.defaultHtf ?? strategy?.defaultSettings ?? options.settings
      hydrateSettings({ ...defaults, contract: 'MNQ', allowProxy: true, feeCentsPerContractPerSide: 62 })
      setHydratedStrategy(targetId)
    }
    if (!datasetId && options.datasets.length) {
      selectDataset(options.datasets[0])
    }
  }, [options, strategy, datasetId, hydratedStrategy, preset, busy, newSetupNumber])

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
    const archive = options.datasets.find((item) => item.id === request.datasetId)
    const eligible = new Set(archive?.months.filter(({ coverage }) => coverage !== 'outside-range').map(({ month }) => month))
    const selectedMonths = request.months.filter((month) => eligible.has(month))
    const missing = request.months.filter((month) => !eligible.has(month))
    const changed = archive && (archive.archiveSizeBytes !== preset.archiveSizeBytes ||
      archive.archiveModifiedAt !== preset.archiveModifiedAt)
    setRestoreIssue(!archive ? (testAfter ? 'The frozen archive is unavailable.' : 'The saved archive is unavailable. Choose a replacement archive to continue.') :
      [changed ? 'The archive has changed since this run.' : '',
        missing.length ? `Saved months unavailable: ${missing.join(', ')}.` : ''].filter(Boolean).join(' '))
    setDatasetId(archive?.id ?? '')
    setMonths(testAfter ? [] : selectedMonths)
    const firstLaterMonth = testAfter && archive?.months.find(({ month, coverage }) => month > testAfter && coverage !== 'outside-range')?.month
    setActiveYear((testAfter ? firstLaterMonth : selectedMonths[0])?.slice(0, 4) ?? '2025')
    setAnchorMonth(null)
  }, [preset, options, testAfter])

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

  const common = {
      contract, allowProxy: Boolean(proxySource && proxyAllowed),
      postExitMinutes: Number(postExitMinutes), sizingMode,
      accountSizeUsd: Number(accountSizeUsd), maxContracts: optionalInt(maxContracts),
      riskPercent: Number(riskPercent || 1), contracts: Number(contracts || 1),
      feeCentsPerContractPerSide: Math.round(Number(feeUsd) * 100),
      slippageTicksPerSide: Number(slippageTicks),
  }
  const proposed = htf && { ...htf, ...common }
  const prior = preset?.request.settings
  const edits = proposed && prior && 'keyMinutes' in prior && !testAfter
    ? [...changedSettings(prior, proposed).map(key => {
      const k = key as keyof HtfSettings
      return settingLabel(k) + ' · ' + String(prior[k]) + ' → ' + String(proposed[k])
    }), ...(months.join() !== preset.request.months.join() ? ['Month selection changed'] : []),
      ...(datasetId !== preset.request.datasetId ? ['Archive changed'] : [])] : null

  async function run(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (launchLock.current || busy || restoreIssue || !engine?.available || !datasetId || !months.length || !strategy?.runnable || !instrumentReady || !options || !entryConfirmation) return
    if (isHtf && !htf) return
    const base = openingPreset ?? strategy.defaultSettings ?? options.settings
    launchLock.current = true
    const start = Date.now()
    setStartedAt(start)
    setJob(undefined)
    setStarting(true)
    setError('')
    try {
      const current = await (frozenRunId ? api.launchHoldout(frozenRunId, months) : api.launchBacktest({
        engine: engineId,
        strategy: strategy.id,
        datasetId,
        months,
        settings: proposed ?? {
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

  const monthCount = `${months.length} ${months.length === 1 ? 'month' : 'months'}`
  const monthOverview = months.length === 0 ? 'Select months' : months.length === 1
    ? shortMonthLabel(months[0])
    : `${monthCount} selected · ${shortMonthLabel(months[0])} to ${shortMonthLabel(months[months.length - 1])}`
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
    {htf && <h3>Risk &amp; sizing</h3>}
    <RunnerSection id="risk" title="Risk & sizing" shown={!!htf || advancedPanel === 'risk'} overview={sizingOverview}>
      <div className="runner-grid">
        <RunnerChoices label="Sizing method" value={sizingMode} choose={setSizingMode}
          choices={[["risk_percent", 'Percent of account'], ["fixed_contracts", 'Fixed contracts']]} />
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
            {formatUsd(riskBudget)} / trade
          </div>
          <span className="field-hint">At initial stop · {contract} tick = ${contract === 'NQ' ? '5.00' : '0.50'}</span>
        </div></>}
      </div>
    </RunnerSection>
    {htf && <h3>Costs &amp; replay</h3>}
    <RunnerSection id="costs" title="Costs & replay" shown={!!htf || advancedPanel === 'costs'}
      overview={`$${Number(feeUsd || 0).toFixed(2)} fee/side · ${slippageTicks || 0}t slip/side · +${postExitMinutes || 0}m replay`}>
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
    </RunnerSection>
  </>

  return <section id="backtest-settings" className="panel runner-panel" hidden={!open} aria-label="Backtest Settings">
    <div className="panel-header">
      <div>
        <h2>{testAfter ? 'Frozen out-of-sample test' : preset ? 'Edit backtest setup' : 'Backtest setup'}</h2>
        <p className="panel-sub">
          {testAfter ? `Settings frozen from the saved tuning run. Select months after ${monthLabel(testAfter)}.` : preset
            ? 'Loaded from selected run'
            : isHtf ? 'Full electronic session · New York time · Primus Python' : `Fade the ${referenceStart}–${referenceEnd} New York move.`}
        </p>
      </div>
    </div>
    {optionsError && <p className="form-error" role="alert">{optionsError}{' '}
      <button type="button" className="btn-link" onClick={onRetryOptions}>Retry</button>
    </p>}
    {!options && !optionsError && open && <p role="status">Checking local datasets…</p>}
    {!!runnableStrategies.length && <div className="runner-strategy-picker" role="group" aria-label="Backtest strategy">
      {runnableStrategies.map((item) => <button key={item.id} type="button" aria-pressed={item.id === strategy?.id}
        disabled={busy || !!testAfter} onClick={() => { if (item.id !== strategy?.id) onStrategyChange(item.id) }}>
        <strong>{item.shortName}</strong>
        {item.runnerKind === 'htf_precision' ? <span>4H → 15m → 1m · Full session</span> : item.referenceStart && item.referenceEnd && <span>{item.referenceStart}–{item.referenceEnd} NY</span>}
      </button>)}
    </div>}
    {options && strategy && !strategy.runnable && (
      <p className="panel-sub">
        <strong>{strategy.name}</strong> is currently a CLI script (<code className="mono">{strategy.modulePath}</code>) and cannot be launched from the web runner yet.
      </p>
    )}
    {options && strategy?.runnable && !options.datasets.length && <p>No local NQ 1-second Databento archives found in your local data folder. Drop the download folder in <code>Primus-data</code>, then{' '}
      <button type="button" className="btn-link" onClick={onRetryOptions}>check again</button>.
    </p>}
    {oldEngine && <aside className="htf-edits" role="status">
      <strong>Previous engine</strong>
      <span>This server predates the new execution rules. Your original drafts are still available in Results.</span>
      {location.hostname === '127.0.0.1' && location.port === '8034'
        ? <a className="btn btn-primary btn-sm" href="http://127.0.0.1:8035/?view=htf">Open updated Primus →</a>
        : <span>Save your drafts and restart the backend to use the new rules.</span>}
    </aside>}
    {options && !oldEngine && strategy?.runnable && options.datasets.length > 0 && (strategy.runnerKind === 'opening_structure_shift' || htf) && <form onSubmit={(event) => void run(event)} onInvalidCapture={revealInvalidSetting}>
      <fieldset className="runner-fields" disabled={busy}>
        <div className="runner-section runner-period">
          <div className="runner-section-title">Contract &amp; period</div>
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
            </div>
          </div>
          {proxySource && (
            <label className="runner-proxy">
              <input type="checkbox" checked={proxyAllowed} disabled={!!testAfter} onChange={(event) => setAllowProxy(event.target.checked)} />
              Use {proxySource} prices with {contract} sizing and costs (research proxy)
            </label>
          )}
          <div className="runner-section-switches" role="group" aria-label="Contract and period settings">
            <button type="button" className="runner-choice" aria-expanded={contractPanel === 'months'} aria-controls="runner-months"
              onClick={() => setContractPanel((panel) => panel === 'months' ? null : 'months')}>
              {testAfter ? 'Test months' : 'Months'} <span>{monthOverview}</span>
            </button>
            <button type="button" className="runner-choice" aria-expanded={contractPanel === 'data'} aria-controls="runner-data"
              onClick={() => setContractPanel((panel) => panel === 'data' ? null : 'data')}>
              Data &amp; engine <span>{engine?.name ?? 'Select'}</span>
            </button>
          </div>
          <RunnerSection id="data" title="Data & engine" shown={contractPanel === 'data'}>
            <RunnerChoices label={`Local ${strategy.symbol} archive`} value={datasetId} disabled={!!testAfter}
              choices={options.datasets.map((item) => [item.id, item.label] as const)}
              choose={(id) => selectDataset(options.datasets.find((item) => item.id === id))} />
            <RunnerChoices label="Engine" value={engineId} disabled={!!testAfter}
              choices={options.engines.filter((item) => !isHtf || item.id === 'primus-python').map((item) => [item.id, item.available ? item.name : `${item.name} (unavailable)`] as const)}
              choose={setEngineId} />
            <p className="field-hint">{engine?.detail}</p>
          </RunnerSection>
          {dataset && !dataMatches && !proxySource && <p className="form-error">Select a contract supported by this archive.</p>}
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
        {proposed && <HtfControls key={preset?.batchId ?? newSetupNumber} value={proposed} change={setProfile} frozen={!!testAfter}>
          {executionControls}
        </HtfControls>}
        {testAfter ? <div className="runner-section">
          <div className="runner-section-title">Frozen settings</div>
          {!htf && <><span className="panel-sub">{triggerOverview} · {entryStart}–{entryEnd} NY · Exit {timedExit} NY</span>
          <span className="panel-sub">{stopOverview} · {targetOverview} · {guardOverview}</span></>}
          <span className="panel-sub">{sizingOverview} · {formatUsd(Number(feeUsd))} fee/side · {slippageTicks}t slip/side</span>
          {!htf && <span className="panel-sub">Indicators · {indicatorOverview}</span>}
        </div> : !htf && <>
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
                <span className="field-hint">09:30 NY anchor · one-second bar (high + low + close) ÷ 3 weighted by volume.</span>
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
      </fieldset>
      <div className="runner-footer">
        <button type="submit" className="btn btn-primary" disabled={busy || !!restoreIssue || !engine?.available || !months.length || !instrumentReady || !entryConfirmation}>
          {busy ? (
            <>
              <span className="btn-spinner" aria-hidden="true" />
              <span>Running…</span>
            </>
          ) : testAfter ? `Run out-of-sample test${months.length ? ` (${monthCount})` : ''}` : preset
            ? (months.length > 1 ? `Rerun backtest (${months.length} months)` : 'Rerun backtest')
            : (months.length > 1 ? `Run backtest (${months.length} months)` : 'Run backtest')}
        </button>
        {!busy && <span className="runner-run-summary">
          {strategy.shortName} · {monthOverview} · {instrumentOverview} · {htf ? htfSummary(htf) : `${triggerOverview} · Exit ${timedExit} NY`}
        </span>}
        {busy && <JobProgress job={job} start={startedAt} />}
        {error && <p className="form-error" role="alert">{error}</p>}
      </div>
    </form>}
    {(!options || !options.datasets.length) && <>
      {busy && <JobProgress job={job} start={startedAt} />}
      {error && <p className="form-error" role="alert">{error}</p>}
    </>}
  </section>
}
