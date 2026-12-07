/**
 * The published issue-triage complexity rubric.
 *
 * This calculation describes an operator-facing estimate only. It never grants
 * authority to write a size label or overrides an explicit operator judgment.
 */
export type ComplexityFactors = {
  files: number
  risk: number
  architecture: number
  unknowns: number
  domains: number
}

export type ComplexityTier = 'S' | 'M' | 'L' | 'XL'

export type ComplexityTierResult = {
  score: number
  tier: ComplexityTier
}

const FACTOR_NAMES: readonly (keyof ComplexityFactors)[] = ['files', 'risk', 'architecture', 'unknowns', 'domains']

function assertFactor(name: keyof ComplexityFactors, value: number): void {
  if (!Number.isInteger(value) || value < 1 || value > 10) {
    throw new RangeError(`Complexity factor ${name} must be an integer from 1 to 10`)
  }
}

/** Calculate κ and its canonical issue-triage tier from operator-supplied factors. */
export function calculateTier(factors: ComplexityFactors): ComplexityTierResult {
  for (const name of FACTOR_NAMES) assertFactor(name, factors[name])

  // Weigh in integer hundredths (20/25/25/15/15): binary64 decimals can put an
  // exact half just below it (3.4999999999999996) and round a tier down.
  const hundredths =
    factors.files * 20 + factors.risk * 25 + factors.architecture * 25 + factors.unknowns * 15 + factors.domains * 15
  const score = Math.floor((hundredths + 50) / 100)

  if (score <= 3) return { score, tier: 'S' }
  if (score <= 6) return { score, tier: 'M' }
  if (score === 7) return { score, tier: 'L' }
  return { score, tier: 'XL' }
}
