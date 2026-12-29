import { describe, expect, it } from 'vitest'
import type { DecisionRecord } from './decisions.ts'
import { autonomous, awaitsOperator } from './history.ts'

type Item = Parameters<typeof awaitsOperator>[0]
const item = (extra: Record<string, unknown>) =>
  ({ authority: 'operator', reviewRiskOnly: false, ...extra }) as unknown as Item

describe('pending list authority', () => {
  it('lists operator authority, including stale grants and risk-only delegates; never coordinator', () => {
    expect(awaitsOperator(item({}))).toBe(true)
    expect(awaitsOperator(item({ reactivationRequired: true }))).toBe(true)
    expect(awaitsOperator(item({ reviewRiskOnly: true }))).toBe(true)
    expect(awaitsOperator(item({ analysisRequired: true, reviewRiskOnly: true }))).toBe(false)
    expect(awaitsOperator(item({ analysisRequired: true }))).toBe(false)
    expect(awaitsOperator(item({ analysisRequired: true, reactivationRequired: true }))).toBe(true)
    expect(awaitsOperator(item({ authority: 'coordinator' }))).toBe(false)
  })
})

describe('autonomous list filter', () => {
  const r = (outcome: string, responder?: string) => ({ outcome, responder }) as unknown as DecisionRecord
  it('keeps only confirmed coordinator and independent outcomes', () => {
    expect(autonomous(r('confirmed', 'coordinator'))).toBe(true)
    expect(autonomous(r('confirmed', 'independent'))).toBe(true)
    expect(autonomous(r('confirmed', 'operator'))).toBe(false)
    expect(autonomous(r('revised', 'coordinator'))).toBe(false)
    expect(autonomous(r('pending'))).toBe(false)
  })
})
