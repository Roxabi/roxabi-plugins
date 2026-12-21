import { describe, expect, it } from 'vitest'
import { pendingReviews, proposalHistory } from './loop'
import type { Entry, ReviewEvent, StoredDecision } from './types'

const tree = '/work/a'
const sha = 'a'.repeat(40)
const finding = { invariant: 'i', surface: 's', mechanism: 'm' }
const scope = (plan: string): StoredDecision => ({
  invariant: 'One charge',
  assumption: 'Runs once',
  choice: 'redesign',
  plan,
  brief: {
    goal: 'g',
    cause: 'confirmed',
    basis: 'b',
    evidence: 'e',
    level: 'l',
    check: 'c',
    risk: 'r',
    likelihood: 'low',
  },
  impact: { kind: 'scope', criterion: 'c', before: 'b', after: 'a', why: 'w' },
})
const technical = (plan: string): StoredDecision => {
  const d = scope(plan) as Extract<StoredDecision, { impact: unknown }>
  return { ...d, impact: { ...d.impact, kind: 'technical' } }
}

function journal(events: ReviewEvent[], base = 100): Entry[] {
  return events.map((event, index) => ({ id: index + 1, at: base + index, tree, event }))
}
const open: ReviewEvent[] = [
  { kind: 'begin', stream: 'checkout', pr: 1, sha, tier: 'S' },
  { kind: 'verdict', review: 1, verdict: 'block', findings: [finding] },
  { kind: 'compared', review: 1, matches: [] },
]

describe('proposalHistory', () => {
  it('records only proposals that reached the operator, not in-budget plans', () => {
    const entries = journal([...open, { kind: 'decision', review: 1, decision: technical('Plan inside budget') }])
    expect(proposalHistory(entries)).toEqual([])
    const operator = journal([...open, { kind: 'decision', review: 1, decision: scope('Change scope') }])
    expect(proposalHistory(operator)).toMatchObject([{ decisionId: 4, outcome: 'pending', at: 103 }])
    expect(pendingReviews(operator).map((p) => p.decisionId)).toEqual([4])
  })

  it.each([
    ['confirm', 'confirmed'],
    ['keep', 'kept'],
    ['revise', 'revised'],
    ['stop', 'stopped'],
  ] as const)('answers with an operator %s and keeps its feedback', (action, outcome) => {
    const entries = journal([
      ...open,
      { kind: 'decision', review: 1, decision: scope('Change scope') },
      { kind: 'operator', review: 1, action, feedback: 'because' },
    ])
    expect(proposalHistory(entries)).toMatchObject([
      { outcome, responder: 'operator', feedback: 'because', answeredAt: 104 },
    ])
  })

  it('never lets a later reply rewrite an answered proposal', () => {
    const entries = journal([
      ...open,
      { kind: 'decision', review: 1, decision: scope('Change scope') },
      { kind: 'operator', review: 1, action: 'keep' },
      { kind: 'operator', review: 1, action: 'stop', feedback: 'late' },
    ])
    expect(proposalHistory(entries)).toMatchObject([{ outcome: 'kept', answeredAt: 104, feedback: undefined }])
  })

  it('marks withdrawal then replacement as separate proposals', () => {
    const entries = journal([
      ...open,
      { kind: 'decision', review: 1, decision: scope('First') },
      { kind: 'withdraw', review: 1, decisionId: 4 },
      { kind: 'decision', review: 1, decision: scope('Second') },
    ])
    expect(proposalHistory(entries)).toMatchObject([
      { decisionId: 4, outcome: 'withdrawn', answeredAt: 104 },
      { decisionId: 6, outcome: 'pending' },
    ])
  })

  it('marks an overwritten pending proposal as replaced', () => {
    const entries = journal([
      ...open,
      { kind: 'decision', review: 1, decision: scope('First') },
      { kind: 'decision', review: 1, decision: scope('Second') },
    ])
    expect(proposalHistory(entries)).toMatchObject([
      { decisionId: 4, outcome: 'replaced', answeredAt: 104 },
      { decisionId: 5, outcome: 'pending' },
    ])
  })

  it('reads a five-field proposal: technical stays in budget, other kinds reach the operator', () => {
    const five = (kind: 'technical' | 'scope', action: string): StoredDecision => ({
      kind,
      problem: 'The draft vanishes on reload',
      action,
      cost: 'Local until cleared',
      check: 'Reload twice',
    })
    const inside = journal([...open, { kind: 'decision', review: 1, decision: five('technical', 'Keep the owner') }])
    expect(proposalHistory(inside)).toEqual([])
    const operator = journal([
      ...open,
      { kind: 'decision', review: 1, decision: five('scope', 'Store drafts off device') },
    ])
    expect(proposalHistory(operator)).toMatchObject([{ decisionId: 4, outcome: 'pending' }])
    expect(pendingReviews(operator).map((p) => p.decisionId)).toEqual([4])
  })

  it('reads a legacy proposal with changesScope', () => {
    const legacy: StoredDecision = { invariant: 'i', assumption: 'a', choice: 'split', plan: 'p', changesScope: true }
    const entries = journal([...open, { kind: 'decision', review: 1, decision: legacy }])
    expect(proposalHistory(entries)).toMatchObject([{ decisionId: 4, outcome: 'pending' }])
  })

  it('maps delegated coordinator replies, ignoring ones aimed at another proposal', () => {
    const base: ReviewEvent[] = [
      {
        kind: 'begin',
        stream: 'checkout',
        pr: 1,
        sha,
        tier: 'S',
        budget: 'bounded',
        coordinator: 9,
        coordinatorSession: 's',
      },
      { kind: 'verdict', review: 1, verdict: 'block', findings: [finding] },
      { kind: 'compared', review: 1, matches: [] },
      { kind: 'decision', review: 1, decision: scope('Change scope') },
    ]
    const entries = journal([
      ...base,
      { kind: 'operator', review: 1, action: 'keep' },
      { kind: 'decision', review: 1, decision: scope('Again') },
      { kind: 'coordinator', review: 1, decisionId: 99, coordinator: 9, session: 's' },
      { kind: 'coordinator', review: 1, decisionId: 6, coordinator: 9, session: 's', feedback: 'ok' },
    ])
    expect(proposalHistory(entries)).toMatchObject([
      { decisionId: 4, outcome: 'kept' },
      { decisionId: 6, outcome: 'confirmed', responder: 'coordinator', feedback: 'ok', answeredAt: 107 },
    ])
  })
})
