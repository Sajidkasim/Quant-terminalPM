import { type ReactNode, useEffect, useMemo, useRef, useState } from 'react'
import { api, ApiError } from './api'
import { Backtests } from './components/Backtests'
import {
  IconChart,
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
  BacktestSummary,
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
  const [backtestTarget, setBacktestTarget] = useState<{ runId?: string; strategy?: Strategy }>({})
  const [referenceRun, setReferenceRun] = useState<BacktestSummary | null>(null)
  const [savedBacktests, setSavedBacktests] = useState<BacktestSummary[]>()
  const runCount = savedBacktests?.length
  useEffect(() => {
    if (section !== 'overview') return
    const controller = new AbortController()
    void api.listBacktests(controller.signal).then((runs) => {
      if (!controller.signal.aborted) setSavedBacktests(runs)
    }).catch(() => {
      if (!controller.signal.aborted) setSavedBacktests(undefined)
    })
    return () => controller.abort()
  }, [section])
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
    const bots = botsByAccount.get(acc.id) ?? []
    const active = bots.filter((b) => b.status === 'armed' || b.status === 'paused').length
    const extra = active > 0
      ? ` ${active} bot${active === 1 ? ' is' : 's are'} currently active or paused — lock the account or stop them first.`
      : bots.length > 0
        ? ` This will also remove ${bots.length} stopped bot${bots.length === 1 ? '' : 's'} assigned to this account.`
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
    const bots = botsByStrategy.get(strat.id) ?? []
    const active = bots.filter((b) => b.status === 'armed' || b.status === 'paused').length
    const extra = active > 0
      ? ` ${active} bot${active === 1 ? ' is' : 's are'} currently active or paused — stop them first before removing this strategy.`
      : bots.length > 0
        ? ` ${bots.length} stopped bot${bots.length === 1 ? '' : 's'} using this strategy will also be removed.`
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

  const researchNav: Array<{ id: NavSection; label: string; icon: ReactNode }> = [
    { id: 'overview', label: 'Overview', icon: <IconGrid /> },
    { id: 'backtests', label: 'Backtests', icon: <IconChart /> },
    { id: 'strategies', label: 'Strategies', icon: <IconLayers /> },
    { id: 'data', label: 'Market Data', icon: <IconDatabase /> },
  ]
  const deskNav: Array<{ id: NavSection; label: string; icon: ReactNode }> = [
    { id: 'accounts', label: 'Accounts', icon: <IconVault /> },
    { id: 'bots', label: 'Bots', icon: <IconCpu /> },
    { id: 'audit', label: 'Activity', icon: <IconTerminal /> },
  ]
  const usableData = Boolean(desk?.dataSources.some((source) =>
    source.schemaType !== 'definition' && ['header_verified', 'discovered'].includes(source.status)
  ))
  const nextStep = !usableData
    ? { title: 'Add historical data', description: 'Start with the prices your strategy will be tested on.', label: 'Add Data', action: () => openModal({ kind: 'add-data' }) }
    : !desk?.strategies.length
      ? { title: 'Add a strategy', description: 'Record the markets, rules, and settings you want to test.', label: 'Add Strategy', action: () => openModal({ kind: 'add-strategy' }) }
      : !runCount
        ? { title: 'Review a backtest', description: 'Import a completed run and check its trades, rules, and drawdown.', label: 'Open Backtests', action: () => openBacktests() }
        : !desk.accounts.length
          ? { title: 'Add an account profile', description: 'Set up the account and limits you want a bot to use.', label: 'Add Account', action: () => openModal({ kind: 'add-account' }) }
          : !desk.bots.length
            ? { title: 'Set up a bot', description: 'Choose an account and a strategy after reviewing its results.', label: 'Open Bot Setup', action: () => goToSection('bots') }
            : null

  function goToSection(next: NavSection) {
    if (next === 'backtests') setBacktestTarget({})
    if (next !== 'accounts' && next !== 'bots') setReferenceRun(null)
    setSection(next)
    window.scrollTo(0, 0)
  }

  function openBacktests(target: { runId?: string; strategy?: Strategy } = {}) {
    goToSection('backtests')
    setBacktestTarget(target)
  }

  function planBot(run: BacktestSummary) {
    setReferenceRun(run)
    goToSection(desk?.accounts.length ? 'bots' : 'accounts')
  }

  return (
    <div className="terminal-root">
      {/* Persistent Top Command Strip */}
      <header className="command-bar">
        <div className="command-left">
          <div className="brand-lockup">
            <span className="brand-badge">PQ</span>
            <span className="brand-name">Primus Bot Desk</span>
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
            title={theme === 'dark' ? 'Use light theme' : 'Use dark theme'}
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
            <span>Lock all accounts</span>
          </button>
        </div>
      </header>

      <div className="workspace-frame">
        {/* Left Navigation Rail */}
        <aside className="nav-rail">
          <nav className="nav-list" aria-label="Desk navigation">
            <div className="nav-group-label">Research</div>
            {researchNav.map((item) => (
              <button
                key={item.id}
                type="button"
                className={`nav-item${section === item.id ? ' nav-item-active' : ''}`}
                aria-current={section === item.id ? 'page' : undefined}
                onClick={() => goToSection(item.id)}
              >
                <span className="nav-icon">{item.icon}</span>
                <span className="nav-label">{item.label}</span>
              </button>
            ))}
            <div className="nav-group-label">Desk</div>
            {deskNav.map((item) => (
              <button
                key={item.id}
                type="button"
                className={`nav-item${section === item.id ? ' nav-item-active' : ''}`}
                aria-current={section === item.id ? 'page' : undefined}
                onClick={() => goToSection(item.id)}
              >
                <span className="nav-icon">{item.icon}</span>
                <span className="nav-label">{item.label}</span>
              </button>
            ))}
          </nav>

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

          {!desk ? (
            <p className="loading-state" role="status">{offline ? "Waiting for the desk to reconnect…" : "Loading desk…"}</p>
          ) : (
            <>
              {section === 'backtests' && <Backtests strategies={desk.strategies} datasets={desk.dataSources}
                initialRunId={backtestTarget.runId} initialStrategy={backtestTarget.strategy} onPlanBot={planBot} />}

              {referenceRun && (section === 'accounts' || section === 'bots') && (
                <section className="panel next-step" aria-label="Backtest reference">
                  <div>
                    <h2>Bot setup</h2>
                    <p className="panel-sub">Reviewing {referenceRun.strategyName} · {referenceRun.strategyVersion} · {referenceRun.periodStart} to {referenceRun.periodEnd}</p>
                    <p className="panel-sub">{section === 'accounts' ? 'Add or review the account you want to assign.' : 'Choose the account and strategy explicitly. The backtest is a reference for your review.'}</p>
                  </div>
                  <div className="row-actions">
                    <button type="button" className="btn btn-ghost" onClick={() => openBacktests({ runId: referenceRun.id })}>Back to run</button>
                    {section === 'accounts' && desk.accounts.length > 0 &&
                      <button type="button" className="btn btn-primary" onClick={() => goToSection('bots')}>Continue to Bots</button>}
                  </div>
                </section>
              )}

              {section === 'overview' && (
                <div className="view-stack">
                  <div className="view-header">
                    <div>
                      <h1>Overview</h1>
                      <p className="view-sub">Research backtests, strategy profiles, and account guardrails in one place.</p>
                    </div>
                    <div className="header-actions">
                      <button type="button" className="btn btn-primary" onClick={() => openBacktests()}>
                        <IconChart size={14} />
                        <span>Open Backtests</span>
                      </button>
                    </div>
                  </div>
                  <div className="kpi-strip overview-kpis">
                    <button type="button" className="kpi-card kpi-card-btn" onClick={() => openBacktests()}>
                      <span className="kpi-label">SAVED BACKTESTS</span>
                      <span className="kpi-value mono">{runCount ?? '—'}</span>
                      <span className="kpi-meta">Inspect runs &amp; 5s replay</span>
                    </button>
                    <button type="button" className="kpi-card kpi-card-btn" onClick={() => goToSection('data')}>
                      <span className="kpi-label">DATA ARCHIVES</span>
                      <span className="kpi-value mono">{desk.summary.connectedDataSources}</span>
                      <span className="kpi-meta">{desk.summary.totalDataFiles} files linked</span>
                    </button>
                    <button type="button" className="kpi-card kpi-card-btn" onClick={() => goToSection('accounts')}>
                      <span className="kpi-label">ACCOUNTS</span>
                      <span className="kpi-value mono">{desk.summary.totalAccounts}</span>
                      <span className="kpi-meta">{desk.summary.propAccounts} prop · {desk.summary.personalAccounts} personal</span>
                    </button>
                    <button type="button" className="kpi-card kpi-card-btn" onClick={() => goToSection('bots')}>
                      <span className="kpi-label">BOTS</span>
                      <span className="kpi-value mono">{desk.summary.totalBots}</span>
                      <span className="kpi-meta">{desk.summary.armedBots} active · {desk.summary.latchedKillSwitches ? `${desk.summary.latchedKillSwitches} locked` : 'safety clear'}</span>
                    </button>
                  </div>
                  {nextStep && (
                    <section className="panel next-step" aria-label="Next step">
                      <div>
                        <h2>{nextStep.title}</h2>
                        <p className="panel-sub">{nextStep.description}</p>
                      </div>
                      <button type="button" className="btn btn-primary" disabled={busy || offline}
                        onClick={nextStep.action}>{nextStep.label}</button>
                    </section>
                  )}
                  <div className="overview-bento-top">
                    {(() => {
                      const runs = savedBacktests ?? []
                      const totalTrades = runs.reduce((acc, r) => acc + r.tradeCount, 0)
                      const knownWins = runs.reduce((acc, r) => acc + (r.wins ?? 0), 0)
                      const knownTrades = runs.reduce((acc, r) => acc + (r.wins !== null ? r.tradeCount : 0), 0)
                      const knownLosses = Math.max(0, knownTrades - knownWins)
                      const winPct = knownTrades > 0 ? (knownWins / knownTrades) * 100 : 0
                      const totalNet = runs.reduce((acc, r) => acc + r.netPnlCents, 0)
                      const radius = 40
                      const circumference = 2 * Math.PI * radius
                      const winArc = knownTrades > 0 ? (knownWins / knownTrades) * circumference : 0
                      const lossArc = knownTrades > 0 ? (knownLosses / knownTrades) * circumference : 0
                      const recentBars = runs.slice(0, 6).reverse()
                      const maxAbs = Math.max(1, ...recentBars.map((r) => Math.abs(r.netPnlCents)))
                      return <>
                        <section className="panel bento-card">
                          <div className="panel-header">
                            <h2>Win / Loss ratio</h2>
                            <span className="panel-sub mono">{runs.length} saved</span>
                          </div>
                          <div className="donut-wrap">
                            <svg className="donut-svg" viewBox="0 0 100 100" role="img"
                              aria-label={knownTrades ? `Overall saved win rate ${winPct.toFixed(1)} percent` : 'No saved trades yet'}>
                              <circle cx="50" cy="50" r={radius} className="donut-track" />
                              {knownLosses > 0 && (
                                <circle cx="50" cy="50" r={radius} className="donut-loss"
                                  strokeDasharray={`${lossArc} ${circumference}`}
                                  strokeDashoffset={-winArc} />
                              )}
                              {knownWins > 0 && (
                                <circle cx="50" cy="50" r={radius} className="donut-win"
                                  strokeDasharray={`${winArc} ${circumference}`} />
                              )}
                              <text x="50" y="48" textAnchor="middle" className="donut-main">
                                {knownTrades ? `${winPct.toFixed(0)}%` : '—'}
                              </text>
                              <text x="50" y="61" textAnchor="middle" className="donut-sub">
                                {knownTrades ? 'WIN RATE' : 'NO TRADES'}
                              </text>
                            </svg>
                            <dl className="donut-legend">
                              <div><dt><span className="legend-dot legend-win" />Wins</dt><dd className="mono">{knownWins}</dd></div>
                              <div><dt><span className="legend-dot legend-loss" />Non-wins</dt><dd className="mono">{knownLosses}</dd></div>
                              <div><dt>Closed trades</dt><dd className="mono">{totalTrades}</dd></div>
                              <div><dt>Combined net</dt><dd className={`mono ${totalNet > 0 ? 'tone-green' : totalNet < 0 ? 'tone-red' : ''}`}>{formatUsd(totalNet / 100)}</dd></div>
                            </dl>
                          </div>
                        </section>

                        <section className="panel bento-card">
                          <div className="panel-header">
                            <h2>Saved runs P&amp;L</h2>
                            <button type="button" className="btn-link panel-sub" onClick={() => openBacktests()}>All runs</button>
                          </div>
                          {recentBars.length === 0 ? (
                            <p className="empty-row">Save a backtest run to compare monthly net P&amp;L here.</p>
                          ) : (
                            <div className="pnl-bars-wrap">
                              {recentBars.map((item) => {
                                const heightPct = Math.max(12, Math.round((Math.abs(item.netPnlCents) / maxAbs) * 100))
                                const pos = item.netPnlCents >= 0
                                return (
                                  <button
                                    key={item.id}
                                    type="button"
                                    className="pnl-bar-col"
                                    title={`${item.strategyName} · ${item.periodStart} · ${formatUsd(item.netPnlCents / 100)}`}
                                    onClick={() => openBacktests({ runId: item.id })}
                                  >
                                    <span className={`pnl-bar-val mono ${pos ? 'tone-green' : 'tone-red'}`}>
                                      {formatUsd(item.netPnlCents / 100)}
                                    </span>
                                    <div className="pnl-bar-track">
                                      <span className={`pnl-bar-fill ${pos ? 'pnl-bar-pos' : 'pnl-bar-neg'}`} style={{ height: `${heightPct}%` }} />
                                    </div>
                                    <span className="pnl-bar-label mono">{item.periodStart.slice(2, 7)}</span>
                                  </button>
                                )
                              })}
                            </div>
                          )}
                        </section>

                        <section className="panel bento-card">
                          <div className="panel-header">
                            <h2>Bots</h2>
                            <button type="button" className="btn btn-ghost btn-xs"
                              onClick={() => goToSection('bots')}>View all</button>
                          </div>
                          {desk.bots.length === 0 ? (
                            <p className="empty-row">No bots configured yet. Validate a strategy in Backtests first.</p>
                          ) : (
                            <ul className="overview-list compact-list">
                              {desk.bots.slice(0, 4).map((bot) => (
                                <li className="compact-item" key={bot.id}>
                                  <div>
                                    <strong>{bot.name}</strong>
                                    <div className="cell-sub">{strategyById.get(bot.strategyId)?.name ?? 'Strategy'} · {accountById.get(bot.accountId)?.name ?? 'Account'}</div>
                                  </div>
                                  <span className={`tag tag-bot-${bot.status}`}>{BOT_STATUS_LABELS[bot.status]}</span>
                                </li>
                              ))}
                            </ul>
                          )}
                        </section>
                      </>
                    })()}
                  </div>

                  <div className="split-grid overview-panels">
                    <section className="panel">
                      <div className="panel-header">
                        <h2>Recent saved runs</h2>
                        <button type="button" className="btn btn-ghost btn-sm"
                          onClick={() => openBacktests()}>Open Backtests</button>
                      </div>
                      {!savedBacktests?.length ? <p className="empty-row">No saved backtest runs yet.</p> : (
                        <ul className="overview-list compact-list">
                          {savedBacktests.slice(0, 5).map((item) => (
                            <li className="compact-item compact-item-link" key={item.id} onClick={() => openBacktests({ runId: item.id })}>
                              <div className="min-w-0">
                                <strong>{item.periodStart.slice(0, 7)} · {item.strategyName}</strong>
                                <div className="cell-sub">{item.settingsLabel ?? item.strategyVersion} · {item.tradeCount} tr</div>
                              </div>
                              <span className={`mono nowrap ${item.netPnlCents > 0 ? 'tone-green' : item.netPnlCents < 0 ? 'tone-red' : ''}`}>
                                {formatUsd(item.netPnlCents / 100)}
                              </span>
                            </li>
                          ))}
                        </ul>
                      )}
                    </section>
                    <section className="panel">
                      <div className="panel-header">
                        <h2>Recent activity</h2>
                        <button type="button" className="btn btn-ghost btn-sm"
                          onClick={() => goToSection('audit')}>View activity</button>
                      </div>
                      {desk.events.length === 0 ? <p className="empty-row">Changes to your desk will appear here.</p> : (
                        <ul className="audit-mini-list">
                          {desk.events.slice(0, 4).map((event) => (
                            <li className="audit-mini-item" key={event.id}>
                              <div className="audit-mini-title">{event.title}</div>
                              <time className="mono muted" dateTime={event.timestamp}>{formatUtcTime(event.timestamp)}</time>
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
                      <h1>Accounts</h1>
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
                                    {acc.killSwitch === 'latched' ? 'Locked' : 'Safety Clear'}
                                  </span>
                                </div>
                                <h3 className="entity-title">{acc.name}</h3>
                                <div className="entity-id mono">
                                  Broker: {BROKER_LABELS[acc.brokerAdapter]} · {acc.connectionStatus === 'connected' ? 'Connected' : 'Not connected'}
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
                                LIVE BALANCE: {acc.currentBalance !== null ? formatUsd(acc.currentBalance) : 'Not connected'}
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
                                    <span>Lock Account</span>
                                  </button>
                                ) : (
                                  <button
                                    type="button"
                                    className="btn btn-sm btn-amber-outline"
                                    disabled={busy}
                                    onClick={() => runAction(() => api.resetKillSwitch(acc.id))}
                                  >
                                    Unlock Account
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
                      <h1>Bots</h1>
                    </div>
                    <div className="header-actions">
                      <button
                        type="button"
                        className="btn btn-primary"
                        disabled={desk.accounts.length === 0 || desk.strategies.length === 0}
                        onClick={() => openModal({ kind: 'add-bot' })}
                      >
                        <IconPlus size={14} />
                        <span>Add Bot</span>
                      </button>
                    </div>
                  </div>

                  {(desk.accounts.length === 0 || desk.strategies.length === 0) && (
                    <div className="alert-strip alert-info">
                      <span>
                        A bot needs an account and a strategy.
                      </span>
                      <div className="row-actions">
                        {desk.accounts.length === 0 && (
                          <button
                            type="button"
                            className="btn btn-xs btn-primary"
                            onClick={() => openModal({ kind: 'add-account' })}
                          >
                            Add Account
                          </button>
                        )}
                        {desk.strategies.length === 0 && (
                          <button
                            type="button"
                            className="btn btn-xs btn-primary"
                            onClick={() => openModal({ kind: 'add-strategy' })}
                          >
                            Add Strategy
                          </button>
                        )}
                      </div>
                    </div>
                  )}

                  {desk.accounts.length > 1 && (
                    <div className="field desk-filter">
                      <label htmlFor="bot-account-filter">Filter by account</label>
                      <select id="bot-account-filter" value={botAccountFilter}
                        onChange={(event) => setBotAccountFilter(event.target.value)}>
                        <option value="all">All accounts</option>
                        {desk.accounts.map((account) => <option value={account.id} key={account.id}>{account.name}</option>)}
                      </select>
                    </div>
                  )}

                  {filteredBots.length === 0 ? (
                    <section className="panel empty-panel">
                      <h3>No bots in this view</h3>
                      <p>
                        Bots link a strategy to an account.
                      </p>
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
                                          Start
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
                                          Stop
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
                      <h1>Strategies</h1>
                    </div>
                    <div className="header-actions">
                      <button
                        type="button"
                        className="btn btn-primary"
                        onClick={() => openModal({ kind: 'add-strategy' })}
                      >
                        <IconPlus size={14} />
                        <span>Add Strategy</span>
                      </button>
                    </div>
                  </div>

                  {desk.strategies.length === 0 ? (
                    <section className="panel empty-panel">
                      <h3>No strategies registered</h3>
                      <p>
                        Register each futures strategy with its target instruments, timeframe, direction, and tunable parameters.
                      </p>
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
                                  {assigned.length} linked bot{assigned.length === 1 ? '' : 's'}
                                </div>
                              </div>
                              <div className="row-actions">
                                <button type="button" className="btn btn-sm btn-ghost"
                                  onClick={() => openBacktests({ strategy: strat })}>Import results</button>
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
                      <h1>Historical Data</h1>
                    </div>
                    <div className="header-actions">
                      {usableData && <button type="button" className="btn btn-ghost" onClick={() => openBacktests()}>Open Backtests</button>}
                      <button
                        type="button"
                        className="btn btn-primary"
                        onClick={() => openModal({ kind: 'add-data' })}
                      >
                        <IconPlus size={14} />
                        <span>Add Data</span>
                      </button>
                    </div>
                  </div>

                  {/* Connected Datasets */}
                  {desk.dataSources.length === 0 ? (
                    <section className="panel empty-panel">
                      <h3>No datasets added</h3>
                      <p>
                        Point to your local directory or file containing Databento futures data (<code>.dbn.zst</code>, <code>.dbn</code>, <code>.parquet</code>, <code>.csv</code>). Linking is read-only and you can disconnect anytime.
                      </p>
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

                          {ds.symbols.length > 0 && <p className="cell-sub">{ds.symbols.join(' · ')}</p>}
                          <details className="desk-details">
                            <summary>File details</summary>
                            <p className="path-pill mono">{ds.path}</p>
                            <p className="cell-sub">{ds.fileCount.toLocaleString()} files · {formatBytes(ds.totalBytes)}
                              {ds.detectedFormats.length > 0 && ` · ${ds.detectedFormats.join(', ')}`}</p>
                            {ds.lastScannedAt && <p className="cell-sub">Last scan {formatUtcTime(ds.lastScannedAt)}</p>}
                            {ds.sampleFiles.length > 0 && <ul className="sample-files mono">
                              {ds.sampleFiles.map((file) => <li key={file}>{file}</li>)}
                            </ul>}
                          </details>
                        </article>
                      ))}
                    </div>
                  )}

                </div>
              )}

              {/* 06 AUDIT LOG */}
              {section === 'audit' && (
                <div className="view-stack">
                  <div className="view-header">
                    <div>
                      <h1>Activity</h1>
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
          chooseAssignments={Boolean(referenceRun && !modal.source)}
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
          sources={desk?.dataSources ?? []}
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
