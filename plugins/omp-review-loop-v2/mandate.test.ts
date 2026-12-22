import { expect, it } from 'vitest'
import { awaitingOperator, type MandateFact } from './mandate.ts'

const decide = (decision: Record<string, unknown>, review = 'r1'): MandateFact => ({
  type: 'decision',
  review,
  decision,
})
const answer: MandateFact = { type: 'operator', review: 'r1' }
const scope = decide({ kind: 'scope' })
const technical = decide({ kind: 'technical' })

it.each<[string, MandateFact[], string[]]>([
  ['a scope decision', [scope], ['r1']],
  ['a criteria decision', [decide({ kind: 'criteria' })], ['r1']],
  ['a risk decision', [decide({ kind: 'risk' })], ['r1']],
  ['an older decision with a reserved impact', [decide({ impact: { kind: 'risk' } })], ['r1']],
  ['the oldest form that changes the scope', [decide({ changesScope: true })], ['r1']],
  ['a new reserved decision after an answer', [scope, answer, scope], ['r1']],
  ['a reserved decision after a technical one', [technical, scope], ['r1']],
  ['a technical decision', [technical], []],
  ['an older technical or integration decision', [decide({ impact: { kind: 'integration' } })], []],
  ['the oldest form within the scope', [decide({ changesScope: false })], []],
  ['an answered decision', [scope, answer], []],
  ['a reserved decision replaced by a technical one', [scope, technical], []],
  ['a decision on another refusal', [decide({ kind: 'scope' }, 'r2')], []],
  ['no decision', [], []],
])('holds a refusal only while the operator owes an answer: %s', (_case, facts, expected) => {
  expect(awaitingOperator(facts, ['r1'])).toEqual(expected)
})

it('finds the refusal that waits among several', () => {
  expect(awaitingOperator([technical, decide({ kind: 'scope' }, 'r2')], ['r1', 'r2'])).toEqual(['r2'])
})
