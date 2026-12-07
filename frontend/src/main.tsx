import { useEffect, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import './styles.css'

type BotStatus = 'IDLE' | 'RUNNING' | 'PAUSED'
type ReplayStatus = 'IDLE' | 'PLAYING' | 'COMPLETE' | 'ERROR'
type Position = {
  symbol: string
  direction: 'LONG'
  contracts: number
  entryPrice: number
  markPrice: number
  pointValue: number
  unrealizedPnl: number
}
type Activity = {
  id: number
  timestamp: string
  kind: 'SIGNAL' | 'FILL' | 'SKIPPED' | 'SYSTEM'
  title: string
  reason: string
}
type Desk = {
  mode: 'paper_demo'
  strategy: {
    id: string
    name: string
    parameters: { instrument: string; confirmationInstrument: string; pointValue: number; targetPoints: number; stopPoints: number }
  }
  bot: {
    id: string
    name: string
    strategyId: string
    accountId: string
    status: BotStatus
    riskSettings: { maxContracts: number }
    lastActivity: string | null
  }
  account: {
    id: string
    name: string
    currency: 'USD'
    balance: number
    sessionPnl: number
    realizedPnl: number
    unrealizedPnl: number
    position: Position | null
  }
  replay: { status: ReplayStatus; clock: string | null }
  events: Activity[]
}

const money = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' })
const pnl = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', signDisplay: 'exceptZero' })
const price = new Intl.NumberFormat('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
const clock = new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', hour: '2-digit', minute: '2-digit', second: '2-digit' })
const demoDate = new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', dateStyle: 'medium' })
const replayLabel: Record<ReplayStatus, string> = {
  IDLE: 'Ready to replay', PLAYING: 'Replaying', COMPLETE: 'Replay complete', ERROR: 'Replay interrupted',
}

function timestamp(value: string) {
  return <time dateTime={value}>{clock.format(new Date(value))} UTC</time>
}

function Pnl({ value }: { value: number }) {
  const tone = value > 0 ? 'positive' : value < 0 ? 'negative' : undefined
  return <span className={tone}>{pnl.format(value)}</span>
}

async function request(path: string, method: 'GET' | 'POST', signal?: AbortSignal): Promise<Desk> {
  const response = await fetch(path, { method, signal, cache: 'no-store' })
  if (!response.ok) throw new Error(`Request failed (${response.status})`)
  return response.json()
}

function App() {
  const [desk, setDesk] = useState<Desk | null>(null)
  const [busy, setBusy] = useState(false)
  const [offline, setOffline] = useState(false)
  const [commandError, setCommandError] = useState('')
  const actionPending = useRef(false)
  const actionVersion = useRef(0)

  useEffect(() => {
    const controller = new AbortController()
    let timer: number | undefined
    async function refresh() {
      if (!actionPending.current) {
        const version = actionVersion.current
        const isCurrent = () => !controller.signal.aborted &&
          version === actionVersion.current && !actionPending.current
        try {
          const state = await request('/api/state', 'GET', controller.signal)
          if (isCurrent()) {
            setDesk(state)
            setOffline(false)
          }
        } catch {
          if (isCurrent()) setOffline(true)
        }
      }
      if (!controller.signal.aborted) timer = window.setTimeout(refresh, 500)
    }
    void refresh()
    return () => {
      controller.abort()
      window.clearTimeout(timer)
    }
  }, [])

  async function command(path: string) {
    if (actionPending.current) return
    actionPending.current = true
    actionVersion.current += 1
    setBusy(true)
    setCommandError('')
    try {
      setDesk(await request(path, 'POST'))
    } catch {
      setCommandError('The command could not be confirmed. Check the current state before retrying.')
    } finally {
      actionPending.current = false
      setBusy(false)
    }
  }

  const disabled = busy || offline
  return <>
    <header className="topbar"><div className="topbar-inner">
      <h1 className="brand"><span className="brand-mark" aria-hidden="true">P</span>Primus Bot Desk</h1>
      <span className="mode">PAPER / DEMO</span>
    </div></header>
    <main>
      {offline && <p className="error" role="alert">Demo API disconnected. Reconnecting automatically.</p>}
      {commandError && <p className="error" role="alert">{commandError}</p>}
      {!desk && !offline && <p role="status">Loading demo desk…</p>}
      {desk && <Dashboard desk={desk} disabled={disabled} command={command} />}
    </main>
  </>
}

function Dashboard({ desk, disabled, command }: { desk: Desk; disabled: boolean; command: (path: string) => Promise<void> }) {
  const { account, bot, strategy, replay, events } = desk
  const feed = useRef<HTMLOListElement>(null)
  const following = useRef(true)
  useEffect(() => {
    if (!events.length) following.current = true
    const list = feed.current
    if (list && following.current) list.scrollTop = list.scrollHeight
  }, [events.length])

  const position = account.position
  const running = bot.status === 'RUNNING'
  const paused = bot.status === 'PAUSED'
  return <>
    <section className="panel bot" aria-labelledby="bot-heading">
      <div>
        <div className="bot-title"><h2 id="bot-heading">{bot.name}</h2><span className={`status ${bot.status.toLowerCase()}`}><i />{bot.status}</span></div>
        <p className="strategy">{strategy.name}</p>
        <p className="meta"><span>Assigned account <strong>{account.name}</strong></span><span>Last activity {bot.lastActivity ? timestamp(bot.lastActivity) : '—'}</span></p>
      </div>
      <button className="primary" disabled={disabled} onClick={() => void command(running ? '/api/bot/pause' : '/api/bot/start')}>
        {running ? 'Pause new entries' : paused ? 'Resume' : 'Start'}
      </button>
    </section>
    {paused && position && <p className="pause-callout" role="status">
      <strong>New entries paused.</strong> Your simulated position stays open. Demo stops and targets remain active.
    </p>}
    <div className="overview">
      <section className="panel account" aria-labelledby="account-heading">
        <div className="panel-head"><h2 id="account-heading">Paper account</h2><span className="chip">{account.currency}</span></div>
        <dl className="metrics">
          <div><dt>Simulated balance</dt><dd>{money.format(account.balance)}</dd></div>
          <div><dt>Session P&L</dt><dd><Pnl value={account.sessionPnl} /></dd></div>
        </dl>
        <dl className="breakdown">
          <div><dt>Realized</dt><dd><Pnl value={account.realizedPnl} /></dd></div>
          <div><dt>Unrealized</dt><dd><Pnl value={account.unrealizedPnl} /></dd></div>
        </dl>
        <div className="position">
          <div className="panel-head position-head">
            <h3>Open position</h3>
            <strong>{position ? `${position.direction} ${position.contracts} ${position.symbol}` : 'Flat'}</strong>
          </div>
          {position && <>
            <dl className="position-prices">
              <div><dt>Entry price</dt><dd>{price.format(position.entryPrice)}</dd></div>
              <div><dt>Demo mark</dt><dd>{price.format(position.markPrice)}</dd></div>
              <div><dt>Position P&L</dt><dd><Pnl value={position.unrealizedPnl} /></dd></div>
            </dl>
            <button className="flatten" disabled={disabled} onClick={() => void command('/api/account/flatten')} aria-describedby="flatten-help">Flatten Position</button>
            <p className="note" id="flatten-help">Closes at the demo mark and pauses entries.</p>
          </>}
        </div>
      </section>
      <section className="activity" aria-labelledby="activity-heading">
        <div className="panel-head activity-head">
          <div>
            <h2 id="activity-heading">Activity feed</h2>
            <p className="meta" role="status">
              {replayLabel[replay.status]}
              {replay.clock && ` · ${demoDate.format(new Date(replay.clock))} · UTC`}
            </p>
          </div>
          <button disabled={disabled} onClick={() => void command('/api/demo/replay')} aria-describedby="replay-help">Replay demo</button>
        </div>
        <p className="note" id="replay-help">Resets the paper account and plays one observation every 2 seconds.</p>
        {events.length
          ? <ol ref={feed} className="feed" tabIndex={0} aria-label="Chronological demo events"
            aria-live="polite" aria-relevant="additions" onScroll={({ currentTarget: list }) => {
              following.current = list.scrollHeight - list.scrollTop - list.clientHeight < 24
            }}>{events.map(event => <li key={event.id}>
            <div className="event-meta"><span className={`event-kind ${event.kind.toLowerCase()}`}>{event.kind}</span><time dateTime={event.timestamp}>{clock.format(new Date(event.timestamp))}</time></div>
            <h3>{event.title}</h3><p>{event.reason}</p>
          </li>)}</ol>
          : <p className="empty">Replay the demo to see signals, skipped setups, and simulated fills.</p>}
      </section>
    </div>
  </>
}

createRoot(document.getElementById('root')!).render(<App />)
