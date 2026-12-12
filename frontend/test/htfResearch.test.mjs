import test from 'node:test'
import assert from 'node:assert/strict'
import { groupStudy, studyKey, studyMetrics, htfReport } from '../src/backtestResearch.ts'
import { pickRules, readProfiles } from '../src/htfProfiles.ts'
import { previewBracket } from '../src/htfPreview.ts'
import { replayExcursions } from '../src/backtestDiagnostics.ts'

const base = { contract: 'MNQ', entryModel: 'quadrant', quadrant: 50, stopMode: 'level', stopBufferTicks: 1,
  targetMode: 'nearest', rewardRisk: 3, minRewardRisk: 0, sizingMode: 'risk_percent', accountSizeUsd: 50000,
  riskPercent: 1, maxContracts: 10, feeCentsPerContractPerSide: 62, slippageTicksPerSide: 1 }
const example = { low: 20000, high: 20100, entry: 20050, edge: 19995, target: 20200, gap: 30 }
test('long and short use the same absolute leg scale and costs for the round trip', () => {
  const plan = previewBracket(base, 1, example)
  assert.equal(plan.entry, 20050)
  assert.equal(plan.stop, 19994.75)
  assert.equal(plan.size, 4)
  assert.equal(plan.cost, 8.96)
  assert.equal(plan.stopNet, -450.96)
  assert.equal(plan.gapNet, -690.96)
  assert.equal(plan.targetNet, 1191.04)
  const short = previewBracket({ ...base, quadrant: 25 }, -1, { ...example, edge: 20105, target: 19900 })
  assert.equal(short.entry, 20025)
  assert.equal(short.stop, 20105.25)
  assert.equal(short.size, 3)
})
test('price preview follows exact risk cap, RR rounding and skip conditions', () => {
  const plan = previewBracket({ ...base, stopMode: 'ratio', rewardRisk: 3.1 }, 1, example)
  assert.equal(plan.risk, 48.25)
  assert.equal(previewBracket({ ...base, targetMode: 'fixed_rr', rewardRisk: 1.25 }, 1, example).target, 20119.25)
  assert.match(previewBracket({ ...base, contract: 'NQ' }, 1, example).error, /budget/)
  assert.match(previewBracket(base, -1, example).error, /key level/)
  assert.match(previewBracket(base, 1, { ...example, low: 19999.99 }).error, /0.25/)
  assert.equal(previewBracket({ ...base, sizingMode: 'fixed_contracts', contracts: 12 }, 1, example).size, 10)
})
const trade = (confirmation, netPnlCents, favorableR) => ({
  netPnlCents, sessionDate: '2026-03-02', closedAt: '2026-03-01T23:00:00Z',
  replay: { side: 'long', entryTime: Date.parse('2026-02-27T15:04:00Z') / 1000,
    entryPrice: 101, stopPrice: 98, exitPrice: 98, htf: { confirmation, triggerPrice: 100, favorableR } },
})
test('cohort totals, drawdown, largest trade exclusion and original replay index', () => {
  const rows = [trade('MSS', -200, 0.5), trade('CISD + IFVG', 500, 3), trade('MSS + IFVG', -300, 1),
    trade('MSS + CISD + IFVG', 500, null)].map((trade, index) => ({ trade, index }))
  const groups = groupStudy(rows, 'count')
  assert.equal(groups.length, 2)
  assert.equal(groups[1].count, 3)
  assert.equal(groups[1].net, 700)
  assert.equal(groups[1].withoutBest, 200)
  assert.equal(groups[1].worst.index, 2)
  assert.equal(groups[1].drawdown, 300)
  assert.deepEqual(groups[1].reached, [2, 1, 1])
  assert.equal(groups[1].measured, 2)
  assert.equal(studyMetrics(rows).net, groups.reduce((sum, x) => sum + x.net, 0))
  assert.equal(groupStudy(rows, 'pattern').length, 4)
  assert.equal(studyMetrics([]).withoutBest, null)
})
test('weekend detection distinguishes a Sunday entry from a Friday carry', () => {
  const t = trade('MSS', -200, 1)
  assert.equal(studyKey(t, 'weekend'), 'Held over weekend')
  t.replay.entryTime = Date.parse('2026-03-01T23:00:00Z') / 1000
  assert.equal(studyKey(t, 'weekend'), 'Within week')
  t.replay.htf.weekendExit = true
  assert.equal(studyKey(t, 'weekend'), 'Weekend cutoff')
  assert.equal(studyKey(t, 'fill'), 'Worse price')
  t.replay.side = 'short'
  assert.equal(studyKey(t, 'fill'), 'Better price')
})
test('limit touch at the first second is ordered and a future FVG invalidates the sequence', () => {
  const t = trade('MSS', -200, 1.5)
  const r = t.replay
  Object.assign(r.htf, { levelKind: 'FVG', knownAt: 1, tapAt: 2, structureAt: 15, readyAt: 30, fillMode: 'limit', triggerPrice: 101 })
  Object.assign(r, { entryTime: 60, signalTime: 60, signalConfirmedAt: 60, modeledEntryAt: 60, modeledExitAt: 77 })
  assert.equal(htfReport([t]).ordered, 1)
  r.htf.readyAt = 61
  assert.equal(htfReport([t]).ordered, 0)
  r.htf.readyAt = 30
  r.htf.fillMode = 'next'
  assert.equal(htfReport([t]).ordered, 0)
})
test('recorded one-second moves take priority over candle estimates', () => {
  const r = trade('MSS', -200, 1.5).replay
  r.htf.adverseR = 1
  r.bars = []
  assert.deepEqual(replayExcursions(r), { favorable: 4.5, adverse: 3, interior: 0, giveback: 7.5 })
})


test('named setups restore entry and protection choices without changing exposure or costs', () => {
  const full = { ...base, keyMinutes:240, structureMinutes:15, entryMinutes:1, useFvg:true, useOb:true,
    useSwing:true, obMode:'both', sweepMode:'swings', invalidation:'key', strength:2, levelAge:40,
    useMss:true, useCisd:false, useIfvg:true, confirmationMode:'all', requireDisplacement:true,
    displacementBodyPct:60, displacementMultiple:1.25, confirmationBars:8, fillMode:'limit', entryBars:45,
    direction:'both', excludeOpenMinutes:120, excludeCloseMinutes:120, maxSessions:2, weekendMode:'flat',
    weekendBufferMinutes:5 }
  const rules = pickRules(full)
  assert.equal(rules.fillMode, 'limit')
  assert.equal(rules.weekendBufferMinutes, 5)
  const store = JSON.stringify([{ name:'Retracement', rules:full }])
  const loaded = readProfiles(store,full)[0].rules
  assert.deepEqual(loaded, rules)
  assert.equal('feeCentsPerContractPerSide' in loaded, false)
  assert.equal('contract' in loaded, false)
  assert.equal('maxContracts' in loaded, false)
  assert.equal('riskPercent' in loaded, false)
  assert.throws(() => readProfiles('[{"name":"Bad","rules":{}}]', full))
  assert.deepEqual(readProfiles(null, full), [])
})
