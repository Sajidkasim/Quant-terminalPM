import type { HtfSettings } from './types'

export type ExamplePrices = { low: number; high: number; entry: number; edge: number; target: number; gap: number }

// Inclusive prices are on the NQ / MNQ quarter-point grid. Distances are rounded
// in the same direction as the Python bracket. No chart assumptions feed a run.
export function previewBracket(s: HtfSettings, side: 1 | -1, prices: ExamplePrices) {
  const { low, high, edge, gap } = prices
  const leg = s.entryModel === 'quadrant'
  const fixed = s.targetMode === 'fixed_rr'
  const ratio = s.stopMode === 'ratio'
  const structureStop = s.stopMode === 'structure'
  const needsLeg = leg || structureStop
  const required = [...(needsLeg ? [low, high] : []), ...(!leg ? [prices.entry] : []), edge, ...(fixed ? [] : [prices.target])]
  if (required.some(n => !Number.isFinite(n) || n <= 0 || !Number.isInteger(n * 4)))
    return { error: 'Use positive prices in 0.25-point increments.' }
  if (needsLeg && high <= low) return { error: 'Leg high must be above leg low.' }
  const entry = leg ? Math.round(4 * (low + (high - low) * s.quadrant / 100)) / 4 : prices.entry
  if ((entry - edge) * side <= 0) return { error: 'Entry must be on the holding side of the key level.' }
  if (!fixed && (prices.target - entry) * side <= 0) return { error: 'Move the target to the profitable side of entry.' }
  const stopAnchor = structureStop ? (side === 1 ? low : high) : edge
  const stop = ratio
    ? entry - side * Math.floor(Math.abs(prices.target - entry) * 4 / s.rewardRisk + 1e-10) / 4
    : stopAnchor - side * s.stopBufferTicks / 4
  const risk = (entry - stop) * side
  if (risk < 0.25 || stop <= 0) return { error: 'The stop needs at least one tick of room.' }
  const target = fixed ? entry + side * Math.ceil(risk * s.rewardRisk * 4 - 1e-10) / 4 : prices.target
  const reward = (target - entry) * side
  const multiplier = { MNQ: 2, NQ: 20, ES: 50, XAUUSD: 1, EURUSD: 1000, GBPUSD: 1000 }[s.contract]
  const budget = s.accountSizeUsd * s.riskPercent / 100
  const initial = s.sizingMode === 'risk_percent' ? Math.floor(budget / (risk * multiplier)) : s.contracts
  const size = Math.min(initial, s.maxContracts ?? initial)
  const cost = 2 * size * (s.feeCentsPerContractPerSide + s.slippageTicksPerSide * 25 * multiplier) / 100
  if (![entry, stop, target, size, cost].every(Number.isFinite) || target <= 0 || !(reward > 0))
    return { error: 'Complete the price, risk and cost settings.' }
  if (reward < risk * s.minRewardRisk) return { error: 'The target falls short of the current minimum reward.' }
  if (size < 1) return { error: 'One contract exceeds the initial risk budget. Primus skips this entry.' }
  return { entry, stop, target, risk, reward, size, cost,
    stopNet: -risk * multiplier * size - cost,
    targetNet: reward * multiplier * size - cost,
    gapNet: -(risk + gap) * multiplier * size - cost }
}
