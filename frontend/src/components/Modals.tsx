import { FormEvent, ReactNode, useEffect, useRef, useState } from 'react'
import { api } from '../api'
import { FIRM_PRESETS, FUTURES_PRESETS } from '../format'
import type {
  Account,
  AccountCategory,
  AccountCreatePayload,
  Bot,
  BotCreatePayload,
  BotMode,
  BrokerAdapter,
  DataSource,
  DataSourceCreatePayload,
  DrawdownMode,
  Strategy,
  StrategyCreatePayload,
  StrategyDirection,
} from '../types'
import { IconClose } from './Icons'

type ModalFrameProps = {
  title: string
  subtitle?: string
  danger?: boolean
  onClose: () => void
  children: ReactNode
}

export function ModalFrame({ title, subtitle, danger, onClose, children }: ModalFrameProps) {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const dialog = ref.current
    if (!dialog) return
    const opener = document.activeElement
    dialog.showModal()
    dialog.querySelector<HTMLElement>('[data-initial-focus]')?.focus()
    return () => {
      dialog.close()
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus()
    }
  }, [])

  return (
    <dialog
      ref={ref}
      className={`modal-shell${danger ? ' modal-danger' : ''}`}
      aria-labelledby="modal-title"
      onCancel={(e) => { e.preventDefault(); onClose() }}
    >
        <div className="modal-header">
          <div>
            <h2 id="modal-title">{title}</h2>
            {subtitle && <p className="modal-subtitle">{subtitle}</p>}
          </div>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="Close dialog">
            <IconClose />
          </button>
        </div>
        <div className="modal-body">{children}</div>
    </dialog>
  )
}

export function ConfirmModal({
  title,
  message,
  confirmLabel,
  danger = true,
  busy,
  error,
  onConfirm,
  onClose,
}: {
  title: string
  message: string
  confirmLabel: string
  danger?: boolean
  busy: boolean
  error: string
  onConfirm: () => Promise<void>
  onClose: () => void
}) {
  return (
    <ModalFrame title={title} danger={danger} onClose={onClose}>
      {error && <div className="form-error" role="alert">{error}</div>}
      <p className="confirm-message">{message}</p>
      <div className="modal-actions">
        <button type="button" data-initial-focus className="btn btn-ghost" disabled={busy} onClick={onClose}>
          Cancel
        </button>
        <button
          type="button"
          className={danger ? 'btn btn-danger-solid' : 'btn btn-primary'}
          disabled={busy}
          onClick={() => void onConfirm()}
        >
          {busy ? 'Processing…' : confirmLabel}
        </button>
      </div>
    </ModalFrame>
  )
}

export function AddAccountModal({
  account,
  busy,
  error,
  onSubmit,
  onClose,
}: {
  account?: Account
  busy: boolean
  error: string
  onSubmit: (payload: AccountCreatePayload) => Promise<void>
  onClose: () => void
}) {
  const [name, setName] = useState(account?.name ?? '')
  const [category, setCategory] = useState<AccountCategory>(account?.category ?? 'prop_eval')
  const [firm, setFirm] = useState(account?.firm ?? '')
  const [startingBalance, setStartingBalance] = useState(String(account?.startingBalance ?? ''))
  const [dailyLossLimit, setDailyLossLimit] = useState(String(account?.dailyLossLimit ?? ''))
  const [trailingDrawdownLimit, setTrailingDrawdownLimit] = useState(String(account?.trailingDrawdownLimit ?? ''))
  const [drawdownMode, setDrawdownMode] = useState<DrawdownMode>(account?.drawdownMode ?? 'none')
  const [profitTarget, setProfitTarget] = useState(String(account?.profitTarget ?? ''))
  const [maxContracts, setMaxContracts] = useState(String(account?.maxContracts ?? ''))
  const [brokerAdapter, setBrokerAdapter] = useState<BrokerAdapter>(account?.brokerAdapter ?? 'none')
  const [notes, setNotes] = useState(account?.notes ?? '')

  function handleFormSubmit(event: FormEvent) {
    event.preventDefault()
    const parsedBalance = Number(startingBalance)
    const parsedContracts = Number(maxContracts)
    if (!name.trim() || !firm.trim() || Number.isNaN(parsedBalance) || parsedBalance <= 0) return

    void onSubmit({
      name: name.trim(),
      category,
      firm: firm.trim(),
      startingBalance: parsedBalance,
      dailyLossLimit: dailyLossLimit.trim() ? Number(dailyLossLimit) : null,
      trailingDrawdownLimit: trailingDrawdownLimit.trim() ? Number(trailingDrawdownLimit) : null,
      drawdownMode,
      profitTarget: profitTarget.trim() ? Number(profitTarget) : null,
      maxContracts: Number.isNaN(parsedContracts) || parsedContracts < 1 ? 1 : Math.floor(parsedContracts),
      brokerAdapter,
      notes: notes.trim(),
    })
  }

  return (
    <ModalFrame
      title={account ? "Edit Futures Account" : "Add Futures Account"}
      subtitle="Register a prop firm evaluation, funded account, or personal futures account. Stored locally with broker feed disconnected until configured."
      onClose={onClose}
    >
      <form className="desk-form" onSubmit={handleFormSubmit}>
        {error && <div className="form-error" role="alert">{error}</div>}

        <div className="field">
          <label>Account Type</label>
          <div className="segmented">
            {([
              ['prop_eval', 'Prop Eval'],
              ['prop_funded', 'Prop Funded'],
              ['personal', 'Personal'],
            ] as const).map(([value, label]) => (
              <button
                key={value}
                type="button"
                className={category === value ? 'seg-active' : ''}
                onClick={() => setCategory(value)}
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        <div className="form-grid-2">
          <div className="field">
            <label htmlFor="acc-name">Account Label</label>
            <input
              id="acc-name"
              required
              data-initial-focus
              placeholder="e.g. Topstep 50K Combine #1"
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          </div>
          <div className="field">
            <label htmlFor="acc-firm">Firm / Broker</label>
            <input
              id="acc-firm"
              required
              placeholder="e.g. Topstep, Apex, IBKR"
              value={firm}
              onChange={(e) => setFirm(e.target.value)}
            />
          </div>
        </div>

        <div className="chip-row">
          {FIRM_PRESETS.map((preset) => (
            <button
              key={preset}
              type="button"
              className={`mini-chip${firm === preset ? ' mini-chip-active' : ''}`}
              onClick={() => setFirm(preset)}
            >
              {preset}
            </button>
          ))}
        </div>

        <div className="form-grid-3">
          <div className="field">
            <label htmlFor="acc-balance">Starting Capital (USD)</label>
            <input
              id="acc-balance"
              type="number"
              min="100"
              step="any"
              required
              className="mono"
              value={startingBalance}
              onChange={(e) => setStartingBalance(e.target.value)}
            />
          </div>
          <div className="field">
            <label htmlFor="acc-max-ct">Max Contracts</label>
            <input
              id="acc-max-ct"
              type="number"
              min="1"
              max="500"
              required
              className="mono"
              value={maxContracts}
              onChange={(e) => setMaxContracts(e.target.value)}
            />
          </div>
        </div>

        <details className="desk-details">
          <summary>Optional risk rules and broker settings</summary>
          <div className="optional-fields">
            <div className="field">
                <label htmlFor="acc-daily-loss">Daily Loss Limit (USD)</label>
                <input
                  id="acc-daily-loss"
                  type="number"
                  min="1"
                  step="any"
                  placeholder="Optional"
                  className="mono"
                  value={dailyLossLimit}
                  onChange={(e) => setDailyLossLimit(e.target.value)}
                />
            </div>
            <div className="form-grid-3">
              <div className="field">
                <label htmlFor="acc-dd-limit">Trailing Drawdown (USD)</label>
                <input
                  id="acc-dd-limit"
                  type="number"
                  min="1"
                  step="any"
                  placeholder="Optional"
                  className="mono"
                  value={trailingDrawdownLimit}
                  onChange={(e) => setTrailingDrawdownLimit(e.target.value)}
                />
              </div>
              <div className="field">
                <label htmlFor="acc-dd-mode">Drawdown Mode</label>
                <select
                  id="acc-dd-mode"
                  value={drawdownMode}
                  onChange={(e) => setDrawdownMode(e.target.value as DrawdownMode)}
                >
                  <option value="eod">End-of-Day (EOD)</option>
                  <option value="intraday">Intraday Trailing</option>
                  <option value="none">Fixed / None</option>
                </select>
              </div>
              <div className="field">
                <label htmlFor="acc-target">Profit Target (USD)</label>
                <input
                  id="acc-target"
                  type="number"
                  min="1"
                  step="any"
                  placeholder="Optional"
                  className="mono"
                  value={profitTarget}
                  onChange={(e) => setProfitTarget(e.target.value)}
                />
              </div>
            </div>

            <div className="form-grid-2">
              <div className="field">
                <label htmlFor="acc-broker">Execution Adapter (Future Hookup)</label>
                <select
                  id="acc-broker"
                  value={brokerAdapter}
                  onChange={(e) => setBrokerAdapter(e.target.value as BrokerAdapter)}
                >
                  <option value="none">None (Backtest / Planning Only)</option>
                  <option value="tradovate">Tradovate (Disconnected)</option>
                  <option value="rithmic">Rithmic (Disconnected)</option>
                  <option value="projectx">ProjectX (Disconnected)</option>
                  <option value="ibkr">Interactive Brokers (Disconnected)</option>
                </select>
              </div>
              <div className="field">
                <label htmlFor="acc-notes">Desk Notes</label>
                <input
                  id="acc-notes"
                  placeholder="Optional rule notes or payout tier"
                  value={notes}
                  onChange={(e) => setNotes(e.target.value)}
                />
              </div>
            </div>
          </div>
        </details>

        <div className="modal-actions">
          <button type="button" className="btn btn-ghost" disabled={busy} onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="btn btn-primary" disabled={busy}>
            {busy ? 'Saving…' : account ? 'Save Changes' : 'Register Account'}
          </button>
        </div>
      </form>
    </ModalFrame>
  )
}

export function AddStrategyModal({
  busy,
  error,
  onSubmit,
  onClose,
}: {
  busy: boolean
  error: string
  onSubmit: (payload: StrategyCreatePayload) => Promise<void>
  onClose: () => void
}) {
  const [code, setCode] = useState('')
  const [name, setName] = useState('')
  const [instruments, setInstruments] = useState<string[]>(['NQ'])
  const [customSymbol, setCustomSymbol] = useState('')
  const [timeframe, setTimeframe] = useState('1m')
  const [direction, setDirection] = useState<StrategyDirection>('both')
  const [description, setDescription] = useState('')
  const [paramsText, setParamsText] = useState('')

  function toggleSymbol(sym: string) {
    setInstruments((prev) => (prev.includes(sym) ? prev.filter((item) => item !== sym) : [...prev, sym]))
  }

  function addCustomSymbol() {
    const cleaned = customSymbol.trim().toUpperCase()
    if (cleaned && !instruments.includes(cleaned)) {
      setInstruments((prev) => [...prev, cleaned])
    }
    setCustomSymbol('')
  }

  function parseParams(raw: string): Record<string, string | number | boolean> {
    const result: Record<string, string | number | boolean> = {}
    for (const line of raw.split('\n')) {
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

  function handleFormSubmit(event: FormEvent) {
    event.preventDefault()
    if (!code.trim() || !name.trim()) return
    void onSubmit({
      code: code.trim().toUpperCase(),
      name: name.trim(),
      instruments,
      timeframe: timeframe.trim() || '1m',
      direction,
      description: description.trim(),
      parameters: parseParams(paramsText),
      status: 'ready',
    })
  }

  return (
    <ModalFrame
      title="Register Strategy"
      subtitle="Choose the markets and timeframe for this strategy."
      onClose={onClose}
    >
      <form className="desk-form" onSubmit={handleFormSubmit}>
        {error && <div className="form-error" role="alert">{error}</div>}

        <div className="form-grid-2">
          <div className="field">
            <label htmlFor="strat-code">Strategy Code</label>
            <input
              id="strat-code"
              required
              data-initial-focus
              className="mono"
              placeholder="e.g. LDN-SWEEP"
              value={code}
              onChange={(e) => setCode(e.target.value.toUpperCase())}
            />
          </div>
          <div className="field">
            <label htmlFor="strat-name">Strategy Name</label>
            <input
              id="strat-name"
              required
              placeholder="e.g. NQ London Sweep & Reclaim"
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          </div>
        </div>

        <div className="field">
          <label>Target Futures Instruments</label>
          <div className="chip-row">
            {FUTURES_PRESETS.map((sym) => (
              <button
                key={sym}
                type="button"
                className={`mini-chip mono${instruments.includes(sym) ? ' mini-chip-active' : ''}`}
                onClick={() => toggleSymbol(sym)}
              >
                {sym}
              </button>
            ))}
          </div>
          <div className="inline-input-row">
            <input
              className="mono"
              placeholder="Add custom ticker (e.g. SI, ZB)"
              value={customSymbol}
              onChange={(e) => setCustomSymbol(e.target.value.toUpperCase())}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault()
                  addCustomSymbol()
                }
              }}
            />
            <button type="button" className="btn btn-ghost" onClick={addCustomSymbol}>
              Add Ticker
            </button>
          </div>
        </div>

        <div className="form-grid-2">
          <div className="field">
            <label htmlFor="strat-tf">Bar / Event Granularity</label>
            <select id="strat-tf" value={timeframe} onChange={(e) => setTimeframe(e.target.value)}>
              <option value="1m">1 Minute (ohlcv-1m)</option>
              <option value="5m">5 Minute (ohlcv-5m)</option>
              <option value="15m">15 Minute (ohlcv-15m)</option>
              <option value="1s">1 Second (ohlcv-1s)</option>
              <option value="tick">Tick / Trades</option>
            </select>
          </div>
          <div className="field">
            <label htmlFor="strat-dir">Direction</label>
            <select
              id="strat-dir"
              value={direction}
              onChange={(e) => setDirection(e.target.value as StrategyDirection)}
            >
              <option value="both">Long & Short</option>
              <option value="long_only">Long Only</option>
              <option value="short_only">Short Only</option>
            </select>
          </div>
        </div>

        <details className="desk-details">
          <summary>Optional parameters and notes</summary>
          <div className="optional-fields">
            <div className="field">
              <label htmlFor="strat-params">Parameters (optional, key=value per line)</label>
              <textarea
                id="strat-params"
                rows={3}
                className="mono"
                placeholder={'stopPoints=8\ntargetPoints=16\nsession=NY_OPEN'}
                value={paramsText}
                onChange={(e) => setParamsText(e.target.value)}
              />
            </div>

            <div className="field">
              <label htmlFor="strat-desc">Thesis / Execution Notes</label>
              <input
                id="strat-desc"
                placeholder="Entry rules, confirmation filter, session window"
                value={description}
                onChange={(e) => setDescription(e.target.value)}
              />
            </div>
          </div>
        </details>

        <div className="modal-actions">
          <button type="button" className="btn btn-ghost" disabled={busy} onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="btn btn-primary" disabled={busy}>
            {busy ? 'Saving…' : 'Register Strategy'}
          </button>
        </div>
      </form>
    </ModalFrame>
  )
}

export function AddBotModal({
  source,
  chooseAssignments = false,
  accounts,
  strategies,
  busy,
  error,
  onSubmit,
  onClose,
}: {
  source?: Bot
  chooseAssignments?: boolean
  accounts: Account[]
  strategies: Strategy[]
  busy: boolean
  error: string
  onSubmit: (payload: BotCreatePayload) => Promise<void>
  onClose: () => void
}) {
  const [code, setCode] = useState('')
  const [name, setName] = useState(source?.name ?? '')
  const [accountId, setAccountId] = useState(source || chooseAssignments ? '' : accounts[0]?.id ?? '')
  const [strategyId, setStrategyId] = useState(source?.strategyId ?? (chooseAssignments ? '' : strategies[0]?.id ?? ''))
  const [symbol, setSymbol] = useState(source?.symbol ?? (chooseAssignments ? '' : strategies[0]?.instruments[0] ?? ''))
  const [maxContracts, setMaxContracts] = useState(String(source?.maxContracts ?? 1))
  const [maxDailyTrades, setMaxDailyTrades] = useState(String(source?.maxDailyTrades ?? ''))
  const [mode, setMode] = useState<BotMode>('backtest_only')

  const selectedAccount = accounts.find((a) => a.id === accountId)
  const selectedStrategy = strategies.find((s) => s.id === strategyId)

  function handleStrategyChange(nextId: string) {
    setStrategyId(nextId)
    const found = strategies.find((s) => s.id === nextId)
    setSymbol(found?.instruments[0] ?? '')
  }

  function handleFormSubmit(event: FormEvent) {
    event.preventDefault()
    if (!code.trim() || !name.trim() || !accountId || !strategyId || !symbol.trim()) return
    void onSubmit({
      code: code.trim().toUpperCase(),
      name: name.trim(),
      accountId,
      strategyId,
      symbol: symbol.trim().toUpperCase(),
      maxContracts: Math.max(1, Math.floor(Number(maxContracts) || 1)),
      maxDailyTrades: maxDailyTrades.trim() ? Math.max(1, Math.floor(Number(maxDailyTrades))) : null,
      mode,
    })
  }

  return (
    <ModalFrame
      title={source ? "Clone Bot Configuration" : "Register Bot Configuration"}
      subtitle="Assign this configuration to an account and choose its contract limits."
      onClose={onClose}
    >
      <form className="desk-form" onSubmit={handleFormSubmit}>
        {error && <div className="form-error" role="alert">{error}</div>}

        <div className="form-grid-2">
          <div className="field">
            <label htmlFor="bot-code">Bot Code</label>
            <input
              id="bot-code"
              required
              data-initial-focus
              className="mono"
              placeholder="e.g. BOT-NQ-01"
              value={code}
              onChange={(e) => setCode(e.target.value.toUpperCase())}
            />
          </div>
          <div className="field">
            <label htmlFor="bot-name">Bot Name</label>
            <input
              id="bot-name"
              required
              placeholder="e.g. Topstep #1 NQ Sweep"
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          </div>
        </div>

        <div className="form-grid-2">
          <div className="field">
            <label htmlFor="bot-account">Assigned Account</label>
            <select id="bot-account" required value={accountId} onChange={(e) => setAccountId(e.target.value)}>
              <option value="" disabled>Select account</option>
              {accounts.map((acc) => (
                <option key={acc.id} value={acc.id}>
                  {acc.name} ({acc.firm} · Max {acc.maxContracts} ct)
                </option>
              ))}
            </select>
          </div>
          <div className="field">
            <label htmlFor="bot-strategy">Assigned Strategy</label>
            <select id="bot-strategy" required value={strategyId} onChange={(e) => handleStrategyChange(e.target.value)}>
              <option value="" disabled>Select strategy</option>
              {strategies.map((strat) => (
                <option key={strat.id} value={strat.id}>
                  {strat.code} — {strat.name}
                </option>
              ))}
            </select>
          </div>
        </div>

        <div className="form-grid-3">
          <div className="field">
            <label htmlFor="bot-symbol">Primary Symbol</label>
            <input
              id="bot-symbol"
              required
              className="mono"
              placeholder="NQ"
              value={symbol}
              onChange={(e) => setSymbol(e.target.value.toUpperCase())}
            />
          </div>
          <div className="field">
            <label htmlFor="bot-contracts">
              Max Contracts {selectedAccount ? `(≤ ${selectedAccount.maxContracts})` : ''}
            </label>
            <input
              id="bot-contracts"
              type="number"
              min="1"
              max={selectedAccount?.maxContracts ?? 500}
              required
              className="mono"
              value={maxContracts}
              onChange={(e) => setMaxContracts(e.target.value)}
            />
          </div>
        </div>

        {selectedStrategy && selectedStrategy.instruments.length > 0 && (
          <div className="chip-row">
            {selectedStrategy.instruments.map((sym) => (
              <button
                key={sym}
                type="button"
                className={`mini-chip mono${symbol === sym ? ' mini-chip-active' : ''}`}
                onClick={() => setSymbol(sym)}
              >
                {sym}
              </button>
            ))}
          </div>
        )}

        <details className="desk-details">
          <summary>Optional trade limit and execution mode</summary>
          <div className="optional-fields">
              <div className="field">
                <label htmlFor="bot-trades">Max Daily Trades</label>
                <input
                  id="bot-trades"
                  type="number"
                  min="1"
                  placeholder="Optional"
                  className="mono"
                  value={maxDailyTrades}
                  onChange={(e) => setMaxDailyTrades(e.target.value)}
                />
              </div>
            <div className="field">
              <label htmlFor="bot-mode">Execution Mode</label>
              <select id="bot-mode" value={mode} onChange={(e) => setMode(e.target.value as BotMode)}>
                <option value="backtest_only">Backtest only</option>
                <option value="paper">Paper execution (runner unavailable)</option>
                <option value="live">Live execution (runner unavailable)</option>
              </select>
            </div>
          </div>
        </details>

        <div className="modal-actions">
          <button type="button" className="btn btn-ghost" disabled={busy} onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="btn btn-primary" disabled={busy}>
            {busy ? 'Saving…' : source ? 'Clone Configuration' : 'Register Configuration'}
          </button>
        </div>
      </form>
    </ModalFrame>
  )
}

export function AddDataSourceModal({ sources, busy, error, onSubmit, onClose }: {
  sources: DataSource[]
  busy: boolean
  error: string
  onSubmit: (payload: DataSourceCreatePayload) => Promise<void>
  onClose: () => void
}) {
  const [discovery, setDiscovery] = useState<{ roots: string[]; downloads: DataSourceCreatePayload[] }>()
  const [discoveryFailed, setDiscoveryFailed] = useState(false)
  const [pending, setPending] = useState('')
  const [path, setPath] = useState('')

  useEffect(() => {
    const controller = new AbortController()
    void api.discoverDataSources(controller.signal)
      .then((result) => { if (!controller.signal.aborted) setDiscovery(result) })
      .catch(() => { if (!controller.signal.aborted) setDiscoveryFailed(true) })
    return () => controller.abort()
  }, [])

  async function add(payload: DataSourceCreatePayload) {
    setPending(payload.path)
    try {
      await onSubmit(payload)
    } finally {
      setPending('')
    }
  }

  function addPath(event: FormEvent) {
    event.preventDefault()
    const localPath = path.trim()
    if (!localPath) return
    const leaf = localPath.split(/[/\\]/).filter(Boolean).pop() || localPath
    const extension = leaf.toLowerCase()
    const provider = extension.endsWith('.csv') ? 'local_csv'
      : extension.endsWith('.parquet') ? 'local_parquet' : 'databento'
    void add({ path: localPath, name: leaf.slice(0, 100), provider, schemaType: 'auto', symbols: [] })
  }

  return (
    <ModalFrame title="Add historical data" subtitle="Choose a download from your Mac, or paste a path to another dataset." onClose={onClose}>
      <div className="desk-form">
        {error && <div className="form-error" role="alert">{error}</div>}
        <section aria-labelledby="local-downloads">
          <h3 id="local-downloads">Found on this Mac</h3>
          {!discovery && !discoveryFailed && <p className="muted" role="status">Looking for local downloads…</p>}
          {discoveryFailed && <p className="muted" role="status">Couldn’t list downloads. You can still paste a path below.</p>}
          {discovery?.downloads.length === 0 && <p className="muted">No Databento downloads found in your data folders.</p>}
          <ul className="dataset-picker">
            {discovery?.downloads.map((download) => {
              const added = sources.some((source) => source.path === download.path && source.schemaType === download.schemaType)
              const folder = download.path.split(/[/\\]/).pop()
              return (
                <li key={download.path}>
                  <div>
                    <strong>{download.name}</strong>
                    <div className="field-hint" title={download.path}>{folder}</div>
                  </div>
                  {added ? <span className="tag tag-ok">Added</span>
                    : <button type="button" className="btn btn-primary" disabled={busy}
                        aria-label={`Add ${download.name}`} onClick={() => void add(download)}>
                        {pending === download.path ? 'Checking…' : 'Add'}
                      </button>}
                </li>
              )
            })}
          </ul>
        </section>
        <form className="field" onSubmit={addPath}>
          <label htmlFor="ds-path">Add another file or folder</label>
          <div className="inline-input-row">
            <input id="ds-path" value={path} required maxLength={500} disabled={busy}
              placeholder="Paste a local path" onChange={(event) => setPath(event.target.value)} />
            <button type="submit" className="btn btn-ghost" disabled={busy || !path.trim()}>
              {pending && pending === path.trim() ? 'Checking…' : 'Add path'}
            </button>
          </div>
          <p className="field-hint">DBN, CSV, or Parquet inside your configured data folders.</p>
          {discovery?.roots.map((root) => <code key={root} className="field-hint dataset-root">{root}</code>)}
        </form>
      </div>
    </ModalFrame>
  )
}
