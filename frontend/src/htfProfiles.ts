import type { HtfSettings } from './types'

// Profiles intentionally leave period, archive, contract, account, sizing,
// trading costs and replay length with the open experiment.
const rules = [
  'keyMinutes', 'structureMinutes', 'entryMinutes', 'useFvg', 'useOb', 'useSwing',
  'obMode', 'sweepMode', 'invalidation', 'strength', 'levelAge', 'useMss', 'useCisd',
  'useIfvg', 'confirmationMode', 'requireDisplacement', 'displacementBodyPct',
  'displacementMultiple', 'confirmationBars', 'entryModel', 'fillMode', 'quadrant',
  'entryBars', 'direction', 'stopMode', 'stopBufferTicks', 'targetMode', 'rewardRisk',
  'minRewardRisk', 'excludeOpenMinutes', 'excludeCloseMinutes', 'maxSessions',
  'weekendMode', 'weekendBufferMinutes',
] as const satisfies readonly (keyof HtfSettings)[]
export type RuleSet = Pick<HtfSettings, typeof rules[number]>
export type Profile = { name: string; rules: RuleSet }
export const profileKey = 'primus-htf-rules-v1'
export function pickRules(s: RuleSet): RuleSet {
  return Object.fromEntries(rules.map(k => [k, s[k]])) as RuleSet
}

export function readProfiles(text: string | null, template: RuleSet): Profile[] {
  const raw = JSON.parse(text ?? '[]')
  if (!Array.isArray(raw)) throw new Error('Invalid profiles')
  return raw.map(p => {
    if (!p || typeof p.name !== 'string' || !p.name.trim() || !p.rules ||
      !rules.every(key => typeof p.rules[key] === typeof template[key] &&
        (typeof p.rules[key] !== 'number' || Number.isFinite(p.rules[key]))))
      throw new Error('Invalid profile')
    return { name: p.name, rules: pickRules(p.rules) }
  })
}
