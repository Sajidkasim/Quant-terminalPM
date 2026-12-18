import assert from 'node:assert/strict'
import test from 'node:test'
import { buildAiReview, compareMacroWindows, compareSessions, costStress, htfReport } from '../src/backtestResearch.ts'

const pnl = (closedAt, netPnlCents) => ({ closedAt, netPnlCents, symbol: 'NQ', replay: null })
const session = (date, outcome) => ({ date, outcome })

test('macro comparison assigns by New York entry time and uses close order for drawdown', () => {
  const second = value => Date.parse(value) / 1000
  const trade = (entry, exit, net, exitKind, modeledEntryAt) => ({
    ...pnl(exit, net),
    replay: { entryTime: second(entry), modeledEntryAt: modeledEntryAt ? second(modeledEntryAt) : null, exitKind },
  })
  const earlyWin = trade('2026-03-10T13:50:00Z', '2026-03-10T15:25:00Z', 400, 'target')
  const earlyBreakEven = trade('2026-01-08T14:52:00Z', '2026-01-08T17:30:00Z', -20, 'breakeven')
  const lateLoss = trade('2026-01-08T15:49:45Z', '2026-01-08T16:20:00Z', -200, 'stop', '2026-01-08T15:50:02Z')
  const upperBoundary = trade('2026-03-10T15:10:00Z', '2026-03-10T16:00:00Z', 100, 'timed')
  const { rows: [early, late], unassigned } = compareMacroWindows([earlyWin, lateLoss, earlyBreakEven, upperBoundary])
  assert.equal(unassigned, 1)
  assert.deepEqual([early.count, early.net, early.average, early.winRate, early.drawdown, early.targets, early.breakevens],
    [2, 380, 190, 50, 20, 1, 1])
  assert.deepEqual([late.count, late.net, late.drawdown, late.winRate], [1, -200, 200, 0])
  assert.equal(compareMacroWindows([earlyWin]).rows[1].winRate, null)
})

test('shared date deltas reconcile separately from differing coverage and reverse on swap', () => {
  const baseline = { pnlBasis: 'net', trades: [pnl('2026-01-07T01:00:00Z', 300), pnl('2026-01-08T15:00:00Z', 500)],
    sessions: [session('2026-01-06', 'traded'), session('2026-01-07', 'skipped'), session('2026-01-08', 'traded')] }
  const selected = { pnlBasis: 'net', trades: [pnl('2026-01-07T01:00:00Z', 900), pnl('2026-01-07T15:00:00Z', 100), pnl('2026-01-09T15:00:00Z', -200)],
    sessions: [session('2026-01-06', 'traded'), session('2026-01-07', 'traded'), session('2026-01-08', 'unavailable'), session('2026-01-09', 'traded')] }
  const result = compareSessions(baseline, selected)
  assert.deepEqual(result.rows.map((row) => [row.date, row.deltaCents]), [
    ['2026-01-06', 600], ['2026-01-07', 100], ['2026-01-08', null], ['2026-01-09', null],
  ])
  assert.equal(result.rows[1].baseline.status, 'skipped')
  assert.equal(result.rows[2].selected.status, 'unavailable')
  assert.equal(result.rows[3].baseline.status, 'unrecorded')
  assert.equal(result.selectedSharedPnl - result.baselineSharedPnl, 700)
  assert.equal(result.selectedOnlyPnl - result.baselineOnlyPnl, -700)
  assert.equal(compareSessions(selected, baseline).rows[0].deltaCents, -600)
  assert.equal(compareSessions(baseline, { ...selected, pnlBasis: 'gross' }).rows[0].deltaCents, null)
})

test('cost stress uses MNQ sizing for an NQ proxy and refuses incomplete records', () => {
  const run = {
    historical: { dataContract: 'NQ', request: { settings: { contract: 'MNQ', feeCentsPerContractPerSide: 62, slippageTicksPerSide: 1 } } },
    pnlBasis: 'net', trades: [{ grossPnlCents: 506700, netPnlCents: 117612, replay: { shares: 1737, pointMultiplier: 2 } }],
  }
  const stress = costStress(run)
  assert.equal(stress.currentCostsCents, 389088)
  assert.equal(stress.tickCents, 50)
  assert.equal(stress.currentNetCents - stress.extraTickCents, -56088)
  assert.equal(stress.currentNetCents - 2 * stress.extraTickCents, -229788)
  assert.equal(stress.breakEvenTicks, 117612 / 173700)
  assert.equal(costStress({ ...run, trades: [{ ...run.trades[0], replay: null }] }), null)
  assert.equal(costStress({ ...run, pnlBasis: 'gross' }), null)
  const nq = { ...run, historical: { request: { settings: { ...run.historical.request.settings, contract: 'NQ' } } },
    trades: [{ grossPnlCents: 2500, netPnlCents: 1376, replay: { shares: 1, pointMultiplier: 20 } }] }
  assert.equal(costStress(nq).extraTickCents, 1000)
})

test('AI review shares Compare data, distinguishes zero, and excludes private metadata', () => {
  const date = '2026-04-24'
  const summary = { periodStart: date, periodEnd: date, tradeCount: 1, netPnlCents: 20200, maxDrawdownCents: 0,
    dataInstrument: 'NQ', executionInstrument: 'MNQ', strategyName: '/Users/local/private' }
  const selected = { summary, pnlBasis: 'net', trades: [pnl(`${date}T15:00:00Z`, 20200)], sessions: [session(date, 'traded')],
    dataset: '/Users/local/private/secret', executionNotes: 'API key sk-private', strategy: { version: 'custom' },
    metrics: { coveredSessions: 1, skippedSessions: 0, unavailableSessions: 0 } }
  const baseline = { ...selected, summary: { ...summary, netPnlCents: 0, tradeCount: 0 }, trades: [], sessions: [session(date, 'skipped')] }
  const brief = buildAiReview(selected, baseline)
  assert.match(brief, /Full-run P&L delta \+\$202\.00/)
  assert.match(brief, /2026-04-24 NY · \+1 trade · \+\$202\.00/)
  assert.match(brief, /max drawdown \$0\.00/)
  assert.match(brief, /0 unavailable/)
  assert.match(brief, /Slippage stress unavailable/)
  assert.match(brief, /three evidence-backed findings, one weakness to investigate, and one next test/)
  assert.doesNotMatch(brief, /Users\/local|sk-private/)
})

test('AI review preserves legacy share costs and an off buying-power cap', () => {
  const summary = { periodStart: '2026-01-01', periodEnd: '2026-01-31', tradeCount: 0, netPnlCents: 0,
    maxDrawdownCents: 0, dataInstrument: 'QQQ', executionInstrument: 'QQQ' }
  const run = { summary, pnlBasis: 'net', trades: [], sessions: [],
    legacyQqq: { request: { strategy: 'qqq-opening-structure-shift-v1', engine: 'lean', months: ['2026-01'],
      settings: { sizingMode: 'risk_percent', riskPercent: 1, accountSizeUsd: 50000, buyingPowerUsd: null,
        feeCentsPerOrder: 0, slippageCentsPerSharePerSide: 1, timedExit: '09:45', stopMode: '/Users/private' } } } }
  const brief = buildAiReview(run, run)
  assert.match(brief, /QQQ prices \/ QQQ sizing \(native\)/)
  assert.match(brief, /Risk sizing 1% of \$50,000\.00 · buying power Off/)
  assert.match(brief, /Fee \(cents\/order\) 0 · slippage \(cents\/share\/side\) 1/)
  assert.match(brief, /timedExit=09:45/)
  assert.match(brief, /Coverage differences are incomplete/)
  assert.doesNotMatch(brief, /Users\/private|Shared-date delta/)
})

test('an exit change with flat P&L counts, while a shared data gap is never a changed session', () => {
  const day = '2026-06-08'
  const sessions = [session(day, 'traded'), session('2026-06-09', 'unavailable')]
  const run = (exitKind, cents, shares = 1) => ({
    sessions, pnlBasis: 'net', summary: { netPnlCents: cents },
    trades: [{ ...pnl(day + 'T14:00:00Z', cents), replay: { shares, exitKind, exitPrice: 25000 } }],
  })
  const before = run('timed', 0)
  const result = compareSessions(before, run('target', 0))
  assert.equal(result.changed.length, 1)
  assert.equal(result.changed[0].change, 'Exit changed')
  assert.equal(result.sharedDelta, 0)
  assert.equal(result.coverage[0].deltaCents, null)
  assert.equal(result.reconciled, true)
  assert.equal(compareSessions(before, run('timed', 0, 2)).changed[0].change, 'Entry or size changed')
  assert.equal(compareSessions(before, run('timed', 400)).changed[0].kind, 'pnl')
  assert.equal(compareSessions(before, { ...before, summary: { netPnlCents: 1 } }).reconciled, false)
})

test('disjoint records have no shared delta and swaps reverse the outside contribution', () => {
  const run = (date, cents) => ({ pnlBasis: 'net', summary: { netPnlCents: cents },
    trades: [pnl(date + 'T14:00:00Z', cents)], sessions: [session(date, 'traded')] })
  const a = run('2025-01-06', 220)
  const b = run('2026-01-06', -400)
  assert.equal(compareSessions(a, b).sharedDelta, null)
  assert.equal(compareSessions(a, b).outsideDelta, -620)
  assert.equal(compareSessions(b, a).fullDelta, 620)
  assert.equal(compareSessions(b, a).reconciled, true)
  assert.equal(compareSessions(a, { ...b, pnlBasis: 'unknown' }).fullDelta, null)
})

test('a Sunday evening HTF close belongs to the Monday futures session', () => {
  const row = { ...pnl('2026-10-04T23:10:00Z', 900), sessionDate: '2026-10-05' }
  const result = compareSessions(
    { pnlBasis: 'net', trades: [], sessions: [session(row.sessionDate, 'skipped')] },
    { pnlBasis: 'net', trades: [row], sessions: [session(row.sessionDate, 'traded')] },
  )
  assert.deepEqual(result.rows.map(r => [r.date, r.deltaCents]), [['2026-10-05', 900]])
})

test('HTF breakdown counts each entry once and removes only one largest trade', () => {
  const fill = (levelKind, netPnlCents) => ({
    netPnlCents, sessionDate: '2026-10-06', replay: { signalTime: 16, signalConfirmedAt: 17,
      modeledEntryAt: 17, modeledExitAt: 20, htf: { levelKind, knownAt: 1, tapAt: 2, structureAt: 15 } },
  })
  const ob = fill('OB', -40000)
  const swing = fill('Swing', 51000)
  const report = htfReport([ob, ob, swing, swing])
  assert.equal(report.ordered, 4)
  assert.equal(report.rest, -29000)
  assert.equal(report.bestDate, '2026-10-06')
  assert.deepEqual(report.levels[0], ['Order block', { count: 2, wins: 0, net: -80000 }])
  ob.replay.signalTime = 10
  assert.equal(htfReport([ob]).ordered, 0)
  assert.equal(htfReport([]), null)
})
