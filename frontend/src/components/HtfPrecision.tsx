import type { ReactNode } from 'react'
import type { HtfSettings, HtfTrace, SavedBacktest, ClosedTrade } from '../types'
import { formatUsd } from '../format'
import { htfReport } from '../backtestResearch'
import { PricePreview } from './PricePreview'
import { HtfProfiles } from './HtfProfiles'
import './htf.css'

const fillNames = { next: 'Next open', limit: 'Limit', reaction: 'Reaction' }

const tf = (m: number) => m < 1 ? `${Math.round(m * 60)}s` : m === 1440 ? '1D' : m >= 60 ? `${m / 60}H` : `${m}m`
const clock = (m: number) => Number.isFinite(m) && Math.abs(m) < 2880
  ? new Date((m + 1440) * 60000).toISOString().slice(11, 16) : '––:––'
const windowLabel = (s: HtfSettings) => `${clock(1080 + s.excludeOpenMinutes)}–${clock(1020 - s.excludeCloseMinutes)} NY`
const targets = { swing: 'Opposing swing', fvg: 'Opposing FVG', nearest: 'Nearest of both', fixed_rr: 'Fixed R' }
const entries = { quadrant: 'Leg', fvg: 'FVG tap', cisd: 'CISD' }
const targetOptions = (keyTf: string) => ({
  nearest: 'Nearest key target', swing: `${keyTf} swing`, fvg: `Opposing ${keyTf} FVG`, fixed_rr: 'Fixed RR',
})
export function htfExitSummary(s: HtfSettings) {
  const keyTf = tf(s.keyMinutes)
  const structureTf = tf(s.structureMinutes)
  const stop = s.stopMode === 'ratio'
    ? `1:${s.rewardRisk} ratio stop`
    : s.stopMode === 'structure'
      ? `${structureTf} structure stop`
      : `${keyTf} key-level stop`
  const target = s.targetMode === 'fixed_rr' ? `${s.rewardRisk}R target` : targetOptions(keyTf)[s.targetMode]
  return `${stop} · ${target}`
}
export const htfSummary = (s: HtfSettings) =>
  `${tf(s.keyMinutes)} → ${tf(s.structureMinutes)} → ${tf(s.entryMinutes)} · ${s.entryModel === 'quadrant' ? s.quadrant + '% leg' : entries[s.entryModel]} · ${fillNames[s.fillMode]} · ${windowLabel(s)}`

type NumericKey = { [K in keyof HtfSettings]-?: HtfSettings[K] extends number ? K : never }[keyof HtfSettings]
type Toggle = 'useFvg' | 'useOb' | 'useSwing' | 'useMss' | 'useCisd' | 'useIfvg'

export function HtfControls({ value: s, change, frozen, children }: {
  value: HtfSettings; change: (s: HtfSettings) => void; frozen: boolean; children: ReactNode
}) {
  const update = (fields: Partial<HtfSettings>) => change({ ...s, ...fields })
  const number = (key: NumericKey, label: string, min: number, max: number, step = '1') =>
    <label className="field">{label}
      <input name={key} type="number" required min={min} max={max} step={step}
        value={Number.isNaN(s[key]) ? '' : s[key]} onChange={e => update({ [key]: e.target.valueAsNumber })} />
    </label>
  function flags(name: string, items: [Toggle, string][]) {
    const count = items.filter(([key]) => s[key]).length
    return <div className="htf-chips" role="group" aria-label={name}>
      {items.map(([key, label]) => <button type="button" key={key} aria-pressed={s[key]}
        disabled={count === 1 && s[key]} onClick={() => update({ [key]: !s[key],
          ...(name === 'Shift signals' && s.confirmationMode === 'two' && count === 2 && s[key]
            ? { confirmationMode: 'any' as const } : {}) })}>{label}</button>)}
    </div>
  }
  const STRUCTURE_OPTIONS = [3, 5, 15, 30, 60]
  const ENTRY_OPTIONS = [0.25, 1, 3, 5, 15]
  const validEntryFor = (structureMin: number, entryMin: number) => {
    const eSec = Math.round(entryMin * 60)
    const sSec = structureMin * 60
    return eSec <= sSec && sSec % eSec === 0
  }
  function selectTime(key: 'keyMinutes' | 'structureMinutes' | 'entryMinutes', next: number) {
    if (key === 'keyMinutes') {
      let structureMinutes = s.structureMinutes
      if (structureMinutes >= next) {
        structureMinutes = [...STRUCTURE_OPTIONS].reverse().find(m => m < next) ?? 15
      }
      let entryMinutes = s.entryMinutes
      if (!validEntryFor(structureMinutes, entryMinutes)) {
        entryMinutes = [...ENTRY_OPTIONS].reverse().find(m => validEntryFor(structureMinutes, m)) ?? 1
      }
      update({ keyMinutes: next, structureMinutes, entryMinutes })
      return
    }
    if (key === 'structureMinutes') {
      let entryMinutes = s.entryMinutes
      if (!validEntryFor(next, entryMinutes)) {
        entryMinutes = [...ENTRY_OPTIONS].reverse().find(m => validEntryFor(next, m)) ?? 1
      }
      update({ structureMinutes: next, entryMinutes })
      return
    }
    update({ entryMinutes: next })
  }
  function time(key: 'keyMinutes' | 'structureMinutes' | 'entryMinutes', label: string, values: number[]) {
    return <select aria-label={label} value={s[key]} onChange={event => selectTime(key, Number(event.target.value))}>
      {values.map(m => <option key={m} value={m} disabled={
        key === 'keyMinutes' ? false :
        key === 'entryMinutes' ? !validEntryFor(s.structureMinutes, m) :
        m >= s.keyMinutes
      }>{tf(m)}</option>)}
    </select>
  }
  const isRatio = s.stopMode === 'ratio'
  const isStructureStop = s.stopMode === 'structure'
  const isLeg = s.entryModel === 'quadrant'
  const keyTf = tf(s.keyMinutes)
  const structureTf = tf(s.structureMinutes)
  const chosen = [s.useMss && 'MSS', s.useCisd && 'CISD', s.useIfvg && 'IFVG'].filter(Boolean)
  const logic = s.confirmationMode === 'any' ? chosen.join(' or ') : s.confirmationMode === 'two' && chosen.length === 3
    ? 'Any pair or all three together' : chosen.join(' + ')
  const fixedTarget = s.targetMode === 'fixed_rr'
  const usesRatio = isRatio || fixedTarget
  const targetLabels = targetOptions(keyTf)
  const targetHelp = {
    nearest: `Take profit at the closer of the opposing ${keyTf} swing and FVG.`,
    swing: `Use the next fresh ${keyTf} swing high for buys or swing low for sells.`,
    fvg: `Use the near edge of the next untouched opposing ${keyTf} gap.`,
    fixed_rr: 'Set the target from the distance between your entry and your stop.',
  }
  const buffer = s.stopBufferTicks
  const bufferText = !Number.isFinite(buffer) ? 'beyond'
    : buffer === 0 ? 'at the far edge of' : `${buffer} tick${buffer === 1 ? '' : 's'} beyond`
  function selectStop(mode: HtfSettings['stopMode']) {
    // A ratio stop needs a known price target. Never derive both prices from each other.
    update({
      stopMode: mode,
      targetMode: mode === 'ratio' && fixedTarget ? 'nearest' : s.targetMode,
      stopBufferTicks: Number.isInteger(buffer) && buffer >= 0 && buffer <= 200 ? buffer : 1,
    })
  }
  return <fieldset className="htf-profile" disabled={frozen} aria-label="HTF Precision rules">
    <div className="htf-strip">
      <div><strong>HTF Precision</strong><span>Full electronic session</span></div>
      <div className="htf-path">{[s.keyMinutes, s.structureMinutes, s.entryMinutes].map((m, i) =>
        <span key={i}>{i > 0 && <i>→</i>}{tf(m)}</span>)}</div>
      <div><strong>{windowLabel(s)}</strong><span>Standard entry window</span></div>
    </div>
    <div className="htf-stages">
      <section>
        <header><h3><b>01</b> Key level</h3>{time('keyMinutes', 'Key timeframe', [60, 120, 240, 1440])}</header>
        {flags('Eligible levels', [['useFvg', 'FVG'], ['useOb', 'Order block'], ['useSwing', 'Swing']])}
        <label className="field">Liquidity sweep
          <select name="sweepMode" value={s.sweepMode} onChange={e => update({ sweepMode: e.target.value as HtfSettings['sweepMode'] })}>
            <option value="off">No sweep required</option>
            <option value="swings">Swing levels only</option>
            <option value="all">All selected levels</option>
          </select>
        </label>
        <p>{s.sweepMode === 'all' ? `Sweep the swing itself, or the last unbroken ${structureTf} swing for a zone. Reclaim on the shift close.`
          : s.sweepMode === 'swings' && s.useSwing ? 'Trade at least one tick through the swing and close back across it. A first touch is enough for a zone.'
          : 'Wait for a first touch. No sweep needed for these levels.'}</p>
        {s.useOb && <label className="field">Order block
          <select name="obMode" value={s.obMode} onChange={e => update({ obMode: e.target.value as HtfSettings['obMode'] })}>
            <option value="basic">Last opposite candle</option>
            <option value="break">+ Structure break</option>
            <option value="fvg">+ Imbalance</option>
            <option value="both">+ Break and imbalance</option>
          </select>
        </label>}
        <label className="field">Invalidate beyond far edge
          <select name="invalidation" value={s.invalidation} onChange={e => update({ invalidation: e.target.value as HtfSettings['invalidation'] })}>
            <option value="key">{keyTf} candle close</option><option value="structure">{structureTf} candle close</option>
          </select>
        </label>
        <p>Wicks alone keep the setup active. A filled position still has a hard stop.</p>
      </section>
      <section>
        <header><h3><b>02</b> Structure</h3>{time('structureMinutes', 'Structure timeframe', STRUCTURE_OPTIONS)}</header>
        {flags('Shift signals', [['useMss', 'MSS'], ['useCisd', 'CISD'], ['useIfvg', 'IFVG']])}
        <label className="field">On the same {structureTf} close
          <select name="confirmationMode" value={s.confirmationMode}
            onChange={e => update({ confirmationMode: e.target.value as HtfSettings['confirmationMode'] })}>
            <option value="any">Any one</option>
            <option value="two" disabled={chosen.length < 2}>At least two</option>
            <option value="all">All selected</option>
          </select>
        </label>
        <p className="htf-rule" aria-live="polite">{logic}</p>
        <label className="htf-switch"><input type="checkbox" name="requireDisplacement" checked={s.requireDisplacement}
          onChange={e => update({ requireDisplacement: e.target.checked,
            displacementBodyPct: s.displacementBodyPct >= 1 && s.displacementBodyPct <= 100 && Number.isInteger(s.displacementBodyPct) ? s.displacementBodyPct : 60,
            displacementMultiple: s.displacementMultiple >= 0 && s.displacementMultiple <= 10 ? s.displacementMultiple : 1.25 })} />
          <span>Displacement + FVG</span></label>
        {s.requireDisplacement ? <>
          <div className="htf-row">
            {number('displacementBodyPct', 'Min body (%)', 1, 100)}
            {number('displacementMultiple', 'Body multiple', 0, 10, 'any')}
          </div>
          <p>Compare the shift body with its full range and the previous 10 bodies’ average. The next {structureTf} close must confirm a gap around the shift.</p>
        </> : <p>The shift qualifies as soon as the selected signals close. No extra candle required.</p>}
      </section>
      <section>
        <header><h3><b>03</b> Entry</h3>{time('entryMinutes', 'Entry timeframe', ENTRY_OPTIONS)}</header>
        <div className="htf-chips" role="group" aria-label="Entry model">
          {(Object.keys(entries) as (keyof typeof entries)[]).map(key =>
            <button key={key} type="button" aria-pressed={s.entryModel === key}
              onClick={() => update({ entryModel: key, fillMode: key === 'cisd' ? 'next' : s.fillMode,
                quadrant: s.quadrant >= 0 && s.quadrant <= 100 ? s.quadrant : 50 })}>{entries[key]}</button>)}
        </div>
        <label className="field">Order execution
          <select name="fillMode" value={s.fillMode} disabled={s.entryModel === 'cisd'}
            onChange={e => update({ fillMode: e.target.value as HtfSettings['fillMode'] })}>
            <option value="limit">Limit at first touch</option>
            <option value="reaction">Wait for reaction</option>
            <option value="next">Next open after signal</option>
          </select>
        </label>
        <p>{s.entryModel === 'cisd' ? 'Wait for a close through the opposing sequence open. Enter at the next open.'
          : s.fillMode === 'limit' ? 'Rest a limit at the selected price. Assume a fill at that price on the first one-second touch, even on a gap.'
          : s.fillMode === 'reaction' ? `After a tap, require a directional ${tf(s.entryMinutes)} candle to close back past the price. Enter at the next open.`
          : 'Wait for the tap candle to finish. Enter at the first print of the next candle.'}</p>
        {isLeg ? <div className="htf-ruler">
          <div className="htf-ruler-top"><span>Full {structureTf} leg</span>{number('quadrant', 'Level (%)', 0, 100, 'any')}</div>
          <input type="range" min="0" max="100" step="0.25" aria-label="Leg retracement percent"
            value={s.quadrant || 0} onChange={e => update({ quadrant: e.target.valueAsNumber })} />
          <div className="htf-stops">{[0, 25, 50, 62, 75, 100].map(q =>
            <button type="button" key={q} aria-pressed={s.quadrant === q} onClick={() => update({ quadrant: q })}>{q}%</button>)}</div>
          <p>Pivot through shift, including wicks. Low = 0% in both directions.</p>
        </div> : s.entryModel === 'fvg' ? <p className="htf-rule">Wait for a new {tf(s.entryMinutes)} FVG after confirmation. Use its near edge on the retest.</p> : null}
      </section>
    </div>
    <div className="htf-route" aria-label="Order of events">
      {[['First touch', keyTf + ' ' + [s.useFvg && 'FVG', s.useOb && 'OB', s.useSwing && 'swing'].filter(Boolean).join(' / ')],
        ['Shift close', structureTf + ' · ' + (s.confirmationMode === 'two' ? '2+ signals' : s.confirmationMode === 'all' ? 'All selected' : 'Any signal')],
        ...(s.requireDisplacement ? [['Verify gap', 'One more ' + structureTf + ' close']] : []),
        ['Entry', (isLeg ? (s.quadrant || 0) + '% leg' : entries[s.entryModel]) + ' · ' + fillNames[s.fillMode]]].map(([name, detail], i) =>
        <div key={name}><span>{i > 0 && <i>→</i>}{name}</span><strong>{detail}</strong></div>)}
    </div>
    <div className="htf-exits">
      <section>
        <h3><b>04</b> Stop loss</h3>
        <div className="htf-chips htf-stop-options" role="group" aria-label="Stop loss">
          <button type="button" aria-pressed={s.stopMode === 'level'} onClick={() => selectStop('level')}>{keyTf} key level</button>
          <button type="button" aria-pressed={isStructureStop} onClick={() => selectStop('structure')}>{structureTf} structure</button>
        </div>
        <p>{isRatio
          ? `Legacy 1:${s.rewardRisk} ratio stop loaded from this run. Pick ${keyTf} key level or ${structureTf} structure to switch to a structural stop.`
          : isStructureStop
            ? `Place the stop ${bufferText} the ${structureTf} shift leg low (long) or high (short).`
            : `Place the stop ${bufferText} the ${keyTf} level that triggered the trade.`}</p>
      </section>
      <section>
        <h3><b>05</b> Take profit</h3>
        <select aria-label="Take profit" value={s.targetMode}
          onChange={e => update({ targetMode: e.target.value as HtfSettings['targetMode'] })}>
          {Object.entries(targetLabels).map(([id, label]) =>
            <option key={id} value={id} disabled={isRatio && id === 'fixed_rr'}>{label}</option>)}
        </select>
        <p>{targetHelp[s.targetMode]}{isRatio && ' Fixed RR needs a key-level stop.'}</p>
      </section>
    </div>
    {usesRatio && <section className="htf-ratio">
      <label>Risk to reward
        <span className="htf-ratio-value">1 :
          <input type="number" required name="rewardRisk" aria-label="Reward per unit of risk"
            min="0.25" max="20" step="any" value={Number.isNaN(s.rewardRisk) ? '' : s.rewardRisk}
            onChange={e => update({ rewardRisk: e.target.valueAsNumber })} />
        </span>
      </label>
      <p aria-live="polite">{isRatio
        ? `Stop distance = target distance ÷ ${s.rewardRisk || '…'}. Round down to whole ticks.`
        : `Target distance = stop distance × ${s.rewardRisk || '…'}. Round away from entry to whole ticks.`}</p>
    </section>}
    <section className="htf-week">
      <div><h3><b>06</b> Weekend protection</h3>
        <p>{s.weekendMode === 'flat' ? 'Close positions and stop new entries ahead of the last scheduled session close of the week.'
          : 'Positions can carry across the weekend within the holding limit. A gap can exceed the stop budget.'}</p></div>
      <div className="htf-chips" role="group" aria-label="Weekend protection">
        <button type="button" aria-pressed={s.weekendMode === 'flat'} onClick={() => update({ weekendMode: 'flat' })}>Close early</button>
        <button type="button" aria-pressed={s.weekendMode === 'hold'} onClick={() => update({ weekendMode: 'hold',
          weekendBufferMinutes: Number.isInteger(s.weekendBufferMinutes) && s.weekendBufferMinutes >= 1 && s.weekendBufferMinutes <= 120 ? s.weekendBufferMinutes : 5 })}>Allow holds</button>
      </div>
      {s.weekendMode === 'flat' && <div className="htf-before">
        {number('weekendBufferMinutes', 'Minutes before', 1, 120)}
        <span>Normally {clock(1020 - s.weekendBufferMinutes)} NY</span>
      </div>}
      <label className="field">Hold up to<select value={s.maxSessions} onChange={e => update({ maxSessions: Number(e.target.value) })}>
        <option value={1}>1 session</option><option value={2}>2 sessions</option><option value={3}>3 sessions</option>
      </select></label>
      {s.maxSessions === 1 && <p className="htf-week-note">The one-session limit already prevents overnight and weekend holds.</p>}
    </section>
    <PricePreview settings={s} />
    {!frozen && <HtfProfiles settings={s} apply={change} />}
    <details className="htf-advanced">
      <summary aria-label="Advanced settings">Advanced settings{' '}
        <span>Filters, session hours, sizing and costs</span>
      </summary>
      <div className="htf-more">
        <h3>Trade filters</h3>
        <div className="htf-row">
          {!isRatio && number('stopBufferTicks', 'Stop buffer (ticks)', 0, 200)}
          {number('minRewardRisk', 'Minimum reward (R)', 0, 20, 'any')}
          {!usesRatio && number('rewardRisk', 'Comparison target (R)', 0.25, 20, 'any')}
          <label className="field">Direction<select value={s.direction} onChange={e => update({ direction: e.target.value as HtfSettings['direction'] })}>
            <option value="both">Both</option><option value="long_only">Long</option><option value="short_only">Short</option>
          </select></label>
        </div>
        <p>Minimum reward skips trades below your chosen R. Zero turns this filter off.
          {!usesRatio && ' The comparison target only affects the Performance table.'}</p>
        <h3>Level and signal timing</h3>
        <div className="htf-row">
          {number('strength', 'Swing bars per side', 1, 10)}
          {number('levelAge', 'Life in key bars', s.useSwing ? Math.max(3, s.strength || 1) : 3, 120)}
          {number('confirmationBars', 'Wait in structure bars', 1, 96)}
          {number('entryBars', 'Wait in entry bars', 1, 240)}
        </div>
        <h3>Session &amp; holding</h3>
        <div className="htf-row">
          {number('excludeOpenMinutes', 'Skip first (min)', 0, 600)}
          {number('excludeCloseMinutes', 'Skip last (min)', 0, 600)}

        </div>
        <div className="htf-timeline" aria-hidden="true">
          <div style={{marginLeft: s.excludeOpenMinutes / 13.8 + '%', marginRight: s.excludeCloseMinutes / 13.8 + '%'}} />
        </div>
        <div className="htf-hours"><span>18:00</span><strong>{windowLabel(s)}</strong><span>17:00</span></div>
        <p>Setups can form outside the window. One position per session. Flatten by the last minute of the holding limit, contract or selected period. Holiday hours are estimates.</p>
        {children}
      </div>
    </details>
  </fieldset>
}

const stamp = new Intl.DateTimeFormat('en-GB', { timeZone: 'America/New_York', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit' })
export function HtfSequence({ trace: h, confirmed }: { trace: HtfTrace; confirmed: number }) {
  return <>
    <li><span className="seq-tag seq-tag-signal">{h.levelKind}</span><span className="mono">{stamp.format(h.tapAt * 1000)}</span>
      <span>First tap bar · {h.levelLow.toFixed(2)}–{h.levelHigh.toFixed(2)}</span></li>
    {h.sweepAt != null && <li><span className="seq-tag seq-tag-signal">SWEEP</span><span className="mono">{stamp.format(h.sweepAt * 1000)}</span>
      <span>Through {h.sweepPrice?.toFixed(2)} · reclaimed by the shift close</span></li>}
    <li><span className="seq-tag seq-tag-signal">SHIFT</span><span className="mono">{stamp.format(h.structureAt * 1000)}</span>
      <span>{h.confirmation}{h.bodyPct != null && ' · ' + h.bodyPct.toFixed(1) + '% body'} · Leg {h.legLow.toFixed(2)}–{h.legHigh.toFixed(2)} from {stamp.format(h.legStart * 1000)}</span></li>
    {h.gapAt && <li><span className="seq-tag seq-tag-signal">FVG</span><span className="mono">{stamp.format(h.gapAt * 1000)}</span>
      <span>Displacement confirmed · {h.gapLow?.toFixed(2)}–{h.gapHigh?.toFixed(2)}</span></li>}
    {h.fillMode === 'limit' && h.readyAt && h.readyAt > (h.gapAt ?? h.structureAt) && <li>
      <span className="seq-tag seq-tag-signal">READY</span><span className="mono">{stamp.format(h.readyAt * 1000)}</span>
      <span>Entry FVG formed · limit price known</span></li>}
    <li><span className="seq-tag seq-tag-signal">{h.fillMode === 'limit' ? 'LIMIT' : 'TRIGGER'}</span><span className="mono">{stamp.format(confirmed * 1000)}</span>
      <span>{h.entryModel} · {h.triggerPrice.toFixed(2)} · {fillNames[h.fillMode ?? 'next']}</span></li>
  </>
}

export function TargetComparison({ run, trades }: { run: SavedBacktest; trades: ClosedTrade[] }) {
  const s = run.historical?.request.settings
  if (!s || !('keyMinutes' in s) || !trades.length) return null
  const report = htfReport(trades)
  return <>
    {report && <section className="panel htf-report" aria-label="Key level results">
      <div className="panel-header">
        <h2>Results by key level</h2>
        <span className="panel-sub">{report.ordered}/{trades.length} {trades.length === 1 ? 'trade sequence' : 'trade sequences'} in time order</span>
      </div>
      <div className="htf-level-results">
        {report.levels.map(([name, row]) =>
          <div key={name}><span>{name}</span><strong className={row.net >= 0 ? 'tone-green' : 'tone-red'}>{formatUsd(row.net / 100)}</strong>
            <span>{row.wins} of {row.count} won · {formatUsd(row.net / row.count / 100)} per trade</span></div>)}
      </div>
      {report.best > 0 && trades.length > 1 &&
        <p className="htf-concentration">Best trade closed in the {report.bestDate} session for <strong>{formatUsd(report.best / 100)}</strong>.
          {' '}Without it, the remaining {trades.length - 1} {trades.length === 2 ? 'trade' : 'trades'} totaled{' '}
          <strong className={report.rest >= 0 ? 'tone-green' : 'tone-red'}>{formatUsd(report.rest / 100)}</strong>.</p>}
    </section>}
    <section className="panel" aria-label="HTF target comparison">
      <div className="panel-header"><div><h2>Target comparison</h2>
        <p className="panel-sub">Same entry, stop, quantity and costs · {htfSummary(s)} · P&amp;L grouped by exit session</p></div></div>
      <div className="table-wrap"><table className="data-table">
        <thead><tr><th>Target</th><th>Available</th><th>Win rate</th><th>Net P&amp;L</th><th>Per trade</th><th>Matched actual</th></tr></thead>
        <tbody>{(['swing', 'fvg', 'fixed_rr'] as const).map(kind => {
          const matched = trades.flatMap(trade => {
            const exit = trade.replay?.htf?.comparisons[kind]
            return exit ? [{ net: exit.netPnlCents, actual: trade.netPnlCents }] : []
          })
          const n = matched.length
          const net = matched.reduce((sum, x) => sum + x.net, 0)
          return <tr key={kind}><th scope="row">{kind === 'fixed_rr' ? s.rewardRisk + 'R' : targets[kind]}</th>
            <td>{n} / {trades.length}</td>
            <td>{n ? (100 * matched.filter(x => x.net > 0).length / n).toFixed(1) + '%' : '—'}</td>
            <td className={net >= 0 ? 'tone-green' : 'tone-red'}>{n ? formatUsd(net / 100) : '—'}</td>
            <td>{n ? formatUsd(net / n / 100) : '—'}</td>
            <td>{n ? formatUsd(matched.reduce((sum, x) => sum + x.actual, 0) / 100) : '—'}</td></tr>
        })}</tbody>
      </table></div>
      <p className="field-hint">Matched actual uses only trades with that alternative available. These hypothetical exits do not reschedule later entries.</p>
    </section>
  </>
}
