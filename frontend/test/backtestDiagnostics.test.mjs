import assert from 'node:assert/strict'
import test from 'node:test'
import { diagnosticGroups, moveBucket, rangeBucket, rollingExpectancy } from '../src/backtestDiagnostics.ts'

test('reference boundaries use measurements, distinguishing zero from undefined', () => {
  assert.deepEqual([0, 24.75, 25, 50, 100].map(rangePoints => rangeBucket({ rangePoints })),
    ['0 to <25 pts', '0 to <25 pts', '25 to <50 pts', '50 to <100 pts', '≥100 pts'])
  assert.deepEqual([0, .3, .301, .649, .65, 1].map(moveToRange => moveBucket({ rangePoints: 30, moveToRange })),
    ['0–30%', '0–30%', '>30% to <65%', '>30% to <65%', '65–100%', '65–100%'])
  assert.equal(moveBucket({ rangePoints: 0, moveToRange: 0 }), 'Unavailable')
  assert.equal(rangeBucket(undefined), 'Unavailable')
})

test('weekday drill-down preserves scoped indices and counts missing separately', () => {
  const trades = ['05', '06', '12', '19'].map((day, i) => ({
    closedAt: '2026-01-' + day + 'T15:00:00Z', netPnlCents: [-50, 600, 100, -80][i],
  }))
  const [mon] = diagnosticGroups(trades, [
    { date: '2026-01-05', outcome: 'traded' }, { date: '2026-01-12', outcome: 'traded' },
    { date: '2026-01-19', outcome: 'traded' }, { date: '2026-01-26', outcome: 'unavailable' },
  ], undefined, 'weekday')
  assert.deepEqual(mon.indices, [0, 2, 3])
  assert.deepEqual([mon.key, mon.covered, mon.unavailable, mon.trades, mon.pnl, mon.maxDrawdown],
    ['Monday', 3, 1, 3, -30, 80])
})

test('rolling inspection starts on the right trade even with repeated dates', () => {
  const trades = Array.from({ length: 21 }, (_, i) => ({ closedAt: '2026-01-05T15:00:00Z', netPnlCents: i ? -100 : 1900 }))
  assert.equal(rollingExpectancy(trades.slice(0, 19)).length, 0)
  assert.deepEqual(rollingExpectancy(trades).map(row => [row.firstIndex, row.average]), [[0, 0], [1, -100]])
})
