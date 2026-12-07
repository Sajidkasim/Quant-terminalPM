import { type ReactNode, useEffect, useMemo, useRef, useState } from 'react'
import { api, ApiError } from './api'
import {
  IconCpu,
  IconDatabase,
  IconGrid,
  IconLayers,
  IconMoon,
  IconPlus,
  IconRefresh,
  IconShieldAlert,
  IconSun,
  IconTerminal,
  IconUnplug,
  IconVault,
} from './components/Icons'
import {
  AddAccountModal,
  AddBotModal,
  AddDataSourceModal,
  AddStrategyModal,
  ConfirmModal,
} from './components/Modals'
import {
  BOT_STATUS_LABELS,
  BROKER_LABELS,
  CATEGORY_LABELS,
  DIRECTION_LABELS,
  DRAWDOWN_LABELS,
  formatBytes,
  formatUsd,
  formatUtcDateTime,
  formatUtcTime,
  MODE_LABELS,
} from './format'
import type {
  Account,
  AccountCategory,
  AccountCreatePayload,
  Bot,
  BotCreatePayload,
  DataSource,
  DataSourceStatus,
  DataSourceCreatePayload,
  DeskState,
  EventCategory,
  NavSection,
  Strategy,
  StrategyCreatePayload,
} from './types'

type ActiveModal =
  | null
  | { kind: 'add-account'; account?: Account }
  | { kind: 'add-strategy' }
  | { kind: 'add-bot'; source?: Bot }
  | { kind: 'add-data' }
  | {
      kind: 'confirm'
      title: string
      message: string
      confirmLabel: string
      danger: boolean
      action: () => Promise<DeskState>
    }

const DATA_STATUS: Record<DataSourceStatus, string> = {
  discovered: 'Discovered', header_verified: 'DBN headers verified', path_missing: 'Path missing',
  empty: 'No supported files', invalid: 'Validation failed', scan_incomplete: 'Scan incomplete',
  disconnected: 'Disconnected',
}

const GUIDE_STEPS: Array<{
  id: NavSection
  num: string
  name: string
  title: string
  summary: string
  tip: string
  actionLabel: string | null
  modalKind: 'add-account' | 'add-strategy' | 'add-data' | 'add-bot' | null
}> = [
  {
    id: 'overview',
    num: '1',
    name: 'Overview',
    title: 'Section 1 — Overview (Home Screen)',
    summary:
      'Your main home screen. It shows a quick count of your accounts, bots, market data folders, and whether all safety locks are clear.',
    tip: 'Start here whenever you open the app to see everything at a glance.',
    actionLabel: null,
    modalKind: null,
  },
  {
    id: 'accounts',
    num: '2',
    name: 'Accounts',
    title: 'Section 2 — Accounts (Prop Firms & Personal)',
    summary:
      'Add every prop firm account (Topstep, Apex, FundedNext, etc.) and personal futures account you want to track. Enter each account’s starting size, daily loss limit, trailing drawdown, and max contracts.',
    tip: 'You can Lock an account anytime to stop all its bots, or click Disconnect to remove it cleanly.',
    actionLabel: 'Add Account',
    modalKind: 'add-account',
  },
  {
    id: 'strategies',
    num: '3',
    name: 'Strategies',
    title: 'Section 3 — Strategies (Your Trading Rules)',
    summary:
      'Save each trading strategy you plan to run (for example, NQ London Sweep or Opening Range). Pick the futures markets it trades, chart timeframe, direction, and any settings.',
    tip: 'One strategy can be reused across as many accounts and bots as you want.',
    actionLabel: 'Add Strategy',
    modalKind: 'add-strategy',
  },
  {
    id: 'data',
    num: '4',
    name: 'Market Data',
    title: 'Section 4 — Market Data (Your Databento Files)',
    summary:
      'Connect the folder on your computer where your Databento files are saved (.dbn.zst, .dbn, .parquet, or .csv). The app checks how many files are inside so they are ready for backtesting.',
    tip: 'Read-only link: disconnecting a folder only removes it from this app — your files on disk are never touched.',
    actionLabel: 'Connect Data Folder',
    modalKind: 'add-data',
  },
  {
    id: 'bots',
    num: '5',
    name: 'Bots',
    title: 'Section 5 — Bots (Run Strategies on Accounts)',
    summary:
      'Create a bot by linking one Strategy to one Account with a max contract limit. From here you can turn any bot On, Pause new trades, Stop it, or Disconnect it in one click.',
    tip: 'Add at least 1 Account and 1 Strategy first, then create your bots here.',
    actionLabel: 'Add Bot',
    modalKind: 'add-bot',
  },
  {
    id: 'audit',
    num: '6',
    name: 'Activity',
    title: 'Section 6 — Activity History',
    summary:
      'A clear timeline of every action taken on your dashboard — accounts added or removed, bots started or paused, safety locks triggered, and data folders connected.',
    tip: 'Use the filter buttons at the top of Activity to find specific events quickly.',
    actionLabel: null,
    modalKind: null,
  },
]

function useUtcClock() {
  const [now, setNow] = useState(() => new Date())
  useEffect(() => {
    const id = window.setInterval(() => setNow(new Date()), 1000)
    return () => window.clearInterval(id)
  }, [])
  return now
}

export default function App() {
  const [desk, setDesk] = useState<DeskState | null>(null)
  const [section, setSection] = useState<NavSection>('overview')
  const [guideOpen, setGuideOpen] = useState<boolean>(() => {
    try {
      return localStorage.getItem('primus-quant-guide') !== 'hidden'
    } catch {
      return true
    }
  })
  const [guideStep, setGuideStep] = useState(0)
  const [theme, setTheme] = useState<'dark' | 'light'>(() => {
    try {
      return localStorage.getItem('primus-quant-theme') === 'light' ? 'light' : 'dark'
    } catch {
      return 'dark'
    }
  })

  useEffect(() => {
    document.documentElement.dataset.theme = theme
    try {
      localStorage.setItem('primus-quant-theme', theme)
    } catch {
      // Ignore storage errors
    }
  }, [theme])
  const [offline, setOffline] = useState(false)
  const [busy, setBusy] = useState(false)
  const [bannerError, setBannerError] = useState('')
  const [modalError, setModalError] = useState('')
  const [modal, setModal] = useState<ActiveModal>(null)
  const [accountFilter, setAccountFilter] = useState<'all' | AccountCategory>('all')
  const [botAccountFilter, setBotAccountFilter] = useState<string>('all')
  const [auditFilter, setAuditFilter] = useState<'ALL' | EventCategory>('ALL')

  const clock = useUtcClock()

  const commandPending = useRef(false)
  const commandRevision = useRef(0)

  useEffect(() => {
    const controller = new AbortController()
    let timer: number | undefined
    async function poll() {
      if (!commandPending.current) {
        const revision = commandRevision.current
        const isCurrent = () => !controller.signal.aborted &&
          revision === commandRevision.current && !commandPending.current
        try {
          const next = await api.getDesk(controller.signal)
          if (isCurrent()) {
            setDesk(next)
            setOffline(false)
          }
        } catch {
          if (isCurrent()) setOffline(true)
        }
      }
      if (!controller.signal.aborted) timer = window.setTimeout(poll, 5000)
    }
    void poll()
    return () => {
      controller.abort()
      window.clearTimeout(timer)
    }
  }, [])

  async function runAction(
    fn: () => Promise<DeskState>,
    options?: { closeModal?: boolean; forModal?: boolean }
  ) {
    if (commandPending.current) return
    commandPending.current = true
    commandRevision.current += 1
    setBusy(true)
    setBannerError('')
    setModalError('')
    try {
      const updated = await fn()
      setDesk(updated)
      setOffline(false)
      if (options?.closeModal) setModal(null)
    } catch (err) {
      const msg = err instanceof ApiError ? err.message : 'Unable to reach desk backend.'
      if (options?.forModal) setModalError(msg)
      else setBannerError(msg)
    } finally {
      commandPending.current = false
      setBusy(false)
    }
  }

  function closeModal() {
    if (!commandPending.current) setModal(null)
  }

  const accountById = useMemo(() => {
    const map = new Map<string, Account>()
    desk?.accounts.forEach((a) => map.set(a.id, a))
    return map
  }, [desk])

  const strategyById = useMemo(() => {
    const map = new Map<string, Strategy>()
    desk?.strategies.forEach((s) => map.set(s.id, s))
    return map
  }, [desk])

  const botsByAccount = useMemo(() => {
    const map = new Map<string, Bot[]>()
    desk?.bots.forEach((b) => {
      const list = map.get(b.accountId) ?? []
      list.push(b)
      map.set(b.accountId, list)
    })
    return map
  }, [desk])

  const botsByStrategy = useMemo(() => {
    const map = new Map<string, Bot[]>()
    desk?.bots.forEach((b) => {
      const list = map.get(b.strategyId) ?? []
      list.push(b)
      map.set(b.strategyId, list)
    })
    return map
  }, [desk])

  function openModal(next: ActiveModal) {
    setModalError('')
    setModal(next)
  }

  function promptDisconnectAccount(acc: Account) {
    const linked = botsByAccount.get(acc.id)?.length ?? 0
    const extra =
      linked > 0
        ? ` This will also halt and remove ${linked} bot${linked === 1 ? '' : 's'} assigned to this account.`
        : ''
    openModal({
      kind: 'confirm',
      title: `Disconnect ${acc.name}`,
      message: `Remove account "${acc.name}" (${acc.firm} · ${CATEGORY_LABELS[acc.category]}) from this desk?${extra}`,
      confirmLabel: 'Disconnect Account',
      danger: true,
      action: () => api.deleteAccount(acc.id, true),
    })
  }

  function promptDisconnectStrategy(strat: Strategy) {
    const linked = botsByStrategy.get(strat.id)?.length ?? 0
    const extra =
      linked > 0
        ? ` ${linked} bot${linked === 1 ? '' : 's'} using this strategy will also be removed.`
        : ''
    openModal({
      kind: 'confirm',
      title: `Remove Strategy ${strat.code}`,
      message: `Remove strategy "${strat.name}" from the registry?${extra}`,
      confirmLabel: 'Remove Strategy',
      danger: true,
      action: () => api.deleteStrategy(strat.id, true),
    })
  }

  function promptDisconnectBot(bot: Bot) {
    openModal({
      kind: 'confirm',
      title: `Disconnect Bot ${bot.code}`,
      message: `Disconnect and remove bot "${bot.name}" (${bot.symbol}) from the desk?`,
      confirmLabel: 'Disconnect Bot',
      danger: true,
      action: () => api.deleteBot(bot.id),
    })
  }

  function promptDisconnectDataset(ds: DataSource) {
    openModal({
      kind: 'confirm',
      title: `Disconnect Dataset`,
      message: `Unlink "${ds.name}" (${ds.path}) from the terminal? Your local Databento files on disk will NOT be modified or deleted.`,
      confirmLabel: 'Disconnect Dataset',
      danger: true,
      action: () => api.deleteDataSource(ds.id),
    })
  }

  function promptGlobalEmergencyStop() {
    const accCount = desk?.accounts.length ?? 0
    const botCount = desk?.bots.length ?? 0
    openModal({
      kind: 'confirm',
      title: 'Lock All Configurations',
      message: `Lock all ${accCount} account profiles and halt all ${botCount} local bot configurations? Accounts stay locked until individually reset.`,
      confirmLabel: 'Lock Accounts',
      danger: true,
      action: () => api.globalEmergencyStop(),
    })
  }

  const summary = desk?.summary
  const utcClockStr = clock.toISOString().slice(11, 19)
  const utcDateStr = clock.toISOString().slice(0, 10)

  const filteredAccounts = useMemo(() => {
    if (!desk) return []
    if (accountFilter === 'all') return desk.accounts
    return desk.accounts.filter((a) => a.category === accountFilter)
  }, [desk, accountFilter])

  const filteredBots = useMemo(() => {
    if (!desk) return []
    if (botAccountFilter === 'all') return desk.bots
    return desk.bots.filter((b) => b.accountId === botAccountFilter)
  }, [desk, botAccountFilter])

  const filteredEvents = useMemo(() => {
    if (!desk) return []
    if (auditFilter === 'ALL') return desk.events
    return desk.events.filter((ev) => ev.category === auditFilter)
  }, [desk, auditFilter])

  const navItems: Array<{
    id: NavSection
    num: string
    label: string
    badge?: string
    icon: ReactNode
  }> = [
    { id: 'overview', num: '01', label: 'Overview', icon: <IconGrid /> },
    {
      id: 'accounts',
      num: '02',
      label: 'Accounts',
      badge: summary ? String(summary.totalAccounts) : '0',
      icon: <IconVault />,
    },
    {
      id: 'strategies',
      num: '03',
      label: 'Strategies',
      badge: summary ? String(summary.totalStrategies) : '0',
      icon: <IconLayers />,
    },
    {
      id: 'data',
      num: '04',
      label: 'Market Data',
      badge: summary ? String(summary.connectedDataSources) : '0',
      icon: <IconDatabase />,
    },
    {
      id: 'bots',
      num: '05',
      label: 'Bots',
      badge: summary ? `${summary.armedBots}/${summary.totalBots}` : '0/0',
      icon: <IconCpu />,
    },
    {
      id: 'audit',
      num: '06',
      label: 'Activity',
      badge: desk ? String(desk.events.length) : '0',
      icon: <IconTerminal />,
    },
  ]

  function goToSection(next: NavSection) {
    setSection(next)
    const idx = GUIDE_STEPS.findIndex((s) => s.id === next)
    if (idx >= 0) setGuideStep(idx)
  }

  function toggleGuide() {
    setGuideOpen((prev) => {
      const next = !prev
      try {
        localStorage.setItem('primus-quant-guide', next ? 'open' : 'hidden')
      } catch {
        // ignore
      }
      return next
    })
  }

  const activeGuide = GUIDE_STEPS[guideStep] ?? GUIDE_STEPS[0]
  const canDeployBot = Boolean(desk && desk.accounts.length > 0 && desk.strategies.length > 0)

  return (
    <div className="terminal-root">
      {/* Persistent Top Command Strip */}
      <header className="command-bar">
        <div className="command-left">
          <div className="brand-lockup">
            <span className="brand-badge">PQ</span>
            <div className="brand-text">
              <span className="brand-name">PRIMUS QUANT</span>
              <span className="brand-sub">FUTURES BOT DASHBOARD</span>
            </div>
          </div>
          <div className="divider-v" />
          <div className={`health-pill ${offline ? 'health-offline' : 'health-online'}`}>
            <span className="dot" />
            <span>{offline ? 'Server Offline' : 'System Ready'}</span>
          </div>
          {summary && summary.latchedKillSwitches > 0 && (
            <div className="health-pill health-alert">
              <span className="dot" />
              <span>{summary.latchedKillSwitches} Account(s) Locked</span>
            </div>
          )}
        </div>

        <div className="command-right">
          <div className="clock-readout mono" aria-label="UTC clock">
            <span className="clock-date">{utcDateStr}</span>
            <span className="clock-time">{utcClockStr} UTC</span>
          </div>
          <button
            type="button"
            className="theme-toggle"
            title={`Switch to ${theme === 'dark' ? 'Editorial Paper Light' : 'Obsidian Dark'} theme`}
            aria-label="Toggle theme"
            onClick={() => setTheme((prev) => (prev === 'dark' ? 'light' : 'dark'))}
          >
            {theme === 'dark' ? <IconSun /> : <IconMoon />}
          </button>
          <button
            type="button"
            className="btn btn-emergency"
            disabled={busy || offline}
            onClick={promptGlobalEmergencyStop}
          >
            <IconShieldAlert size={14} />
            <span>STOP ALL</span>
          </button>
        </div>
      </header>

      <div className="workspace-frame">
        {/* Left Navigation Rail */}
        <aside className="nav-rail" aria-label="Desk navigation">
          <nav className="nav-list">
            {navItems.map((item) => (
              <button
                key={item.id}
                type="button"
                className={`nav-item${section === item.id ? ' nav-item-active' : ''}`}
                onClick={() => goToSection(item.id)}
              >
                <span className="nav-num mono">{item.num}</span>
                <span className="nav-icon">{item.icon}</span>
                <span className="nav-label">{item.label}</span>
                {item.badge !== undefined && <span className="nav-badge mono">{item.badge}</span>}
              </button>
            ))}
          </nav>

          <div className="rail-dock">
            <div className="rail-dock-title">QUICK CONNECT</div>
            <button
              type="button"
              className="btn btn-rail"
              disabled={offline}
              onClick={() => openModal({ kind: 'add-account' })}
            >
              <IconPlus size={13} />
              <span>Add Account</span>
            </button>
            <button
              type="button"
              className="btn btn-rail"
              disabled={offline}
              onClick={() => openModal({ kind: 'add-strategy' })}
            >
              <IconPlus size={13} />
              <span>Register Strategy</span>
            </button>
            <button
              type="button"
              className="btn btn-rail"
              disabled={offline}
              onClick={() => openModal({ kind: 'add-data' })}
            >
              <IconPlus size={13} />
              <span>Connect Databento</span>
            </button>
            <button
              type="button"
              className="btn btn-rail"
              disabled={offline || !desk || desk.accounts.length === 0 || desk.strategies.length === 0}
              title={
                !desk || desk.accounts.length === 0 || desk.strategies.length === 0
                  ? 'Add at least 1 Account and 1 Strategy first'
                  : 'Deploy a new bot'
              }
              onClick={() => openModal({ kind: 'add-bot' })}
            >
              <IconPlus size={13} />
              <span>Register Bot</span>
            </button>
          </div>
        </aside>

        {/* Primary Workspace */}
        <main className="main-stage">
          {offline && (
            <div className="alert-strip alert-danger" role="alert">
              Desk API unavailable. Check the FastAPI server. Reconnecting automatically.
            </div>
          )}
          {bannerError && (
            <div className="alert-strip alert-danger" role="alert">
              <span>{bannerError}</span>
              <button type="button" className="btn-link" onClick={() => setBannerError('')}>
                Dismiss
              </button>
            </div>
          )}

          {/* Top Section-by-Section Guide */}
          <section className="guide-bar" aria-label="How to use this dashboard">
            <div className="guide-bar-head">
              <div className="guide-bar-title">
                <span className="guide-pill">GUIDE</span>
                <strong>How to Use This Dashboard</strong>
                <span className="guide-hint">Step through each section from left to right.</span>
              </div>
              <button type="button" className="btn btn-ghost btn-sm" onClick={toggleGuide}>
                {guideOpen ? 'Hide Guide' : 'Show Guide'}
              </button>
            </div>
            {guideOpen && (
              <div className="guide-body">
                <div className="guide-steps-nav" role="tablist" aria-label="Guide sections">
                  {GUIDE_STEPS.map((g, i) => (
                    <button
                      key={g.id}
                      type="button"
                      role="tab"
                      aria-selected={i === guideStep}
                      className={`guide-step-tab${i === guideStep ? ' guide-step-tab-active' : ''}`}
                      onClick={() => {
                        setGuideStep(i)
                        setSection(g.id)
                      }}
                    >
                      <span className="guide-step-idx">STEP {g.num}</span>
                      <span className="guide-step-name">{g.name}</span>
                    </button>
                  ))}
                </div>
                <div className="guide-detail-card">
                  <div className="guide-detail-copy">
                    <h3>{activeGuide.title}</h3>
                    <p>{activeGuide.summary}</p>
                    <div className="guide-detail-tip">Tip: {activeGuide.tip}</div>
                  </div>
                  <div className="guide-detail-actions">
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      disabled={guideStep === 0}
                      onClick={() => {
                        const prev = guideStep - 1
                        setGuideStep(prev)
                        setSection(GUIDE_STEPS[prev].id)
                      }}
                    >
                      ← Back
                    </button>
                    {activeGuide.actionLabel && activeGuide.modalKind && (
                      <button
                        type="button"
                        className="btn btn-primary btn-sm"
                        disabled={activeGuide.modalKind === 'add-bot' && !canDeployBot}
                        onClick={() => openModal({ kind: activeGuide.modalKind! })}
                      >
                        <IconPlus size={13} />
                        <span>{activeGuide.actionLabel}</span>
                      </button>
                    )}
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      disabled={guideStep === GUIDE_STEPS.length - 1}
                      onClick={() => {
                        const next = guideStep + 1
                        setGuideStep(next)
                        setSection(GUIDE_STEPS[next].id)
                      }}
                    >
                      Next →
                    </button>
                  </div>
                </div>
              </div>
            )}
          </section>

          {!desk ? (
            <div className="loading-state mono">INITIALIZING QUANT TERMINAL…</div>
          ) : (
            <>
              {/* 01 OVERVIEW */}
              {section === 'overview' && (
                <div className="view-stack">
                  <div className="view-header">
                    <div>
                      <div className="eyebrow mono">01 // DESK OVERVIEW</div>
                      <h1>Portfolio &amp; Execution Command</h1>
                    </div>
                    <div className="header-actions">
                      <button
                        type="button"
                        className="btn btn-ghost"
                        onClick={() => openModal({ kind: 'add-data' })}
                      >
                        <IconDatabase size={14} />
                        <span>Connect Databento</span>
                      </button>
                      <button
                        type="button"
                        className="btn btn-primary"
                        onClick={() => openModal({ kind: 'add-account' })}
                      >
                        <IconPlus size={14} />
                        <span>Add Account</span>
                      </button>
                    </div>
                  </div>

                  {/* KPI Strip */}
                  <section className="kpi-strip" aria-label="Desk summary metrics">
                    <div className="kpi-card">
                      <div className="kpi-label">LINKED ACCOUNTS</div>
                      <div className="kpi-value mono">{desk.summary.totalAccounts}</div>
                      <div className="kpi-meta mono">
                        {desk.summary.propAccounts} PROP · {desk.summary.personalAccounts} PERSONAL
                      </div>
                    </div>
                    <div className="kpi-card">
                      <div className="kpi-label">BOT FLEET</div>
                      <div className="kpi-value mono">{desk.summary.totalBots}</div>
                      <div className="kpi-meta mono">
                        <span className="tone-green">{desk.summary.armedBots} ARMED</span> ·{' '}
                        <span className="tone-amber">{desk.summary.pausedBots} PAUSED</span> ·{' '}
                        <span className="tone-red">{desk.summary.haltedBots} HALTED</span>
                      </div>
                    </div>
                    <div className="kpi-card">
                      <div className="kpi-label">DATABENTO ARCHIVES</div>
                      <div className="kpi-value mono">{desk.summary.connectedDataSources}</div>
                      <div className="kpi-meta mono">
                        {desk.summary.totalDataFiles} FILES · {formatBytes(desk.summary.totalDataBytes)}
                      </div>
                    </div>
                    <div className="kpi-card">
                      <div className="kpi-label">RISK GATE STATUS</div>
                      <div
                        className={`kpi-value mono ${
                          desk.summary.latchedKillSwitches > 0 ? 'tone-red' : 'tone-green'
                        }`}
                      >
                        {desk.summary.latchedKillSwitches > 0
                          ? `${desk.summary.latchedKillSwitches} LATCHED`
                          : 'ARMED'}
                      </div>
                      <div className="kpi-meta mono">
                        {desk.summary.totalStrategies} STRATEG{desk.summary.totalStrategies === 1 ? 'Y' : 'IES'} REGISTERED
                      </div>
                    </div>
                  </section>

                  {/* Clean Setup Launchpad when Desk is Fresh */}
                  {desk.accounts.length === 0 &&
                    desk.strategies.length === 0 &&
                    desk.dataSources.length === 0 && (
                      <section className="panel launchpad">
                        <div className="panel-header">
                          <div>
                            <h2>Clean Slate — Ready for Your Real Infrastructure</h2>
                            <p className="panel-sub">
                              All demo prices and simulated accounts have been removed. Connect your accounts, strategies, and local Databento archives below.
                            </p>
                          </div>
                        </div>
                        <div className="launchpad-grid">
                          <div className="launch-step">
                            <span className="step-num mono">STEP 01</span>
                            <h3>Add Prop &amp; Personal Accounts</h3>
                            <p>
                              Register Topstep, Apex, FundedNext, or Personal futures accounts with exact daily loss limits, trailing drawdown rules, and contract caps.
                            </p>
                            <button
                              type="button"
                              className="btn btn-primary"
                              onClick={() => openModal({ kind: 'add-account' })}
                            >
                              <IconPlus size={14} />
                              <span>Add Account</span>
                            </button>
                          </div>
                          <div className="launch-step">
                            <span className="step-num mono">STEP 02</span>
                            <h3>Connect Databento Data</h3>
                            <p>
                              Point to your local Databento folder (<code>.dbn.zst</code>, <code>.dbn</code>, <code>.parquet</code>) to verify files read-only for backtesting.
                            </p>
                            <button
                              type="button"
                              className="btn btn-secondary"
                              onClick={() => openModal({ kind: 'add-data' })}
                            >
                              <IconDatabase size={14} />
                              <span>Connect Dataset</span>
                            </button>
                          </div>
                          <div className="launch-step">
                            <span className="step-num mono">STEP 03</span>
                            <h3>Register Strategies &amp; Bots</h3>
                            <p>
                              Define your futures strategies (NQ, MNQ, ES, GC, CL) and bind each bot instance to an account with strict risk guardrails.
                            </p>
                            <button
                              type="button"
                              className="btn btn-secondary"
                              onClick={() => openModal({ kind: 'add-strategy' })}
                            >
                              <IconLayers size={14} />
                              <span>Register Strategy</span>
                            </button>
                          </div>
                        </div>
                      </section>
                    )}

                  {/* Accounts Matrix */}
                  <section className="panel">
                    <div className="panel-header">
                      <div>
                        <h2>Accounts &amp; Risk Matrix</h2>
                        <p className="panel-sub">
                          Live balance &amp; P&amp;L display <code>—</code> until a real broker adapter is connected.
                        </p>
                      </div>
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        onClick={() => setSection('accounts')}
                      >
                        Manage All ({desk.accounts.length})
                      </button>
                    </div>
                    {desk.accounts.length === 0 ? (
                      <div className="empty-row">
                        <span>No accounts linked yet.</span>
                        <button
                          type="button"
                          className="btn btn-primary btn-sm"
                          onClick={() => openModal({ kind: 'add-account' })}
                        >
                          <IconPlus size={13} />
                          <span>Add Account</span>
                        </button>
                      </div>
                    ) : (
                      <div className="table-wrap">
                        <table className="data-table">
                          <thead>
                            <tr>
                              <th>Account / Firm</th>
                              <th>Type</th>
                              <th className="num">Capital</th>
                              <th className="num">Daily Loss Cap</th>
                              <th className="num">Drawdown</th>
                              <th className="num">Live P&amp;L</th>
                              <th>Feed</th>
                              <th>Kill Switch</th>
                              <th className="right">Actions</th>
                            </tr>
                          </thead>
                          <tbody>
                            {desk.accounts.map((acc) => (
                              <tr key={acc.id}>
                                <td>
                                  <div className="cell-primary">{acc.name}</div>
                                  <div className="cell-sub mono">
                                    {acc.firm} · {acc.id}
                                  </div>
                                </td>
                                <td>
                                  <span className={`tag tag-${acc.category}`}>
                                    {CATEGORY_LABELS[acc.category]}
                                  </span>
                                </td>
                                <td className="num mono">{formatUsd(acc.startingBalance, true)}</td>
                                <td className="num mono">{formatUsd(acc.dailyLossLimit, true)}</td>
                                <td className="num mono">
                                  {acc.trailingDrawdownLimit
                                    ? `${formatUsd(acc.trailingDrawdownLimit, true)} (${acc.drawdownMode.toUpperCase()})`
                                    : '—'}
                                </td>
                                <td className="num mono muted">
                                  {acc.dailyPnl !== null ? formatUsd(acc.dailyPnl) : '—'}
                                </td>
                                <td>
                                  <span className="tag tag-muted">
                                    {acc.connectionStatus === 'connected' ? 'CONNECTED' : 'AWAITING FEED'}
                                  </span>
                                </td>
                                <td>
                                  <span
                                    className={`tag ${
                                      acc.killSwitch === 'latched' ? 'tag-danger' : 'tag-ok'
                                    }`}
                                  >
                                    {acc.killSwitch.toUpperCase()}
                                  </span>
                                </td>
                                <td className="right">
                                  <div className="row-actions">
                                    {acc.killSwitch === 'armed' ? (
                                      <button
                                        type="button"
                                        className="btn btn-xs btn-danger-outline"
                                        disabled={busy}
                                        onClick={() => runAction(() => api.latchKillSwitch(acc.id))}
                                      >
                                        Kill
                                      </button>
                                    ) : (
                                      <button
                                        type="button"
                                        className="btn btn-xs btn-amber-outline"
                                        disabled={busy}
                                        onClick={() => runAction(() => api.resetKillSwitch(acc.id))}
                                      >
                                        Reset
                                      </button>
                                    )}
                                    <button
                                      type="button"
                                      className="btn btn-xs btn-ghost-danger"
                                      disabled={busy}
                                      onClick={() => promptDisconnectAccount(acc)}
                                      title="Disconnect account"
                                    >
                                      <IconUnplug size={12} />
                                    </button>
                                  </div>
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    )}
                  </section>

                  {/* Split: Active Bots & Recent Audit */}
                  <div className="split-grid">
                    <section className="panel">
                      <div className="panel-header">
                        <h2>Bot Fleet Status</h2>
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm"
                          onClick={() => setSection('bots')}
                        >
                          Open Fleet ({desk.bots.length})
                        </button>
                      </div>
                      {desk.bots.length === 0 ? (
                        <div className="empty-row">
                          <span>No bots deployed yet.</span>
                          <button
                            type="button"
                            className="btn btn-ghost btn-sm"
                            disabled={desk.accounts.length === 0 || desk.strategies.length === 0}
                            onClick={() => openModal({ kind: 'add-bot' })}
                          >
                            <IconPlus size={13} />
                            <span>Register Bot</span>
                          </button>
                        </div>
                      ) : (
                        <div className="compact-list">
                          {desk.bots.slice(0, 6).map((bot) => {
                            const acc = accountById.get(bot.accountId)
                            const strat = strategyById.get(bot.strategyId)
                            return (
                              <div key={bot.id} className="compact-item">
                                <div>
                                  <div className="compact-title">
                                    <span className="mono tone-amber">{bot.code}</span>
                                    <span>{bot.name}</span>
                                  </div>
                                  <div className="cell-sub mono">
                                    {bot.symbol} · {strat?.code ?? '—'} · {acc?.name ?? '—'} · Max{' '}
                                    {bot.maxContracts} ct
                                  </div>
                                </div>
                                <div className="row-actions">
                                  <span className={`tag tag-bot-${bot.status}`}>
                                    {BOT_STATUS_LABELS[bot.status]}
                                  </span>
                                  {bot.status !== 'armed' ? (
                                    <button
                                      type="button"
                                      className="btn btn-xs btn-ok-outline"
                                      disabled={busy || acc?.killSwitch === 'latched' || bot.mode !== 'backtest_only'}
                                      onClick={() => runAction(() => api.commandBot(bot.id, 'arm'))}
                                    >
                                      Arm
                                    </button>
                                  ) : (
                                    <button
                                      type="button"
                                      className="btn btn-xs btn-amber-outline"
                                      disabled={busy}
                                      onClick={() => runAction(() => api.commandBot(bot.id, 'pause'))}
                                    >
                                      Pause
                                    </button>
                                  )}
                                </div>
                              </div>
                            )
                          })}
                        </div>
                      )}
                    </section>

                    <section className="panel">
                      <div className="panel-header">
                        <h2>Recent Desk Audit</h2>
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm"
                          onClick={() => setSection('audit')}
                        >
                          Full Ledger
                        </button>
                      </div>
                      {desk.events.length === 0 ? (
                        <div className="empty-row">
                          <span>No audit events recorded yet. Actions appear here in UTC.</span>
                        </div>
                      ) : (
                        <ul className="audit-mini-list">
                          {desk.events.slice(0, 6).map((ev) => (
                            <li key={ev.id} className="audit-mini-item">
                              <div className="audit-mini-head">
                                <span className={`tag tag-sev-${ev.severity.toLowerCase()}`}>
                                  {ev.category}
                                </span>
                                <span className="mono muted">{formatUtcTime(ev.timestamp)}</span>
                              </div>
                              <div className="audit-mini-title">{ev.title}</div>
                              <div className="audit-mini-detail">{ev.detail}</div>
                            </li>
                          ))}
                        </ul>
                      )}
                    </section>
                  </div>
                </div>
              )}

              {/* 02 ACCOUNTS */}
              {section === 'accounts' && (
                <div className="view-stack">
                  <div className="view-header">
                    <div>
                      <div className="eyebrow mono">02 // ACCOUNTS</div>
                      <h1>Prop Firm &amp; Personal Accounts</h1>
                    </div>
                    <div className="header-actions">
                      <button
                        type="button"
                        className="btn btn-primary"
                        onClick={() => openModal({ kind: 'add-account' })}
                      >
                        <IconPlus size={14} />
                        <span>Add Account</span>
                      </button>
                    </div>
                  </div>

                  <div className="filter-bar">
                    {([
                      ['all', `All (${desk.accounts.length})`],
                      [
                        'prop_eval',
                        `Prop Eval (${desk.accounts.filter((a) => a.category === 'prop_eval').length})`,
                      ],
                      [
                        'prop_funded',
                        `Prop Funded (${desk.accounts.filter((a) => a.category === 'prop_funded').length})`,
                      ],
                      [
                        'personal',
                        `Personal (${desk.accounts.filter((a) => a.category === 'personal').length})`,
                      ],
                    ] as const).map(([val, label]) => (
                      <button
                        key={val}
                        type="button"
                        className={`filter-pill${accountFilter === val ? ' filter-pill-active' : ''}`}
                        onClick={() => setAccountFilter(val)}
                      >
                        {label}
                      </button>
                    ))}
                  </div>

                  {filteredAccounts.length === 0 ? (
                    <section className="panel empty-panel">
                      <h3>No accounts in this view</h3>
                      <p>
                        Register your prop firm evaluation, funded, or personal futures accounts to configure risk rules and assign bots.
                      </p>
                      <button
                        type="button"
                        className="btn btn-primary"
                        onClick={() => openModal({ kind: 'add-account' })}
                      >
                        <IconPlus size={14} />
                        <span>Add Account</span>
                      </button>
                    </section>
                  ) : (
                    <div className="entity-grid">
                      {filteredAccounts.map((acc) => {
                        const assigned = botsByAccount.get(acc.id) ?? []
                        return (
                          <article
                            key={acc.id}
                            className={`entity-card${acc.killSwitch === 'latched' ? ' entity-card-alert' : ''}`}
                          >
                            <div className="entity-card-top">
                              <div>
                                <div className="entity-badges">
                                  <span className={`tag tag-${acc.category}`}>
                                    {CATEGORY_LABELS[acc.category]}
                                  </span>
                                  <span className="tag tag-muted">{acc.firm}</span>
                                  <span
                                    className={`tag ${
                                      acc.killSwitch === 'latched' ? 'tag-danger' : 'tag-ok'
                                    }`}
                                  >
                                    KS: {acc.killSwitch.toUpperCase()}
                                  </span>
                                </div>
                                <h3 className="entity-title">{acc.name}</h3>
                                <div className="entity-id mono">
                                  {acc.id} · Adapter: {BROKER_LABELS[acc.brokerAdapter]} (
                                  {acc.connectionStatus.toUpperCase()})
                                </div>
                              </div>
                              <button
                                type="button"
                                className="btn btn-sm btn-ghost-danger"
                                disabled={busy}
                                onClick={() => promptDisconnectAccount(acc)}
                              >
                                <IconUnplug size={13} />
                                <span>Disconnect</span>
                              </button>
                            </div>

                            <dl className="spec-grid">
                              <div>
                                <dt>STARTING CAPITAL</dt>
                                <dd className="mono">{formatUsd(acc.startingBalance)}</dd>
                              </div>
                              <div>
                                <dt>DAILY LOSS LIMIT</dt>
                                <dd className="mono">{formatUsd(acc.dailyLossLimit)}</dd>
                              </div>
                              <div>
                                <dt>TRAILING DRAWDOWN</dt>
                                <dd className="mono">
                                  {acc.trailingDrawdownLimit
                                    ? `${formatUsd(acc.trailingDrawdownLimit)} · ${DRAWDOWN_LABELS[acc.drawdownMode]}`
                                    : 'None'}
                                </dd>
                              </div>
                              <div>
                                <dt>PROFIT TARGET</dt>
                                <dd className="mono">{formatUsd(acc.profitTarget)}</dd>
                              </div>
                              <div>
                                <dt>MAX CONTRACTS</dt>
                                <dd className="mono">{acc.maxContracts} ct</dd>
                              </div>
                              <div>
                                <dt>ASSIGNED BOTS</dt>
                                <dd className="mono">{assigned.length}</dd>
                              </div>
                            </dl>

                            {acc.notes && <p className="entity-notes">{acc.notes}</p>}

                            <div className="entity-card-footer">
                              <span className="mono muted">
                                LIVE BALANCE: {acc.currentBalance !== null ? formatUsd(acc.currentBalance) : 'AWAITING BROKER FEED'}
                              </span>
                              <div className="row-actions">
                                <button type="button" className="btn btn-sm btn-ghost" disabled={busy}
                                  onClick={() => openModal({ kind: 'add-account', account: acc })}>Edit</button>
                                {acc.killSwitch === 'armed' ? (
                                  <button
                                    type="button"
                                    className="btn btn-sm btn-danger-outline"
                                    disabled={busy}
                                    onClick={() => runAction(() => api.latchKillSwitch(acc.id))}
                                  >
                                    <IconShieldAlert size={13} />
                                    <span>Latch Kill Switch</span>
                                  </button>
                                ) : (
                                  <button
                                    type="button"
                                    className="btn btn-sm btn-amber-outline"
                                    disabled={busy}
                                    onClick={() => runAction(() => api.resetKillSwitch(acc.id))}
                                  >
                                    Reset Kill Switch
                                  </button>
                                )}
                              </div>
                            </div>
                          </article>
                        )
                      })}
                    </div>
                  )}
                </div>
              )}

              {/* 03 BOTS */}
              {section === 'bots' && (
                <div className="view-stack">
                  <div className="view-header">
                    <div>
                      <div className="eyebrow mono">03 // BOT FLEET</div>
                      <h1>Bot Orchestration &amp; Controls</h1>
                    </div>
                    <div className="header-actions">
                      <button
                        type="button"
                        className="btn btn-primary"
                        disabled={desk.accounts.length === 0 || desk.strategies.length === 0}
                        onClick={() => openModal({ kind: 'add-bot' })}
                      >
                        <IconPlus size={14} />
                        <span>Register Bot</span>
                      </button>
                    </div>
                  </div>

                  {(desk.accounts.length === 0 || desk.strategies.length === 0) && (
                    <div className="alert-strip alert-info">
                      <span>
                        To deploy a bot, register at least <strong>1 Account</strong> and{' '}
                        <strong>1 Strategy</strong> first.
                      </span>
                      <div className="row-actions">
                        {desk.accounts.length === 0 && (
                          <button
                            type="button"
                            className="btn btn-xs btn-primary"
                            onClick={() => openModal({ kind: 'add-account' })}
                          >
                            + Account
                          </button>
                        )}
                        {desk.strategies.length === 0 && (
                          <button
                            type="button"
                            className="btn btn-xs btn-primary"
                            onClick={() => openModal({ kind: 'add-strategy' })}
                          >
                            + Strategy
                          </button>
                        )}
                      </div>
                    </div>
                  )}

                  {desk.accounts.length > 0 && (
                    <div className="filter-bar">
                      <button
                        type="button"
                        className={`filter-pill${botAccountFilter === 'all' ? ' filter-pill-active' : ''}`}
                        onClick={() => setBotAccountFilter('all')}
                      >
                        All Accounts ({desk.bots.length})
                      </button>
                      {desk.accounts.map((acc) => (
                        <button
                          key={acc.id}
                          type="button"
                          className={`filter-pill${
                            botAccountFilter === acc.id ? ' filter-pill-active' : ''
                          }`}
                          onClick={() => setBotAccountFilter(acc.id)}
                        >
                          {acc.name} ({botsByAccount.get(acc.id)?.length ?? 0})
                        </button>
                      ))}
                    </div>
                  )}

                  {filteredBots.length === 0 ? (
                    <section className="panel empty-panel">
                      <h3>No bots deployed</h3>
                      <p>
                        Bind a strategy to a prop or personal account with explicit contract and daily trade limits.
                      </p>
                      <button
                        type="button"
                        className="btn btn-primary"
                        disabled={desk.accounts.length === 0 || desk.strategies.length === 0}
                        onClick={() => openModal({ kind: 'add-bot' })}
                      >
                        <IconPlus size={14} />
                        <span>Register Bot</span>
                      </button>
                    </section>
                  ) : (
                    <section className="panel">
                      <div className="table-wrap">
                        <table className="data-table">
                          <thead>
                            <tr>
                              <th>Code</th>
                              <th>Bot / Strategy</th>
                              <th>Account</th>
                              <th>Symbol</th>
                              <th className="num">Risk Cap</th>
                              <th>Mode</th>
                              <th>Status</th>
                              <th className="right">Controls</th>
                            </tr>
                          </thead>
                          <tbody>
                            {filteredBots.map((bot) => {
                              const acc = accountById.get(bot.accountId)
                              const strat = strategyById.get(bot.strategyId)
                              const ksLatched = acc?.killSwitch === 'latched'
                              return (
                                <tr key={bot.id}>
                                  <td className="mono tone-amber">{bot.code}</td>
                                  <td>
                                    <div className="cell-primary">{bot.name}</div>
                                    <div className="cell-sub mono">
                                      {strat ? `${strat.code} · ${strat.name}` : bot.strategyId}
                                    </div>
                                  </td>
                                  <td>
                                    <div className="cell-primary">{acc?.name ?? bot.accountId}</div>
                                    <div className="cell-sub mono">
                                      {acc ? `${acc.firm} · ${CATEGORY_LABELS[acc.category]}` : ''}
                                    </div>
                                  </td>
                                  <td className="mono">{bot.symbol}</td>
                                  <td className="num mono">
                                    {bot.maxContracts} ct
                                    {bot.maxDailyTrades ? ` · ${bot.maxDailyTrades}/day` : ''}
                                  </td>
                                  <td>
                                    <span className="tag tag-muted">{MODE_LABELS[bot.mode]}</span>
                                  </td>
                                  <td>
                                    <span className={`tag tag-bot-${bot.status}`}>
                                      {BOT_STATUS_LABELS[bot.status]}
                                    </span>
                                  </td>
                                  <td className="right">
                                    <div className="row-actions">
                                      {bot.status !== 'armed' && (
                                        <button
                                          type="button"
                                          className="btn btn-xs btn-ok-outline"
                                          disabled={busy || ksLatched || bot.mode !== 'backtest_only'}
                                          title={
                                            ksLatched
                                              ? 'Reset account kill switch before arming'
                                              : bot.mode !== 'backtest_only' ? 'Broker execution is unavailable' : 'Arm configuration for research'
                                          }
                                          onClick={() =>
                                            runAction(() => api.commandBot(bot.id, 'arm'))
                                          }
                                        >
                                          Arm
                                        </button>
                                      )}
                                      {bot.status === 'armed' && (
                                        <button
                                          type="button"
                                          className="btn btn-xs btn-amber-outline"
                                          disabled={busy}
                                          onClick={() =>
                                            runAction(() => api.commandBot(bot.id, 'pause'))
                                          }
                                        >
                                          Pause
                                        </button>
                                      )}
                                      {bot.status !== 'halted' && bot.status !== 'stopped' && (
                                        <button
                                          type="button"
                                          className="btn btn-xs btn-danger-outline"
                                          disabled={busy}
                                          onClick={() =>
                                            runAction(() => api.commandBot(bot.id, 'halt'))
                                          }
                                        >
                                          Halt
                                        </button>
                                      )}
                                      <button type="button" className="btn btn-xs btn-ghost" disabled={busy}
                                        onClick={() => openModal({ kind: 'add-bot', source: bot })}>Clone</button>
                                      <button
                                        type="button"
                                        className="btn btn-xs btn-ghost-danger"
                                        disabled={busy || bot.status === 'armed' || bot.status === 'paused'}
                                        onClick={() => promptDisconnectBot(bot)}
                                        title="Disconnect & remove bot"
                                      >
                                        <IconUnplug size={12} />
                                        <span>Disconnect</span>
                                      </button>
                                    </div>
                                  </td>
                                </tr>
                              )
                            })}
                          </tbody>
                        </table>
                      </div>
                    </section>
                  )}
                </div>
              )}

              {/* 04 STRATEGIES */}
              {section === 'strategies' && (
                <div className="view-stack">
                  <div className="view-header">
                    <div>
                      <div className="eyebrow mono">04 // STRATEGIES</div>
                      <h1>Strategy Registry</h1>
                    </div>
                    <div className="header-actions">
                      <button
                        type="button"
                        className="btn btn-primary"
                        onClick={() => openModal({ kind: 'add-strategy' })}
                      >
                        <IconPlus size={14} />
                        <span>Register Strategy</span>
                      </button>
                    </div>
                  </div>

                  {desk.strategies.length === 0 ? (
                    <section className="panel empty-panel">
                      <h3>No strategies registered</h3>
                      <p>
                        Register each futures strategy with its target instruments, timeframe, direction, and tunable parameters.
                      </p>
                      <button
                        type="button"
                        className="btn btn-primary"
                        onClick={() => openModal({ kind: 'add-strategy' })}
                      >
                        <IconPlus size={14} />
                        <span>Register Strategy</span>
                      </button>
                    </section>
                  ) : (
                    <div className="entity-grid">
                      {desk.strategies.map((strat) => {
                        const assigned = botsByStrategy.get(strat.id) ?? []
                        const paramEntries = Object.entries(strat.parameters)
                        return (
                          <article key={strat.id} className="entity-card">
                            <div className="entity-card-top">
                              <div>
                                <div className="entity-badges">
                                  <span className="tag tag-amber mono">{strat.code}</span>
                                  <span className="tag tag-muted mono">{strat.timeframe}</span>
                                  <span className="tag tag-muted">
                                    {DIRECTION_LABELS[strat.direction]}
                                  </span>
                                </div>
                                <h3 className="entity-title">{strat.name}</h3>
                                <div className="entity-id mono">
                                  {strat.id} · {assigned.length} active bot
                                  {assigned.length === 1 ? '' : 's'}
                                </div>
                              </div>
                              <button
                                type="button"
                                className="btn btn-sm btn-ghost-danger"
                                disabled={busy}
                                onClick={() => promptDisconnectStrategy(strat)}
                              >
                                <IconUnplug size={13} />
                                <span>Remove</span>
                              </button>
                            </div>

                            {strat.instruments.length > 0 && (
                              <div className="chip-row">
                                {strat.instruments.map((sym) => (
                                  <span key={sym} className="ticker-pill mono">
                                    {sym}
                                  </span>
                                ))}
                              </div>
                            )}

                            {strat.description && <p className="entity-notes">{strat.description}</p>}

                            {paramEntries.length > 0 && (
                              <div className="param-box">
                                <div className="param-box-title">PARAMETERS</div>
                                <dl className="param-grid">
                                  {paramEntries.map(([k, v]) => (
                                    <div key={k}>
                                      <dt className="mono">{k}</dt>
                                      <dd className="mono">{String(v)}</dd>
                                    </div>
                                  ))}
                                </dl>
                              </div>
                            )}
                          </article>
                        )
                      })}
                    </div>
                  )}
                </div>
              )}

              {/* 05 DATA & BACKTEST */}
              {section === 'data' && (
                <div className="view-stack">
                  <div className="view-header">
                    <div>
                      <div className="eyebrow mono">05 // DATA &amp; BACKTEST</div>
                      <h1>Databento Archives &amp; Backtest Staging</h1>
                    </div>
                    <div className="header-actions">
                      <button
                        type="button"
                        className="btn btn-primary"
                        onClick={() => openModal({ kind: 'add-data' })}
                      >
                        <IconPlus size={14} />
                        <span>Connect Databento Dataset</span>
                      </button>
                    </div>
                  </div>

                  {/* Connected Datasets */}
                  {desk.dataSources.length === 0 ? (
                    <section className="panel empty-panel">
                      <h3>No Databento datasets connected</h3>
                      <p>
                        Point to your local directory or file containing Databento futures data (<code>.dbn.zst</code>, <code>.dbn</code>, <code>.parquet</code>, <code>.csv</code>). Linking is read-only and you can disconnect anytime.
                      </p>
                      <button
                        type="button"
                        className="btn btn-primary"
                        onClick={() => openModal({ kind: 'add-data' })}
                      >
                        <IconDatabase size={14} />
                        <span>Connect Databento Dataset</span>
                      </button>
                    </section>
                  ) : (
                    <div className="entity-grid">
                      {desk.dataSources.map((ds) => (
                        <article
                          key={ds.id}
                          className={`entity-card${['invalid', 'path_missing', 'scan_incomplete'].includes(ds.status) ? ' entity-card-warn' : ''}`}
                        >
                          <div className="entity-card-top">
                            <div>
                              <div className="entity-badges">
                                <span
                                  className={`tag ${
                                    ds.status === 'header_verified' ? 'tag-ok' : 'tag-warn'
                                  }`}
                                >
                                  {DATA_STATUS[ds.status]}
                                </span>
                                <span className="tag tag-amber mono">
                                  {ds.provider.toUpperCase()}
                                </span>
                                <span className="tag tag-muted mono">{ds.schemaType}</span>
                              </div>
                              <h3 className="entity-title">{ds.name}</h3>
                              <div className="path-pill mono">{ds.path}</div>
                              {ds.scanDetail && <p className="muted">{ds.scanDetail}</p>}
                            </div>
                            <div className="row-actions">
                              <button
                                type="button"
                                className="btn btn-sm btn-ghost"
                                disabled={busy}
                                onClick={() => runAction(() => api.rescanDataSource(ds.id))}
                                title="Re-scan filesystem path"
                              >
                                <IconRefresh size={13} />
                                <span>Re-scan</span>
                              </button>
                              <button
                                type="button"
                                className="btn btn-sm btn-ghost-danger"
                                disabled={busy}
                                onClick={() => promptDisconnectDataset(ds)}
                              >
                                <IconUnplug size={13} />
                                <span>Disconnect</span>
                              </button>
                            </div>
                          </div>

                          <dl className="spec-grid">
                            <div>
                              <dt>DATA FILES</dt>
                              <dd className="mono">{ds.fileCount.toLocaleString()}</dd>
                            </div>
                            <div>
                              <dt>TOTAL SIZE</dt>
                              <dd className="mono">{formatBytes(ds.totalBytes)}</dd>
                            </div>
                            <div>
                              <dt>FORMATS DETECTED</dt>
                              <dd className="mono">
                                {ds.detectedFormats.length > 0 ? ds.detectedFormats.join(', ') : '—'}
                              </dd>
                            </div>
                            <div>
                              <dt>LAST VERIFIED</dt>
                              <dd className="mono">
                                {ds.lastScannedAt ? formatUtcTime(ds.lastScannedAt) : '—'}
                              </dd>
                            </div>
                          </dl>

                          {ds.symbols.length > 0 && (
                            <div className="chip-row">
                              {ds.symbols.map((sym) => (
                                <span key={sym} className="ticker-pill mono">
                                  {sym}
                                </span>
                              ))}
                            </div>
                          )}

                          {ds.sampleFiles.length > 0 && (
                            <div className="param-box">
                              <div className="param-box-title">SAMPLE DETECTED FILES</div>
                              <ul className="sample-files mono">
                                {ds.sampleFiles.map((file) => (
                                  <li key={file}>{file}</li>
                                ))}
                              </ul>
                            </div>
                          )}
                        </article>
                      ))}
                    </div>
                  )}

                  {/* Backtest Readiness Panel */}
                  <section className="panel">
                    <div className="panel-header">
                      <div>
                        <h2>Backtest Engine Readiness</h2>
                        <p className="panel-sub">
                          These registries hold the inputs for future historical runs.
                        </p>
                      </div>
                    </div>
                    <div className="readiness-grid">
                      <div className="readiness-item">
                        <span className="kpi-label">1. DATABENTO DATASETS</span>
                        <strong className="mono">
                          {desk.summary.connectedDataSources} Discovered ({desk.summary.totalDataFiles}{' '}
                          files)
                        </strong>
                        <span className="muted">
                          {desk.summary.connectedDataSources > 0
                            ? 'Validate aligned bars and instrument mappings before running a session.'
                            : 'Connect your local Databento folder above.'}
                        </span>
                      </div>
                      <div className="readiness-item">
                        <span className="kpi-label">2. STRATEGIES</span>
                        <strong className="mono">{desk.strategies.length} Registered</strong>
                        <span className="muted">
                          {desk.strategies.length > 0
                            ? 'Ready to bind to Python strategy runner modules.'
                            : 'Register at least one strategy in 04 Strategies.'}
                        </span>
                      </div>
                      <div className="readiness-item">
                        <span className="kpi-label">3. ACCOUNT RISK TEMPLATES</span>
                        <strong className="mono">{desk.accounts.length} Profiles</strong>
                        <span className="muted">
                          {desk.accounts.length > 0
                            ? 'Backtests will evaluate daily loss & trailing drawdown rules.'
                            : 'Add a prop or personal account profile in 02 Accounts.'}
                        </span>
                      </div>
                    </div>
                  </section>
                </div>
              )}

              {/* 06 AUDIT LOG */}
              {section === 'audit' && (
                <div className="view-stack">
                  <div className="view-header">
                    <div>
                      <div className="eyebrow mono">06 // AUDIT LEDGER</div>
                      <h1>Operator &amp; Risk Event Log</h1>
                    </div>
                    <div className="header-actions">
                      <button
                        type="button"
                        className="btn btn-ghost"
                        disabled={busy || desk.events.length === 0}
                        onClick={() =>
                          openModal({
                            kind: 'confirm',
                            title: 'Clear Audit View',
                            message: 'Hide prior entries from the desk view? The SQLite records are retained.',
                            confirmLabel: 'Clear View',
                            danger: false,
                            action: () => api.clearEvents(),
                          })
                        }
                      >
                        Clear View
                      </button>
                    </div>
                  </div>

                  <div className="filter-bar">
                    {(['ALL', 'ACCOUNT', 'BOT', 'STRATEGY', 'DATA', 'RISK', 'SYSTEM'] as const).map(
                      (cat) => (
                        <button
                          key={cat}
                          type="button"
                          className={`filter-pill mono${
                            auditFilter === cat ? ' filter-pill-active' : ''
                          }`}
                          onClick={() => setAuditFilter(cat)}
                        >
                          {cat}
                        </button>
                      )
                    )}
                  </div>

                  <section className="panel">
                    {filteredEvents.length === 0 ? (
                      <div className="empty-row">
                        <span>No matching audit entries recorded.</span>
                      </div>
                    ) : (
                      <div className="table-wrap">
                        <table className="data-table">
                          <thead>
                            <tr>
                              <th>Timestamp (UTC)</th>
                              <th>Severity</th>
                              <th>Category</th>
                              <th>Event</th>
                              <th>Details</th>
                            </tr>
                          </thead>
                          <tbody>
                            {filteredEvents.map((ev) => (
                              <tr key={ev.id}>
                                <td className="mono muted nowrap">{formatUtcDateTime(ev.timestamp)}</td>
                                <td>
                                  <span className={`tag tag-sev-${ev.severity.toLowerCase()}`}>
                                    {ev.severity}
                                  </span>
                                </td>
                                <td className="mono">{ev.category}</td>
                                <td className="cell-primary">{ev.title}</td>
                                <td className="muted">{ev.detail}</td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    )}
                  </section>
                </div>
              )}
            </>
          )}
        </main>
      </div>

      {/* Modals */}
      {modal?.kind === 'add-account' && (
        <AddAccountModal
          account={modal.account}
          busy={busy}
          error={modalError}
          onSubmit={(payload: AccountCreatePayload) =>
            runAction(() => modal.account ? api.updateAccount(modal.account.id, payload) : api.createAccount(payload),
              { closeModal: true, forModal: true })
          }
          onClose={closeModal}
        />
      )}

      {modal?.kind === 'add-strategy' && (
        <AddStrategyModal
          busy={busy}
          error={modalError}
          onSubmit={(payload: StrategyCreatePayload) =>
            runAction(() => api.createStrategy(payload), { closeModal: true, forModal: true })
          }
          onClose={closeModal}
        />
      )}

      {modal?.kind === 'add-bot' && desk && (
        <AddBotModal
          source={modal.source}
          accounts={desk.accounts}
          strategies={desk.strategies}
          busy={busy}
          error={modalError}
          onSubmit={(payload: BotCreatePayload) =>
            runAction(() => api.createBot(payload), { closeModal: true, forModal: true })
          }
          onClose={closeModal}
        />
      )}

      {modal?.kind === 'add-data' && (
        <AddDataSourceModal
          busy={busy}
          error={modalError}
          onSubmit={(payload: DataSourceCreatePayload) =>
            runAction(() => api.createDataSource(payload), { closeModal: true, forModal: true })
          }
          onClose={closeModal}
        />
      )}

      {modal?.kind === 'confirm' && (
        <ConfirmModal
          title={modal.title}
          message={modal.message}
          confirmLabel={modal.confirmLabel}
          danger={modal.danger}
          busy={busy}
          error={modalError}
          onConfirm={() => runAction(modal.action, { closeModal: true, forModal: true })}
          onClose={closeModal}
        />
      )}
    </div>
  )
}
