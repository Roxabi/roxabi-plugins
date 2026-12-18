import { describe, expect, it } from 'vitest'
import { compare } from './compare'
import { type Convergence, pendingReviews, ReviewLoop } from './loop'
import type { Candidate, Compare, Decision, Entry, Finding, Journal, Match, ReviewEvent } from './types'

class MemoryJournal implements Journal {
  private entries: Entry[] = []

  lastId() {
    return this.entries.at(-1)?.id ?? 0
  }

  read() {
    return structuredClone(this.entries)
  }

  append(expectedLastId: number, tree: string, event: ReviewEvent) {
    if (expectedLastId !== this.lastId()) throw new Error('Stale journal')
    const entry = { id: expectedLastId + 1, at: expectedLastId + 1, tree, event: structuredClone(event) }
    this.entries.push(entry)
    return structuredClone(entry)
  }

  close() {}
}

const sha = (digit: string) => digit.repeat(40)
const candidate = (pr: number, from?: number): Candidate => ({
  stream: 'checkout',
  pr,
  sha: sha(String(pr)),
  tier: 'S',
  ...(from === undefined ? {} : { from }),
})
const charge: Finding = {
  invariant: 'One charge per purchase',
  surface: 'checkout submission',
  mechanism: 'duplicate insert',
}
const stock: Finding = { invariant: 'Stock stays reserved', surface: 'stock reservation', mechanism: 'lost update' }
const reworded: Finding = { invariant: 'A purchase is charged once', surface: 'retry handler', mechanism: 'replay' }
const base: Decision = {
  invariant: 'One charge per purchase',
  assumption: 'Submission runs only once',
  choice: 'redesign',
  plan: 'Persist a unique purchase key before charging',
  designReview: {
    likelihood: 'unknown',
    basis: 'No evidence yet distinguishes a local fault from an architectural flaw',
    failedApproach: 'Retrying the purchase without a durable idempotency boundary',
  },
  brief: {
    goal: 'Let customers retry checkout safely',
    risk: 'A customer can pay twice on retry',
    severity: 'high',
    recommendation: 'Add a purchase key within the existing checkout mandate',
    tradeoff: 'Requires a storage constraint; does not resolve past duplicates',
    likelihood: 'unknown',
    basis: 'No retry rates are available',
    cause: 'confirmed',
    evidence: 'Two inserts succeed for the same purchase in the retry test',
    level: 'Purchase storage',
    check: 'Retry the same purchase and verify one charge',
  },
  impact: {
    kind: 'technical',
    criterion: 'One charge',
    before: 'Duplicates possible',
    after: 'One charge',
    why: 'Serialize purchases',
  },
}
const decide = (plan: string, level?: NonNullable<Decision['assessment']>['level'], over: Partial<Decision> = {}) => ({
  ...base,
  ...over,
  plan,
  ...(level && {
    assessment: { level, simplification: 'Drop the retry path', alternative: 'Keep it', progress: 'None' },
  }),
})
const realCompare: Compare = (current, history) => compare(current, history, async () => [])
// The semantic comparison, stubbed: the nearest blocker states the same invariant in other words.
const invariantWitness: Compare = async (current, history) =>
  current.map(
    (_, index): Match => ({
      current: index,
      review: history[0].review,
      previous: 0,
      axis: 'invariant',
      reason: 'same duty',
    }),
  )
// A comparator that only ever finds a symptom match, never the violated invariant.
const surfaceOnly: Compare = async (current, history) =>
  current.map(
    (_, index): Match => ({
      current: index,
      review: history[0].review,
      previous: 0,
      axis: 'surface',
      reason: 'same screen',
    }),
  )

async function begin(loop: ReviewLoop, pr: number, from?: number) {
  const status = await loop.run({ kind: 'begin', ...candidate(pr, from) }, realCompare)
  if (!('review' in status)) throw new Error('Expected an active review')
  return status.review
}

const block = (loop: ReviewLoop, review: number, pr: number, findings: Finding[], comparator = realCompare) =>
  loop.run({ kind: 'verdict', review, sha: sha(String(pr)), verdict: 'block', findings }, comparator)

const decision = (loop: ReviewLoop, review: number, value: Decision) =>
  loop.run({ kind: 'decision', review, decision: value }, realCompare)

const convergence = (loop: ReviewLoop): Convergence | undefined => {
  const status = loop.status()
  return 'convergence' in status ? status.convergence : undefined
}

// Blocks a replacement PR on the same findings after its predecessor's correction was applied.
async function round(loop: ReviewLoop, pr: number, findings: Finding[] = [charge], comparator = realCompare) {
  const review = await begin(loop, pr, pr - 1)
  await block(loop, review, pr, findings, comparator)
  return review
}

describe('convergence', () => {
  it('stays silent on a clean start and on unassessed decisions', async () => {
    const loop = new ReviewLoop(new MemoryJournal(), 'tree')
    const review = await begin(loop, 1)
    expect(convergence(loop)).toBeUndefined()
    await block(loop, review, 1, [charge])
    expect(convergence(loop)).toBeUndefined()
    const status = await decision(loop, review, decide('Persist a unique purchase key before charging'))
    expect('convergence' in status).toBe(false)
  })

  it('replays failed structural corrections across linked PRs and never lets a local claim hide them', async () => {
    const journal = new MemoryJournal()
    const loop = new ReviewLoop(journal, 'tree')
    const one = await begin(loop, 1)
    await block(loop, one, 1, [charge])
    expect(
      await decision(loop, one, decide('Persist a unique purchase key before charging', 'structural')),
    ).toMatchObject({
      convergence: { level: 'structural', failures: 0, expertRequired: false, operatorRequired: false },
    })

    const two = await round(loop, 2)
    expect(convergence(loop)).toEqual({
      level: 'structural',
      failures: 1,
      expertRequired: false,
      operatorRequired: false,
      previousPlan: 'Persist a unique purchase key before charging',
    })
    await decision(loop, two, decide('Serialize charges through the purchase ledger', 'structural'))

    // Reworded invariant, same witness: the comparison attributes it to the same invariant.
    await round(loop, 3, [reworded], invariantWitness)
    const reworked = convergence(loop)
    expect(reworked).toMatchObject({ failures: 2, expertRequired: true, operatorRequired: false })

    const three = loop.status()
    if (three.phase === 'idle') throw new Error('Expected a review')
    expect(await decision(loop, three.review, decide('Move charging behind a queue', 'local'))).toMatchObject({
      convergence: {
        level: 'structural',
        failures: 2,
        expertRequired: true,
        previousPlan: 'Serialize charges through the purchase ledger',
      },
    })

    await round(loop, 4, [charge], invariantWitness)
    expect(convergence(loop)).toMatchObject({ failures: 3, expertRequired: true, operatorRequired: true })

    const resumed = new ReviewLoop(journal, 'tree')
    expect(convergence(resumed)).toEqual(convergence(loop))
  })

  it('does not charge a local correction and does not count a failed attempt twice', async () => {
    const loop = new ReviewLoop(new MemoryJournal(), 'tree')
    const one = await begin(loop, 1)
    await block(loop, one, 1, [charge])
    await decision(loop, one, decide('Persist a unique purchase key before charging', 'local'))

    const two = await round(loop, 2, [charge, reworded, { ...charge, surface: 'refund path' }])
    expect(convergence(loop)?.failures ?? 0).toBe(0)
    await decision(loop, two, decide('Serialize charges through the purchase ledger', 'structural'))

    await round(loop, 3, [charge, reworded, { ...charge, surface: 'refund path' }])
    expect(convergence(loop)).toMatchObject({ failures: 1, expertRequired: false })
  })

  it('keeps distinct invariants apart', async () => {
    const loop = new ReviewLoop(new MemoryJournal(), 'tree')
    const one = await begin(loop, 1)
    await block(loop, one, 1, [charge])
    await decision(loop, one, decide('Persist a unique purchase key before charging', 'structural'))
    const two = await round(loop, 2)
    await decision(loop, two, decide('Serialize charges through the purchase ledger', 'structural'))

    await round(loop, 3, [stock])
    expect(convergence(loop)?.failures ?? 0).toBe(0)
    expect(convergence(loop)?.expertRequired ?? false).toBe(false)
  })

  it('does not charge a symptom match that is not the same invariant', async () => {
    const loop = new ReviewLoop(new MemoryJournal(), 'tree')
    const one = await begin(loop, 1)
    await block(loop, one, 1, [charge])
    await decision(loop, one, decide('Persist a unique purchase key before charging', 'structural'))
    const two = await begin(loop, 2, 1)
    await block(loop, two, 2, [stock], surfaceOnly)
    expect(convergence(loop)?.failures ?? 0).toBe(0)
  })

  it('resets the count after an approval or a stop', async () => {
    const approved = new ReviewLoop(new MemoryJournal(), 'tree')
    const one = await begin(approved, 1)
    await block(approved, one, 1, [charge])
    await decision(approved, one, decide('Persist a unique purchase key before charging', 'structural'))
    const two = await round(approved, 2)
    expect(convergence(approved)?.failures).toBe(1)
    await decision(approved, two, decide('Serialize charges through the purchase ledger', 'structural'))
    const three = await begin(approved, 3, 2)
    await approved.run({ kind: 'verdict', review: three, sha: sha('3'), verdict: 'approve', findings: [] }, realCompare)
    const four = await begin(approved, 4, 3)
    await block(approved, four, 4, [charge])
    expect(convergence(approved)?.failures ?? 0).toBe(0)

    const stopped = new ReviewLoop(new MemoryJournal(), 'tree')
    const first = await begin(stopped, 1)
    await block(stopped, first, 1, [charge])
    await decision(stopped, first, decide('Persist a unique purchase key before charging', 'structural'))
    const second = await round(stopped, 2)
    const state = stopped.status()
    if (state.phase === 'idle') throw new Error('Expected a review')
    stopped.operator(second, 'stop', state.decisionId)
    expect(second).toBe(state.review)
    const third = await begin(stopped, 3, 2)
    await block(stopped, third, 3, [charge])
    expect(convergence(stopped)?.failures ?? 0).toBe(0)
  })

  it('requires an independent expert for architecture and the operator for trade-offs', async () => {
    const journal = new MemoryJournal()
    const loop = new ReviewLoop(journal, 'tree')
    const one = await begin(loop, 1)
    await block(loop, one, 1, [charge])
    expect(await decision(loop, one, decide('Replace the checkout aggregate', 'architecture'))).toMatchObject({
      convergence: { level: 'architecture', expertRequired: true, operatorRequired: false },
    })

    const tradeoff = new MemoryJournal()
    const other = new ReviewLoop(tradeoff, 'tree')
    const review = await begin(other, 1)
    await block(other, review, 1, [charge])
    await decision(
      other,
      review,
      decide('Drop guest checkout', 'tradeoff', {
        impact: { ...base.impact, kind: 'scope' },
      }),
    )
    expect(pendingReviews(tradeoff.read())).toMatchObject([
      { convergence: { level: 'tradeoff', operatorRequired: true } },
    ])

    // A mandate change is operator work even when it is declared local.
    const declared = new MemoryJournal()
    const third = new ReviewLoop(declared, 'tree')
    const target = await begin(third, 1)
    await block(third, target, 1, [charge])
    await decision(third, target, decide('Drop guest checkout', 'local', { impact: { ...base.impact, kind: 'scope' } }))
    expect(pendingReviews(declared.read())).toMatchObject([
      { convergence: { level: 'tradeoff', operatorRequired: true } },
    ])
  })

  it('rejects an incomplete assessment', async () => {
    const loop = new ReviewLoop(new MemoryJournal(), 'tree')
    const review = await begin(loop, 1)
    await block(loop, review, 1, [charge])
    await expect(
      decision(loop, review, {
        ...decide('Persist a unique purchase key before charging'),
        assessment: { level: 'structural', simplification: '', alternative: 'Keep it', progress: 'None' },
      }),
    ).rejects.toThrow('Assess the level')
  })
})
