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

// Receipt: the predecessor decision a split or replacement actually implemented.
async function begin(loop: ReviewLoop, pr: number, from?: number, tier: Candidate['tier'] = 'S', receipt = true) {
  const state = loop.status()
  const appliedDecision =
    receipt && from !== undefined && state.phase !== 'idle' && state.pr === from ? state.decisionId : undefined
  const status = await loop.run(
    {
      kind: 'begin',
      ...candidate(pr, from),
      tier,
      ...(appliedDecision === undefined ? {} : { appliedDecision }),
    },
    realCompare,
  )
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

// Opens a replacement PR on top of the predecessor's correction and blocks it.
async function round(loop: ReviewLoop, pr: number, findings: Finding[] = [charge], comparator = realCompare) {
  const review = await begin(loop, pr, pr - 1)
  await block(loop, review, pr, findings, comparator)
  return review
}

const PLAN = 'Persist a unique purchase key before charging'

describe('convergence', () => {
  it('stays silent on a clean start and on unassessed legacy decisions', async () => {
    const loop = new ReviewLoop(new MemoryJournal(), 'tree')
    const review = await begin(loop, 1)
    expect(convergence(loop)).toBeUndefined()
    await block(loop, review, 1, [charge])
    expect(convergence(loop)).toBeUndefined()
    const status = await decision(loop, review, decide(PLAN))
    expect('convergence' in status).toBe(false)
    const second = await round(loop, 2)
    await decision(loop, second, decide('Serialize charges through the purchase ledger'))
    await round(loop, 3)
    expect('convergence' in loop.status()).toBe(false)
  })

  it('replays failed structural corrections across linked PRs and never lets a local claim hide them', async () => {
    const journal = new MemoryJournal()
    const loop = new ReviewLoop(journal, 'tree')
    const one = await begin(loop, 1)
    await block(loop, one, 1, [charge])
    expect(await decision(loop, one, decide(PLAN, 'structural'))).toMatchObject({
      convergence: { level: 'structural', failures: 0, expertRequired: false, operatorRequired: false },
    })

    const two = await round(loop, 2)
    expect(convergence(loop)).toEqual({
      level: 'structural',
      failures: 1,
      expertRequired: false,
      operatorRequired: false,
      previousPlan: PLAN,
    })
    await decision(loop, two, decide('Serialize charges through the purchase ledger', 'structural'))

    // Reworded invariant, witnessed on the invariant axis by the semantic comparison.
    const three = await round(loop, 3, [reworded], invariantWitness)
    expect(convergence(loop)).toMatchObject({ failures: 2, expertRequired: true, operatorRequired: false })
    expect(
      await decision(loop, three, decide('Move charging behind a queue', 'local', { invariant: reworded.invariant })),
    ).toMatchObject({
      convergence: {
        level: 'structural',
        failures: 2,
        expertRequired: true,
        previousPlan: 'Serialize charges through the purchase ledger',
      },
    })

    await round(loop, 4, [charge], invariantWitness)
    expect(convergence(loop)).toMatchObject({ failures: 3, expertRequired: true, operatorRequired: true })
    expect(convergence(new ReviewLoop(journal, 'tree'))).toEqual(convergence(loop))
  })

  it('does not charge a local correction and counts a failed attempt once', async () => {
    const loop = new ReviewLoop(new MemoryJournal(), 'tree')
    const one = await begin(loop, 1)
    await block(loop, one, 1, [charge])
    await decision(loop, one, decide(PLAN, 'local'))

    const many = [charge, reworded, { ...charge, surface: 'refund path' }]
    const two = await round(loop, 2, many)
    expect(convergence(loop)?.failures ?? 0).toBe(0)
    await decision(loop, two, decide('Serialize charges through the purchase ledger', 'structural'))
    await round(loop, 3, many)
    expect(convergence(loop)).toMatchObject({ failures: 1, expertRequired: false })
  })

  it('keeps distinct invariants and separate counts apart', async () => {
    const loop = new ReviewLoop(new MemoryJournal(), 'tree')
    const one = await begin(loop, 1)
    await block(loop, one, 1, [charge, stock])
    await decision(loop, one, decide(PLAN, 'structural'))
    const two = await round(loop, 2, [charge, stock])
    await decision(loop, two, decide('Reserve stock before charging', 'structural', { invariant: stock.invariant }))
    await round(loop, 3, [charge, stock])
    // One failed correction per invariant is not two failures on either.
    expect(convergence(loop)).toMatchObject({ failures: 1, expertRequired: false })
  })

  it('does not charge a plan whose target obligation was closed', async () => {
    const loop = new ReviewLoop(new MemoryJournal(), 'tree')
    const one = await begin(loop, 1)
    await block(loop, one, 1, [charge, stock])
    await decision(loop, one, decide(PLAN, 'structural'))
    await round(loop, 2, [stock])
    expect(convergence(loop)?.failures ?? 0).toBe(0)
  })

  it('does not charge a symptom match or a witness for another invariant', async () => {
    const loop = new ReviewLoop(new MemoryJournal(), 'tree')
    const one = await begin(loop, 1)
    await block(loop, one, 1, [charge, stock])
    await decision(loop, one, decide(PLAN, 'structural'))
    const two = await begin(loop, 2, 1)
    await block(loop, two, 2, [reworded], surfaceOnly)
    expect(convergence(loop)?.failures ?? 0).toBe(0)

    const other = new ReviewLoop(new MemoryJournal(), 'tree')
    const first = await begin(other, 1)
    await block(other, first, 1, [charge, stock])
    await decision(other, first, decide(PLAN, 'structural'))
    // The full comparison pairs the blocker with the stock invariant; the targeted one finds nothing.
    const stub: Compare = async (current, history) =>
      current[0].surface === ''
        ? []
        : current.map((_, index) => ({
            current: index,
            review: history[0].review,
            previous: 1,
            axis: 'invariant',
            reason: 'x',
          }))
    const next = await begin(other, 2, 1)
    await block(other, next, 2, [{ invariant: 'Receipts are immutable', surface: 'receipt', mechanism: 'edit' }], stub)
    expect(convergence(other)?.failures ?? 0).toBe(0)
  })

  it('finds the target behind a surface card and only asks when needed', async () => {
    const hidden: Finding = { ...reworded, surface: charge.surface }
    const calls: boolean[] = []
    const behindSurface: Compare = async (current, history) => {
      const targeted = current.every((f) => f.surface === '')
      calls.push(targeted)
      return targeted
        ? [{ current: 0, review: history[0].review, previous: 0, axis: 'invariant', reason: 'same duty' }]
        : [{ current: 0, review: history[0].review, previous: 0, axis: 'surface', reason: 'same screen' }]
    }
    const loop = new ReviewLoop(new MemoryJournal(), 'tree')
    const one = await begin(loop, 1)
    await block(loop, one, 1, [charge])
    await decision(loop, one, decide(PLAN, 'structural'))
    await round(loop, 2, [hidden], behindSurface)
    expect(calls).toEqual([false, true])
    expect(convergence(loop)).toMatchObject({ failures: 1 })

    // A verbatim target needs no further call, even when a surface card hid it first.
    const exact = new ReviewLoop(new MemoryJournal(), 'tree')
    const start = await begin(exact, 1)
    await block(exact, start, 1, [charge])
    await decision(exact, start, decide(PLAN, 'structural'))
    calls.length = 0
    await round(exact, 2, [{ ...stock, surface: charge.surface }, charge], behindSurface)
    expect(calls).toEqual([false])
    expect(convergence(exact)).toMatchObject({ failures: 1 })
  })

  it('charges a split only with a receipt for the implemented decision', async () => {
    const without = new ReviewLoop(new MemoryJournal(), 'tree')
    const one = await begin(without, 1)
    await block(without, one, 1, [charge])
    await decision(without, one, decide(PLAN, 'structural'))
    const bare = await begin(without, 2, 1, 'S', false)
    await block(without, bare, 2, [charge])
    expect(convergence(without)?.failures ?? 0).toBe(0)

    const receipt = new ReviewLoop(new MemoryJournal(), 'tree')
    const first = await begin(receipt, 1)
    await block(receipt, first, 1, [charge])
    await decision(receipt, first, decide(PLAN, 'structural'))
    await expect(receipt.run({ kind: 'begin', ...candidate(2, 1), appliedDecision: 999 }, realCompare)).rejects.toThrow(
      'Applied decision',
    )
    await round(receipt, 2)
    expect(convergence(receipt)).toMatchObject({ failures: 1 })
  })

  it('freezes the correction at begin even if the predecessor is replaced', async () => {
    const journal = new MemoryJournal()
    const original = new ReviewLoop(journal, 'tree')
    const loop = new ReviewLoop(journal, 'split')
    const one = await begin(original, 1)
    await block(original, one, 1, [charge])
    const plan = await decision(original, one, decide(PLAN, 'structural'))
    if (!('decisionId' in plan && plan.decisionId)) throw new Error('Missing correction')
    const split = await loop.run({ kind: 'begin', ...candidate(2, 1), appliedDecision: plan.decisionId }, realCompare)
    if (!('review' in split)) throw new Error('Missing split')
    const two = split.review
    const replacement = decide('Drop guest checkout', 'tradeoff', { impact: { ...base.impact, kind: 'scope' } })
    expect(await decision(original, one, replacement)).toMatchObject({ phase: 'operator', decision: replacement })
    await block(loop, two, 2, [charge])
    expect(convergence(loop)).toMatchObject({ failures: 1, previousPlan: PLAN })
  })

  it('ends attempts at the approval or stop event, whatever order reviews were opened in', async () => {
    const journal = new MemoryJournal()
    const left = new ReviewLoop(journal, 'tree-a')
    const right = new ReviewLoop(journal, 'tree-b')
    const one = await begin(left, 1)
    await block(left, one, 1, [charge])
    await decision(left, one, decide(PLAN, 'structural'))
    const state = left.status()
    if (state.phase === 'idle') throw new Error('Expected a review')
    const split = await right.run({ kind: 'begin', ...candidate(3, 1), appliedDecision: state.decisionId }, realCompare)
    if (!('review' in split)) throw new Error('Expected a review')
    const two = await left.run({ kind: 'begin', ...candidate(2, 1), appliedDecision: state.decisionId }, realCompare)
    if (!('review' in two)) throw new Error('Expected a review')
    await block(left, two.review, 2, [charge])
    expect(convergence(left)).toMatchObject({ failures: 1 })

    await right.run(
      { kind: 'verdict', review: split.review, sha: sha('3'), verdict: 'approve', findings: [] },
      realCompare,
    )
    expect(convergence(left)?.failures ?? 0).toBe(0)

    const stopped = new MemoryJournal()
    const a = new ReviewLoop(stopped, 'tree-a')
    const b = new ReviewLoop(stopped, 'tree-b')
    const first = await begin(a, 1)
    await block(a, first, 1, [charge])
    await decision(a, first, decide(PLAN, 'structural'))
    const applied = a.status()
    if (applied.phase === 'idle') throw new Error('Expected a review')
    const side = await b.run({ kind: 'begin', ...candidate(3, 1), appliedDecision: applied.decisionId }, realCompare)
    if (!('review' in side)) throw new Error('Expected a review')
    const main = await a.run({ kind: 'begin', ...candidate(2, 1), appliedDecision: applied.decisionId }, realCompare)
    if (!('review' in main)) throw new Error('Expected a review')
    await block(a, main.review, 2, [charge])
    expect(convergence(a)).toMatchObject({ failures: 1 })
    b.operator(side.review, 'stop', undefined)
    expect(convergence(a)?.failures ?? 0).toBe(0)
  })

  it('resets after an approval or a stop on the same line of work', async () => {
    const approved = new ReviewLoop(new MemoryJournal(), 'tree')
    const one = await begin(approved, 1)
    await block(approved, one, 1, [charge])
    await decision(approved, one, decide(PLAN, 'structural'))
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
    await decision(stopped, first, decide(PLAN, 'structural'))
    const second = await round(stopped, 2)
    stopped.operator(second, 'stop', undefined)
    const third = await begin(stopped, 3, 2)
    await block(stopped, third, 3, [charge])
    expect(convergence(stopped)?.failures ?? 0).toBe(0)
  })

  it('records an assessed in-mandate plan from a correction before the tier limit', async () => {
    const loop = new ReviewLoop(new MemoryJournal(), 'tree')
    const review = await begin(loop, 1, undefined, 'L')
    expect(await block(loop, review, 1, [charge])).toMatchObject({ phase: 'correction' })
    await expect(decision(loop, review, decide(PLAN))).rejects.toThrow('No design decision')
    await expect(
      decision(loop, review, decide(PLAN, 'structural', { invariant: 'A different obligation' })),
    ).rejects.toThrow('verbatim')
    expect(await decision(loop, review, decide(PLAN, 'structural'))).toMatchObject({
      phase: 'correction',
      convergence: { level: 'structural', failures: 0 },
    })
    // The plan is recorded once: a second proposal never replaces it.
    await expect(decision(loop, review, decide('Another plan', 'structural'))).rejects.toThrow('No design decision')
    const next = await begin(loop, 2, 1, 'L')
    await block(loop, next, 2, [charge])
    expect(convergence(loop)).toMatchObject({ failures: 1 })
  })

  it('requires an independent expert for architecture and the operator for trade-offs', async () => {
    const loop = new ReviewLoop(new MemoryJournal(), 'tree')
    const one = await begin(loop, 1)
    await block(loop, one, 1, [charge])
    expect(await decision(loop, one, decide('Replace the checkout aggregate', 'architecture'))).toMatchObject({
      convergence: { level: 'architecture', expertRequired: true, operatorRequired: false },
    })

    const tradeoff = new MemoryJournal()
    const other = new ReviewLoop(tradeoff, 'tree')
    const review = await begin(other, 1)
    await block(other, review, 1, [charge])
    await expect(decision(other, review, decide('Drop guest checkout', 'tradeoff'))).rejects.toThrow('tradeoff')
    await decision(
      other,
      review,
      decide('Drop guest checkout', 'tradeoff', { impact: { ...base.impact, kind: 'scope' } }),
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

  it('keeps the expertise flag for a repeated invariant when a decision targets a new blocker', async () => {
    const loop = new ReviewLoop(new MemoryJournal(), 'tree')
    const one = await begin(loop, 1)
    await block(loop, one, 1, [charge])
    await decision(loop, one, decide(PLAN, 'structural'))
    const two = await round(loop, 2)
    await decision(loop, two, decide('Serialize charges through the purchase ledger', 'structural'))
    const three = await round(loop, 3, [charge, stock])
    expect(convergence(loop)).toMatchObject({ failures: 2, expertRequired: true })
    // A plan for the new blocker is judged on that blocker alone, and hides nothing.
    expect(
      await decision(loop, three, decide('Reserve stock first', 'local', { invariant: stock.invariant })),
    ).toMatchObject({ convergence: { level: 'local', failures: 2, expertRequired: true } })
    // Nor does the repeated invariant promote the local plan for the other one into a charge.
    await round(loop, 4, [stock])
    expect(convergence(loop)?.failures ?? 0).toBe(0)
  })

  it('counts a reworded invariant once a local plan for it fails again', async () => {
    const loop = new ReviewLoop(new MemoryJournal(), 'tree')
    const one = await begin(loop, 1)
    await block(loop, one, 1, [charge])
    await decision(loop, one, decide(PLAN, 'structural'))
    const two = await round(loop, 2, [reworded], invariantWitness)
    expect(convergence(loop)).toMatchObject({ failures: 1 })
    // Same evidence for classification and for the frozen charge: local is raised, then charged.
    expect(
      await decision(loop, two, decide('Serialize charges', 'local', { invariant: reworded.invariant })),
    ).toMatchObject({ convergence: { level: 'structural', failures: 1 } })
    await round(loop, 3, [reworded])
    expect(convergence(loop)).toMatchObject({ failures: 2, expertRequired: true })
  })

  it('charges a split after the predecessor advanced to another head', async () => {
    const journal = new MemoryJournal()
    const left = new ReviewLoop(journal, 'tree-a')
    const right = new ReviewLoop(journal, 'tree-b')
    const one = await begin(left, 1)
    await block(left, one, 1, [charge])
    await decision(left, one, decide(PLAN, 'structural'))
    const state = left.status()
    if (state.phase === 'idle') throw new Error('Expected a review')
    // A later head on the predecessor carries no receipt and implements nothing.
    const later = await left.run({ kind: 'begin', ...candidate(1), sha: sha('9') }, realCompare)
    if (!('review' in later)) throw new Error('Expected a review')
    await left.run(
      { kind: 'verdict', review: later.review, sha: sha('9'), verdict: 'block', findings: [charge] },
      realCompare,
    )
    expect(convergence(left)?.failures ?? 0).toBe(0)
    const split = await right.run({ kind: 'begin', ...candidate(2, 1), appliedDecision: state.decisionId }, realCompare)
    if (!('review' in split)) throw new Error('Expected a review')
    await block(right, split.review, 2, [charge])
    expect(convergence(right)).toMatchObject({ failures: 1, previousPlan: PLAN })
  })

  it('needs a receipt on the same PR too, and none for an integration head', async () => {
    const withReceipt = new ReviewLoop(new MemoryJournal(), 'tree')
    const one = await begin(withReceipt, 1)
    await block(withReceipt, one, 1, [charge])
    await decision(withReceipt, one, decide(PLAN, 'structural'))
    const state = withReceipt.status()
    if (state.phase === 'idle') throw new Error('Expected a review')
    const head = await withReceipt.run(
      { kind: 'begin', ...candidate(1), sha: sha('9'), appliedDecision: state.decisionId },
      realCompare,
    )
    if (!('review' in head)) throw new Error('Expected a review')
    await withReceipt.run(
      { kind: 'verdict', review: head.review, sha: sha('9'), verdict: 'block', findings: [charge] },
      realCompare,
    )
    expect(convergence(withReceipt)).toMatchObject({ failures: 1 })

    const without = new ReviewLoop(new MemoryJournal(), 'tree')
    const base0 = await without.run({ kind: 'begin', ...candidate(1), sha: sha('a') }, realCompare)
    if (!('review' in base0)) throw new Error('Expected a review')
    await without.run(
      { kind: 'verdict', review: base0.review, sha: sha('a'), verdict: 'approve', findings: [] },
      realCompare,
    )
    const h1 = await without.run({ kind: 'begin', ...candidate(1), sha: sha('b') }, realCompare)
    if (!('review' in h1)) throw new Error('Expected a review')
    await without.run(
      { kind: 'verdict', review: h1.review, sha: sha('b'), verdict: 'block', findings: [charge] },
      realCompare,
    )
    await decision(without, h1.review, decide(PLAN, 'structural'))
    const integration = await without.run(
      { kind: 'begin', ...candidate(1), sha: sha('c'), integrationParent: sha('a') },
      realCompare,
    )
    if (!('review' in integration)) throw new Error('Expected a review')
    await without.run(
      { kind: 'verdict', review: integration.review, sha: sha('c'), verdict: 'block', findings: [charge] },
      realCompare,
    )
    expect(convergence(without)?.failures ?? 0).toBe(0)
  })

  it('does not promote a local plan on a recurrence that predates a sibling reset', async () => {
    const journal = new MemoryJournal()
    const left = new ReviewLoop(journal, 'tree-a')
    const right = new ReviewLoop(journal, 'tree-b')
    const one = await begin(left, 1)
    await block(left, one, 1, [charge])
    await decision(left, one, decide(PLAN, 'structural'))
    const two = await round(left, 2)
    expect(convergence(left)).toMatchObject({ failures: 1 })
    const sibling = await right.run({ kind: 'begin', ...candidate(3, 1) }, realCompare)
    if (!('review' in sibling)) throw new Error('Expected a review')
    await right.run(
      { kind: 'verdict', review: sibling.review, sha: sha('3'), verdict: 'approve', findings: [] },
      realCompare,
    )
    expect(await decision(left, two, decide('Serialize charges through the purchase ledger', 'local'))).toMatchObject({
      convergence: { level: 'local', failures: 0 },
    })
  })

  it('rejects a counted failure through a sibling invariant even when the head matches only the old surface', async () => {
    const journal = new MemoryJournal()
    const owner = new ReviewLoop(journal, 'owner')
    const sibling = new ReviewLoop(journal, 'sibling')
    const first = await begin(owner, 1)
    await block(owner, first, 1, [charge])
    const side = await begin(sibling, 2, 1, 'S', false)
    await block(sibling, side, 2, [reworded], invariantWitness)
    const result = await decision(owner, first, decide(PLAN, 'structural'))
    if (result.phase === 'idle') throw new Error('Expected a correction')
    const sha2 = sha('3')
    const next = await owner.run(
      { kind: 'begin', ...candidate(1), sha: sha2, appliedDecision: result.decisionId },
      realCompare,
    )
    if (next.phase === 'idle') throw new Error('Expected a review')
    const finding = { ...reworded, surface: charge.surface }
    await owner.run(
      { kind: 'verdict', review: next.review, sha: sha2, verdict: 'block', findings: [finding, stock] },
      realCompare,
    )
    const reopened = new ReviewLoop(journal, 'owner')
    expect(convergence(reopened)).toMatchObject({ failures: 1, previousPlan: PLAN })
    const repeated = decide(PLAN, 'structural', { invariant: finding.invariant })
    await expect(decision(reopened, next.review, repeated)).rejects.toThrow('already failed')
    const unrelated = decide(PLAN, 'structural', { invariant: stock.invariant })
    expect(await decision(reopened, next.review, unrelated)).toMatchObject({ decision: unrelated })
  })

  it('keeps a failed split plan rejected when a later same-PR surface hides the reworded invariant', async () => {
    const journal = new MemoryJournal()
    const owner = new ReviewLoop(journal, 'tree')
    const split = new ReviewLoop(journal, 'split')
    const first = await begin(owner, 1, undefined, 'L')
    await block(owner, first, 1, [charge])
    const plan = await decision(owner, first, decide(PLAN, 'structural'))
    if (plan.phase === 'idle') throw new Error('Missing correction')
    const linked = await split.run({ kind: 'begin', ...candidate(2, 1), appliedDecision: plan.decisionId }, realCompare)
    if (linked.phase === 'idle') throw new Error('Missing split')
    await block(split, linked.review, 2, [{ ...reworded, invariant: charge.invariant }])
    const head = await owner.run({ kind: 'begin', ...candidate(1), tier: 'L', sha: sha('3') }, realCompare)
    if (head.phase === 'idle') throw new Error('Missing head')
    const finding = { ...reworded, surface: charge.surface }
    await block(owner, head.review, 3, [finding], (current, history) =>
      compare(current, history, async () => [
        { current: 0, review: linked.review, previous: 0, axis: 'invariant', reason: 'one charge' },
      ]),
    )
    const replay = new ReviewLoop(journal, 'tree')
    expect(convergence(replay)).toMatchObject({ failures: 1, previousPlan: PLAN })
    await expect(
      decision(replay, head.review, decide(PLAN, 'structural', { invariant: finding.invariant })),
    ).rejects.toThrow('already failed')
  })

  it.each(['predecessor', 'sibling'])(
    'links a repeated paraphrase from a %s to the failed split target',
    async (where) => {
      const journal = new MemoryJournal()
      const owner = new ReviewLoop(journal, 'owner')
      const split = new ReviewLoop(journal, 'split')
      const alias = { ...reworded, surface: charge.surface }
      const original = await begin(owner, 1, undefined, 'L')
      let first = original
      if (where === 'predecessor') {
        await block(owner, original, 1, [alias])
        const next = await owner.run({ kind: 'begin', ...candidate(1), sha: sha('4'), tier: 'L' }, realCompare)
        if (next.phase === 'idle') throw new Error('Missing second head')
        first = next.review
        await block(owner, first, 4, [charge])
      } else await block(owner, first, 1, [charge])
      const plan = await decision(owner, first, decide(PLAN, 'structural'))
      if (plan.phase === 'idle') throw new Error('Missing correction')
      if (where === 'sibling') {
        const sibling = new ReviewLoop(journal, 'sibling')
        await block(sibling, await begin(sibling, 5, 1, 'S', false), 5, [alias])
      }
      const applied = await split.run(
        { kind: 'begin', ...candidate(2, 1), appliedDecision: plan.decisionId },
        realCompare,
      )
      if (applied.phase === 'idle') throw new Error('Missing split')
      await block(split, applied.review, 2, [stock, charge])
      const head = await owner.run({ kind: 'begin', ...candidate(1), tier: 'L', sha: sha('3') }, realCompare)
      if (head.phase === 'idle') throw new Error('Missing returning head')
      await block(owner, head.review, 3, where === 'sibling' ? [alias, charge] : [alias], (current, history) =>
        compare(current, history, async () => [
          { current: 0, review: applied.review, previous: 0, axis: 'invariant', reason: 'one charge per purchase' },
        ]),
      )
      const replay = new ReviewLoop(journal, 'owner')
      expect(convergence(replay)).toMatchObject({ failures: 1, previousPlan: PLAN })
      await expect(
        decision(replay, head.review, decide(PLAN, 'structural', { invariant: alias.invariant })),
      ).rejects.toThrow('already failed')
    },
  )

  it.each([2, 3])('separates failed and ordinary obligations on a returning head at commit %i', async (commit) => {
    const journal = new MemoryJournal()
    const owner = new ReviewLoop(journal, 'owner')
    const split = new ReviewLoop(journal, 'split')
    const sibling = new ReviewLoop(journal, 'stock')
    const first = await begin(owner, 1, undefined, 'L')
    await block(owner, first, 1, [charge])
    const plan = await decision(owner, first, decide(PLAN, 'structural'))
    if (plan.phase === 'idle') throw new Error('Missing correction')
    const applied = await split.run(
      { kind: 'begin', ...candidate(2, 1), appliedDecision: plan.decisionId },
      realCompare,
    )
    if (applied.phase === 'idle') throw new Error('Missing split')
    await block(split, applied.review, 2, [charge])
    const reservation = await begin(sibling, 4, 1, 'S', false)
    await block(sibling, reservation, 4, [stock])
    const head = await owner.run({ kind: 'begin', ...candidate(1), sha: sha(String(commit)), tier: 'L' }, realCompare)
    if (head.phase === 'idle') throw new Error('Missing returning head')
    const invoice = { ...reworded, surface: charge.surface }
    const reserve = { ...stock, invariant: 'Reservations retain their stock' }
    const restatements: Compare = (current, history) =>
      compare(current, history, async () =>
        current.flatMap((f, index) => {
          const previous = f.invariant === invoice.invariant ? charge : stock
          const prior = history.find((p) => p.findings.some((v) => v.invariant === previous.invariant))
          return prior
            ? [{ current: index, review: prior.review, previous: 0, axis: 'invariant', reason: 'same duty' }]
            : []
        }),
      )
    await block(owner, head.review, commit, [invoice, reserve], restatements)
    const replay = new ReviewLoop(journal, 'owner')
    expect(convergence(replay)).toMatchObject({ failures: 1, previousPlan: PLAN })
    await expect(
      decision(replay, head.review, decide(PLAN, 'structural', { invariant: invoice.invariant })),
    ).rejects.toThrow('already failed')
    await decision(replay, head.review, decide('Persist stock reservation', 'local', { invariant: reserve.invariant }))
    expect(convergence(replay)).toMatchObject({ level: 'structural', failures: 1, expertRequired: false })
  })

  it.each([false, true])('rejects both plans but counts one failed commit, reversed reviews: %s', async (reverse) => {
    const journal = new MemoryJournal()
    const plans = [PLAN, 'Serialize purchase retries']
    const heads = []
    for (const [i, finding] of [charge, reworded].entries()) {
      const owner = new ReviewLoop(journal, `owner-${i}`)
      const first = await begin(owner, i + 1, i ? 1 : undefined, 'S', false)
      await block(owner, first, i + 1, [finding])
      const result = await decision(owner, first, decide(plans[i], 'structural', { invariant: finding.invariant }))
      if (result.phase === 'idle') throw new Error('Missing correction')
      const tree = `split-${i}`
      const split = new ReviewLoop(journal, tree)
      const head = await split.run(
        { kind: 'begin', ...candidate(3 + i, 1 + i), sha: sha('7'), appliedDecision: result.decisionId },
        realCompare,
      )
      if (head.phase === 'idle') throw new Error('Missing split')
      heads.push({ tree, split, review: head.review, finding })
    }
    if (reverse) heads.reverse()
    for (const { split, review, finding } of heads) {
      await block(split, review, 7, [finding], (current, history) =>
        compare(current, history, async () => [
          { current: 0, review: history[0].review, previous: 0, axis: 'invariant', reason: 'one charge per purchase' },
        ]),
      )
    }
    for (const { tree, review, finding } of heads) {
      const replay = new ReviewLoop(journal, tree)
      expect(convergence(replay)).toMatchObject({ failures: 1, expertRequired: false })
      for (const plan of plans)
        await expect(
          decision(replay, review, decide(plan, 'structural', { invariant: finding.invariant })),
        ).rejects.toThrow('already failed')
    }
  })

  it.each([false, true])(
    'pins the first proof when a sibling links an earlier comparison, late link: %s',
    async (late) => {
      const journal = new MemoryJournal()
      const plans: number[] = []
      for (const pr of [1, 2]) {
        const owner = new ReviewLoop(journal, `owner-${pr}`)
        const first = await begin(owner, pr, pr === 2 ? 1 : undefined, 'S', false)
        await block(owner, first, pr, [charge])
        const result = await decision(owner, first, decide(`Serialize checkout through owner ${pr}`, 'structural'))
        if (result.phase === 'idle' || !result.decisionId) throw new Error('Missing correction')
        plans.push(result.decisionId)
      }
      const apply = async (pr: number, source: number, commit: number, finding: Finding) => {
        const loop = new ReviewLoop(journal, `split-${pr}`)
        const head = await loop.run(
          { kind: 'begin', ...candidate(pr, source), sha: sha(String(commit)), appliedDecision: plans[source - 1] },
          realCompare,
        )
        if (head.phase === 'idle') throw new Error('Missing split')
        await block(loop, head.review, commit, [finding])
        return loop
      }
      const alias = { ...reworded, surface: charge.surface }
      const x = await apply(3, 1, 7, alias)
      expect(convergence(x)).toBeUndefined()
      const sameCommit = await apply(4, 2, 7, charge)
      const assertCount = (n: number) => {
        const expected = { failures: n, expertRequired: n >= 2 }
        expect(convergence(sameCommit)).toMatchObject(expected)
        expect(convergence(new ReviewLoop(journal, 'split-4'))).toMatchObject(expected)
      }
      assertCount(1)
      const link = async () => {
        const sibling = new ReviewLoop(journal, 'link')
        await block(sibling, await begin(sibling, 6, 1, 'S', false), 6, [alias], (current, history) =>
          compare(current, history, async () => [
            { current: 0, review: history[0].review, previous: 0, axis: 'invariant', reason: 'same duty' },
          ]),
        )
        expect(convergence(new ReviewLoop(journal, 'split-3'))).toMatchObject({ failures: late ? 2 : 1 })
      }
      if (!late) await link()
      await apply(5, 1, 8, charge)
      assertCount(late ? 2 : 1)
      if (late) await link()
      assertCount(late ? 2 : 1)
    },
  )

  it('finds a distinct recurring commit even after linking the failed receipt on the same SHA', async () => {
    const journal = new MemoryJournal()
    const owner = new ReviewLoop(journal, 'tree')
    const first = await begin(owner, 1, undefined, 'L')
    await block(owner, first, 1, [charge])
    const sibling = new ReviewLoop(journal, 'approved')
    const reset = await begin(sibling, 9, 1, 'S', false)
    await sibling.run({ kind: 'verdict', review: reset, sha: sha('9'), verdict: 'approve', findings: [] }, realCompare)
    const plan = await decision(owner, first, decide(PLAN, 'structural'))
    if (plan.phase === 'idle') throw new Error('Missing correction')
    const other = new ReviewLoop(journal, 'sibling')
    await block(other, await begin(other, 4, 1, 'S', false), 4, [{ ...reworded, surface: charge.surface }])
    const split = new ReviewLoop(journal, 'split')
    const linked = await split.run({ kind: 'begin', ...candidate(2, 1), appliedDecision: plan.decisionId }, realCompare)
    if (linked.phase === 'idle') throw new Error('Missing split')
    await block(split, linked.review, 2, [charge])
    const head = await owner.run({ kind: 'begin', ...candidate(1), sha: sha('2'), tier: 'L' }, realCompare)
    if (head.phase === 'idle') throw new Error('Missing head')
    const alias = { ...charge, invariant: 'A retry cannot charge twice' }
    await block(owner, head.review, 2, [alias], (current, history) =>
      compare(current, history, async () => [
        { current: 0, review: history[0].review, previous: 0, axis: 'invariant', reason: 'same duty' },
      ]),
    )
    const replay = new ReviewLoop(journal, 'tree')
    await decision(replay, head.review, decide('Serialize retries', 'local', { invariant: alias.invariant }))
    expect(convergence(replay)).toMatchObject({ level: 'structural', failures: 1, expertRequired: false })
  })

  it('fails the plan a split names, not the one its predecessor recorded later', async () => {
    const journal = new MemoryJournal()
    const left = new ReviewLoop(journal, 'tree-a')
    const right = new ReviewLoop(journal, 'tree-b')
    const one = await begin(left, 1, undefined, 'L')
    await block(left, one, 1, [charge])
    await decision(left, one, decide(PLAN, 'structural'))
    const named = left.status()
    if (named.phase === 'idle') throw new Error('Expected a review')
    // The predecessor advances without implementing D1 and records D2 for another blocker.
    const head = await left.run({ kind: 'begin', ...candidate(1), tier: 'L', sha: sha('9') }, realCompare)
    if (!('review' in head)) throw new Error('Expected a review')
    await left.run(
      { kind: 'verdict', review: head.review, sha: sha('9'), verdict: 'block', findings: [stock] },
      realCompare,
    )
    await decision(left, head.review, decide('Reserve stock first', 'structural', { invariant: stock.invariant }))

    const split = await right.run(
      { kind: 'begin', ...candidate(2, 1), tier: 'L', appliedDecision: named.decisionId },
      realCompare,
    )
    if (!('review' in split)) throw new Error('Expected a review')
    await block(right, split.review, 2, [charge, stock])
    expect(convergence(right)).toMatchObject({ failures: 1, previousPlan: PLAN })
    await expect(decision(right, split.review, decide(PLAN))).rejects.toThrow('already failed')
    expect(await decision(right, split.review, decide('Reserve stock first'))).toMatchObject({ phase: 'correction' })
  })

  it('shows the previous plan of the most failed invariant, not the latest weaker one', async () => {
    const loop = new ReviewLoop(new MemoryJournal(), 'tree')
    const one = await begin(loop, 1)
    await block(loop, one, 1, [charge])
    await decision(loop, one, decide(PLAN, 'structural'))
    const two = await round(loop, 2)
    await decision(loop, two, decide('Serialize charges through the purchase ledger', 'structural'))
    const three = await round(loop, 3, [charge, stock])
    await decision(loop, three, decide('Reserve stock first', 'structural', { invariant: stock.invariant }))
    // The stock plan failed last, but the charge invariant has failed twice.
    await round(loop, 4, [charge, stock])
    expect(convergence(loop)).toMatchObject({
      failures: 2,
      expertRequired: true,
      previousPlan: 'Serialize charges through the purchase ledger',
    })
  })

  it('counts a witnessed rewording for a plan recorded after a sibling reset', async () => {
    const journal = new MemoryJournal()
    const left = new ReviewLoop(journal, 'tree-a')
    const right = new ReviewLoop(journal, 'tree-b')
    const one = await begin(left, 1)
    await block(left, one, 1, [charge])
    const sibling = await right.run({ kind: 'begin', ...candidate(9, 1) }, realCompare)
    if (!('review' in sibling)) throw new Error('Expected a review')
    await right.run(
      { kind: 'verdict', review: sibling.review, sha: sha('9'), verdict: 'approve', findings: [] },
      realCompare,
    )
    // The plan is recorded after the reset, on a blocker found before it.
    await decision(left, one, decide(PLAN, 'structural'))
    const two = await round(left, 2, [reworded], invariantWitness)
    expect(convergence(left)).toMatchObject({ failures: 1 })
    await decision(left, two, decide('Serialize charges', 'structural', { invariant: reworded.invariant }))
    await round(left, 3, [charge], invariantWitness)
    expect(convergence(left)).toMatchObject({ failures: 2, expertRequired: true })
  })

  it('links a current-cycle rewording even when an older exact match is shown first', async () => {
    const journal = new MemoryJournal()
    const left = new ReviewLoop(journal, 'tree-a')
    const right = new ReviewLoop(journal, 'tree-b')
    const other = new ReviewLoop(journal, 'tree-c')
    const one = await begin(left, 1)
    await block(left, one, 1, [charge])
    const sibling = await right.run({ kind: 'begin', ...candidate(9, 1) }, realCompare)
    if (!('review' in sibling)) throw new Error('Expected a review')
    await right.run(
      { kind: 'verdict', review: sibling.review, sha: sha('9'), verdict: 'approve', findings: [] },
      realCompare,
    )
    // After the reset another PR blocks on the same duty in other words.
    const reworked = await other.run({ kind: 'begin', ...candidate(2, 1) }, realCompare)
    if (!('review' in reworked)) throw new Error('Expected a review')
    await block(other, reworked.review, 2, [reworded])
    await decision(left, one, decide(PLAN, 'local'))

    // The full comparison shows the exact, pre-reset match first; only the invariant-only pass
    // over blank cards can see the current-cycle rewording.
    const exactFirst: Compare = async (current, history) => {
      if (current.every((f) => f.surface === '')) {
        const holder = history.find((p) => p.findings.some((f) => f.invariant === reworded.invariant))
        const index = current.findIndex((f) => f.invariant === charge.invariant)
        const previous = holder?.findings.findIndex((f) => f.invariant === reworded.invariant) ?? -1
        return holder && index >= 0
          ? [{ current: index, review: holder.review, previous, axis: 'invariant', reason: 'same duty' }]
          : []
      }
      const old = history.find((p) => p.findings.some((f) => f.invariant === charge.invariant))
      return old
        ? current.flatMap((f, index) =>
            f.invariant === charge.invariant
              ? [{ current: index, review: old.review, previous: 0, axis: 'invariant' as const, reason: 'exact' }]
              : [],
          )
        : []
    }
    const fresh = await left.run({ kind: 'begin', ...candidate(1), sha: sha('a') }, realCompare)
    if (!('review' in fresh)) throw new Error('Expected a review')
    await left.run(
      { kind: 'verdict', review: fresh.review, sha: sha('a'), verdict: 'block', findings: [charge] },
      exactFirst,
    )
    expect(await decision(left, fresh.review, decide('Serialize charges', 'local'))).toMatchObject({
      convergence: { level: 'structural' },
    })
  })

  it('rejects an incomplete assessment', async () => {
    const loop = new ReviewLoop(new MemoryJournal(), 'tree')
    const review = await begin(loop, 1)
    await block(loop, review, 1, [charge])
    await expect(
      decision(loop, review, {
        ...decide(PLAN),
        assessment: { level: 'structural', simplification: '', alternative: 'Keep it', progress: 'None' },
      }),
    ).rejects.toThrow('Assess the level')
  })
})
