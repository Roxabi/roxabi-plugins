import type { Fact } from './progress.ts'

/** What the journal records about decisions, oldest first. Only the operator writes an `operator` answer. */
export type MandateFact =
  | { type: 'decision'; review: string; decision: Record<string, unknown> }
  | { type: 'operator'; review: string }

const RESERVED: unknown[] = ['scope', 'criteria', 'risk']

/**
 * Returns the refusals, among those given, whose last decision is reserved to the operator and has no answer yet.
 * No correction may answer them, whatever its PR.
 */
export function awaitingOperator(facts: Iterable<Fact | MandateFact>, refusals: readonly string[]): string[] {
  const waiting = new Set<string>()
  for (const fact of facts) {
    if (fact.type === 'decision' && changesMandate(fact.decision)) waiting.add(fact.review)
    else if (fact.type === 'decision' || fact.type === 'operator') waiting.delete(fact.review)
  }
  return refusals.filter((refusal) => waiting.has(refusal))
}

/** Also reads the two older forms of the current plugin: `impact.kind`, and before it `changesScope`. */
function changesMandate(decision: Record<string, unknown>): boolean {
  const impact = decision.impact as { kind?: unknown } | undefined
  return RESERVED.includes(decision.kind) || RESERVED.includes(impact?.kind) || decision.changesScope === true
}
