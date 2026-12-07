const CATEGORY_LABELS = {
  prop_eval: 'Prop Eval',
  prop_funded: 'Prop Funded',
  personal: 'Personal',
}

const DRAWDOWN_LABELS = {
  eod: 'End of Day',
  intraday: 'Intraday',
  none: 'Fixed / None',
}

const BROKER_LABELS = {
  none: 'Not linked yet',
  tradovate: 'Tradovate',
  rithmic: 'Rithmic',
  projectx: 'ProjectX',
  ibkr: 'Interactive Brokers',
}

const DIRECTION_LABELS = {
  long_only: 'Long Only',
  short_only: 'Short Only',
  both: 'Long & Short',
}

const MODE_LABELS = {
  backtest_only: 'Backtest Only',
  paper: 'Paper Trading',
  live: 'Live Trading',
}

const BOT_STATUS_LABELS = {
  stopped: 'Off',
  armed: 'On',
  paused: 'Paused',
  halted: 'Stopped',
}

const FUTURES_PRESETS = ['NQ', 'MNQ', 'ES', 'MES', 'YM', 'RTY', 'GC', 'CL']
const FIRM_PRESETS = ['Topstep', 'Apex', 'FundedNext', 'Tradeify', 'Interactive Brokers', 'Personal']

const GUIDE_STEPS = [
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

const ICONS = {
  grid: '<svg width="15" height="15" viewBox="0 0 16 16" fill="none"><rect x="2" y="2" width="5" height="5" stroke="currentColor" stroke-width="1.4"/><rect x="9" y="2" width="5" height="5" stroke="currentColor" stroke-width="1.4"/><rect x="2" y="9" width="5" height="5" stroke="currentColor" stroke-width="1.4"/><rect x="9" y="9" width="5" height="5" stroke="currentColor" stroke-width="1.4"/></svg>',
  vault: '<svg width="15" height="15" viewBox="0 0 16 16" fill="none"><rect x="1.75" y="3" width="12.5" height="10" rx="1" stroke="currentColor" stroke-width="1.4"/><path d="M1.75 6.5H14.25M4.5 9.75H7.5" stroke="currentColor" stroke-width="1.4"/></svg>',
  cpu: '<svg width="15" height="15" viewBox="0 0 16 16" fill="none"><rect x="4" y="4" width="8" height="8" stroke="currentColor" stroke-width="1.4"/><path d="M6.25 1.5V4M9.75 1.5V4M6.25 12V14.5M9.75 12V14.5M1.5 6.25H4M1.5 9.75H4M12 6.25H14.5M12 9.75H14.5" stroke="currentColor" stroke-width="1.3"/></svg>',
  layers: '<svg width="15" height="15" viewBox="0 0 16 16" fill="none"><path d="M8 2L14 5.5L8 9L2 5.5L8 2Z" stroke="currentColor" stroke-width="1.4"/><path d="M2 8.5L8 12L14 8.5M2 11.25L8 14.5L14 11.25" stroke="currentColor" stroke-width="1.4"/></svg>',
  database: '<svg width="15" height="15" viewBox="0 0 16 16" fill="none"><ellipse cx="8" cy="3.75" rx="5.5" ry="2" stroke="currentColor" stroke-width="1.4"/><path d="M2.5 3.75V12.25C2.5 13.35 4.96 14.25 8 14.25C11.04 14.25 13.5 13.35 13.5 12.25V3.75M2.5 8C2.5 9.1 4.96 10 8 10C11.04 10 13.5 9.1 13.5 8" stroke="currentColor" stroke-width="1.4"/></svg>',
  terminal: '<svg width="15" height="15" viewBox="0 0 16 16" fill="none"><rect x="1.75" y="2.5" width="12.5" height="11" rx="1" stroke="currentColor" stroke-width="1.4"/><path d="M4.5 6L7 8L4.5 10M8.5 10H11.5" stroke="currentColor" stroke-width="1.4"/></svg>',
  plus: '<svg width="14" height="14" viewBox="0 0 16 16" fill="none"><path d="M8 3V13M3 8H13" stroke="currentColor" stroke-width="1.6"/></svg>',
  unplug: '<svg width="13" height="13" viewBox="0 0 16 16" fill="none"><path d="M12.5 3.5L9.75 6.25M3.5 12.5L6.25 9.75M5.5 5.5L10.5 10.5M7.5 3.5L12.5 8.5M3.5 7.5L8.5 12.5" stroke="currentColor" stroke-width="1.4"/></svg>',
  shield: '<svg width="14" height="14" viewBox="0 0 16 16" fill="none"><path d="M8 1.75L13.5 4V8.25C13.5 11.4 11.15 13.65 8 14.5C4.85 13.65 2.5 11.4 2.5 8.25V4L8 1.75Z" stroke="currentColor" stroke-width="1.4"/><path d="M8 5.25V8.5M8 10.75H8.01" stroke="currentColor" stroke-width="1.6"/></svg>',
  refresh: '<svg width="13" height="13" viewBox="0 0 16 16" fill="none"><path d="M13 8A5 5 0 1 1 11.5 4.5M11.5 2V5H8.5" stroke="currentColor" stroke-width="1.4"/></svg>',
  close: '<svg width="14" height="14" viewBox="0 0 16 16" fill="none"><path d="M4 4L12 12M12 4L4 12" stroke="currentColor" stroke-width="1.5"/></svg>',
  sun: '<svg width="15" height="15" viewBox="0 0 16 16" fill="none"><circle cx="8" cy="8" r="3" stroke="currentColor" stroke-width="1.4"/><path d="M8 1.5V3M8 13V14.5M1.5 8H3M13 8H14.5M3.4 3.4L4.5 4.5M11.5 11.5L12.6 12.6M12.6 3.4L11.5 4.5M4.5 11.5L3.4 12.6" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>',
  moon: '<svg width="15" height="15" viewBox="0 0 16 16" fill="none"><path d="M13.2 9.8A5.5 5.5 0 1 1 6.2 2.8a4.3 4.3 0 0 0 7 7Z" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"/></svg>',
}

const usdFmt = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 2 })
const usdCompactFmt = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 })
const utcTimeFmt = new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false })
const utcDateFmt = new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', year: 'numeric', month: 'short', day: '2-digit' })

function esc(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

function formatUsd(val, compact = false) {
  if (val === null || val === undefined) return '—'
  return compact ? usdCompactFmt.format(val) : usdFmt.format(val)
}

function formatBytes(bytes) {
  if (!bytes || bytes <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let i = 0
  let n = bytes
  while (n >= 1024 && i < units.length - 1) {
    n /= 1024
    i += 1
  }
  return `${n >= 100 || i === 0 ? n.toFixed(0) : n.toFixed(1)} ${units[i]}`
}

function formatUtcTime(iso) {
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? iso : `${utcTimeFmt.format(d)} UTC`
}

function formatUtcDateTime(iso) {
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? iso : `${utcDateFmt.format(d)} · ${utcTimeFmt.format(d)} UTC`
}

async function apiRequest(path, method = 'GET', body = null) {
  const opts = { method, cache: 'no-store', headers: { 'Content-Type': 'application/json' } }
  if (body !== null) opts.body = JSON.stringify(body)
  const res = await fetch(path, opts)
  if (!res.ok) {
    let message = `Something went wrong (${res.status})`
    try {
      const data = await res.json()
      if (data.message) message = data.message
      else if (typeof data.detail === 'string') message = data.detail
      else if (Array.isArray(data.detail) && data.detail[0]?.msg) message = data.detail[0].msg
    } catch {}
    throw new Error(message)
  }
  return res.json()
}

const savedTheme = (() => {
  try {
    return localStorage.getItem('primus-quant-theme') === 'light' ? 'light' : 'dark'
  } catch {
    return 'dark'
  }
})()

const savedGuideOpen = (() => {
  try {
    return localStorage.getItem('primus-quant-guide') !== 'hidden'
  } catch {
    return true
  }
})()

const state = {
  desk: null,
  section: 'overview',
  guideOpen: savedGuideOpen,
  guideStep: 0,
  theme: savedTheme,
  offline: false,
  busy: false,
  bannerError: '',
  modal: null,
  modalError: '',
  accountFilter: 'all',
  botAccountFilter: 'all',
  auditFilter: 'ALL',
  draftSymbols: ['NQ', 'ES'],
  draftCategory: 'prop_eval',
  draftFirm: 'Topstep',
}

function applyTheme(next) {
  state.theme = next
  document.documentElement.dataset.theme = next
  try {
    localStorage.setItem('primus-quant-theme', next)
  } catch {}
}

function setGuideOpen(open) {
  state.guideOpen = open
  try {
    localStorage.setItem('primus-quant-guide', open ? 'open' : 'hidden')
  } catch {}
}

function goToSection(sectionId) {
  state.section = sectionId
  const idx = GUIDE_STEPS.findIndex((s) => s.id === sectionId)
  if (idx >= 0) state.guideStep = idx
  render()
}

applyTheme(state.theme)

async function refreshDesk() {
  try {
    state.desk = await apiRequest('/api/desk')
    state.offline = false
    if (!state.modal) render()
    else updateStatusStripOnly()
  } catch {
    state.offline = true
    if (!state.modal) render()
    else updateStatusStripOnly()
  }
}

async function runApi(fn, { closeModal = false, forModal = false } = {}) {
  state.busy = true
  state.bannerError = ''
  state.modalError = ''
  render()
  try {
    state.desk = await fn()
    state.offline = false
    if (closeModal) state.modal = null
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Could not connect to the local server.'
    if (forModal) state.modalError = msg
    else state.bannerError = msg
  } finally {
    state.busy = false
    render()
  }
}

function updateClockNodes() {
  const now = new Date()
  const dateEl = document.getElementById('utc-date')
  const timeEl = document.getElementById('utc-time')
  if (dateEl) dateEl.textContent = now.toISOString().slice(0, 10)
  if (timeEl) timeEl.textContent = `${now.toISOString().slice(11, 19)} UTC`
}

function updateStatusStripOnly() {
  const el = document.getElementById('api-health-pill')
  if (!el) return
  el.className = `health-pill ${state.offline ? 'health-offline' : 'health-online'}`
  el.innerHTML = `<span class="dot"></span><span>${state.offline ? 'Server Offline' : 'System Ready'}</span>`
}

function openModal(kind, extra = {}) {
  state.modalError = ''
  if (kind === 'add-account') {
    state.draftCategory = 'prop_eval'
    state.draftFirm = 'Topstep'
  } else if (kind === 'add-strategy') {
    state.draftSymbols = ['NQ']
  } else if (kind === 'add-data') {
    state.draftSymbols = ['NQ', 'ES']
  }
  state.modal = { kind, ...extra }
  render()
}

function parseParams(raw) {
  const result = {}
  for (const line of String(raw || '').split('\n')) {
    const trimmed = line.trim()
    if (!trimmed || !trimmed.includes('=')) continue
    const idx = trimmed.indexOf('=')
    const key = trimmed.slice(0, idx).trim()
    const val = trimmed.slice(idx + 1).trim()
    if (!key) continue
    if (val === 'true') result[key] = true
    else if (val === 'false') result[key] = false
    else if (val !== '' && !Number.isNaN(Number(val))) result[key] = Number(val)
    else result[key] = val
  }
  return result
}

function renderTopGuide(desk) {
  const step = GUIDE_STEPS[state.guideStep] ?? GUIDE_STEPS[0]
  const canDeployBot = Boolean(desk && desk.accounts.length > 0 && desk.strategies.length > 0)
  const actionDisabled = step.modalKind === 'add-bot' && !canDeployBot

  return `
    <section class="guide-bar" aria-label="How to use this dashboard">
      <div class="guide-bar-head">
        <div class="guide-bar-title">
          <span class="guide-pill">GUIDE</span>
          <strong>How to Use This Dashboard</strong>
          <span class="guide-hint">Step through each section from left to right.</span>
        </div>
        <button type="button" class="btn btn-ghost btn-sm" id="btn-toggle-guide">
          ${state.guideOpen ? 'Hide Guide' : 'Show Guide'}
        </button>
      </div>

      ${state.guideOpen ? `
        <div class="guide-body">
          <div class="guide-steps-nav" role="tablist" aria-label="Guide sections">
            ${GUIDE_STEPS.map((g, i) => `
              <button
                type="button"
                role="tab"
                aria-selected="${i === state.guideStep ? 'true' : 'false'}"
                class="guide-step-tab${i === state.guideStep ? ' guide-step-tab-active' : ''}"
                data-guide-step="${i}"
              >
                <span class="guide-step-idx">STEP ${g.num}</span>
                <span class="guide-step-name">${esc(g.name)}</span>
              </button>
            `).join('')}
          </div>

          <div class="guide-detail-card">
            <div class="guide-detail-copy">
              <h3>${esc(step.title)}</h3>
              <p>${esc(step.summary)}</p>
              <div class="guide-detail-tip">Tip: ${esc(step.tip)}</div>
            </div>
            <div class="guide-detail-actions">
              <button type="button" class="btn btn-ghost btn-sm" data-guide-prev ${state.guideStep === 0 ? 'disabled' : ''}>← Back</button>
              ${step.id !== state.section ? `<button type="button" class="btn btn-secondary btn-sm" data-nav="${step.id}">Open ${esc(step.name)}</button>` : ''}
              ${step.actionLabel ? `<button type="button" class="btn btn-primary btn-sm" data-open="${step.modalKind}" ${actionDisabled ? 'disabled title="Add at least 1 Account and 1 Strategy first"' : ''}>${ICONS.plus}<span>${esc(step.actionLabel)}</span></button>` : ''}
              <button type="button" class="btn btn-ghost btn-sm" data-guide-next ${state.guideStep === GUIDE_STEPS.length - 1 ? 'disabled' : ''}>Next →</button>
            </div>
          </div>
        </div>
      ` : ''}
    </section>
  `
}

function renderOverview(desk, accById, stratById) {
  const s = desk.summary
  const showLaunchpad = desk.accounts.length === 0 && desk.strategies.length === 0 && desk.dataSources.length === 0

  return `
    <div class="view-stack">
      <div class="view-header">
        <div>
          <div class="eyebrow mono">SECTION 1 · OVERVIEW</div>
          <h1>Home Overview</h1>
          <p class="view-sub">See all your trading accounts, bots, market data folders, and safety locks in one clear place.</p>
        </div>
        <div class="header-actions">
          <button type="button" class="btn btn-ghost" data-open="add-data">${ICONS.database}<span>Connect Data Folder</span></button>
          <button type="button" class="btn btn-primary" data-open="add-account">${ICONS.plus}<span>Add Account</span></button>
        </div>
      </div>

      <section class="kpi-strip">
        <div class="kpi-card">
          <div class="kpi-label">ACCOUNTS</div>
          <div class="kpi-value mono">${s.totalAccounts}</div>
          <div class="kpi-meta mono">${s.propAccounts} Prop · ${s.personalAccounts} Personal</div>
        </div>
        <div class="kpi-card">
          <div class="kpi-label">BOTS</div>
          <div class="kpi-value mono">${s.totalBots}</div>
          <div class="kpi-meta mono"><span class="tone-green">${s.armedBots} On</span> · <span class="tone-amber">${s.pausedBots} Paused</span> · <span class="tone-red">${s.haltedBots} Stopped</span></div>
        </div>
        <div class="kpi-card">
          <div class="kpi-label">DATA FOLDERS</div>
          <div class="kpi-value mono">${s.connectedDataSources}</div>
          <div class="kpi-meta mono">${s.totalDataFiles} Files · ${formatBytes(s.totalDataBytes)}</div>
        </div>
        <div class="kpi-card">
          <div class="kpi-label">SAFETY STATUS</div>
          <div class="kpi-value mono ${s.latchedKillSwitches > 0 ? 'tone-red' : 'tone-green'}">${s.latchedKillSwitches > 0 ? `${s.latchedKillSwitches} LOCKED` : 'ALL CLEAR'}</div>
          <div class="kpi-meta mono">${s.totalStrategies} Strateg${s.totalStrategies === 1 ? 'y' : 'ies'} saved</div>
        </div>
      </section>

      ${showLaunchpad ? `
        <section class="panel launchpad">
          <div class="panel-header">
            <div>
              <h2>Get Started in 3 Simple Steps</h2>
              <p class="panel-sub">Your dashboard is clean with no fake data. Add your real setup below whenever you are ready.</p>
            </div>
          </div>
          <div class="launchpad-grid">
            <div class="launch-step">
              <span class="step-num mono">STEP 1</span>
              <h3>Add Your Accounts</h3>
              <p>Add your Topstep, Apex, FundedNext, or personal futures accounts along with their daily loss and drawdown limits.</p>
              <button type="button" class="btn btn-primary" data-open="add-account">${ICONS.plus}<span>Add Account</span></button>
            </div>
            <div class="launch-step">
              <span class="step-num mono">STEP 2</span>
              <h3>Connect Databento Data</h3>
              <p>Link the folder on your computer where your Databento files live so they are ready for backtesting.</p>
              <button type="button" class="btn btn-secondary" data-open="add-data">${ICONS.database}<span>Connect Data Folder</span></button>
            </div>
            <div class="launch-step">
              <span class="step-num mono">STEP 3</span>
              <h3>Add Your Strategies</h3>
              <p>Create the trading strategies your bots will run (such as NQ, MNQ, ES, GC, or CL) and then attach them to your accounts.</p>
              <button type="button" class="btn btn-secondary" data-open="add-strategy">${ICONS.layers}<span>Add Strategy</span></button>
            </div>
          </div>
        </section>
      ` : ''}

      <section class="panel">
        <div class="panel-header">
          <div>
            <h2>Your Accounts</h2>
            <p class="panel-sub">Live P&amp;L stays blank (<code>—</code>) until a live broker connection is added later.</p>
          </div>
          <button type="button" class="btn btn-ghost btn-sm" data-nav="accounts">Open Accounts (${desk.accounts.length})</button>
        </div>
        ${desk.accounts.length === 0 ? `
          <div class="empty-row">
            <span>No accounts added yet.</span>
            <button type="button" class="btn btn-primary btn-sm" data-open="add-account">${ICONS.plus}<span>Add Account</span></button>
          </div>
        ` : `
          <div class="table-wrap">
            <table class="data-table">
              <thead>
                <tr>
                  <th>Account</th><th>Type</th><th class="num">Size</th><th class="num">Daily Loss Limit</th>
                  <th class="num">Drawdown</th><th class="num">Live P&amp;L</th><th>Broker</th><th>Safety Lock</th><th class="right">Actions</th>
                </tr>
              </thead>
              <tbody>
                ${desk.accounts.map((acc) => `
                  <tr>
                    <td><div class="cell-primary">${esc(acc.name)}</div><div class="cell-sub mono">${esc(acc.firm)}</div></td>
                    <td><span class="tag tag-${acc.category}">${CATEGORY_LABELS[acc.category]}</span></td>
                    <td class="num mono">${formatUsd(acc.startingBalance, true)}</td>
                    <td class="num mono">${formatUsd(acc.dailyLossLimit, true)}</td>
                    <td class="num mono">${acc.trailingDrawdownLimit ? `${formatUsd(acc.trailingDrawdownLimit, true)} (${DRAWDOWN_LABELS[acc.drawdownMode]})` : '—'}</td>
                    <td class="num mono muted">${acc.dailyPnl !== null ? formatUsd(acc.dailyPnl) : '—'}</td>
                    <td><span class="tag tag-muted">${acc.connectionStatus === 'connected' ? 'Connected' : 'Not connected'}</span></td>
                    <td><span class="tag ${acc.killSwitch === 'latched' ? 'tag-danger' : 'tag-ok'}">${acc.killSwitch === 'latched' ? 'Locked' : 'Clear'}</span></td>
                    <td class="right">
                      <div class="row-actions">
                        ${acc.killSwitch === 'armed'
                          ? `<button type="button" class="btn btn-xs btn-danger-outline" data-ks-latch="${esc(acc.id)}">Lock</button>`
                          : `<button type="button" class="btn btn-xs btn-amber-outline" data-ks-reset="${esc(acc.id)}">Unlock</button>`}
                        <button type="button" class="btn btn-xs btn-ghost-danger" data-del-acc="${esc(acc.id)}" title="Disconnect account">${ICONS.unplug}</button>
                      </div>
                    </td>
                  </tr>
                `).join('')}
              </tbody>
            </table>
          </div>
        `}
      </section>

      <div class="split-grid">
        <section class="panel">
          <div class="panel-header">
            <h2>Your Bots</h2>
            <button type="button" class="btn btn-ghost btn-sm" data-nav="bots">Open Bots (${desk.bots.length})</button>
          </div>
          ${desk.bots.length === 0 ? `
            <div class="empty-row">
              <span>No bots added yet.</span>
              <button type="button" class="btn btn-ghost btn-sm" data-open="add-bot" ${desk.accounts.length === 0 || desk.strategies.length === 0 ? 'disabled title="Add 1 Account and 1 Strategy first"' : ''}>${ICONS.plus}<span>Add Bot</span></button>
            </div>
          ` : `
            <div class="compact-list">
              ${desk.bots.slice(0, 6).map((bot) => {
                const acc = accById.get(bot.accountId)
                const strat = stratById.get(bot.strategyId)
                return `
                  <div class="compact-item">
                    <div>
                      <div class="compact-title"><span class="mono tone-amber">${esc(bot.code)}</span><span>${esc(bot.name)}</span></div>
                      <div class="cell-sub mono">${esc(bot.symbol)} · ${esc(strat?.code ?? '—')} · ${esc(acc?.name ?? '—')} · Max ${bot.maxContracts} ct</div>
                    </div>
                    <div class="row-actions">
                      <span class="tag tag-bot-${bot.status}">${BOT_STATUS_LABELS[bot.status]}</span>
                      ${bot.status !== 'armed'
                        ? `<button type="button" class="btn btn-xs btn-ok-outline" data-bot-cmd="${esc(bot.id)}:arm">Start</button>`
                        : `<button type="button" class="btn btn-xs btn-amber-outline" data-bot-cmd="${esc(bot.id)}:pause">Pause</button>`}
                    </div>
                  </div>
                `
              }).join('')}
            </div>
          `}
        </section>

        <section class="panel">
          <div class="panel-header">
            <h2>Recent Activity</h2>
            <button type="button" class="btn btn-ghost btn-sm" data-nav="audit">See All</button>
          </div>
          ${desk.events.length === 0 ? `
            <div class="empty-row"><span>No activity yet. Every change you make shows up here.</span></div>
          ` : `
            <ul class="audit-mini-list">
              ${desk.events.slice(0, 6).map((ev) => `
                <li class="audit-mini-item">
                  <div class="audit-mini-head">
                    <span class="tag tag-sev-${ev.severity.toLowerCase()}">${esc(ev.category)}</span>
                    <span class="mono muted">${formatUtcTime(ev.timestamp)}</span>
                  </div>
                  <div class="audit-mini-title">${esc(ev.title)}</div>
                  <div class="audit-mini-detail">${esc(ev.detail)}</div>
                </li>
              `).join('')}
            </ul>
          `}
        </section>
      </div>
    </div>
  `
}

function renderAccounts(desk, botsByAcc) {
  const filtered = state.accountFilter === 'all'
    ? desk.accounts
    : desk.accounts.filter((a) => a.category === state.accountFilter)

  return `
    <div class="view-stack">
      <div class="view-header">
        <div>
          <div class="eyebrow mono">SECTION 2 · ACCOUNTS</div>
          <h1>Prop Firm &amp; Personal Accounts</h1>
          <p class="view-sub">Keep all your prop evaluations, funded accounts, and personal futures accounts organized with their own risk limits.</p>
        </div>
        <div class="header-actions">
          <button type="button" class="btn btn-primary" data-open="add-account">${ICONS.plus}<span>Add Account</span></button>
        </div>
      </div>

      <div class="filter-bar">
        ${[
          ['all', `All (${desk.accounts.length})`],
          ['prop_eval', `Prop Eval (${desk.accounts.filter((a) => a.category === 'prop_eval').length})`],
          ['prop_funded', `Prop Funded (${desk.accounts.filter((a) => a.category === 'prop_funded').length})`],
          ['personal', `Personal (${desk.accounts.filter((a) => a.category === 'personal').length})`],
        ].map(([val, label]) => `<button type="button" class="filter-pill${state.accountFilter === val ? ' filter-pill-active' : ''}" data-acc-filter="${val}">${label}</button>`).join('')}
      </div>

      ${filtered.length === 0 ? `
        <section class="panel empty-panel">
          <h3>No accounts added yet</h3>
          <p>Click Add Account to add a prop firm evaluation, funded account, or personal futures account.</p>
          <button type="button" class="btn btn-primary" data-open="add-account">${ICONS.plus}<span>Add Account</span></button>
        </section>
      ` : `
        <div class="entity-grid">
          ${filtered.map((acc) => {
            const assigned = botsByAcc.get(acc.id)?.length ?? 0
            return `
              <article class="entity-card${acc.killSwitch === 'latched' ? ' entity-card-alert' : ''}">
                <div class="entity-card-top">
                  <div>
                    <div class="entity-badges">
                      <span class="tag tag-${acc.category}">${CATEGORY_LABELS[acc.category]}</span>
                      <span class="tag tag-muted">${esc(acc.firm)}</span>
                      <span class="tag ${acc.killSwitch === 'latched' ? 'tag-danger' : 'tag-ok'}">${acc.killSwitch === 'latched' ? 'Account Locked' : 'Safety Clear'}</span>
                    </div>
                    <h3 class="entity-title">${esc(acc.name)}</h3>
                    <div class="entity-id mono">Broker: ${BROKER_LABELS[acc.brokerAdapter]} · ${acc.connectionStatus === 'connected' ? 'Connected' : 'Not connected yet'}</div>
                  </div>
                  <button type="button" class="btn btn-sm btn-ghost-danger" data-del-acc="${esc(acc.id)}">${ICONS.unplug}<span>Disconnect</span></button>
                </div>
                <dl class="spec-grid">
                  <div><dt>STARTING SIZE</dt><dd class="mono">${formatUsd(acc.startingBalance)}</dd></div>
                  <div><dt>DAILY LOSS LIMIT</dt><dd class="mono">${formatUsd(acc.dailyLossLimit)}</dd></div>
                  <div><dt>TRAILING DRAWDOWN</dt><dd class="mono">${acc.trailingDrawdownLimit ? `${formatUsd(acc.trailingDrawdownLimit)} · ${DRAWDOWN_LABELS[acc.drawdownMode]}` : 'None'}</dd></div>
                  <div><dt>PROFIT TARGET</dt><dd class="mono">${formatUsd(acc.profitTarget)}</dd></div>
                  <div><dt>MAX CONTRACTS</dt><dd class="mono">${acc.maxContracts} ct</dd></div>
                  <div><dt>BOTS LINKED</dt><dd class="mono">${assigned}</dd></div>
                </dl>
                ${acc.notes ? `<p class="entity-notes">${esc(acc.notes)}</p>` : ''}
                <div class="entity-card-footer">
                  <span class="mono muted">LIVE BALANCE: ${acc.currentBalance !== null ? formatUsd(acc.currentBalance) : 'Not connected yet'}</span>
                  <div class="row-actions">
                    ${acc.killSwitch === 'armed'
                      ? `<button type="button" class="btn btn-sm btn-danger-outline" data-ks-latch="${esc(acc.id)}">${ICONS.shield}<span>Lock Account</span></button>`
                      : `<button type="button" class="btn btn-sm btn-amber-outline" data-ks-reset="${esc(acc.id)}">Unlock Account</button>`}
                  </div>
                </div>
              </article>
            `
          }).join('')}
        </div>
      `}
    </div>
  `
}

function renderStrategies(desk, botsByStrat) {
  return `
    <div class="view-stack">
      <div class="view-header">
        <div>
          <div class="eyebrow mono">SECTION 3 · STRATEGIES</div>
          <h1>Trading Strategies</h1>
          <p class="view-sub">Save your futures strategies here with their markets, timeframe, direction, and rules so you can assign them to bots.</p>
        </div>
        <div class="header-actions">
          <button type="button" class="btn btn-primary" data-open="add-strategy">${ICONS.plus}<span>Add Strategy</span></button>
        </div>
      </div>

      ${desk.strategies.length === 0 ? `
        <section class="panel empty-panel">
          <h3>No strategies saved yet</h3>
          <p>Add your first trading strategy so you can attach it to a bot or test it on your Databento files.</p>
          <button type="button" class="btn btn-primary" data-open="add-strategy">${ICONS.plus}<span>Add Strategy</span></button>
        </section>
      ` : `
        <div class="entity-grid">
          ${desk.strategies.map((strat) => {
            const assigned = botsByStrat.get(strat.id)?.length ?? 0
            const params = Object.entries(strat.parameters || {})
            return `
              <article class="entity-card">
                <div class="entity-card-top">
                  <div>
                    <div class="entity-badges">
                      <span class="tag tag-amber mono">${esc(strat.code)}</span>
                      <span class="tag tag-muted mono">${esc(strat.timeframe)}</span>
                      <span class="tag tag-muted">${DIRECTION_LABELS[strat.direction]}</span>
                    </div>
                    <h3 class="entity-title">${esc(strat.name)}</h3>
                    <div class="entity-id mono">Used by ${assigned} bot${assigned === 1 ? '' : 's'}</div>
                  </div>
                  <button type="button" class="btn btn-sm btn-ghost-danger" data-del-strat="${esc(strat.id)}">${ICONS.unplug}<span>Remove</span></button>
                </div>
                ${strat.instruments.length ? `<div class="chip-row">${strat.instruments.map((sym) => `<span class="ticker-pill mono">${esc(sym)}</span>`).join('')}</div>` : ''}
                ${strat.description ? `<p class="entity-notes">${esc(strat.description)}</p>` : ''}
                ${params.length ? `
                  <div class="param-box">
                    <div class="param-box-title">SETTINGS</div>
                    <dl class="param-grid">${params.map(([k, v]) => `<div><dt class="mono">${esc(k)}</dt><dd class="mono">${esc(v)}</dd></div>`).join('')}</dl>
                  </div>
                ` : ''}
              </article>
            `
          }).join('')}
        </div>
      `}
    </div>
  `
}

function renderData(desk) {
  return `
    <div class="view-stack">
      <div class="view-header">
        <div>
          <div class="eyebrow mono">SECTION 4 · MARKET DATA</div>
          <h1>Databento Data &amp; Backtests</h1>
          <p class="view-sub">Link the folders on your computer where your Databento files are saved. We only read your files — nothing is ever edited or deleted.</p>
        </div>
        <div class="header-actions">
          <button type="button" class="btn btn-primary" data-open="add-data">${ICONS.plus}<span>Connect Data Folder</span></button>
        </div>
      </div>

      ${desk.dataSources.length === 0 ? `
        <section class="panel empty-panel">
          <h3>No data folders connected yet</h3>
          <p>Point to the folder where you saved your Databento files (<code>.dbn.zst</code>, <code>.dbn</code>, <code>.parquet</code>, or <code>.csv</code>). You can disconnect it anytime.</p>
          <button type="button" class="btn btn-primary" data-open="add-data">${ICONS.database}<span>Connect Data Folder</span></button>
        </section>
      ` : `
        <div class="entity-grid">
          ${desk.dataSources.map((ds) => `
            <article class="entity-card${ds.status === 'path_missing' ? ' entity-card-warn' : ''}">
              <div class="entity-card-top">
                <div>
                  <div class="entity-badges">
                    <span class="tag ${ds.status === 'connected' ? 'tag-ok' : 'tag-warn'}">${ds.status === 'connected' ? 'Connected' : 'Folder Not Found'}</span>
                    <span class="tag tag-amber mono">${esc(ds.provider.toUpperCase())}</span>
                    <span class="tag tag-muted mono">${esc(ds.schemaType)}</span>
                  </div>
                  <h3 class="entity-title">${esc(ds.name)}</h3>
                  <div class="path-pill mono">${esc(ds.path)}</div>
                </div>
                <div class="row-actions">
                  <button type="button" class="btn btn-sm btn-ghost" data-rescan-ds="${esc(ds.id)}">${ICONS.refresh}<span>Refresh</span></button>
                  <button type="button" class="btn btn-sm btn-ghost-danger" data-del-ds="${esc(ds.id)}">${ICONS.unplug}<span>Disconnect</span></button>
                </div>
              </div>
              <dl class="spec-grid">
                <div><dt>FILES FOUND</dt><dd class="mono">${ds.fileCount.toLocaleString()}</dd></div>
                <div><dt>FOLDER SIZE</dt><dd class="mono">${formatBytes(ds.totalBytes)}</dd></div>
                <div><dt>FILE TYPES</dt><dd class="mono">${ds.detectedFormats.length ? esc(ds.detectedFormats.join(', ')) : '—'}</dd></div>
                <div><dt>LAST CHECKED</dt><dd class="mono">${ds.lastScannedAt ? formatUtcTime(ds.lastScannedAt) : '—'}</dd></div>
              </dl>
              ${ds.symbols.length ? `<div class="chip-row">${ds.symbols.map((sym) => `<span class="ticker-pill mono">${esc(sym)}</span>`).join('')}</div>` : ''}
              ${ds.sampleFiles.length ? `
                <div class="param-box">
                  <div class="param-box-title">SAMPLE FILES FOUND</div>
                  <ul class="sample-files mono">${ds.sampleFiles.map((f) => `<li>${esc(f)}</li>`).join('')}</ul>
                </div>
              ` : ''}
            </article>
          `).join('')}
        </div>
      `}

      <section class="panel">
        <div class="panel-header">
          <div>
            <h2>Backtest Checklist</h2>
            <p class="panel-sub">Once these 3 items are added, you have everything needed to run historical backtests on your real Databento data.</p>
          </div>
        </div>
        <div class="readiness-grid">
          <div class="readiness-item">
            <span class="kpi-label">1. MARKET DATA</span>
            <strong class="mono">${desk.summary.connectedDataSources} Folder${desk.summary.connectedDataSources === 1 ? '' : 's'} (${desk.summary.totalDataFiles} files)</strong>
            <span class="muted">${desk.summary.connectedDataSources > 0 ? 'Ready to read.' : 'Connect your Databento folder above.'}</span>
          </div>
          <div class="readiness-item">
            <span class="kpi-label">2. STRATEGIES</span>
            <strong class="mono">${desk.strategies.length} Saved</strong>
            <span class="muted">${desk.strategies.length > 0 ? 'Ready to test.' : 'Add at least 1 strategy in Strategies.'}</span>
          </div>
          <div class="readiness-item">
            <span class="kpi-label">3. ACCOUNT RULES</span>
            <strong class="mono">${desk.accounts.length} Account${desk.accounts.length === 1 ? '' : 's'}</strong>
            <span class="muted">${desk.accounts.length > 0 ? 'Used to test daily loss and drawdown limits.' : 'Add a prop or personal account in Accounts.'}</span>
          </div>
        </div>
      </section>
    </div>
  `
}

function renderBots(desk, accById, stratById, botsByAcc) {
  const filtered = state.botAccountFilter === 'all'
    ? desk.bots
    : desk.bots.filter((b) => b.accountId === state.botAccountFilter)
  const canDeploy = desk.accounts.length > 0 && desk.strategies.length > 0

  return `
    <div class="view-stack">
      <div class="view-header">
        <div>
          <div class="eyebrow mono">SECTION 5 · BOTS</div>
          <h1>Your Bots</h1>
          <p class="view-sub">Link a strategy to an account to create a bot. Start, Pause, Stop, or Disconnect any bot with one click.</p>
        </div>
        <div class="header-actions">
          <button type="button" class="btn btn-primary" data-open="add-bot" ${!canDeploy ? 'disabled' : ''}>${ICONS.plus}<span>Add Bot</span></button>
        </div>
      </div>

      ${!canDeploy ? `
        <div class="alert-strip alert-info">
          <span>Before adding a bot, add at least <strong>1 Account</strong> and <strong>1 Strategy</strong> first.</span>
          <div class="row-actions">
            ${desk.accounts.length === 0 ? `<button type="button" class="btn btn-xs btn-primary" data-open="add-account">+ Add Account</button>` : ''}
            ${desk.strategies.length === 0 ? `<button type="button" class="btn btn-xs btn-primary" data-open="add-strategy">+ Add Strategy</button>` : ''}
          </div>
        </div>
      ` : ''}

      ${desk.accounts.length > 0 ? `
        <div class="filter-bar">
          <button type="button" class="filter-pill${state.botAccountFilter === 'all' ? ' filter-pill-active' : ''}" data-bot-filter="all">All Accounts (${desk.bots.length})</button>
          ${desk.accounts.map((acc) => `<button type="button" class="filter-pill${state.botAccountFilter === acc.id ? ' filter-pill-active' : ''}" data-bot-filter="${esc(acc.id)}">${esc(acc.name)} (${botsByAcc.get(acc.id)?.length ?? 0})</button>`).join('')}
        </div>
      ` : ''}

      ${filtered.length === 0 ? `
        <section class="panel empty-panel">
          <h3>No bots added yet</h3>
          <p>Click Add Bot to connect a strategy to one of your accounts with a max contract limit.</p>
          <button type="button" class="btn btn-primary" data-open="add-bot" ${!canDeploy ? 'disabled' : ''}>${ICONS.plus}<span>Add Bot</span></button>
        </section>
      ` : `
        <section class="panel">
          <div class="table-wrap">
            <table class="data-table">
              <thead>
                <tr><th>ID</th><th>Bot &amp; Strategy</th><th>Account</th><th>Market</th><th class="num">Limit</th><th>Mode</th><th>Status</th><th class="right">Controls</th></tr>
              </thead>
              <tbody>
                ${filtered.map((bot) => {
                  const acc = accById.get(bot.accountId)
                  const strat = stratById.get(bot.strategyId)
                  const ksLatched = acc?.killSwitch === 'latched'
                  return `
                    <tr>
                      <td class="mono tone-amber">${esc(bot.code)}</td>
                      <td><div class="cell-primary">${esc(bot.name)}</div><div class="cell-sub mono">${esc(strat ? `${strat.code} · ${strat.name}` : bot.strategyId)}</div></td>
                      <td><div class="cell-primary">${esc(acc?.name ?? bot.accountId)}</div><div class="cell-sub mono">${acc ? `${esc(acc.firm)} · ${CATEGORY_LABELS[acc.category]}` : ''}</div></td>
                      <td class="mono">${esc(bot.symbol)}</td>
                      <td class="num mono">${bot.maxContracts} ct${bot.maxDailyTrades ? ` · ${bot.maxDailyTrades}/day` : ''}</td>
                      <td><span class="tag tag-muted">${MODE_LABELS[bot.mode]}</span></td>
                      <td><span class="tag tag-bot-${bot.status}">${BOT_STATUS_LABELS[bot.status]}</span></td>
                      <td class="right">
                        <div class="row-actions">
                          ${bot.status !== 'armed' ? `<button type="button" class="btn btn-xs btn-ok-outline" data-bot-cmd="${esc(bot.id)}:arm" ${ksLatched ? 'disabled title="Unlock the account first"' : ''}>Start</button>` : ''}
                          ${bot.status === 'armed' ? `<button type="button" class="btn btn-xs btn-amber-outline" data-bot-cmd="${esc(bot.id)}:pause">Pause</button>` : ''}
                          ${bot.status !== 'halted' && bot.status !== 'stopped' ? `<button type="button" class="btn btn-xs btn-danger-outline" data-bot-cmd="${esc(bot.id)}:halt">Stop</button>` : ''}
                          <button type="button" class="btn btn-xs btn-ghost-danger" data-del-bot="${esc(bot.id)}">${ICONS.unplug}<span>Disconnect</span></button>
                        </div>
                      </td>
                    </tr>
                  `
                }).join('')}
              </tbody>
            </table>
          </div>
        </section>
      `}
    </div>
  `
}

function renderAudit(desk) {
  const filtered = state.auditFilter === 'ALL'
    ? desk.events
    : desk.events.filter((ev) => ev.category === state.auditFilter)

  return `
    <div class="view-stack">
      <div class="view-header">
        <div>
          <div class="eyebrow mono">SECTION 6 · ACTIVITY</div>
          <h1>Activity History</h1>
          <p class="view-sub">Every account, strategy, bot, safety lock, and data folder change is recorded here with its exact time.</p>
        </div>
        <div class="header-actions">
          <button type="button" class="btn btn-ghost" data-clear-events ${desk.events.length === 0 ? 'disabled' : ''}>Clear History</button>
        </div>
      </div>

      <div class="filter-bar">
        ${[
          ['ALL', 'All'],
          ['ACCOUNT', 'Accounts'],
          ['STRATEGY', 'Strategies'],
          ['DATA', 'Market Data'],
          ['BOT', 'Bots'],
          ['RISK', 'Safety Locks'],
        ].map(([cat, label]) => `<button type="button" class="filter-pill${state.auditFilter === cat ? ' filter-pill-active' : ''}" data-audit-filter="${cat}">${label}</button>`).join('')}
      </div>

      <section class="panel">
        ${filtered.length === 0 ? `
          <div class="empty-row"><span>No activity recorded yet.</span></div>
        ` : `
          <div class="table-wrap">
            <table class="data-table">
              <thead><tr><th>Time (UTC)</th><th>Level</th><th>Section</th><th>Action</th><th>Details</th></tr></thead>
              <tbody>
                ${filtered.map((ev) => `
                  <tr>
                    <td class="mono muted nowrap">${formatUtcDateTime(ev.timestamp)}</td>
                    <td><span class="tag tag-sev-${ev.severity.toLowerCase()}">${esc(ev.severity)}</span></td>
                    <td class="mono">${esc(ev.category)}</td>
                    <td class="cell-primary">${esc(ev.title)}</td>
                    <td class="muted">${esc(ev.detail)}</td>
                  </tr>
                `).join('')}
              </tbody>
            </table>
          </div>
        `}
      </section>
    </div>
  `
}

function renderModal() {
  const m = state.modal
  if (!m) return ''

  const errHtml = state.modalError ? `<div class="form-error">${esc(state.modalError)}</div>` : ''

  if (m.kind === 'confirm') {
    return `
      <div class="modal-backdrop" data-close-backdrop>
        <div class="modal-shell${m.danger ? ' modal-danger' : ''}" role="dialog" aria-modal="true">
          <div class="modal-header">
            <div><h2>${esc(m.title)}</h2></div>
            <button type="button" class="icon-btn" data-close-modal aria-label="Close">${ICONS.close}</button>
          </div>
          <div class="modal-body">
            <p class="confirm-message">${esc(m.message)}</p>
            <div class="modal-actions">
              <button type="button" class="btn btn-ghost" data-close-modal ${state.busy ? 'disabled' : ''}>Cancel</button>
              <button type="button" class="btn ${m.danger ? 'btn-danger-solid' : 'btn-primary'}" id="confirm-submit-btn" ${state.busy ? 'disabled' : ''}>${state.busy ? 'Working…' : esc(m.confirmLabel)}</button>
            </div>
          </div>
        </div>
      </div>
    `
  }

  if (m.kind === 'add-account') {
    const isPersonal = state.draftCategory === 'personal'
    return `
      <div class="modal-backdrop" data-close-backdrop>
        <div class="modal-shell" role="dialog" aria-modal="true">
          <div class="modal-header">
            <div>
              <h2>Add Account</h2>
              <p class="modal-subtitle">Add a prop firm evaluation, funded account, or personal futures account. Saved locally on your computer.</p>
            </div>
            <button type="button" class="icon-btn" data-close-modal aria-label="Close">${ICONS.close}</button>
          </div>
          <div class="modal-body">
            <form class="desk-form" id="form-add-account">
              ${errHtml}
              <div class="field">
                <label>Account Type</label>
                <div class="segmented">
                  ${[
                    ['prop_eval', 'Prop Eval'],
                    ['prop_funded', 'Prop Funded'],
                    ['personal', 'Personal'],
                  ].map(([v, label]) => `<button type="button" class="${state.draftCategory === v ? 'seg-active' : ''}" data-set-cat="${v}">${label}</button>`).join('')}
                </div>
              </div>
              <div class="form-grid-2">
                <div class="field"><label for="acc-name">Account Name</label><input id="acc-name" name="name" required placeholder="e.g. Topstep 50K #1" /></div>
                <div class="field"><label for="acc-firm">Firm or Broker</label><input id="acc-firm" name="firm" required value="${esc(state.draftFirm)}" placeholder="e.g. Topstep, Apex, IBKR" /></div>
              </div>
              <div class="chip-row">
                ${FIRM_PRESETS.map((p) => `<button type="button" class="mini-chip${state.draftFirm === p ? ' mini-chip-active' : ''}" data-set-firm="${esc(p)}">${esc(p)}</button>`).join('')}
              </div>
              <div class="form-grid-3">
                <div class="field"><label for="acc-bal">Starting Size (USD)</label><input id="acc-bal" name="startingBalance" type="number" min="100" step="any" required class="mono" value="50000" /></div>
                <div class="field"><label for="acc-dl">Daily Loss Limit (USD)</label><input id="acc-dl" name="dailyLossLimit" type="number" min="1" step="any" class="mono" value="${isPersonal ? '' : '1000'}" placeholder="Optional" /></div>
                <div class="field"><label for="acc-mc">Max Contracts</label><input id="acc-mc" name="maxContracts" type="number" min="1" max="500" required class="mono" value="2" /></div>
              </div>
              <div class="form-grid-3">
                <div class="field"><label for="acc-dd">Trailing Drawdown (USD)</label><input id="acc-dd" name="trailingDrawdownLimit" type="number" min="1" step="any" class="mono" value="${isPersonal ? '' : '2000'}" placeholder="Optional" /></div>
                <div class="field">
                  <label for="acc-ddm">Drawdown Rule</label>
                  <select id="acc-ddm" name="drawdownMode">
                    <option value="eod" ${!isPersonal ? 'selected' : ''}>End of Day</option>
                    <option value="intraday">Intraday</option>
                    <option value="none" ${isPersonal ? 'selected' : ''}>Fixed / None</option>
                  </select>
                </div>
                <div class="field"><label for="acc-pt">Profit Target (USD)</label><input id="acc-pt" name="profitTarget" type="number" min="1" step="any" class="mono" value="${state.draftCategory === 'prop_eval' ? '3000' : ''}" placeholder="Optional" /></div>
              </div>
              <div class="form-grid-2">
                <div class="field">
                  <label for="acc-br">Broker Connection (Optional)</label>
                  <select id="acc-br" name="brokerAdapter">
                    <option value="none">None yet (Backtest / Planning)</option>
                    <option value="tradovate">Tradovate</option>
                    <option value="rithmic">Rithmic</option>
                    <option value="projectx">ProjectX</option>
                    <option value="ibkr">Interactive Brokers</option>
                  </select>
                </div>
                <div class="field"><label for="acc-notes">Notes (Optional)</label><input id="acc-notes" name="notes" placeholder="Any extra rules or reminders" /></div>
              </div>
              <div class="modal-actions">
                <button type="button" class="btn btn-ghost" data-close-modal>Cancel</button>
                <button type="submit" class="btn btn-primary" ${state.busy ? 'disabled' : ''}>${state.busy ? 'Saving…' : 'Save Account'}</button>
              </div>
            </form>
          </div>
        </div>
      </div>
    `
  }

  if (m.kind === 'add-strategy') {
    return `
      <div class="modal-backdrop" data-close-backdrop>
        <div class="modal-shell" role="dialog" aria-modal="true">
          <div class="modal-header">
            <div>
              <h2>Add Strategy</h2>
              <p class="modal-subtitle">Save a trading strategy so you can assign it to bots and test it on your Databento data.</p>
            </div>
            <button type="button" class="icon-btn" data-close-modal aria-label="Close">${ICONS.close}</button>
          </div>
          <div class="modal-body">
            <form class="desk-form" id="form-add-strategy">
              ${errHtml}
              <div class="form-grid-2">
                <div class="field"><label for="strat-code">Short Code</label><input id="strat-code" name="code" required class="mono" placeholder="e.g. LDN-SWEEP" /></div>
                <div class="field"><label for="strat-name">Strategy Name</label><input id="strat-name" name="name" required placeholder="e.g. NQ London Sweep" /></div>
              </div>
              <div class="field">
                <label>Markets Traded</label>
                <div class="chip-row">
                  ${FUTURES_PRESETS.map((sym) => `<button type="button" class="mini-chip mono${state.draftSymbols.includes(sym) ? ' mini-chip-active' : ''}" data-toggle-sym="${sym}">${sym}</button>`).join('')}
                </div>
              </div>
              <div class="form-grid-2">
                <div class="field">
                  <label for="strat-tf">Chart Timeframe</label>
                  <select id="strat-tf" name="timeframe">
                    <option value="1m">1 Minute</option>
                    <option value="5m">5 Minute</option>
                    <option value="15m">15 Minute</option>
                    <option value="1s">1 Second</option>
                    <option value="tick">Tick / Trades</option>
                  </select>
                </div>
                <div class="field">
                  <label for="strat-dir">Trade Direction</label>
                  <select id="strat-dir" name="direction">
                    <option value="both">Long &amp; Short</option>
                    <option value="long_only">Long Only</option>
                    <option value="short_only">Short Only</option>
                  </select>
                </div>
              </div>
              <div class="field">
                <label for="strat-params">Settings (optional, one per line like stop=8)</label>
                <textarea id="strat-params" name="paramsText" rows="3" class="mono" placeholder="stopPoints=8&#10;targetPoints=16"></textarea>
              </div>
              <div class="field"><label for="strat-desc">Notes (Optional)</label><input id="strat-desc" name="description" placeholder="Short summary of when this strategy enters" /></div>
              <div class="modal-actions">
                <button type="button" class="btn btn-ghost" data-close-modal>Cancel</button>
                <button type="submit" class="btn btn-primary" ${state.busy ? 'disabled' : ''}>${state.busy ? 'Saving…' : 'Save Strategy'}</button>
              </div>
            </form>
          </div>
        </div>
      </div>
    `
  }

  if (m.kind === 'add-bot' && state.desk) {
    return `
      <div class="modal-backdrop" data-close-backdrop>
        <div class="modal-shell" role="dialog" aria-modal="true">
          <div class="modal-header">
            <div>
              <h2>Add Bot</h2>
              <p class="modal-subtitle">Connect one Strategy to one Account with a max contract limit. New bots start turned Off.</p>
            </div>
            <button type="button" class="icon-btn" data-close-modal aria-label="Close">${ICONS.close}</button>
          </div>
          <div class="modal-body">
            <form class="desk-form" id="form-add-bot">
              ${errHtml}
              <div class="form-grid-2">
                <div class="field"><label for="bot-code">Short ID</label><input id="bot-code" name="code" required class="mono" placeholder="e.g. BOT-01" /></div>
                <div class="field"><label for="bot-name">Bot Name</label><input id="bot-name" name="name" required placeholder="e.g. Topstep #1 NQ Bot" /></div>
              </div>
              <div class="form-grid-2">
                <div class="field">
                  <label for="bot-acc">Account</label>
                  <select id="bot-acc" name="accountId">${state.desk.accounts.map((a) => `<option value="${esc(a.id)}">${esc(a.name)} (${esc(a.firm)} · Max ${a.maxContracts} ct)</option>`).join('')}</select>
                </div>
                <div class="field">
                  <label for="bot-strat">Strategy</label>
                  <select id="bot-strat" name="strategyId">${state.desk.strategies.map((s) => `<option value="${esc(s.id)}">${esc(s.code)} — ${esc(s.name)}</option>`).join('')}</select>
                </div>
              </div>
              <div class="form-grid-3">
                <div class="field"><label for="bot-sym">Market Symbol</label><input id="bot-sym" name="symbol" required class="mono" value="${esc(state.desk.strategies[0]?.instruments[0] ?? 'NQ')}" /></div>
                <div class="field"><label for="bot-ct">Max Contracts</label><input id="bot-ct" name="maxContracts" type="number" min="1" required class="mono" value="1" /></div>
                <div class="field"><label for="bot-tr">Max Trades / Day</label><input id="bot-tr" name="maxDailyTrades" type="number" min="1" class="mono" placeholder="Optional" /></div>
              </div>
              <div class="field">
                <label for="bot-mode">Run Mode</label>
                <select id="bot-mode" name="mode">
                  <option value="backtest_only">Backtest Only (Using Databento files)</option>
                  <option value="paper">Paper Trading (Future broker hookup)</option>
                  <option value="live">Live Trading (Future broker hookup)</option>
                </select>
              </div>
              <div class="modal-actions">
                <button type="button" class="btn btn-ghost" data-close-modal>Cancel</button>
                <button type="submit" class="btn btn-primary" ${state.busy ? 'disabled' : ''}>${state.busy ? 'Saving…' : 'Create Bot'}</button>
              </div>
            </form>
          </div>
        </div>
      </div>
    `
  }

  if (m.kind === 'add-data') {
    return `
      <div class="modal-backdrop" data-close-backdrop>
        <div class="modal-shell" role="dialog" aria-modal="true">
          <div class="modal-header">
            <div>
              <h2>Connect Data Folder</h2>
              <p class="modal-subtitle">Link a folder or file on your computer with Databento data (.dbn.zst, .dbn, .parquet, .csv). Read-only — your files are never changed.</p>
            </div>
            <button type="button" class="icon-btn" data-close-modal aria-label="Close">${ICONS.close}</button>
          </div>
          <div class="modal-body">
            <form class="desk-form" id="form-add-data">
              ${errHtml}
              <div class="form-grid-2">
                <div class="field"><label for="ds-name">Folder Label</label><input id="ds-name" name="name" required placeholder="e.g. NQ & ES 1-Min Data" /></div>
                <div class="field">
                  <label for="ds-prov">Data Source</label>
                  <select id="ds-prov" name="provider">
                    <option value="databento">Databento (.dbn / .dbn.zst / .parquet)</option>
                    <option value="local_parquet">Local Parquet Files</option>
                    <option value="local_csv">Local CSV Files</option>
                  </select>
                </div>
              </div>
              <div class="field">
                <label for="ds-path">Folder or File Path on Your Mac</label>
                <input id="ds-path" name="path" required class="mono" placeholder="e.g. ~/Documents/databento" />
                <span class="field-hint">Tip: In Finder, right-click your folder, hold Option, and choose "Copy as Pathname", then paste it here.</span>
              </div>
              <div class="field">
                <label for="ds-schema">Data Type</label>
                <select id="ds-schema" name="schemaType">
                  <option value="ohlcv-1m">1-Minute Bars (ohlcv-1m)</option>
                  <option value="ohlcv-1s">1-Second Bars (ohlcv-1s)</option>
                  <option value="ohlcv-1h">1-Hour Bars (ohlcv-1h)</option>
                  <option value="trades">Tick Trades (trades)</option>
                  <option value="mbp-1">Top of Book (mbp-1)</option>
                  <option value="mbo">Full Order Book (mbo)</option>
                  <option value="custom">Other</option>
                </select>
              </div>
              <div class="field">
                <label>Markets Inside This Folder</label>
                <div class="chip-row">
                  ${FUTURES_PRESETS.map((sym) => `<button type="button" class="mini-chip mono${state.draftSymbols.includes(sym) ? ' mini-chip-active' : ''}" data-toggle-sym="${sym}">${sym}</button>`).join('')}
                </div>
              </div>
              <div class="modal-actions">
                <button type="button" class="btn btn-ghost" data-close-modal>Cancel</button>
                <button type="submit" class="btn btn-primary" ${state.busy ? 'disabled' : ''}>${state.busy ? 'Checking…' : 'Connect Folder'}</button>
              </div>
            </form>
          </div>
        </div>
      </div>
    `
  }

  return ''
}

function render() {
  const root = document.getElementById('root')
  if (!root) return

  const desk = state.desk
  const s = desk?.summary
  const accById = new Map((desk?.accounts ?? []).map((a) => [a.id, a]))
  const stratById = new Map((desk?.strategies ?? []).map((st) => [st.id, st]))
  const botsByAcc = new Map()
  const botsByStrat = new Map()
  for (const b of desk?.bots ?? []) {
    botsByAcc.set(b.accountId, [...(botsByAcc.get(b.accountId) ?? []), b])
    botsByStrat.set(b.strategyId, [...(botsByStrat.get(b.strategyId) ?? []), b])
  }

  const navItems = [
    { id: 'overview', num: '01', label: 'Overview', icon: ICONS.grid },
    { id: 'accounts', num: '02', label: 'Accounts', badge: s ? String(s.totalAccounts) : '0', icon: ICONS.vault },
    { id: 'strategies', num: '03', label: 'Strategies', badge: s ? String(s.totalStrategies) : '0', icon: ICONS.layers },
    { id: 'data', num: '04', label: 'Market Data', badge: s ? String(s.connectedDataSources) : '0', icon: ICONS.database },
    { id: 'bots', num: '05', label: 'Bots', badge: s ? `${s.armedBots}/${s.totalBots}` : '0/0', icon: ICONS.cpu },
    { id: 'audit', num: '06', label: 'Activity', badge: desk ? String(desk.events.length) : '0', icon: ICONS.terminal },
  ]

  let mainHtml = '<div class="loading-state mono">Loading dashboard…</div>'
  if (desk) {
    if (state.section === 'overview') mainHtml = renderOverview(desk, accById, stratById)
    else if (state.section === 'accounts') mainHtml = renderAccounts(desk, botsByAcc)
    else if (state.section === 'strategies') mainHtml = renderStrategies(desk, botsByStrat)
    else if (state.section === 'data') mainHtml = renderData(desk)
    else if (state.section === 'bots') mainHtml = renderBots(desk, accById, stratById, botsByAcc)
    else if (state.section === 'audit') mainHtml = renderAudit(desk)
  }

  const now = new Date()
  const canDeployBot = Boolean(desk && desk.accounts.length > 0 && desk.strategies.length > 0)

  root.innerHTML = `
    <div class="terminal-root">
      <header class="command-bar">
        <div class="command-left">
          <div class="brand-lockup">
            <span class="brand-badge">PQ</span>
            <div class="brand-text">
              <span class="brand-name">PRIMUS QUANT</span>
              <span class="brand-sub">FUTURES BOT DASHBOARD</span>
            </div>
          </div>
          <div class="divider-v"></div>
          <div id="api-health-pill" class="health-pill ${state.offline ? 'health-offline' : 'health-online'}">
            <span class="dot"></span>
            <span>${state.offline ? 'Server Offline' : 'System Ready'}</span>
          </div>
          ${s && s.latchedKillSwitches > 0 ? `<div class="health-pill health-alert"><span class="dot"></span><span>${s.latchedKillSwitches} Account${s.latchedKillSwitches === 1 ? '' : 's'} Locked</span></div>` : ''}
        </div>
        <div class="command-right">
          <div class="clock-readout mono" aria-label="UTC clock">
            <span id="utc-date" class="clock-date">${now.toISOString().slice(0, 10)}</span>
            <span id="utc-time" class="clock-time">${now.toISOString().slice(11, 19)} UTC</span>
          </div>
          <button type="button" class="theme-toggle" id="btn-theme-toggle" title="Switch to ${state.theme === 'dark' ? 'Light' : 'Dark'} mode" aria-label="Switch light or dark theme">
            ${state.theme === 'dark' ? ICONS.sun : ICONS.moon}
          </button>
          <button type="button" class="btn btn-emergency" id="btn-global-estop" ${state.busy || state.offline ? 'disabled' : ''}>
            ${ICONS.shield}<span>STOP ALL</span>
          </button>
        </div>
      </header>

      <div class="workspace-frame">
        <aside class="nav-rail" aria-label="Main menu">
          <nav class="nav-list">
            ${navItems.map((item) => `
              <button type="button" class="nav-item${state.section === item.id ? ' nav-item-active' : ''}" data-nav="${item.id}">
                <span class="nav-num mono">${item.num}</span>
                <span class="nav-icon">${item.icon}</span>
                <span class="nav-label">${item.label}</span>
                ${item.badge !== undefined ? `<span class="nav-badge mono">${item.badge}</span>` : ''}
              </button>
            `).join('')}
          </nav>

          <div class="rail-dock">
            <div class="rail-dock-title">QUICK ADD</div>
            <button type="button" class="btn btn-rail" data-open="add-account" ${state.offline ? 'disabled' : ''}>${ICONS.plus}<span>Add Account</span></button>
            <button type="button" class="btn btn-rail" data-open="add-strategy" ${state.offline ? 'disabled' : ''}>${ICONS.plus}<span>Add Strategy</span></button>
            <button type="button" class="btn btn-rail" data-open="add-data" ${state.offline ? 'disabled' : ''}>${ICONS.plus}<span>Connect Data Folder</span></button>
            <button type="button" class="btn btn-rail" data-open="add-bot" ${state.offline || !canDeployBot ? 'disabled title="Add 1 Account and 1 Strategy first"' : ''}>${ICONS.plus}<span>Add Bot</span></button>
          </div>
        </aside>

        <main class="main-stage">
          ${state.offline ? '<div class="alert-strip alert-danger" role="alert">Local server is offline. Reconnecting automatically…</div>' : ''}
          ${state.bannerError ? `<div class="alert-strip alert-danger" role="alert"><span>${esc(state.bannerError)}</span><button type="button" class="btn-link" id="btn-dismiss-err">Dismiss</button></div>` : ''}
          ${renderTopGuide(desk)}
          ${mainHtml}
        </main>
      </div>
      ${renderModal()}
    </div>
  `
}

document.addEventListener('click', (event) => {
  const target = event.target.closest('button, [data-close-backdrop]')
  if (!target) return

  if (target.hasAttribute('data-close-backdrop') && event.target === target) {
    state.modal = null
    render()
    return
  }
  if (target.hasAttribute('data-close-modal')) {
    state.modal = null
    render()
    return
  }
  if (target.id === 'btn-theme-toggle') {
    applyTheme(state.theme === 'dark' ? 'light' : 'dark')
    render()
    return
  }
  if (target.id === 'btn-toggle-guide') {
    setGuideOpen(!state.guideOpen)
    render()
    return
  }
  if (target.dataset.guideStep !== undefined) {
    const idx = Number(target.dataset.guideStep)
    if (!Number.isNaN(idx) && GUIDE_STEPS[idx]) {
      state.guideStep = idx
      state.section = GUIDE_STEPS[idx].id
      render()
    }
    return
  }
  if (target.hasAttribute('data-guide-prev')) {
    if (state.guideStep > 0) {
      state.guideStep -= 1
      state.section = GUIDE_STEPS[state.guideStep].id
      render()
    }
    return
  }
  if (target.hasAttribute('data-guide-next')) {
    if (state.guideStep < GUIDE_STEPS.length - 1) {
      state.guideStep += 1
      state.section = GUIDE_STEPS[state.guideStep].id
      render()
    }
    return
  }
  if (target.id === 'btn-dismiss-err') {
    state.bannerError = ''
    render()
    return
  }
  if (target.dataset.nav) {
    goToSection(target.dataset.nav)
    return
  }
  if (target.dataset.open) {
    openModal(target.dataset.open)
    return
  }
  if (target.dataset.accFilter) {
    state.accountFilter = target.dataset.accFilter
    render()
    return
  }
  if (target.dataset.botFilter) {
    state.botAccountFilter = target.dataset.botFilter
    render()
    return
  }
  if (target.dataset.auditFilter) {
    state.auditFilter = target.dataset.auditFilter
    render()
    return
  }
  if (target.dataset.setCat) {
    state.draftCategory = target.dataset.setCat
    if (state.draftCategory === 'personal') state.draftFirm = 'Personal'
    else if (state.draftFirm === 'Personal') state.draftFirm = 'Topstep'
    render()
    return
  }
  if (target.dataset.setFirm) {
    state.draftFirm = target.dataset.setFirm
    const input = document.getElementById('acc-firm')
    if (input) input.value = state.draftFirm
    render()
    return
  }
  if (target.dataset.toggleSym) {
    const sym = target.dataset.toggleSym
    state.draftSymbols = state.draftSymbols.includes(sym)
      ? state.draftSymbols.filter((s) => s !== sym)
      : [...state.draftSymbols, sym]
    target.classList.toggle('mini-chip-active')
    return
  }
  if (target.id === 'btn-global-estop') {
    const accCount = state.desk?.accounts.length ?? 0
    const botCount = state.desk?.bots.length ?? 0
    openModal('confirm', {
      title: 'Stop Everything?',
      message: `This will lock all ${accCount} account(s) and stop all ${botCount} bot(s) right away. You will need to unlock an account before starting its bots again.`,
      confirmLabel: 'Stop All Now',
      danger: true,
      action: () => apiRequest('/api/emergency-stop', 'POST'),
    })
    return
  }
  if (target.id === 'confirm-submit-btn' && state.modal?.action) {
    void runApi(state.modal.action, { closeModal: true })
    return
  }
  if (target.dataset.ksLatch) {
    const id = target.dataset.ksLatch
    void runApi(() => apiRequest(`/api/accounts/${encodeURIComponent(id)}/kill-switch/latch`, 'POST'))
    return
  }
  if (target.dataset.ksReset) {
    const id = target.dataset.ksReset
    void runApi(() => apiRequest(`/api/accounts/${encodeURIComponent(id)}/kill-switch/reset`, 'POST'))
    return
  }
  if (target.dataset.delAcc && state.desk) {
    const acc = state.desk.accounts.find((a) => a.id === target.dataset.delAcc)
    if (!acc) return
    const linked = state.desk.bots.filter((b) => b.accountId === acc.id).length
    openModal('confirm', {
      title: `Disconnect ${acc.name}?`,
      message: `Remove "${acc.name}" (${acc.firm}) from this dashboard?${linked ? ` This will also remove ${linked} bot(s) linked to this account.` : ''}`,
      confirmLabel: 'Disconnect Account',
      danger: true,
      action: () => apiRequest(`/api/accounts/${encodeURIComponent(acc.id)}?force=true`, 'DELETE'),
    })
    return
  }
  if (target.dataset.delStrat && state.desk) {
    const strat = state.desk.strategies.find((s) => s.id === target.dataset.delStrat)
    if (!strat) return
    const linked = state.desk.bots.filter((b) => b.strategyId === strat.id).length
    openModal('confirm', {
      title: `Remove ${strat.name}?`,
      message: `Remove "${strat.name}" from your strategies?${linked ? ` ${linked} bot(s) using this strategy will also be removed.` : ''}`,
      confirmLabel: 'Remove Strategy',
      danger: true,
      action: () => apiRequest(`/api/strategies/${encodeURIComponent(strat.id)}?force=true`, 'DELETE'),
    })
    return
  }
  if (target.dataset.botCmd) {
    const [botId, action] = target.dataset.botCmd.split(':')
    void runApi(() => apiRequest(`/api/bots/${encodeURIComponent(botId)}/command`, 'POST', { action }))
    return
  }
  if (target.dataset.delBot && state.desk) {
    const bot = state.desk.bots.find((b) => b.id === target.dataset.delBot)
    if (!bot) return
    openModal('confirm', {
      title: `Disconnect ${bot.name}?`,
      message: `Remove bot "${bot.name}" (${bot.symbol}) from your dashboard?`,
      confirmLabel: 'Disconnect Bot',
      danger: true,
      action: () => apiRequest(`/api/bots/${encodeURIComponent(bot.id)}`, 'DELETE'),
    })
    return
  }
  if (target.dataset.rescanDs) {
    const id = target.dataset.rescanDs
    void runApi(() => apiRequest(`/api/data-sources/${encodeURIComponent(id)}/rescan`, 'POST'))
    return
  }
  if (target.dataset.delDs && state.desk) {
    const ds = state.desk.dataSources.find((d) => d.id === target.dataset.delDs)
    if (!ds) return
    openModal('confirm', {
      title: 'Disconnect Data Folder?',
      message: `Remove "${ds.name}" from this dashboard? Your actual Databento files on your computer will NOT be edited or deleted.`,
      confirmLabel: 'Disconnect Folder',
      danger: true,
      action: () => apiRequest(`/api/data-sources/${encodeURIComponent(ds.id)}`, 'DELETE'),
    })
    return
  }
  if (target.hasAttribute('data-clear-events')) {
    openModal('confirm', {
      title: 'Clear Activity History?',
      message: 'This clears past entries from the Activity tab. Your accounts, strategies, bots, and data folders are not affected.',
      confirmLabel: 'Clear History',
      danger: false,
      action: () => apiRequest('/api/events', 'DELETE'),
    })
  }
})

document.addEventListener('submit', (event) => {
  const form = event.target
  if (!(form instanceof HTMLFormElement)) return
  event.preventDefault()
  const fd = new FormData(form)

  if (form.id === 'form-add-account') {
    const payload = {
      name: String(fd.get('name') || '').trim(),
      category: state.draftCategory,
      firm: String(fd.get('firm') || '').trim(),
      startingBalance: Number(fd.get('startingBalance')),
      dailyLossLimit: String(fd.get('dailyLossLimit') || '').trim() ? Number(fd.get('dailyLossLimit')) : null,
      trailingDrawdownLimit: String(fd.get('trailingDrawdownLimit') || '').trim() ? Number(fd.get('trailingDrawdownLimit')) : null,
      drawdownMode: String(fd.get('drawdownMode') || 'eod'),
      profitTarget: String(fd.get('profitTarget') || '').trim() ? Number(fd.get('profitTarget')) : null,
      maxContracts: Math.max(1, Math.floor(Number(fd.get('maxContracts')) || 1)),
      brokerAdapter: String(fd.get('brokerAdapter') || 'none'),
      notes: String(fd.get('notes') || '').trim(),
    }
    void runApi(() => apiRequest('/api/accounts', 'POST', payload), { closeModal: true, forModal: true })
  } else if (form.id === 'form-add-strategy') {
    const payload = {
      code: String(fd.get('code') || '').trim().toUpperCase(),
      name: String(fd.get('name') || '').trim(),
      instruments: state.draftSymbols,
      timeframe: String(fd.get('timeframe') || '1m'),
      direction: String(fd.get('direction') || 'both'),
      description: String(fd.get('description') || '').trim(),
      parameters: parseParams(fd.get('paramsText')),
      status: 'ready',
    }
    void runApi(() => apiRequest('/api/strategies', 'POST', payload), { closeModal: true, forModal: true })
  } else if (form.id === 'form-add-bot') {
    const payload = {
      code: String(fd.get('code') || '').trim().toUpperCase(),
      name: String(fd.get('name') || '').trim(),
      accountId: String(fd.get('accountId') || ''),
      strategyId: String(fd.get('strategyId') || ''),
      symbol: String(fd.get('symbol') || '').trim().toUpperCase(),
      maxContracts: Math.max(1, Math.floor(Number(fd.get('maxContracts')) || 1)),
      maxDailyTrades: String(fd.get('maxDailyTrades') || '').trim() ? Math.max(1, Math.floor(Number(fd.get('maxDailyTrades')))) : null,
      mode: String(fd.get('mode') || 'backtest_only'),
    }
    void runApi(() => apiRequest('/api/bots', 'POST', payload), { closeModal: true, forModal: true })
  } else if (form.id === 'form-add-data') {
    const payload = {
      name: String(fd.get('name') || '').trim(),
      provider: String(fd.get('provider') || 'databento'),
      path: String(fd.get('path') || '').trim(),
      symbols: state.draftSymbols,
      schemaType: String(fd.get('schemaType') || 'ohlcv-1m'),
    }
    void runApi(() => apiRequest('/api/data-sources', 'POST', payload), { closeModal: true, forModal: true })
  }
})

document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && state.modal) {
    state.modal = null
    render()
  }
})

render()
void refreshDesk()
window.setInterval(updateClockNodes, 1000)
window.setInterval(refreshDesk, 5000)
