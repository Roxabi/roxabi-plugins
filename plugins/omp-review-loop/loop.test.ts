import { describe, expect, it, vi } from 'vitest'
import { compare } from './compare'
import { delegationTargets, pendingReviews, proposalHistory, ReviewLoop } from './loop'
import type { Candidate, Compare, Decision, Entry, Finding, Journal, Match, ReviewEvent, StoredDecision } from './types'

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
const candidate = (pr: number, digit: string, tier: Candidate['tier'] = 'L'): Candidate => ({
  stream: 'checkout',
  pr,
  sha: sha(digit),
  tier,
})
const finding = (invariant: string, surface: string, mechanism: string): Finding => ({ invariant, surface, mechanism })
const first = finding('One charge per purchase', 'checkout submission', 'duplicate insert')
const second = finding('Stock stays reserved', 'stock reservation', 'lost update')
const design = {
  kind: 'technical' as const,
  problem: 'A retry can charge the same purchase twice',
  action: 'Persist a unique purchase key before charging',
  cost: 'Requires a storage constraint and does not resolve past duplicates',
  check: 'Retry the same purchase and verify one charge',
} satisfies Decision
const ledger: Decision = { ...design, action: 'Serialize charges through the purchase ledger' }
const detailed: StoredDecision = {
  invariant: 'One charge per purchase',
  assumption: 'Submission runs only once',
  choice: 'redesign',
  plan: 'Persist a unique purchase key before charging',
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
const scopeFlag: StoredDecision = {
  invariant: 'One charge per purchase',
  assumption: 'Submission runs only once',
  choice: 'remove',
  plan: 'Drop the retry path',
  changesScope: true,
}
const realCompare: Compare = (current, history) => compare(current, history, async () => [])

async function begin(loop: ReviewLoop, c: Candidate) {
  const status = await loop.run({ kind: 'begin', ...c }, realCompare)
  if (!('review' in status)) throw new Error('Expected an active review')
  return status.review
}

async function block(loop: ReviewLoop, review: number, digit: string, findings: Finding[], comparator = realCompare) {
  return loop.run({ kind: 'verdict', review, sha: sha(digit), verdict: 'block', findings }, comparator)
}

function answer(loop: ReviewLoop, review: number, action: 'confirm' | 'keep' | 'stop') {
  const state = loop.status()
  if (state.phase === 'idle') throw new Error('Expected review status')
  return loop.operator(review, action, state.decisionId)
}

async function exhausted(loop: ReviewLoop, current: Finding = { ...first, category: 'B' }) {
  const firstReview = await begin(loop, candidate(1, 'a', 'S'))
  await block(loop, firstReview, 'a', [first])
  await loop.run({ kind: 'decision', review: firstReview, decision: design }, realCompare)
  const review = await begin(loop, candidate(1, 'b', 'S'))
  await block(loop, review, 'b', [current])
  const proposal = await loop.run({ kind: 'decision', review, decision: ledger }, realCompare)
  if (proposal.phase !== 'operator' || proposal.decisionId === undefined) throw new Error('Expected proposal')
  return { review, decisionId: proposal.decisionId }
}

async function legacyExit(choice: 'remove' | 'split' | 'redesign', current: Finding = { ...first, category: 'B' }) {
  const journal = new MemoryJournal()
  const loop = new ReviewLoop(journal, 'tree-a')
  const firstReview = await begin(loop, candidate(1, 'a', 'S'))
  await block(loop, firstReview, 'a', [first])
  await loop.run({ kind: 'decision', review: firstReview, decision: design }, realCompare)
  const review = await begin(loop, candidate(1, 'b', 'S'))
  await block(loop, review, 'b', [current])
  const decision: StoredDecision = { ...detailed, choice, plan: 'Serialize charges through the purchase ledger' }
  const entry = journal.append(journal.lastId(), 'tree-a', { kind: 'decision', review, decision })
  return { loop: new ReviewLoop(journal, 'tree-a'), journal, review, decisionId: entry.id }
}

const sessionOwner = 'owner'
const sessionTarget = { pid: 42, session: 's', owner: sessionOwner }
const sessionLaunch = { pid: 7, session: 'launch', owner: sessionOwner }
const sessionGrant = { id: 100, target: sessionTarget, autonomy: 5 }
function granted(journal: MemoryJournal, tree = 'tree-a', grant: typeof sessionGrant | undefined = sessionGrant) {
  return new ReviewLoop(journal, tree, () => grant)
}

async function openOpted(loop: ReviewLoop, pr: number, digit: string, extra: Partial<Candidate> = {}) {
  return begin(loop, {
    ...candidate(pr, digit, 'S'),
    budget: 'bounded',
    launch: sessionLaunch,
    autonomy: { id: 5, standalone: false },
    ...extra,
  })
}

async function extensionHold(loop: ReviewLoop, decision: Decision = ledger) {
  const firstReview = await openOpted(loop, 1, 'a')
  await block(loop, firstReview, 'a', [first])
  await loop.run({ kind: 'decision', review: firstReview, decision: design }, realCompare)
  const review = await begin(loop, candidate(1, 'b', 'S'))
  await block(loop, review, 'b', [first])
  const proposal = await loop.run({ kind: 'decision', review, decision }, realCompare, 'author')
  if (proposal.phase !== 'operator' || proposal.decisionId === undefined) throw new Error('Expected proposal')
  return { review, decisionId: proposal.decisionId }
}

describe('block delegation projection', () => {
  it('does not grant a block-shaped mandate live and still replays its recorded confirmation', async () => {
    const journal = new MemoryJournal()
    const launch = { pid: 7, session: 'launch', owner: 'owner-a' }
    const delegate = { pid: 8, session: 'resumed', owner: 'owner-a' }
    const resolve = () => ({ id: 100, target: delegate })
    const loop = new ReviewLoop(journal, 'tree-a', resolve)
    const firstReview = await begin(loop, {
      ...candidate(1, 'a', 'S'),
      budget: 'bounded',
      launch,
      coordinator: 7,
      coordinatorSession: 'launch',
    })
    await block(loop, firstReview, 'a', [first])
    await loop.run({ kind: 'decision', review: firstReview, decision: design }, realCompare)
    const review = await begin(loop, candidate(1, 'b', 'S'))
    await block(loop, review, 'b', [first])
    const result = await loop.run(
      {
        kind: 'decision',
        review,
        decision: { ...design, action: 'Serialize charges through the purchase ledger' },
      },
      realCompare,
    )
    expect(result).toMatchObject({ phase: 'operator', authority: 'operator', coordinator: 7 })
    expect(delegationTargets(journal.read(), resolve)).toMatchObject([
      { launch, delegationId: undefined, delegate: undefined },
    ])
    if (result.phase !== 'operator' || result.decisionId === undefined) throw new Error('Expected proposal')
    const id = result.decisionId
    expect(() => loop.coordinate(review, id, 8, 'resumed', 'confirm', 'Proceed')).toThrow()
    journal.append(journal.lastId(), 'tree-a', {
      kind: 'coordinator',
      review,
      decisionId: id,
      coordinator: 8,
      delegationId: 100,
      session: 'resumed',
      blockGrant: { id: 100, target: delegate },
      action: 'confirm',
      feedback: 'Proceed',
    })
    expect(new ReviewLoop(journal, 'tree-a', () => undefined).status()).toMatchObject({
      phase: 'correction',
      coordinatorAction: 'confirm',
      coordinatorConfirmed: true,
    })
    expect(() => loop.coordinate(review, id, 8, 'resumed', 'confirm', 'Again')).toThrow()
    const mismatch = journal.read().slice(0, -1)
    mismatch.push({
      id: journal.lastId(),
      at: journal.lastId(),
      tree: 'tree-a',
      event: {
        kind: 'coordinator',
        review,
        decisionId: id,
        coordinator: 8,
        delegationId: 100,
        session: 'resumed',
        blockGrant: { id: 100, target: { ...delegate, owner: 'other' } },
        action: 'confirm',
        feedback: 'Proceed',
      },
    })
    expect(() => pendingReviews(mismatch)).toThrow('invalid coordinator')
  })

  it('replays a historical per-PR grant and its tombstone without restoring authority', async () => {
    const journal = new MemoryJournal()
    const launch = { pid: 7, session: 'launch', owner: 'owner-a' }
    const loop = new ReviewLoop(journal, 'tree-a', () => ({ id: 100, target: sessionTarget }))
    const firstReview = await begin(loop, { ...candidate(1, 'a', 'S'), launch })
    await block(loop, firstReview, 'a', [first])
    await loop.run({ kind: 'decision', review: firstReview, decision: design }, realCompare)
    const review = await begin(loop, candidate(1, 'b', 'S'))
    await block(loop, review, 'b', [first])
    const result = await loop.run(
      {
        kind: 'decision',
        review,
        decision: { ...design, action: 'Serialize charges through the purchase ledger' },
      },
      realCompare,
    )
    expect(result).toMatchObject({ authority: 'operator' })
    expect(delegationTargets(journal.read(), () => ({ id: 100, target: sessionTarget }))[0]).toMatchObject({
      delegationId: undefined,
      delegate: undefined,
    })
    if (result.phase !== 'operator' || result.decisionId === undefined) throw new Error('Expected proposal')
    const blockGrant = { id: 100, target: { pid: 8, session: 'resumed', owner: 'owner-a' } }
    const grantedEvent = journal.append(journal.lastId(), 'tree-a', {
      kind: 'delegation',
      review,
      pr: 1,
      expectedDelegationId: 100,
      target: { pid: 42, session: 'pr', owner: 'other' },
      blockGrant,
    })
    journal.append(journal.lastId(), 'tree-a', {
      kind: 'coordinator',
      review,
      decisionId: result.decisionId,
      coordinator: 42,
      delegationId: grantedEvent.id,
      session: 'pr',
      action: 'confirm',
      feedback: 'Proceed',
    })
    journal.append(journal.lastId(), 'tree-a', {
      kind: 'delegation',
      review,
      pr: 1,
      expectedDelegationId: grantedEvent.id,
    })
    expect(new ReviewLoop(journal, 'tree-a').status()).toMatchObject({
      phase: 'correction',
      coordinatorConfirmed: true,
      authority: 'operator',
    })
    const stale: Entry = {
      id: journal.lastId() + 1,
      at: journal.lastId() + 1,
      tree: 'tree-a',
      event: {
        kind: 'delegation',
        review,
        pr: 1,
        expectedDelegationId: 100,
        target: { pid: 42, session: 'pr' },
      },
    }
    expect(() => pendingReviews([...journal.read(), stale])).toThrow('invalid delegation')
  })

  it('allows returning an unsupported risk but never delegates acceptance of an exception', async () => {
    const riskLoop = granted(new MemoryJournal())
    const risk = await extensionHold(riskLoop, {
      ...design,
      action: 'Use an external payment processor',
      kind: 'risk' as const,
    })
    expect(riskLoop.status()).toMatchObject({ authority: 'operator', reviewRiskOnly: true })
    expect(() => riskLoop.coordinate(risk.review, risk.decisionId, 42, 's', 'confirm', 'Proceed')).toThrow()
    expect(() => riskLoop.coordinate(risk.review, risk.decisionId, 42, 's', 'stop', 'Stop')).toThrow()
    expect(riskLoop.coordinate(risk.review, risk.decisionId, 42, 's', 'revise', 'Keep the mandate').phase).toBe(
      'diagnosis',
    )
    await expect(
      riskLoop.run(
        {
          kind: 'decision',
          review: risk.review,
          decision: { ...design, kind: 'criteria', action: 'Drop the CSV export from this PR' },
        },
        realCompare,
      ),
    ).rejects.toThrow('original mandate')
    expect(riskLoop.status()).toMatchObject({ phase: 'diagnosis' })
    for (const kind of ['scope', 'criteria'] as const) {
      const loop = granted(new MemoryJournal())
      const item = await extensionHold(loop, {
        ...design,
        action: 'Change the purchase workflow',
        kind,
      })
      expect(loop.status()).toMatchObject({ authority: 'operator', reviewRiskOnly: false })
      expect(() => loop.coordinate(item.review, item.decisionId, 42, 's', 'revise', 'Change')).toThrow()
      expect(() => loop.coordinate(item.review, item.decisionId, 42, 's', 'confirm', 'Proceed')).toThrow()
      expect(() => loop.coordinate(item.review, item.decisionId, 42, 's', 'stop', 'Stop')).toThrow()
      expect(loop.status()).toMatchObject({ arbitrationCount: 1, analysisRequired: true })
    }
  })

  it('reports unreachable delegates without revealing their session or owner', async () => {
    const launch = { pid: 7, session: 'launch', owner: 'owner-a' }
    const delegate = { pid: 8, session: 'resumed', owner: 'owner-a' }
    const grant = { id: 100, target: delegate, autonomy: 5 }
    const journal = new MemoryJournal()
    const loop = new ReviewLoop(journal, 'tree-a', () => grant)
    const firstReview = await begin(loop, {
      ...candidate(1, 'a', 'S'),
      budget: 'bounded',
      launch,
      autonomy: { id: 5, standalone: false },
    })
    await block(loop, firstReview, 'a', [first])
    await loop.run({ kind: 'decision', review: firstReview, decision: design }, realCompare)
    const review = await begin(loop, candidate(1, 'b', 'S'))
    await block(loop, review, 'b', [first])
    await loop.run(
      {
        kind: 'decision',
        review,
        decision: { ...design, action: 'Serialize charges through the purchase ledger' },
      },
      realCompare,
    )
    const status = new ReviewLoop(
      journal,
      'tree-a',
      () => grant,
      () => false,
    ).status()
    expect(status).toMatchObject({ authority: 'operator', reviewRiskOnly: false, reactivationRequired: true })
    expect(JSON.stringify(status)).not.toContain('owner-a')
    expect(JSON.stringify(status)).not.toContain('resumed')
  })

  it('does not treat a legacy launch as a session grant', async () => {
    const journal = new MemoryJournal()
    const resolve = () => ({ id: 1, target: { pid: 7, session: 'launch' }, autonomy: 1 })
    const strict = new ReviewLoop(journal, 'strict', resolve)
    await begin(strict, { ...candidate(1, 'a'), coordinator: 7, coordinatorSession: 'launch' })
    const bounded = new ReviewLoop(journal, 'bounded', resolve)
    await begin(bounded, { ...candidate(2, 'b'), budget: 'bounded', coordinator: 7, coordinatorSession: 'launch' })
    expect(delegationTargets(journal.read(), resolve)).toMatchObject([
      { pr: 1, launch: undefined, delegationId: undefined, delegate: undefined },
      { pr: 2, launch: { pid: 7, session: 'launch' }, delegationId: undefined, delegate: undefined },
    ])
  })

  it('accepts one session decision and rejects a different owner even with a matching process', async () => {
    const journal = new MemoryJournal()
    const loop = granted(journal)
    const { review, decisionId } = await extensionHold(loop)
    expect(
      pendingReviews(journal.read(), () => ({ id: 100, target: { ...sessionTarget, owner: 'other' }, autonomy: 5 })),
    ).toMatchObject([{ authority: 'operator' }])
    const rival = new ReviewLoop(journal, 'tree-a', () => sessionGrant)
    loop.coordinate(review, decisionId, 42, 's', 'revise', 'Use a single owner')
    expect(() => rival.coordinate(review, decisionId, 42, 's', 'confirm', 'Proceed')).toThrow()
    expect(new ReviewLoop(journal, 'tree-a').status()).toMatchObject({ phase: 'diagnosis' })
  })
})

describe('analysis and arbitration chains', () => {
  it('keeps an exception without an issuing session on the human path after an upgrade', async () => {
    const journal = new MemoryJournal()
    const original = granted(journal)
    const review = await openOpted(original, 1, 'a', { tier: 'M' })
    await block(original, review, 'a', [first])
    const decision = { ...design, kind: 'scope' as const }
    const proposed = await original.run({ kind: 'decision', review, decision }, realCompare)
    if (proposed.phase !== 'operator' || !proposed.decisionId) throw new Error('Expected exception')
    const { decisionId } = proposed
    const restored = granted(journal)
    expect(restored.status()).toMatchObject({ authority: 'operator', analysisRequired: false })
    expect(pendingReviews(journal.read(), () => sessionGrant)).toMatchObject([{ analysisRequired: false }])
    expect(() => restored.coordinate(review, decisionId, 42, 's', 'analyze', 'Trace callers')).toThrow()
    expect(restored.operator(review, 'confirm', decisionId).phase).toBe('correction')
  })

  it('keeps six mixed proposals on one review, with one analysis per request and no delegated acceptance', async () => {
    const journal = new MemoryJournal()
    const loop = granted(journal)
    const review = await openOpted(loop, 1, 'a', { tier: 'M' })
    await block(loop, review, 'a', [first])
    const proposals = [
      { kind: 'risk', action: 'Allow duplicate charges until a ledger migration' },
      { kind: 'scope', action: 'Introduce a second ledger for retries' },
      { kind: 'scope', action: 'Add a reconciliation job after each charge' },
      { kind: 'scope', action: 'Move retry reconciliation to the account service' },
      { kind: 'scope', action: 'Partition purchases by retry count' },
      { kind: 'scope', action: 'Remove the separate retry endpoint' },
    ] as const
    let previous: { review: number; decisionId: number; plan: string } | undefined
    for (const [i, proposal] of proposals.entries()) {
      const decision = { ...design, ...proposal }
      const request = await loop.run({ kind: 'decision', review, decision }, realCompare, 'author')
      if (request.phase !== 'operator' || !request.decisionId) throw new Error('Expected exception')
      const id = request.decisionId
      const count = { arbitrationCount: i + 1, arbitrationChain: i > 0, previousArbitration: previous }
      expect(request).toMatchObject({ ...count, authority: 'operator', analysisRequired: true, blocks: 1 })
      expect(pendingReviews(journal.read(), () => sessionGrant)).toMatchObject([{ ...count, analysisRequired: true }])
      expect(() => loop.coordinate(review, id, 42, 's', 'confirm', 'Accept the exception')).toThrow()
      const feedback =
        'Both callers can reuse the purchase ledger. Remove the separate retry path and check duplicates.'
      expect(loop.coordinate(review, id, 42, 's', 'analyze', feedback)).toMatchObject({
        phase: 'diagnosis',
        coordinatorFeedback: feedback,
        analyzedDecisionId: id,
      })
      expect(loop.gate()).toMatchObject({ phase: 'diagnosis' })
      const reply = await loop.run({ kind: 'decision', review, decision }, realCompare, 'author')
      if (reply.phase !== 'operator' || !reply.decisionId) throw new Error('Expected human decision')
      const fresh = reply.decisionId
      expect(fresh).not.toBe(id)
      expect(granted(journal).status()).toMatchObject({
        ...count,
        decisionId: fresh,
        analysisRequired: false,
        authority: 'operator',
      })
      expect(() => loop.operator(review, 'confirm', id)).toThrow()
      expect(() => loop.coordinate(review, fresh, 42, 's', 'analyze', feedback)).toThrow()
      expect(() => loop.coordinate(review, fresh, 42, 's', 'confirm', feedback)).toThrow()
      previous = { review, decisionId: fresh, plan: proposal.action }
      if (i < proposals.length - 1) loop.operator(review, 'revise', fresh, 'Prefer a smaller change')
      else expect(loop.operator(review, 'confirm', fresh).phase).toBe('correction')
    }
    expect(loop.approved(1, sha('a'))).toBe(false)
  })

  it('requires a different action when analysis replaces an exception with a local correction', async () => {
    const journal = new MemoryJournal()
    const loop = granted(journal)
    const review = await openOpted(loop, 1, 'a', { tier: 'M' })
    await block(loop, review, 'a', [first])
    const decision = { ...design, kind: 'scope' as const, action: 'Allow duplicate charges' }
    const request = await loop.run({ kind: 'decision', review, decision }, realCompare, 'author')
    if (request.phase !== 'operator' || !request.decisionId) throw new Error('Expected exception')
    loop.coordinate(review, request.decisionId, 42, 's', 'analyze', 'Keep the original guarantee')
    const owner = granted(journal)
    const claim = { kind: 'decision' as const, review, decision: ledger }
    await expect(owner.run(claim, realCompare)).rejects.toThrow('original proposing session')
    await expect(owner.run(claim, realCompare, 'another session')).rejects.toThrow('original proposing session')
    await expect(
      owner.run(
        { kind: 'decision', review, decision: { ...decision, kind: 'technical', action: 'Allow  duplicate charges' } },
        realCompare,
        'author',
      ),
    ).rejects.toThrow('different in-mandate action')
    expect(owner.gate()).toMatchObject({ phase: 'diagnosis' })
    expect(await owner.run(claim, realCompare, 'author')).toMatchObject({
      phase: 'correction',
    })
  })

  it('requires analysis on a technical replacement after a human risk revision, not on its reply', async () => {
    const journal = new MemoryJournal()
    const loop = granted(journal)
    const firstHead = await openOpted(loop, 1, 'a', { tier: 'M' })
    await block(loop, firstHead, 'a', [first])
    const review = await begin(loop, candidate(1, 'b', 'M'))
    await block(loop, review, 'b', [first])
    const risk = await loop.run({ kind: 'decision', review, decision: { ...design, kind: 'risk' } }, realCompare)
    if (risk.phase !== 'operator' || !risk.decisionId) throw new Error('Expected risk')
    loop.operator(review, 'revise', risk.decisionId, 'Stay within the original risk')
    const request = await loop.run({ kind: 'decision', review, decision: ledger }, realCompare)
    if (request.phase !== 'operator' || !request.decisionId) throw new Error('Expected technical hold')
    const id = request.decisionId
    expect(request).toMatchObject({ authority: 'coordinator', arbitrationCount: 2, analysisRequired: true })
    for (const action of ['confirm', 'revise'] as const)
      expect(() => loop.coordinate(review, id, 42, 's', action, 'Use the ledger')).toThrow('Analyze')
    loop.coordinate(review, id, 42, 's', 'analyze', 'Use the existing ledger for retries')
    const reply = await loop.run({ kind: 'decision', review, decision: ledger }, realCompare)
    if (reply.phase !== 'operator' || !reply.decisionId) throw new Error('Expected technical reply')
    expect(reply).toMatchObject({ analysisRequired: false, arbitrationCount: 2 })
    expect(loop.coordinate(review, reply.decisionId, 42, 's', 'confirm', 'Reuse the ledger').phase).toBe('correction')
  })

  it('does not strand an exception with a stale, excluded or standalone coordinator', async () => {
    const journal = new MemoryJournal()
    const loop = granted(journal)
    const { review, decisionId } = await extensionHold(loop, { ...design, kind: 'criteria' })
    expect(
      new ReviewLoop(
        journal,
        'tree-a',
        () => sessionGrant,
        () => false,
      ).status(),
    ).toMatchObject({
      authority: 'operator',
      reactivationRequired: true,
      analysisRequired: false,
    })
    expect(pendingReviews(journal.read())).toMatchObject([{ authority: 'operator', analysisRequired: false }])
    loop.exclude(1, review, sessionGrant.id)
    expect(loop.status()).toMatchObject({ authority: 'operator', analysisRequired: false })
    expect(() => loop.coordinate(review, decisionId, 42, 's', 'analyze', 'Reconsider')).toThrow()
    const solo = granted(new MemoryJournal())
    const own = await openOpted(solo, 1, 'a', { autonomy: { id: 5, standalone: true } })
    await block(solo, own, 'a', [first])
    const decision = { ...design, kind: 'scope' as const }
    expect(await solo.run({ kind: 'decision', review: own, decision }, realCompare)).toMatchObject({
      authority: 'operator',
      analysisRequired: false,
    })
  })
  const analysis = {
    likelihood: 'high' as const,
    basis: 'Both paths insert independently into the same ledger',
    failedApproach: 'The form guard only covers the initial checkout',
    codeSmell: 'Duplicate ownership',
    callers: 'Checkout and retry',
  }

  it('holds for analysis, accepts the same justified plan and replays one request', async () => {
    const journal = new MemoryJournal()
    const loop = granted(journal)
    const { review, decisionId } = await extensionHold(loop)
    expect(loop.status()).toMatchObject({ arbitrationCount: 1, arbitrationChain: false, analysisRequired: false })
    expect(() => loop.coordinate(review, decisionId, 42, 's', 'analyze', '')).toThrow()
    expect(() => loop.coordinate(review, decisionId, 42, 's', 'analyze', 'x'.repeat(601))).toThrow()
    expect(loop.coordinate(review, decisionId, 42, 's', 'analyze', 'Inspect callers')).toMatchObject({
      phase: 'diagnosis',
      coordinatorAction: 'analyze',
      coordinatorFeedback: 'Inspect callers',
      analyzedDecisionId: decisionId,
      analyzedDecision: { action: 'Serialize charges through the purchase ledger' },
      rejectedDecisionId: undefined,
      arbitrationCount: 1,
    })
    expect(() => loop.coordinate(review, decisionId, 42, 's', 'confirm', 'Old')).toThrow()
    const unchanged = ledger
    const next = await loop.run({ kind: 'decision', review, decision: unchanged }, realCompare)
    expect(next).toMatchObject({ phase: 'operator', authority: 'coordinator', arbitrationCount: 1 })
    if (next.phase !== 'operator' || next.decisionId === undefined) throw new Error('Expected proposal')
    expect(next.decisionId).not.toBe(decisionId)
    expect(new ReviewLoop(journal, 'tree-a', () => sessionGrant).status()).toMatchObject({
      arbitrationCount: 1,
      analyzedDecisionId: decisionId,
    })
    expect(loop.coordinate(review, next.decisionId, 42, 's', 'confirm', 'Proceed').phase).toBe('correction')
  })

  it.each(['scope', 'criteria', 'risk'] as const)(
    'holds a post-analysis %s change for the operator and replays its evidence',
    async (kind) => {
      for (const action of ['confirm', 'keep'] as const) {
        const journal = new MemoryJournal()
        const loop = granted(journal)
        const { review, decisionId } = await extensionHold(loop)
        loop.coordinate(review, decisionId, 42, 's', 'analyze', 'Trace callers')
        const decision: Decision = { ...design, action: 'Change the purchase workflow', kind }
        const proposal = await loop.run({ kind: 'decision', review, decision }, realCompare)
        expect(proposal).toMatchObject({
          phase: 'operator',
          authority: 'operator',
          arbitrationCount: 1,
          analysisRequired: false,
          decision: { kind },
        })
        if (proposal.phase !== 'operator' || proposal.decisionId === undefined) throw new Error('Expected proposal')
        expect(proposal.decisionId).not.toBe(decisionId)
        expect(new ReviewLoop(journal, 'tree-a', () => sessionGrant).status()).toMatchObject({
          phase: 'operator',
          authority: 'operator',
          arbitrationCount: 1,
          decision: { kind },
        })
        const replyId = proposal.decisionId
        for (const coordinatorAction of ['confirm', 'stop'] as const)
          expect(() => loop.coordinate(review, replyId, 42, 's', coordinatorAction, 'Proceed')).toThrow()
        expect(answer(loop, review, action).phase).toBe(action === 'confirm' ? 'correction' : 'diagnosis')
      }
    },
  )

  it('rejects a post-analysis mandate change missing evidence during replay', async () => {
    const journal = new MemoryJournal()
    const loop = granted(journal)
    const { review, decisionId } = await extensionHold(loop)
    loop.coordinate(review, decisionId, 42, 's', 'analyze', 'Trace callers')
    journal.append(journal.lastId(), 'tree-a', {
      kind: 'decision',
      review,
      decision: { ...detailed, impact: { ...detailed.impact, kind: 'scope' as const } },
    })
    expect(() => new ReviewLoop(journal, 'tree-a').status()).toThrow(
      'Analysis requires a design review with code smell and callers',
    )
    expect(() => pendingReviews(journal.read())).toThrow()
  })

  it('keeps a past-extension hold with the operator even when the session grant is live', async () => {
    const journal = new MemoryJournal()
    const loop = granted(journal)
    const { review } = await extensionHold(loop)
    expect(loop.status()).toMatchObject({ authority: 'coordinator', arbitrationCount: 1 })
    expect(answer(loop, review, 'confirm').phase).toBe('correction')
    const later = await begin(loop, candidate(1, 'c', 'S'))
    await block(loop, later, 'c', [first])
    const proposal = await loop.run(
      { kind: 'decision', review: later, decision: { ...design, action: 'Centralize purchase execution' } },
      realCompare,
    )
    expect(proposal).toMatchObject({
      authority: 'operator',
      arbitrationCount: 2,
      arbitrationChain: true,
      analysisRequired: false,
    })
    if (proposal.phase !== 'operator' || proposal.decisionId === undefined) throw new Error('Expected proposal')
    const laterId = proposal.decisionId
    expect(() => loop.coordinate(later, laterId, 42, 's', 'analyze', 'Trace callers')).toThrow()
    expect(new ReviewLoop(journal, 'tree-a', () => sessionGrant).status()).toMatchObject({
      authority: 'operator',
      arbitrationCount: 2,
      analysisRequired: false,
    })
  })

  it('counts a coordinator revision and returns the replacement to the operator', async () => {
    const journal = new MemoryJournal()
    const loop = granted(journal)
    const firstReview = await openOpted(loop, 1, 'a')
    await block(loop, firstReview, 'a', [first])
    await loop.run({ kind: 'decision', review: firstReview, decision: design }, realCompare)
    expect(loop.status()).toMatchObject({ arbitrationCount: 0, arbitrationChain: false, phase: 'correction' })
    const review = await begin(loop, candidate(1, 'b', 'S'))
    await block(loop, review, 'b', [first])
    const proposal = await loop.run(
      { kind: 'decision', review, decision: { ...design, action: 'Serialize charges through the purchase ledger' } },
      realCompare,
    )
    if (proposal.phase !== 'operator' || proposal.decisionId === undefined) throw new Error('Expected proposal')
    loop.coordinate(review, proposal.decisionId, 42, 's', 'revise', 'Use another plan')
    const next = await loop.run(
      {
        kind: 'decision',
        review,
        decision: { ...design, action: 'Move ownership into the ledger' },
      },
      realCompare,
    )
    expect(next).toMatchObject({
      authority: 'operator',
      arbitrationCount: 2,
      arbitrationChain: true,
      analysisRequired: false,
      previousArbitration: {
        review,
        decisionId: proposal.decisionId,
        plan: 'Serialize charges through the purchase ledger',
      },
    })
    if (next.phase !== 'operator' || next.decisionId === undefined) throw new Error('Expected proposal')
    const nextId = next.decisionId
    expect(() => loop.coordinate(review, nextId, 42, 's', 'analyze', 'Trace callers')).toThrow()
    expect(pendingReviews(journal.read(), () => sessionGrant)).toMatchObject([
      { authority: 'operator', arbitrationCount: 2, analysisRequired: false },
    ])
    expect(answer(loop, review, 'confirm').phase).toBe('correction')
  })

  it('holds a criteria cut for the operator after a live coordinator revises a technical plan', async () => {
    const loop = granted(new MemoryJournal())
    const { review, decisionId } = await extensionHold(loop)
    expect(loop.coordinate(review, decisionId, 42, 's', 'revise', 'Cut the export').phase).toBe('diagnosis')
    await expect(
      loop.run(
        {
          kind: 'decision',
          review,
          decision: { ...ledger, action: '  SERIALIZE   charges through the purchase ledger  ' },
        },
        realCompare,
      ),
    ).rejects.toThrow('different plan')
    const cut = { ...design, kind: 'criteria' as const, action: 'Drop the CSV export from this PR' }
    const held = await loop.run({ kind: 'decision', review, decision: cut }, realCompare, 'author')
    expect(held).toMatchObject({ phase: 'operator', authority: 'operator', decision: cut })
    if (held.phase !== 'operator' || held.decisionId === undefined) throw new Error('Expected criteria hold')
    const replacementId = held.decisionId
    for (const action of ['confirm', 'revise', 'stop'] as const)
      expect(() => loop.coordinate(review, replacementId, 42, 's', action, 'Proceed')).toThrow()
    expect(loop.coordinate(review, replacementId, 42, 's', 'analyze', 'Remove only the export').phase).toBe('diagnosis')
    const reply = await loop.run({ kind: 'decision', review, decision: cut }, realCompare, 'author')
    expect(reply).toMatchObject({ phase: 'operator', authority: 'operator', analysisRequired: false })
    expect(loop.approved(1, sha('b'))).toBe(false)
  })

  it('lets a live grant revise only a later risk claim, then keeps the technical hold with the operator', async () => {
    const journal = new MemoryJournal()
    const loop = granted(journal)
    const { review, decisionId } = await extensionHold(loop)
    expect(loop.coordinate(review, decisionId, 42, 's', 'confirm', 'Proceed').phase).toBe('correction')
    const later = await begin(loop, candidate(1, 'c', 'S'))
    await block(loop, later, 'c', [first])
    const risk = await loop.run(
      {
        kind: 'decision',
        review: later,
        decision: { ...design, action: 'Use an external payment processor', kind: 'risk' as const },
      },
      realCompare,
      'author',
    )
    expect(risk).toMatchObject({
      arbitrationCount: 2,
      reviewRiskOnly: true,
      analysisRequired: true,
      authority: 'operator',
    })
    if (risk.phase !== 'operator' || risk.decisionId === undefined) throw new Error('Expected risk proposal')
    const riskId = risk.decisionId
    expect(() => loop.coordinate(later, riskId, 42, 's', 'revise', 'Stay within the mandate')).toThrow('Analyze')
    loop.coordinate(later, riskId, 42, 's', 'analyze', 'Check whether current callers need a new processor')
    const reply = await loop.run(
      { kind: 'decision', review: later, decision: { ...design, action: 'Use an external processor', kind: 'risk' } },
      realCompare,
      'author',
    )
    if (reply.phase !== 'operator' || !reply.decisionId) throw new Error('Expected risk reply')
    expect(loop.coordinate(later, reply.decisionId, 42, 's', 'revise', 'Stay within the mandate').phase).toBe(
      'diagnosis',
    )
    const technical = await loop.run(
      {
        kind: 'decision',
        review: later,
        decision: { ...design, action: 'Centralize purchase execution' },
      },
      realCompare,
    )
    expect(technical).toMatchObject({
      arbitrationCount: 3,
      arbitrationChain: true,
      analysisRequired: false,
      authority: 'operator',
    })
    if (technical.phase !== 'operator' || technical.decisionId === undefined) throw new Error('Expected proposal')
    const technicalId = technical.decisionId
    expect(() => loop.coordinate(later, technicalId, 42, 's', 'analyze', 'Trace callers')).toThrow()
    expect(loop.operator(later, 'confirm', technical.decisionId).phase).toBe('correction')
  })

  it('requires analysis on the extension after an earlier recurring hold', async () => {
    const journal = new MemoryJournal()
    const loop = granted(journal)
    const prior = await openOpted(loop, 1, 'a', { tier: 'M' })
    await block(loop, prior, 'a', [first])
    const matched = await begin(loop, candidate(1, 'b', 'M'))
    await block(loop, matched, 'b', [first])
    const firstHold = await loop.run({ kind: 'decision', review: matched, decision: design }, realCompare)
    expect(firstHold).toMatchObject({
      phase: 'operator',
      authority: 'coordinator',
      arbitrationCount: 1,
      analysisRequired: false,
    })
    if (firstHold.phase !== 'operator' || firstHold.decisionId === undefined) throw new Error('Expected proposal')
    loop.coordinate(matched, firstHold.decisionId, 42, 's', 'confirm', 'Proceed')
    const review = await begin(loop, candidate(1, 'c', 'M'))
    await block(loop, review, 'c', [first])
    const proposal = await loop.run({ kind: 'decision', review, decision: ledger }, realCompare)
    expect(proposal).toMatchObject({
      authority: 'coordinator',
      arbitrationCount: 2,
      arbitrationChain: true,
      analysisRequired: true,
    })
    expect(pendingReviews(journal.read(), () => sessionGrant)).toMatchObject([
      { arbitrationCount: 2, arbitrationChain: true, analysisRequired: true },
    ])
    if (proposal.phase !== 'operator' || proposal.decisionId === undefined) throw new Error('Expected proposal')
    expect(loop.coordinate(review, proposal.decisionId, 42, 's', 'analyze', 'Trace callers')).toMatchObject({
      phase: 'diagnosis',
      coordinatorAction: 'analyze',
    })
    const reply = await loop.run({ kind: 'decision', review, decision: ledger }, realCompare)
    expect(reply).toMatchObject({ arbitrationCount: 2, analysisRequired: false, authority: 'coordinator' })
    if (reply.phase !== 'operator' || reply.decisionId === undefined) throw new Error('Expected analysis reply')
    expect(loop.coordinate(review, reply.decisionId, 42, 's', 'stop', 'Stop')).toMatchObject({ phase: 'stopped' })
    expect(new ReviewLoop(journal, 'tree-a', () => sessionGrant).status()).toMatchObject({
      arbitrationCount: 0,
      arbitrationChain: false,
      analysisRequired: false,
    })
  })

  it('leaves an automatic bounded launcher with the operator and still replays its historical answers', async () => {
    const journal = new MemoryJournal()
    const loop = new ReviewLoop(journal, 'tree-a')
    const firstReview = await begin(loop, {
      ...candidate(1, 'a', 'S'),
      budget: 'bounded',
      coordinator: 7,
      coordinatorSession: 'launch',
    })
    await block(loop, firstReview, 'a', [first])
    await loop.run({ kind: 'decision', review: firstReview, decision: design }, realCompare)
    const review = await begin(loop, candidate(1, 'b', 'S'))
    await block(loop, review, 'b', [first])
    const proposal = await loop.run(
      {
        kind: 'decision',
        review,
        decision: { ...design, action: 'Serialize charges through the purchase ledger' },
      },
      realCompare,
    )
    if (proposal.phase !== 'operator' || proposal.decisionId === undefined) throw new Error('Expected proposal')
    expect(proposal).toMatchObject({ authority: 'operator', coordinator: 7 })
    const id = proposal.decisionId
    expect(() => loop.coordinate(review, id, 7, 'launch', 'analyze', 'Inspect callers')).toThrow()
    expect(() => loop.coordinate(review, id, 7, 'launch', 'confirm', 'Proceed')).toThrow()
    journal.append(journal.lastId(), 'tree-a', {
      kind: 'coordinator',
      review,
      decisionId: id,
      coordinator: 7,
      session: 'launch',
      action: 'analyze',
      feedback: 'Inspect callers',
    })
    expect(new ReviewLoop(journal, 'tree-a').status()).toMatchObject({
      phase: 'diagnosis',
      coordinatorAction: 'analyze',
      coordinatorFeedback: 'Inspect callers',
    })
    const recorded = journal.append(journal.lastId(), 'tree-a', {
      kind: 'decision',
      review,
      decision: { ...detailed, plan: 'Serialize charges through the purchase ledger', designReview: analysis },
    })
    journal.append(journal.lastId(), 'tree-a', {
      kind: 'coordinator',
      review,
      decisionId: recorded.id,
      coordinator: 7,
      session: 'launch',
      action: 'confirm',
      feedback: 'Proceed',
    })
    expect(new ReviewLoop(journal, 'tree-a').status()).toMatchObject({
      phase: 'correction',
      coordinatorConfirmed: true,
      budget: 'bounded',
    })
  })
})

describe('explicit review delegation', () => {
  it('requires the live session target, the pending vote and guidance', async () => {
    const journal = new MemoryJournal()
    const loop = granted(journal)
    const { review, decisionId } = await extensionHold(loop)
    expect(delegationTargets(journal.read(), () => sessionGrant)[0]).toMatchObject({
      delegationId: 100,
      delegate: 42,
      delegateSession: 's',
    })
    expect(pendingReviews(journal.read(), () => sessionGrant)).toMatchObject([
      { authority: 'coordinator', coordinator: 42, coordinatorSession: 's', delegationId: 100 },
    ])
    expect(() => loop.coordinate(review, decisionId, 42, 's', 'confirm')).toThrow()
    expect(() => loop.coordinate(review, decisionId, 42, 's', 'confirm', ' '.repeat(2))).toThrow()
    expect(() => loop.coordinate(review, decisionId, 42, 's', 'confirm', 'x'.repeat(601))).toThrow()
    expect(() => loop.coordinate(review, decisionId, 43, 's', 'confirm', 'Proceed')).toThrow()
    expect(() => loop.coordinate(review, decisionId, 42, 'other-session', 'confirm', 'Proceed')).toThrow()
    expect(() => loop.coordinate(review, decisionId + 1, 42, 's', 'confirm', 'Proceed')).toThrow()
    expect(loop.coordinate(review, decisionId, 42, 's', 'confirm', 'Proceed')).toMatchObject({
      phase: 'correction',
      coordinatorAction: 'confirm',
      coordinatorConfirmed: true,
      coordinatorFeedback: 'Proceed',
    })
    expect(() => loop.coordinate(review, decisionId, 42, 's', 'confirm', 'Proceed')).toThrow()
  })

  it('lets a revision surface a new risk but never lets the coordinator accept it', async () => {
    const loop = granted(new MemoryJournal())
    const { review, decisionId } = await extensionHold(loop)
    loop.coordinate(review, decisionId, 42, 's', 'revise', 'Use a single owner')
    const risk = { ...design, kind: 'risk' as const, action: 'Send purchases to an external payment processor' }
    const held = await loop.run({ kind: 'decision', review, decision: risk }, realCompare)
    expect(held).toMatchObject({ phase: 'operator', authority: 'operator', reviewRiskOnly: true, decision: risk })
    if (held.phase !== 'operator' || held.decisionId === undefined) throw new Error('Expected risk hold')
    const replacementId = held.decisionId
    expect(() => loop.coordinate(review, replacementId, 42, 's', 'confirm', 'Proceed')).toThrow()
    expect(loop.gate()).toMatchObject({ phase: 'operator', decisionId: replacementId })
  })

  it('revises without extending the mandate and leaves the replacement with the operator', async () => {
    const journal = new MemoryJournal()
    const loop = granted(journal)
    const { review, decisionId } = await extensionHold(loop)
    expect(loop.coordinate(review, decisionId, 42, 's', 'revise', 'Use a single owner')).toMatchObject({
      phase: 'diagnosis',
      rejectedDecisionId: decisionId,
      coordinatorAction: 'revise',
      coordinatorFeedback: 'Use a single owner',
      operatorFeedback: undefined,
    })
    await expect(
      loop.run(
        {
          kind: 'decision',
          review,
          decision: {
            ...design,
            action: 'Serialize charges through the purchase ledger',
          },
        },
        realCompare,
      ),
    ).rejects.toThrow('different plan')
    const next = await loop.run(
      {
        kind: 'decision',
        review,
        decision: { ...design, action: 'Move the invariant into the purchase ledger' },
      },
      realCompare,
    )
    expect(next).toMatchObject({
      phase: 'operator',
      authority: 'operator',
      coordinatorFeedback: undefined,
      coordinatorAction: undefined,
    })
    if (next.phase !== 'operator' || next.decisionId === undefined) throw new Error('Expected replacement proposal')
    const replacementId = next.decisionId
    expect(() => loop.coordinate(review, replacementId, 42, 's', 'stop', 'Do not proceed')).toThrow()
    expect(loop.operator(review, 'stop', next.decisionId).phase).toBe('stopped')
  })

  it('excludes an opted-in review only while its session grant is live, and the mask survives replay', async () => {
    const journal = new MemoryJournal()
    const loop = granted(journal)
    const { review, decisionId } = await extensionHold(loop)
    expect(() => loop.exclude(1, review, 99)).toThrow()
    expect(() => loop.exclude(1, review + 1, 100)).toThrow()
    expect(() => new ReviewLoop(journal, 'tree-a', () => undefined).exclude(1, review, 100)).toThrow()
    expect(() => new ReviewLoop(journal, 'tree-a', () => ({ id: 100, autonomy: 5 })).exclude(1, review, 100)).toThrow()
    loop.exclude(1, review, 100)
    expect(journal.read().at(-1)?.event).toMatchObject({
      kind: 'delegation',
      review,
      pr: 1,
      expectedDelegationId: 100,
      blockGrant: { id: 100, target: sessionTarget, autonomy: 5 },
    })
    expect(journal.read().at(-1)?.event).not.toHaveProperty('target')
    expect(delegationTargets(journal.read(), () => sessionGrant)[0]).toMatchObject({
      delegationId: undefined,
      delegate: undefined,
    })
    expect(loop.status()).toMatchObject({ authority: 'operator', delegationId: undefined })
    expect(() => loop.coordinate(review, decisionId, 42, 's', 'confirm', 'Proceed')).toThrow()
    expect(() => loop.exclude(1, review, 100)).toThrow()
    expect(new ReviewLoop(journal, 'tree-a', () => sessionGrant).status()).toMatchObject({
      authority: 'operator',
      delegationId: undefined,
    })
    expect(answer(loop, review, 'stop').phase).toBe('stopped')
    const successor = await begin(loop, candidate(1, 'c', 'S'))
    expect(successor).toBeGreaterThan(review)
    const successorStatus = loop.status()
    if (successorStatus.phase === 'idle') throw new Error('Expected review status')
    expect(successorStatus).toMatchObject({ autonomy: { id: 5, standalone: false }, authority: 'operator' })
    expect(loop.operator(successor, 'stop', successorStatus.decisionId).phase).toBe('stopped')
    const linked = await begin(loop, {
      ...candidate(2, 'd', 'S'),
      from: 1,
      prerequisite: true,
      budget: 'bounded',
      launch: sessionLaunch,
      autonomy: { id: 5, standalone: false },
      coordinator: 7,
      coordinatorSession: 'launch',
    })
    const linkedStatus = loop.status()
    if (linkedStatus.phase === 'idle') throw new Error('Expected review status')
    expect(linkedStatus.autonomy).toBeUndefined()
    expect(delegationTargets(journal.read(), () => sessionGrant).find((item) => item.pr === 2)).toMatchObject({
      review: linked,
      delegationId: undefined,
      delegate: undefined,
    })
    await block(loop, linked, 'd', [first])
    const linkedDecision = await loop.run(
      { kind: 'decision', review: linked, decision: { ...design, action: 'Keep one charge on the linked PR' } },
      realCompare,
    )
    if (linkedDecision.phase === 'operator' && linkedDecision.decisionId !== undefined)
      loop.operator(linked, 'confirm', linkedDecision.decisionId)
    const extension = await begin(loop, candidate(2, 'e', 'S'))
    await block(loop, extension, 'e', [first])
    const held = await loop.run(
      {
        kind: 'decision',
        review: extension,
        decision: { ...design, action: 'Charge once from the linked ledger' },
      },
      realCompare,
    )
    expect(held).toMatchObject({ authority: 'operator', coordinator: 7 })
    if (held.phase !== 'operator' || held.decisionId === undefined) throw new Error('Expected hold')
    const heldId = held.decisionId
    expect(() => loop.coordinate(extension, heldId, 7, 'launch', 'confirm', 'Proceed')).toThrow()
    expect(new ReviewLoop(journal, 'tree-a', () => sessionGrant).status()).toMatchObject({
      review: extension,
      authority: 'operator',
      delegationId: undefined,
    })
  })

  it('does not reopen a confirmed correction when the PR is excluded', async () => {
    const journal = new MemoryJournal()
    const loop = granted(journal)
    const review = await openOpted(loop, 1, 'a')
    await block(loop, review, 'a', [first])
    await loop.run({ kind: 'decision', review, decision: design }, realCompare)
    expect(loop.status().phase).toBe('correction')
    loop.exclude(1, review, 100)
    expect(loop.status().phase).toBe('correction')
    expect(new ReviewLoop(journal, 'tree-a', () => sessionGrant).status().phase).toBe('correction')
  })

  it('keeps scope, criteria and risk decisions with the operator even under a live grant', async () => {
    for (const kind of ['scope', 'criteria', 'risk'] as const) {
      const journal = new MemoryJournal()
      const loop = granted(journal)
      const review = await openOpted(loop, 1, 'a')
      await block(loop, review, 'a', [first])
      const proposal = await loop.run({ kind: 'decision', review, decision: { ...design, kind } }, realCompare)
      expect(proposal).toMatchObject({ authority: 'operator' })
      if (proposal.phase !== 'operator' || proposal.decisionId === undefined) throw new Error('Expected proposal')
      const proposalId = proposal.decisionId
      expect(() => loop.coordinate(review, proposalId, 42, 's', 'confirm', 'Proceed')).toThrow()
      expect(loop.operator(review, 'confirm', proposal.decisionId).phase).toBe('correction')
    }
  })

  it('allows a later technical decision after the human rejects a mandate change', async () => {
    const journal = new MemoryJournal()
    const loop = new ReviewLoop(journal, 'tree-a')
    const { review, decisionId } = await exhausted(loop)
    expect(answer(loop, review, 'confirm').phase).toBe('correction')
    const exception = await loop.run(
      {
        kind: 'decision',
        review,
        decision: { ...design, action: 'Expand purchase scope', kind: 'scope' as const },
      },
      realCompare,
    )
    if (exception.phase !== 'operator' || exception.decisionId === undefined) throw new Error('Expected exception')
    expect(exception.authority).toBe('operator')
    loop.operator(review, 'keep', exception.decisionId)
    await expect(
      loop.run({ kind: 'decision', review, decision: { ...design, action: 'Expand purchase scope' } }, realCompare),
    ).rejects.toThrow('different plan')
    const technical = await loop.run(
      { kind: 'decision', review, decision: { ...design, action: 'Enforce uniqueness in the purchase ledger' } },
      realCompare,
    )
    if (technical.phase !== 'operator' || technical.decisionId === undefined)
      throw new Error('Expected technical decision')
    expect(technical.authority).toBe('operator')
    expect(technical.decisionId).not.toBe(decisionId)
    expect(loop.operator(review, 'confirm', technical.decisionId).phase).toBe('correction')
  })
})

describe('review loop', () => {
  it('rejects an old submission, an integration kind, a missing field and a blank field', async () => {
    const journal = new MemoryJournal()
    const loop = new ReviewLoop(journal, 'tree-a')
    const review = await begin(loop, candidate(1, 'a', 'S'))
    await block(loop, review, 'a', [first])
    const before = journal.read()
    const rejected = 'Submit exactly kind (technical, scope, criteria or risk), problem, action, cost and check'
    for (const decision of [
      detailed,
      { ...design, kind: 'integration' as const },
      { kind: 'technical', action: design.action, cost: design.cost, check: design.check },
      { ...design, problem: ' ' },
    ] as Decision[]) {
      await expect(loop.run({ kind: 'decision', review, decision }, realCompare)).rejects.toThrow(rejected)
      expect(journal.read()).toEqual(before)
    }
    expect(await loop.run({ kind: 'decision', review, decision: design }, realCompare)).toMatchObject({
      phase: 'correction',
      decision: design,
    })
  })

  it('replays a 22-field decision and a 0.2 scope decision with their recorded authority', async () => {
    const journal = new MemoryJournal()
    const technical: ReviewEvent[] = [
      { kind: 'begin', stream: 'checkout', pr: 1, sha: sha('a'), tier: 'S' },
      { kind: 'verdict', review: 1, verdict: 'block', findings: [first] },
      { kind: 'compared', review: 1, matches: [] },
      { kind: 'decision', review: 1, decision: detailed },
    ]
    for (const event of technical) journal.append(journal.lastId(), 'tree-a', event)
    expect(new ReviewLoop(journal, 'tree-a').status()).toMatchObject({
      phase: 'correction',
      authority: 'operator',
      decision: detailed,
    })
    const scope: ReviewEvent[] = [
      { kind: 'begin', stream: 'billing', pr: 2, sha: sha('b'), tier: 'S' },
      { kind: 'verdict', review: 5, verdict: 'block', findings: [first] },
      { kind: 'compared', review: 5, matches: [] },
      { kind: 'decision', review: 5, decision: scopeFlag },
    ]
    for (const event of scope) journal.append(journal.lastId(), 'tree-b', event)
    expect(new ReviewLoop(journal, 'tree-b').status()).toMatchObject({
      phase: 'operator',
      authority: 'operator',
      decision: scopeFlag,
    })
    expect(new ReviewLoop(journal, 'tree-a').status()).toMatchObject({
      phase: 'correction',
      authority: 'operator',
      decision: detailed,
    })
  })

  it('needs a decider when any invariant on the review matches', async () => {
    const journal = new MemoryJournal()
    const loop = granted(journal)
    const prior = await openOpted(loop, 1, 'a', { tier: 'L' })
    await block(loop, prior, 'a', [first])
    const review = await begin(loop, candidate(1, 'b', 'L'))
    expect(await block(loop, review, 'b', [first])).toMatchObject({
      phase: 'diagnosis',
      matches: [{ axis: 'invariant' }],
      blocks: 2,
      limit: 3,
    })
    const held = await loop.run({ kind: 'decision', review, decision: design }, realCompare)
    expect(held).toMatchObject({
      phase: 'operator',
      authority: 'coordinator',
      arbitration: { actor: 'coordinator' },
    })
    expect(held.phase === 'operator' && held.arbitration?.actor).not.toBe('local')
  })

  it('replays an old matched correction and still rejects that plan after restart', async () => {
    const journal = new MemoryJournal()
    const loop = new ReviewLoop(journal, 'tree-a')
    const firstReview = await begin(loop, candidate(1, 'a', 'L'))
    await block(loop, firstReview, 'a', [first])
    journal.append(journal.lastId(), 'tree-a', { kind: 'decision', review: firstReview, decision: detailed })
    const resumed = new ReviewLoop(journal, 'tree-a')
    expect(resumed.status()).toMatchObject({ phase: 'correction', decision: detailed })
    const review = await begin(resumed, candidate(1, 'b', 'L'))
    expect(await block(resumed, review, 'b', [first])).toMatchObject({
      phase: 'diagnosis',
      blocks: 2,
      limit: 3,
      cause: 'recurrence',
    })
    const before = journal.read()
    await expect(
      resumed.run(
        {
          kind: 'decision',
          review,
          decision: { ...design, action: '  PERSIST  A unique purchase KEY before charging  ' },
        },
        realCompare,
      ),
    ).rejects.toThrow('matched finding')
    expect(journal.read()).toEqual(before)
    const fresh = ledger
    expect(await resumed.run({ kind: 'decision', review, decision: fresh }, realCompare)).toMatchObject({
      phase: 'correction',
      blocks: 2,
      decision: fresh,
    })
  })

  it('rejects all failed plans in a replacement PR chain after restart', async () => {
    const journal = new MemoryJournal()
    const loop = new ReviewLoop(journal, 'tree-a')
    const original = await begin(loop, candidate(1, 'a', 'S'))
    await block(loop, original, 'a', [first])
    const firstPlan = await loop.run({ kind: 'decision', review: original, decision: design }, realCompare)
    expect(firstPlan).toMatchObject({ phase: 'correction' })
    if (firstPlan.phase === 'idle') throw new Error('Expected a decision')

    // A five-field plan counts as applied only through its receipt.
    const replacement = await begin(loop, { ...candidate(2, 'b', 'S'), from: 1, appliedDecision: firstPlan.decisionId })
    await block(loop, replacement, 'b', [first])
    const alternative = { ...design, action: 'Serialize charges through the purchase ledger' }
    const secondPlan = await loop.run({ kind: 'decision', review: replacement, decision: alternative }, realCompare)
    expect(secondPlan).toMatchObject({ phase: 'correction' })
    if (secondPlan.phase === 'idle') throw new Error('Expected a decision')

    const third = await begin(loop, { ...candidate(3, 'c', 'S'), from: 2, appliedDecision: secondPlan.decisionId })
    expect(await block(loop, third, 'c', [first])).toMatchObject({
      phase: 'diagnosis',
      matches: [{ review: replacement }],
    })
    const resumed = new ReviewLoop(journal, 'tree-a')
    const before = journal.read()
    for (const plan of [
      '  PERSIST  A unique purchase KEY before charging  ',
      '  SERIALIZE charges  through the PURCHASE ledger ',
    ]) {
      await expect(
        resumed.run({ kind: 'decision', review: third, decision: { ...design, action: plan } }, realCompare),
      ).rejects.toThrow()
      expect(resumed.gate()).toMatchObject({ review: third, phase: 'diagnosis' })
      expect(pendingReviews(journal.read())).toEqual([])
      expect(journal.read()).toEqual(before)
    }
  })

  it('allows the same plan when a parallel blocker was reviewed before that correction was authorized', async () => {
    const journal = new MemoryJournal()
    const left = new ReviewLoop(journal, 'tree-a')
    const right = new ReviewLoop(journal, 'tree-b')
    const firstReview = await begin(left, candidate(1, 'a', 'S'))
    const secondReview = await begin(right, candidate(2, 'b', 'S'))
    await block(left, firstReview, 'a', [first])
    expect(await block(right, secondReview, 'b', [first])).toMatchObject({
      phase: 'diagnosis',
      matches: [{ review: firstReview }],
    })
    expect(await left.run({ kind: 'decision', review: firstReview, decision: design }, realCompare)).toMatchObject({
      phase: 'correction',
    })
    expect(await right.run({ kind: 'decision', review: secondReview, decision: design }, realCompare)).toMatchObject({
      phase: 'correction',
      decision: design,
    })
  })

  it('does not carry a failed plan across unrelated findings on an intermediate review', async () => {
    const journal = new MemoryJournal()
    const loop = new ReviewLoop(journal, 'tree-a')
    const original = await begin(loop, candidate(1, 'a', 'S'))
    await block(loop, original, 'a', [first])
    await loop.run({ kind: 'decision', review: original, decision: design }, realCompare)

    const replacement = await begin(loop, { ...candidate(2, 'b', 'S'), from: 1 })
    await block(loop, replacement, 'b', [first, second])
    const alternative = { ...design, action: 'Serialize charges through the purchase ledger' }
    await loop.run({ kind: 'decision', review: replacement, decision: alternative }, realCompare)

    const third = await begin(loop, { ...candidate(3, 'c', 'S'), from: 2 })
    expect(await block(loop, third, 'c', [second])).toMatchObject({
      phase: 'diagnosis',
      matches: [{ review: replacement, previous: 1 }],
    })
    expect(await loop.run({ kind: 'decision', review: third, decision: design }, realCompare)).toMatchObject({
      phase: 'correction',
      decision: design,
    })
  })

  it('allows the predecessor plan on an unchanged SHA despite a sibling witness', async () => {
    const journal = new MemoryJournal()
    const source = new ReviewLoop(journal, 'tree-a')
    const sibling = new ReviewLoop(journal, 'tree-b')
    const original = await begin(source, candidate(1, 'a', 'S'))
    await block(source, original, 'a', [first])
    expect(await source.run({ kind: 'decision', review: original, decision: design }, realCompare)).toMatchObject({
      phase: 'correction',
    })

    const parallel = await begin(sibling, candidate(2, 'b', 'S'))
    expect(await block(sibling, parallel, 'b', [first])).toMatchObject({
      phase: 'diagnosis',
      matches: [{ review: original }],
    })
    const split = await begin(source, { ...candidate(3, 'a', 'S'), from: 1 })
    expect(await block(source, split, 'a', [first])).toMatchObject({
      phase: 'diagnosis',
      matches: [{ review: parallel }],
    })
    expect(await source.run({ kind: 'decision', review: split, decision: design }, realCompare)).toMatchObject({
      phase: 'correction',
      decision: design,
    })
  })

  it('does not reopen a stopped review when a direct plan comparison finishes late', async () => {
    const loop = new ReviewLoop(new MemoryJournal(), 'tree-a')
    const original = await begin(loop, candidate(1, 'a', 'S'))
    await block(loop, original, 'a', [first])
    await loop.run({ kind: 'decision', review: original, decision: design }, realCompare)
    const correction = await begin(loop, { ...candidate(2, 'b', 'S'), from: 1 })
    await block(loop, correction, 'b', [first, second])
    await loop.run(
      { kind: 'decision', review: correction, decision: { ...design, action: 'Serialize purchases' } },
      realCompare,
    )
    const review = await begin(loop, candidate(3, 'c', 'S'))
    await block(loop, review, 'c', [second])
    const { promise, resolve } = Promise.withResolvers<Match[]>()
    const result = loop.run({ kind: 'decision', review, decision: design }, () => promise)
    answer(loop, review, 'stop')
    resolve([])
    await expect(result).rejects.toThrow('state changed')
    expect(loop.status()).toMatchObject({ phase: 'stopped', decision: undefined })
  })

  it('only compares correction plans from matched history, not unrelated blockers', async () => {
    const journal = new MemoryJournal()
    const loop = new ReviewLoop(journal, 'tree-a')
    const unrelated = await begin(loop, candidate(1, 'a', 'S'))
    await block(loop, unrelated, 'a', [second])
    await loop.run({ kind: 'decision', review: unrelated, decision: design }, realCompare)
    const matching = await begin(loop, candidate(2, 'b', 'L'))
    await block(loop, matching, 'b', [first])
    const review = await begin(loop, candidate(2, 'c', 'L'))
    await block(loop, review, 'c', [first])
    expect(await loop.run({ kind: 'decision', review, decision: design }, realCompare)).toMatchObject({
      phase: 'correction',
      cause: 'recurrence',
    })
  })

  it('finds multiple recurring findings across PRs even after an approval', async () => {
    const loop = new ReviewLoop(new MemoryJournal(), 'tree-a')
    const original = await begin(loop, candidate(1, 'a'))
    await block(loop, original, 'a', [first, second])
    const approved = await begin(loop, candidate(1, 'b'))
    await loop.run({ kind: 'verdict', review: approved, sha: sha('b'), verdict: 'approve', findings: [] }, realCompare)
    const next = await begin(loop, { ...candidate(2, 'c'), from: 1 })
    const result = await block(loop, next, 'c', [
      finding(first.invariant, 'new checkout', 'new mechanism'),
      finding('another invariant', second.surface, 'another mechanism'),
    ])
    expect(result.phase).toBe('diagnosis')
    if (!('matches' in result)) throw new Error('Expected review status')
    expect(result.matches).toMatchObject([
      { current: 0, review: original, previous: 0, axis: 'invariant', pr: 1, sha: sha('a'), finding: first },
      { current: 1, review: original, previous: 1, axis: 'surface', pr: 1, sha: sha('a'), finding: second },
    ])
    expect(result.stats).toMatchObject({ blocks: 2, recurrences: 1, crossPR: 1 })
  })

  it('rejects stale verdicts and duplicate reviews without consuming the active review', async () => {
    const loop = new ReviewLoop(new MemoryJournal(), 'tree-a')
    const review = await begin(loop, candidate(1, 'a'))
    await expect(block(loop, review, 'b', [first])).rejects.toThrow('pinned SHA')
    expect(loop.gate()).toMatchObject({ review, phase: 'reviewing', sha: sha('a') })
    await block(loop, review, 'a', [first])
    await expect(
      loop.run({ kind: 'verdict', review, sha: sha('a'), verdict: 'block', findings: [second] }, realCompare),
    ).rejects.toThrow('active review')
    await expect(begin(loop, candidate(1, 'a'))).rejects.toThrow('Already reviewed')
    expect(loop.status()).toMatchObject({ phase: 'correction', findings: [first] })
  })

  it('does not count the same SHA on parallel PRs as a recurrence', async () => {
    const journal = new MemoryJournal()
    const left = new ReviewLoop(journal, 'tree-a')
    const right = new ReviewLoop(journal, 'tree-b')
    const a = await begin(left, candidate(1, 'a'))
    const b = await begin(right, candidate(2, 'a'))
    await block(left, a, 'a', [first])
    const infer = vi.fn(async () => [])
    const result = await block(right, b, 'a', [first], infer)
    expect(infer).not.toHaveBeenCalled()
    expect(result).toMatchObject({ phase: 'correction', matches: [], stats: { recurrences: 0 } })
  })

  it.each([
    ['S', 1],
    ['M', 2],
    ['L', 3],
  ] as const)('grants one technical extension per %s PR, even across restarts', async (tier, limit) => {
    const journal = new MemoryJournal()
    const loop = new ReviewLoop(journal, 'tree-a')
    for (let n = 1; n <= limit; n++) {
      const digit = String(n)
      const review = await begin(loop, candidate(1, digit, tier))
      const result = await block(loop, review, digit, [first])
      expect(result).toMatchObject({ blocks: n, limit })
      if (n === 1 && n < limit) {
        expect(result.phase).toBe('correction')
        continue
      }
      expect(result.phase).toBe('diagnosis')
      expect(loop.gate()).toMatchObject({ review, phase: 'diagnosis' })
      const plan = { ...design, action: `Enforce purchase uniqueness at correction round ${n}` }
      expect(await loop.run({ kind: 'decision', review, decision: plan }, realCompare)).toMatchObject({
        phase: 'correction',
        stats: { operatorConfirmed: 0 },
      })
      expect(loop.gate()).toBeUndefined()
    }
    const resumed = new ReviewLoop(journal, 'tree-b')
    for (const digit of ['d', 'e']) {
      const review = await begin(resumed, candidate(1, digit, tier))
      const blocked = await block(resumed, review, digit, [second])
      expect(blocked.phase).toBe('diagnosis')
      const plan: Decision = { ...design, action: `Reserve stock with strategy ${digit}` }
      const result = await resumed.run({ kind: 'decision', review, decision: plan }, realCompare)
      expect(result.phase).toBe('operator')
      expect(() => answer(resumed, review, 'keep')).toThrow()
      await expect(begin(resumed, candidate(2, 'f'))).rejects.toThrow('pending review')
      expect(answer(resumed, review, 'confirm')).toMatchObject({ phase: 'correction', verdict: 'block' })
    }
    const final = await begin(resumed, candidate(1, 'f', tier))
    expect(
      await resumed.run(
        { kind: 'verdict', review: final, sha: sha('f'), verdict: 'approve', findings: [] },
        realCompare,
      ),
    ).toMatchObject({ phase: 'approved', stats: { blocks: limit + 2, operatorConfirmed: 2 } })
  })

  it('keeps a rejected change out of the next correction and its delta review', async () => {
    const journal = new MemoryJournal()
    const loop = new ReviewLoop(journal, 'tree-a')
    const review = await begin(loop, candidate(1, 'a', 'S'))
    expect(await block(loop, review, 'a', [first])).toMatchObject({ phase: 'diagnosis', matches: [] })
    const changed = {
      kind: 'decision',
      review,
      decision: { ...design, kind: 'scope' as const },
    } as const
    expect((await loop.run(changed, realCompare)).phase).toBe('operator')
    expect(answer(loop, review, 'keep')).toMatchObject({ phase: 'diagnosis', decision: undefined })
    const resumed = new ReviewLoop(journal, 'tree-a')
    expect(() => answer(loop, review, 'confirm')).toThrow()
    await expect(resumed.run(changed, realCompare)).rejects.toThrow()
    expect(resumed.gate()).toMatchObject({ review, phase: 'diagnosis' })
    const alternative = { ...design, action: 'Serialize submissions without changing the contract' }
    expect(await resumed.run({ kind: 'decision', review, decision: alternative }, realCompare)).toMatchObject({
      phase: 'correction',
      decision: alternative,
      stats: { operatorConfirmed: 0 },
    })
    await begin(resumed, candidate(1, 'b', 'S'))
    expect(resumed.status()).toMatchObject({ priorDecision: alternative })
  })

  it('returns an exit-gated technical plan through operator revise and holds the replacement', async () => {
    const journal = new MemoryJournal()
    const loop = granted(journal)
    const extension = await extensionHold(loop)
    expect(loop.coordinate(extension.review, extension.decisionId, 42, 's', 'confirm', 'Proceed').phase).toBe(
      'correction',
    )
    const review = await begin(loop, candidate(1, 'c', 'S'))
    await block(loop, review, 'c', [first])
    const pending = await loop.run(
      { kind: 'decision', review, decision: { ...design, action: 'Lock the purchase row before charging' } },
      realCompare,
    )
    expect(pending).toMatchObject({ phase: 'operator', authority: 'operator', exitGate: true })
    if (pending.phase !== 'operator' || pending.decisionId === undefined) throw new Error('Expected proposal')
    const decisionId = pending.decisionId
    expect(() => loop.operator(review, 'revise', decisionId)).toThrow()
    expect(() => loop.operator(review, 'keep', decisionId, 'Try another design')).toThrow('mandate')
    const before = journal.read()
    for (const invalid of ['', '  ', 'x'.repeat(601), null, 42]) {
      expect(() => loop.operator(review, 'revise', decisionId, invalid as string)).toThrow()
    }
    expect(journal.read()).toEqual(before)
    expect(loop.operator(review, 'revise', decisionId, '  Try another design  ')).toMatchObject({
      phase: 'diagnosis',
      operator: 'revise',
      operatorFeedback: 'Try another design',
      rejectedDecisionId: decisionId,
      decision: undefined,
      exitGate: true,
      stats: { operatorConfirmed: 0 },
    })
    expect(loop.approved(1, sha('c'))).toBe(false)
    expect(proposalHistory(journal.read())).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          decisionId,
          outcome: 'revised',
          responder: 'operator',
          feedback: 'Try another design',
        }),
      ]),
    )
    expect(proposalHistory(journal.read()).find((item) => item.decisionId === decisionId)?.outcome).not.toBe('kept')
    const restored = new ReviewLoop(journal, 'tree-a', () => sessionGrant)
    expect(restored.status()).toMatchObject({
      phase: 'diagnosis',
      operator: 'revise',
      operatorFeedback: 'Try another design',
      rejectedDecisionId: decisionId,
    })
    await expect(
      restored.run(
        {
          kind: 'decision',
          review,
          decision: { ...design, action: '  LOCK   the purchase row before charging  ' },
        },
        realCompare,
      ),
    ).rejects.toThrow('different plan')
    const scope = { ...design, kind: 'scope' as const, action: 'Drop the CSV export from this PR' }
    const held = await restored.run({ kind: 'decision', review, decision: scope }, realCompare)
    expect(held).toMatchObject({
      phase: 'operator',
      authority: 'operator',
      decision: scope,
      operatorFeedback: undefined,
    })
    if (held.phase !== 'operator' || held.decisionId === undefined) throw new Error('Expected scope hold')
    const replacementId = held.decisionId
    expect(replacementId).not.toBe(decisionId)
    expect(() => restored.operator(review, 'confirm', decisionId, 'stale')).toThrow('proposal')
    expect(() => restored.coordinate(review, replacementId, 42, 's', 'confirm', 'Proceed')).toThrow()
    expect(() => restored.coordinate(review, decisionId, 42, 's', 'confirm', 'Proceed')).toThrow()
    expect(journal.read()).toContainEqual(
      expect.objectContaining({
        event: { kind: 'operator', review, action: 'revise', feedback: 'Try another design' },
      }),
    )
    expect(new ReviewLoop(journal, 'tree-a', () => sessionGrant).status()).toMatchObject({
      phase: 'operator',
      authority: 'operator',
      decision: scope,
      operatorFeedback: undefined,
    })
    expect(restored.approved(1, sha('c'))).toBe(false)
  })

  it('replays a mandate return with or without feedback and clears it on a new proposal', async () => {
    for (const feedback of [undefined, '  Reconsider the approach  ', 'x'.repeat(600)]) {
      const journal = new MemoryJournal()
      const loop = new ReviewLoop(journal, 'tree-a')
      const review = await begin(loop, candidate(1, 'a', 'S'))
      await block(loop, review, 'a', [first])
      const proposal = { ...design, kind: 'scope' as const }
      const pending = await loop.run({ kind: 'decision', review, decision: proposal }, realCompare)
      if (pending.phase !== 'operator' || pending.decisionId === undefined) throw new Error('Expected proposal')
      const expected = feedback?.trim()
      expect(loop.operator(review, 'keep', pending.decisionId, feedback)).toMatchObject({
        phase: 'diagnosis',
        operator: 'keep',
        operatorFeedback: expected,
        rejectedDecisionId: pending.decisionId,
      })
      const last = journal.read().at(-1)?.event
      expect(last).toEqual(
        expected === undefined
          ? { kind: 'operator', review, action: 'keep' }
          : { kind: 'operator', review, action: 'keep', feedback: expected },
      )
      expect(proposalHistory(journal.read())).toMatchObject([
        expected === undefined
          ? { outcome: 'kept', responder: 'operator' }
          : { outcome: 'kept', responder: 'operator', feedback: expected },
      ])
      const restored = new ReviewLoop(journal, 'tree-a')
      expect(restored.status()).toMatchObject({
        phase: 'diagnosis',
        operator: 'keep',
        operatorFeedback: expected,
      })
      await expect(
        restored.run(
          {
            kind: 'decision',
            review,
            decision: { ...design, kind: 'criteria', action: 'Drop the CSV export from this PR' },
          },
          realCompare,
        ),
      ).rejects.toThrow('original mandate')
      await expect(restored.run({ kind: 'decision', review, decision: design }, realCompare)).rejects.toThrow(
        'different plan',
      )
      const alternative = { ...design, action: 'Serialize charges through the existing purchase ledger' }
      expect(await restored.run({ kind: 'decision', review, decision: alternative }, realCompare)).toMatchObject({
        phase: 'correction',
        operatorFeedback: undefined,
      })
      expect(new ReviewLoop(journal, 'tree-a').status()).toMatchObject({ operatorFeedback: undefined })
    }
  })

  it('replays a journaled technical keep as a strict mandate return', async () => {
    const journal = new MemoryJournal()
    const loop = new ReviewLoop(journal, 'tree-a')
    const { review, decisionId } = await exhausted(loop)
    journal.append(journal.lastId(), 'tree-a', {
      kind: 'operator',
      review,
      action: 'keep',
      feedback: 'Try another design',
    })
    const restored = new ReviewLoop(journal, 'tree-a')
    expect(restored.status()).toMatchObject({
      phase: 'diagnosis',
      operator: 'keep',
      operatorFeedback: 'Try another design',
      rejectedDecisionId: decisionId,
    })
    expect(proposalHistory(journal.read())).toMatchObject([
      { outcome: 'kept', responder: 'operator', feedback: 'Try another design' },
    ])
    await expect(
      restored.run(
        { kind: 'decision', review, decision: { ...design, kind: 'scope', action: 'Drop the CSV export' } },
        realCompare,
      ),
    ).rejects.toThrow('original mandate')
    const technical = { ...design, action: 'Enforce uniqueness in the purchase ledger' }
    expect(await restored.run({ kind: 'decision', review, decision: technical }, realCompare)).toMatchObject({
      phase: 'operator',
      authority: 'operator',
      decision: technical,
    })
  })

  it.each(['confirm', 'stop'] as const)(
    'does not change %s authorization when feedback is supplied',
    async (action) => {
      const journal = new MemoryJournal()
      const loop = new ReviewLoop(journal, 'tree-a')
      const review = await begin(loop, candidate(1, 'a', 'S'))
      await block(loop, review, 'a', [first])
      const proposal = { ...design, kind: 'risk' as const }
      const pending = await loop.run({ kind: 'decision', review, decision: proposal }, realCompare)
      if (pending.phase !== 'operator' || pending.decisionId === undefined) throw new Error('Expected proposal')
      expect(loop.operator(review, action, pending.decisionId, ' note ')).toMatchObject({
        phase: action === 'confirm' ? 'correction' : 'stopped',
        operator: action,
        operatorFeedback: 'note',
        verdict: 'block',
      })
      expect(loop.approved(1, sha('a'))).toBe(false)
      expect(new ReviewLoop(journal, 'tree-a').status()).toMatchObject({ operatorFeedback: 'note' })
    },
  )

  it('requires approval of the replacement after keeping requirements beyond the limit', async () => {
    const journal = new MemoryJournal()
    const loop = new ReviewLoop(journal, 'tree-a')
    const initial = await begin(loop, candidate(1, 'a', 'S'))
    await block(loop, initial, 'a', [first])
    await loop.run({ kind: 'decision', review: initial, decision: design }, realCompare)
    const review = await begin(loop, candidate(1, 'b', 'S'))
    await block(loop, review, 'b', [first])
    const proposal = {
      ...design,
      kind: 'scope' as const,
      action: 'Require callers to supply a unique token',
    }
    await loop.run({ kind: 'decision', review, decision: proposal }, realCompare)
    expect(answer(loop, review, 'keep').phase).toBe('diagnosis')
    const resumed = new ReviewLoop(journal, 'tree-a')
    const alternative = { ...design, action: 'Serialize charges through the purchase ledger' }
    const replacement = await resumed.run({ kind: 'decision', review, decision: alternative }, realCompare)
    expect(replacement).toMatchObject({ phase: 'operator', decision: alternative, blocks: 2, limit: 1 })
    expect(loop.gate()).toMatchObject({ phase: 'operator', review })
    expect(answer(loop, review, 'confirm')).toMatchObject({ phase: 'correction', decision: alternative })
  })

  it('arbitrates a new mandate after confirmation and rejects a late answer for the earlier plan', async () => {
    const journal = new MemoryJournal()
    const loop = new ReviewLoop(journal, 'tree-a')
    const review = await begin(loop, candidate(1, 'a', 'M'))
    await block(loop, review, 'a', [first])
    const proposal = {
      ...design,
      kind: 'scope' as const,
      action: 'Require unique submission tokens',
    }
    const original = await loop.run({ kind: 'decision', review, decision: proposal }, realCompare)
    if (original.phase !== 'operator') throw new Error('Expected a pending proposal')
    expect(answer(loop, review, 'confirm').phase).toBe('correction')
    const other = new ReviewLoop(journal, 'tree-a')
    const revised = { ...proposal, action: 'Require a token and a shared caller ledger' }
    const newPlan = await other.run({ kind: 'decision', review, decision: revised }, realCompare)
    expect(newPlan).toMatchObject({ phase: 'operator', decision: revised, blocks: 1, limit: 2 })
    expect(() => loop.operator(review, 'confirm', original.decisionId)).toThrow('proposal')
    expect(loop.gate()).toMatchObject({ phase: 'operator', review })
    expect(answer(loop, review, 'confirm')).toMatchObject({ phase: 'correction', decision: revised })
  })

  it('holds a new mandate even before the budget or a recurrence', async () => {
    const loop = new ReviewLoop(new MemoryJournal(), 'tree-a')
    const review = await begin(loop, candidate(1, 'a'))
    await block(loop, review, 'a', [first])
    const changed = {
      kind: 'decision',
      review,
      decision: { ...design, kind: 'scope' as const },
    } as const
    expect((await loop.run(changed, realCompare)).phase).toBe('operator')
    expect(loop.gate()).toMatchObject({ review })
    expect(answer(loop, review, 'stop')).toMatchObject({ phase: 'stopped', verdict: 'block' })
    await expect(loop.run(changed, realCompare)).rejects.toThrow()
  })

  it('requires operator confirmation when a recurrence decision changes scope', async () => {
    const loop = new ReviewLoop(new MemoryJournal(), 'tree-a')
    const a = await begin(loop, candidate(1, 'a'))
    await block(loop, a, 'a', [first])
    const b = await begin(loop, candidate(1, 'b'))
    await block(loop, b, 'b', [first])
    expect(() => answer(loop, b, 'confirm')).toThrow('No operator decision')
    const result = await loop.run(
      { kind: 'decision', review: b, decision: { ...design, kind: 'scope' as const } },
      realCompare,
    )
    expect(result).toMatchObject({ phase: 'operator', blocks: 2, limit: 3 })
    await expect(begin(loop, candidate(2, 'c'))).rejects.toThrow('pending review')
    expect(answer(loop, b, 'confirm')).toMatchObject({ phase: 'correction' })
  })

  it('persists a failed comparison and holds after reconstruction until retry succeeds', async () => {
    const journal = new MemoryJournal()
    const loop = new ReviewLoop(journal, 'tree-a')
    const a = await begin(loop, candidate(1, 'a'))
    await block(loop, a, 'a', [first])
    const b = await begin(loop, candidate(1, 'b'))
    const different = finding('No duplicate orders', 'submit order', 'replay creates a second order')
    const invalid: Compare = (current, history) => compare(current, history, async () => undefined)
    await expect(block(loop, b, 'b', [different], invalid)).rejects.toThrow('must be an array')
    const restored = new ReviewLoop(journal, 'tree-a')
    expect(restored.gate()).toMatchObject({ review: b, phase: 'comparing' })
    await expect(begin(restored, candidate(2, 'c'))).rejects.toThrow('pending review')
    const retry: Compare = (current, history) =>
      compare(current, history, async () => [
        { current: 0, review: a, previous: 0, axis: 'mechanism', reason: 'Both duplicate the purchase on replay' },
      ])
    const result = await restored.run({ kind: 'retry', review: b }, retry)
    expect(result).toMatchObject({
      phase: 'diagnosis',
      findings: [different],
      matches: [{ review: a, axis: 'mechanism' }],
    })
    expect(restored.gate()).toMatchObject({ review: b, phase: 'diagnosis' })
  })

  it('binds each PR to its stream and tier across worktrees while isolating active gates', async () => {
    const journal = new MemoryJournal()
    const left = new ReviewLoop(journal, 'tree-a')
    const right = new ReviewLoop(journal, 'tree-b')
    const a = await begin(left, candidate(1, 'a', 'M'))
    expect(right.gate()).toBeUndefined()
    await expect(begin(right, candidate(1, 'b', 'M'))).rejects.toThrow('pending review in another worktree')
    const b = await begin(right, candidate(2, 'c'))
    expect(left.gate()).toMatchObject({ review: a })
    expect(right.gate()).toMatchObject({ review: b })
    await expect(block(right, a, 'a', [first])).rejects.toThrow('active review')
    await left.run({ kind: 'verdict', review: a, sha: sha('a'), verdict: 'approve', findings: [] }, realCompare)
    await right.run({ kind: 'verdict', review: b, sha: sha('c'), verdict: 'approve', findings: [] }, realCompare)
    await expect(begin(right, { ...candidate(1, 'd', 'M'), stream: 'other' })).rejects.toThrow('workstream or budget')
    await expect(begin(right, candidate(1, 'd', 'L'))).rejects.toThrow('workstream or budget')
    const next = await begin(right, candidate(1, 'd', 'M'))
    expect(right.gate()).toMatchObject({ review: next, pr: 1 })
    expect(left.gate()).toBeUndefined()
  })

  it('rejects a stale design decision after another instance stops the diagnosis', async () => {
    const journal = new MemoryJournal()
    const loop = new ReviewLoop(journal, 'tree-a')
    const a = await begin(loop, candidate(1, 'a'))
    await block(loop, a, 'a', [first])
    const b = await begin(loop, candidate(1, 'b'))
    await block(loop, b, 'b', [first])
    const { promise, resolve } = Promise.withResolvers<Decision>()
    const pending = promise.then((decision) => loop.run({ kind: 'decision', review: b, decision }, realCompare))
    const other = new ReviewLoop(journal, 'tree-a')
    answer(other, b, 'stop')
    resolve(design)
    await expect(pending).rejects.toThrow('active review')
    expect(loop.status()).toMatchObject({ phase: 'stopped', operator: 'stop', decision: undefined })
  })

  it('drops only the implicit budget when a peer records the stream before the begin snapshot', async () => {
    const journal = new MemoryJournal()
    const manual = new ReviewLoop(journal, 'manual')
    const peer = new ReviewLoop(journal, 'peer')
    const offered = {
      kind: 'begin' as const,
      ...candidate(1, 'a'),
      budget: 'bounded' as const,
      implicitBudget: true,
      launch: { pid: 1, session: 'manual' },
      autonomy: { id: 1, standalone: true },
    }
    expect(manual.hasStream(offered.stream)).toBe(false)
    await begin(peer, { ...candidate(2, 'b'), budget: 'strict' })
    expect(await manual.run(offered, realCompare)).toMatchObject({ budget: 'strict', authority: 'operator' })
    expect(journal.read().at(-1)?.event).toEqual({ kind: 'begin', ...candidate(1, 'a') })
    const explicit = new ReviewLoop(journal, 'explicit')
    await begin(explicit, { ...candidate(3, 'c'), budget: 'bounded' })
    expect(explicit.status()).toMatchObject({ budget: 'bounded' })
    expect(new ReviewLoop(journal, 'manual').status()).toMatchObject({ budget: 'strict' })
  })

  it('rejects a dispatched continuation of a standalone opted-in stream', async () => {
    const journal = new MemoryJournal()
    const owner = 'owner'
    const launch = { pid: 1, session: 'manual', owner }
    const loop = new ReviewLoop(journal, 'tree-a', () => ({ id: 9, target: launch, autonomy: 3 }))
    const opened = await begin(loop, {
      ...candidate(1, 'a', 'S'),
      budget: 'bounded',
      launch,
      autonomy: { id: 3, standalone: true },
    })
    expect(loop.status()).toMatchObject({ autonomy: { id: 3, standalone: true } })
    await loop.run({ kind: 'verdict', review: opened, sha: sha('a'), verdict: 'approve', findings: [] }, realCompare)
    await expect(
      begin(loop, {
        ...candidate(2, 'b', 'S'),
        from: 1,
        prerequisite: true,
        budget: 'bounded',
        coordinator: 9,
        coordinatorSession: 'dispatched',
        launch: { pid: 9, session: 'dispatched', owner },
        autonomy: { id: 3, standalone: false },
      }),
    ).rejects.toThrow('An opted-in stream continues only from its original dispatcher')
    expect(journal.read().filter((entry) => entry.event.kind === 'begin')).toHaveLength(1)
  })

  it('replays a begin without a recorded budget as strict, never reclassifying earlier receipts', async () => {
    const journal = new MemoryJournal()
    const loop = new ReviewLoop(journal, 'tree-a')
    const review = await begin(loop, candidate(1, 'a', 'S'))
    expect(new ReviewLoop(journal, 'tree-a').status()).toMatchObject({ review, budget: 'strict' })
  })

  it('allows one bounded manual extra correction and freezes the budget across worktrees', async () => {
    const journal = new MemoryJournal()
    const loop = new ReviewLoop(journal, 'tree-a')
    const firstReview = await begin(loop, { ...candidate(1, 'a', 'S'), budget: 'bounded' })
    await block(loop, firstReview, 'a', [first])
    await loop.run({ kind: 'decision', review: firstReview, decision: design }, realCompare)
    const resumed = new ReviewLoop(journal, 'tree-b')
    await expect(begin(resumed, { ...candidate(1, 'b', 'S'), budget: 'strict' })).rejects.toThrow('budget')
    const extra = await begin(resumed, candidate(1, 'b', 'S'))
    await block(resumed, extra, 'b', [first])
    const extraDesign = { ...design, action: 'Serialize charges through the purchase ledger' }
    expect(await resumed.run({ kind: 'decision', review: extra, decision: extraDesign }, realCompare)).toMatchObject({
      phase: 'correction',
      budget: 'bounded',
      blocks: 2,
      exitGate: false,
    })
    const exhausted = await begin(resumed, candidate(1, 'c', 'S'))
    await block(resumed, exhausted, 'c', [first])
    const exhaustedDesign = { ...design, action: 'Use an atomic outbox for all purchase charges' }
    expect(
      await resumed.run({ kind: 'decision', review: exhausted, decision: exhaustedDesign }, realCompare),
    ).toMatchObject({
      phase: 'operator',
      authority: 'operator',
      blocks: 3,
      exitGate: true,
    })
  })

  it('returns the author’s own receipt even if another proposal lands before the response', async () => {
    const journal = new MemoryJournal()
    const loop = new ReviewLoop(journal, 'tree-a')
    const review = await begin(loop, candidate(1, 'a', 'S'))
    await block(loop, review, 'a', [first])
    const proposal = { ...design, kind: 'scope' as const }
    const next = { ...proposal, action: 'Move the requirement to the purchase ledger' }
    const append = journal.append.bind(journal)
    vi.spyOn(journal, 'append').mockImplementationOnce((version, tree, event) => {
      const receipt = append(version, tree, event)
      const answer = append(receipt.id, tree, { kind: 'operator', review, action: 'confirm' })
      append(answer.id, tree, { kind: 'decision', review, decision: next })
      return receipt
    })
    const response = await loop.run({ kind: 'decision', review, decision: proposal }, realCompare)
    if (response.phase !== 'operator' || response.decisionId === undefined) throw new Error('Expected receipt')
    expect(response.decision).toEqual(proposal)
    expect(loop.status()).toMatchObject({ phase: 'operator', decision: next })
    const key = { tree: 'tree-a', sha: sha('a'), review, decisionId: response.decisionId }
    expect(() => loop.withdraw(key, () => true)).toThrow('matching')
  })

  it('keeps a bounded launch coordinator with the operator and still replays a grant-less confirmation', async () => {
    const journal = new MemoryJournal()
    const loop = new ReviewLoop(journal, 'tree-a')
    const firstReview = await begin(loop, {
      ...candidate(1, 'a', 'S'),
      budget: 'bounded',
      coordinator: 123,
      coordinatorSession: 'original',
    })
    await block(loop, firstReview, 'a', [first])
    await loop.run({ kind: 'decision', review: firstReview, decision: design }, realCompare)
    await expect(begin(loop, { ...candidate(1, 'b', 'S'), coordinator: 124 })).rejects.toThrow('coordinator')
    await expect(
      begin(loop, { ...candidate(1, 'b', 'S'), coordinator: 123, coordinatorSession: 'other' }),
    ).rejects.toThrow('coordinator')
    const extra = await begin(loop, candidate(1, 'b', 'S'))
    await block(loop, extra, 'b', [first])
    const extraDesign = { ...design, action: 'Serialize charges through the purchase ledger' }
    const proposal = await loop.run({ kind: 'decision', review: extra, decision: extraDesign }, realCompare)
    if (proposal.phase !== 'operator' || proposal.decisionId === undefined) throw new Error('Expected proposal')
    expect(proposal).toMatchObject({ authority: 'operator', coordinator: 123 })
    expect(pendingReviews(journal.read())).toMatchObject([
      {
        tree: 'tree-a',
        review: extra,
        decisionId: proposal.decisionId,
        at: proposal.decisionAt,
        authority: 'operator',
        decision: extraDesign,
      },
    ])
    const id = proposal.decisionId
    expect(() => loop.coordinate(extra, id, 124, 'original', 'confirm', 'Proceed')).toThrow('matching')
    expect(() => loop.coordinate(extra, id + 1, 123, 'original', 'confirm', 'Proceed')).toThrow('matching')
    expect(() => loop.coordinate(extra, id, 123, 'restarted', 'confirm', 'Proceed')).toThrow('matching')
    expect(() => loop.coordinate(extra, id, 123, 'original', 'confirm', 'Proceed')).toThrow('matching')
    journal.append(journal.lastId(), 'tree-a', {
      kind: 'coordinator',
      review: extra,
      decisionId: id,
      coordinator: 123,
      session: 'original',
      action: 'confirm',
      feedback: 'Proceed',
    })
    expect(new ReviewLoop(journal, 'tree-a').status()).toMatchObject({
      phase: 'correction',
      coordinator: 123,
      coordinatorConfirmed: true,
    })
    expect(pendingReviews(journal.read())).toEqual([])
  })

  it('does not add a coordinator to a PR that began without one', async () => {
    const journal = new MemoryJournal()
    const first = new ReviewLoop(journal, 'tree-a')
    const review = await begin(first, { ...candidate(1, 'a', 'S'), budget: 'bounded' })
    await first.run({ kind: 'verdict', review, sha: sha('a'), verdict: 'approve', findings: [] }, realCompare)
    const resumed = new ReviewLoop(journal, 'tree-b')
    expect(resumed.approved(1, sha('a'))).toBe(true)
    await expect(begin(resumed, { ...candidate(1, 'b', 'S'), coordinator: 123 })).rejects.toThrow('coordinator')
    await begin(resumed, candidate(1, 'b', 'S'))
    expect(resumed.status()).toMatchObject({ coordinator: undefined, budget: 'bounded' })
  })

  it('keeps a rejected mandate proposal with the operator even for a bounded coordinator', async () => {
    const journal = new MemoryJournal()
    const loop = new ReviewLoop(journal, 'tree-a')
    const a = await begin(loop, {
      ...candidate(1, 'a', 'S'),
      budget: 'bounded',
      coordinator: 123,
      coordinatorSession: 'original',
    })
    await block(loop, a, 'a', [first])
    await loop.run({ kind: 'decision', review: a, decision: design }, realCompare)
    const b = await begin(loop, { ...candidate(1, 'b', 'S'), coordinator: 123 })
    await block(loop, b, 'b', [first])
    await loop.run(
      {
        kind: 'decision',
        review: b,
        decision: {
          ...design,
          action: 'Require callers to approve charge retries',
          kind: 'risk' as const,
        },
      },
      realCompare,
    )
    answer(loop, b, 'keep')
    const replacement = await loop.run(
      { kind: 'decision', review: b, decision: { ...design, action: 'Serialize charges through the purchase ledger' } },
      realCompare,
    )
    if (replacement.phase !== 'operator' || replacement.decisionId === undefined) throw new Error('Expected proposal')
    expect(replacement.authority).toBe('operator')
    const id = replacement.decisionId
    expect(() => loop.coordinate(b, id, 123, undefined, 'confirm')).toThrow('matching')
    expect(answer(loop, b, 'confirm').phase).toBe('correction')
  })

  it('enforces the 600-character limit on each decision field', async () => {
    const journal = new MemoryJournal()
    const loop = new ReviewLoop(journal, 'tree-a')
    const review = await begin(loop, candidate(1, 'a', 'S'))
    await block(loop, review, 'a', [first])
    const snapshot = journal.read()
    for (const field of ['problem', 'action', 'cost', 'check'] as const) {
      await expect(
        loop.run({ kind: 'decision', review, decision: { ...design, [field]: 'x'.repeat(601) } }, realCompare),
      ).rejects.toThrow('Submit exactly kind')
    }
    expect(journal.read()).toEqual(snapshot)
    const valid = { ...design, problem: 'x'.repeat(600) }
    expect(await loop.run({ kind: 'decision', review, decision: valid }, realCompare)).toMatchObject({
      phase: 'correction',
      decision: valid,
    })
  })

  it('replays a long 22-field scope decision without applying the new field limits', async () => {
    const journal = new MemoryJournal()
    const loop = new ReviewLoop(journal, 'tree-a')
    const review = await begin(loop, candidate(1, 'a', 'S'))
    await block(loop, review, 'a', [first])
    const legacy: StoredDecision = {
      ...detailed,
      brief: { ...detailed.brief, goal: 'x'.repeat(81) },
      impact: { ...detailed.impact, kind: 'scope' as const, before: 'x'.repeat(121) },
    }
    await expect(
      loop.run({ kind: 'decision', review, decision: legacy as unknown as Decision }, realCompare),
    ).rejects.toThrow('Submit exactly kind')
    journal.append(journal.lastId(), 'tree-a', { kind: 'decision', review, decision: legacy })
    const snapshot = journal.read()
    expect(new ReviewLoop(journal, 'tree-a').status()).toMatchObject({ phase: 'operator', decision: legacy })
    expect(pendingReviews(journal.read())).toMatchObject([{ review, authority: 'operator', decision: legacy }])
    expect(journal.read()).toEqual(snapshot)
  })

  it('replays a 0.2 scope decision without accepting it as a new submission', async () => {
    const journal = new MemoryJournal()
    const loop = new ReviewLoop(journal, 'tree-a')
    const review = await begin(loop, candidate(1, 'a', 'S'))
    await block(loop, review, 'a', [first])
    await expect(
      loop.run({ kind: 'decision', review, decision: scopeFlag as unknown as Decision }, realCompare),
    ).rejects.toThrow('Submit exactly kind')
    journal.append(journal.lastId(), 'tree-a', { kind: 'decision', review, decision: scopeFlag })
    const snapshot = journal.read()
    expect(new ReviewLoop(journal, 'tree-a').status()).toMatchObject({
      phase: 'operator',
      budget: 'strict',
      decision: scopeFlag,
    })
    expect(pendingReviews(journal.read())).toMatchObject([{ review, authority: 'operator', decision: scopeFlag }])
    expect(journal.read()).toEqual(snapshot)
  })

  it('separates a verified integration failure from a recurrent blocker', async () => {
    const loop = new ReviewLoop(new MemoryJournal(), 'tree-a')
    const approved = await begin(loop, candidate(1, 'a', 'S'))
    await loop.run({ kind: 'verdict', review: approved, sha: sha('a'), verdict: 'approve', findings: [] }, realCompare)
    expect(loop.approved(1, sha('a'))).toBe(true)
    expect(loop.approved(2, sha('a'))).toBe(false)
    expect(loop.approved(1, sha('b'))).toBe(false)
    await expect(begin(loop, { ...candidate(1, 'b', 'S'), integrationParent: sha('c') })).rejects.toThrow(
      'approved SHA',
    )
    const merged = await begin(loop, { ...candidate(1, 'b', 'S'), integrationParent: sha('a') })
    expect(await block(loop, merged, 'b', [first])).toMatchObject({ cause: 'integration', blocks: 1 })
    await loop.run({ kind: 'decision', review: merged, decision: design }, realCompare)
    const recurrent = await begin(loop, { ...candidate(1, 'c', 'S'), integrationParent: sha('a') })
    expect(await block(loop, recurrent, 'c', [first])).toMatchObject({ cause: 'recurrence', blocks: 2 })
  })

  it('withdraws an ordinary below-limit mandate proposal and replays its diagnosis without an operator answer', async () => {
    const journal = new MemoryJournal()
    const loop = new ReviewLoop(journal, 'tree-a')
    const review = await begin(loop, candidate(1, 'a', 'L'))
    expect(await block(loop, review, 'a', [first])).toMatchObject({
      phase: 'correction',
      blocks: 1,
      limit: 3,
      matches: [],
    })
    const proposal = { ...design, kind: 'scope' as const }
    const pending = await loop.run({ kind: 'decision', review, decision: proposal }, realCompare)
    if (pending.phase !== 'operator' || pending.decisionId === undefined) throw new Error('Expected proposal')
    const key = { tree: 'tree-a', review, sha: sha('a'), decisionId: pending.decisionId }
    const owns = vi.fn((decision: StoredDecision) => 'action' in decision && decision.action === proposal.action)

    loop.gate('edit')
    const before = journal.read()
    const withdrawn = loop.withdraw(key, owns)
    expect(owns).toHaveBeenCalledOnce()
    expect(owns).toHaveBeenCalledWith(proposal)
    expect(withdrawn).toMatchObject({
      phase: 'diagnosis',
      tree: 'tree-a',
      review,
      sha: sha('a'),
      tier: 'L',
      budget: 'strict',
      blocks: 1,
      limit: 3,
      findings: [first],
      matches: [],
      withdrawn: pending.decisionId,
      decision: undefined,
      decisionId: undefined,
      operator: undefined,
    })
    expect(journal.read().slice(before.length)).toMatchObject([
      { tree: 'tree-a', event: { kind: 'withdraw', review, decisionId: pending.decisionId } },
    ])
    expect(journal.read().filter((entry) => entry.event.kind === 'operator')).toEqual([])
    expect(pendingReviews(journal.read())).toEqual([])
    const restored = new ReviewLoop(journal, 'tree-a')
    expect(restored.status()).toMatchObject({
      phase: 'diagnosis',
      tree: 'tree-a',
      withdrawn: pending.decisionId,
      decision: undefined,
      decisionId: undefined,
      operator: undefined,
      blocks: 1,
      matches: [],
    })
    expect(restored.gate('edit')).toMatchObject({ review, phase: 'diagnosis' })
    expect(journal.read().filter((entry) => entry.event.kind === 'guard')).toHaveLength(1)
    await expect(restored.run({ kind: 'decision', review, decision: proposal }, realCompare)).rejects.toThrow()
    expect(await restored.run({ kind: 'decision', review, decision: design }, realCompare)).toMatchObject({
      phase: 'correction',
      decision: design,
      operator: undefined,
      withdrawn: undefined,
      blocks: 1,
    })
    await begin(restored, candidate(1, 'b', 'L'))
    expect(restored.status()).toMatchObject({ priorDecision: design })
  })

  it('validates the full proposal identity before checking authorship and rejects non-authors', async () => {
    const journal = new MemoryJournal()
    const loop = new ReviewLoop(journal, 'tree-a')
    const review = await begin(loop, candidate(1, 'a', 'S'))
    await block(loop, review, 'a', [first])
    const proposal = { ...design, kind: 'risk' as const }
    const pending = await loop.run({ kind: 'decision', review, decision: proposal }, realCompare)
    if (pending.phase !== 'operator' || pending.decisionId === undefined) throw new Error('Expected proposal')
    const key = { tree: 'tree-a', review, sha: sha('a'), decisionId: pending.decisionId }
    const owns = vi.fn(() => true)
    const snapshot = journal.read()
    for (const invalid of [
      { ...key, tree: 'tree-b' },
      { ...key, review: review + 1 },
      { ...key, sha: sha('b') },
      { ...key, decisionId: key.decisionId + 1 },
    ]) {
      expect(() => loop.withdraw(invalid, owns)).toThrow()
    }
    expect(owns).not.toHaveBeenCalled()
    const otherTree = new ReviewLoop(journal, 'tree-b')
    expect(() => otherTree.withdraw(key, owns)).toThrow()
    expect(owns).not.toHaveBeenCalled()
    const notAuthor = vi.fn(() => false)
    expect(() => loop.withdraw(key, notAuthor)).toThrow()
    expect(notAuthor).toHaveBeenCalledWith(proposal)
    expect(journal.read()).toEqual(snapshot)
    expect(loop.status()).toMatchObject({ phase: 'operator', decision: proposal, decisionId: key.decisionId })
  })

  it.each([
    ['strict', 'operator'],
    ['bounded', 'correction'],
  ] as const)('preserves %s exhaustion rules and recurrence after withdrawal', async (budget, expectedPhase) => {
    const journal = new MemoryJournal()
    const loop = new ReviewLoop(journal, 'tree-a')
    const firstReview = await begin(loop, { ...candidate(1, 'a', 'S'), budget })
    await block(loop, firstReview, 'a', [first])
    await loop.run({ kind: 'decision', review: firstReview, decision: design }, realCompare)
    const review = await begin(loop, candidate(1, 'b', 'S'))
    const blocked = await block(loop, review, 'b', [first])
    if (blocked.phase === 'idle') throw new Error('Expected review status')
    const proposal = {
      ...design,
      action: 'Require callers to approve charge retries',
      kind: 'criteria' as const,
    }
    const pending = await loop.run({ kind: 'decision', review, decision: proposal }, realCompare)
    if (pending.phase !== 'operator' || pending.decisionId === undefined) throw new Error('Expected proposal')
    const key = { tree: 'tree-a', review, sha: sha('b'), decisionId: pending.decisionId }
    loop.withdraw(key, () => true)
    const restored = new ReviewLoop(journal, 'tree-a')
    expect(restored.status()).toMatchObject({
      phase: 'diagnosis',
      budget,
      blocks: 2,
      limit: 1,
      matches: blocked.matches,
      priorDecision: design,
      withdrawn: pending.decisionId,
      operator: undefined,
    })
    const alternative = { ...design, action: 'Serialize charges through the purchase ledger' }
    const replacement = await restored.run({ kind: 'decision', review, decision: alternative }, realCompare)
    expect(replacement).toMatchObject({ phase: expectedPhase, budget, blocks: 2, matches: blocked.matches })
    expect(journal.read().filter((entry) => entry.event.kind === 'operator')).toEqual([])
    if (budget === 'strict') {
      expect(replacement).toMatchObject({ authority: 'operator' })
    } else {
      const next = await begin(restored, candidate(1, 'c', 'S'))
      await block(restored, next, 'c', [first])
      const nextDesign = { ...design, action: 'Use an atomic outbox for all purchase charges' }
      expect(await restored.run({ kind: 'decision', review: next, decision: nextDesign }, realCompare)).toMatchObject({
        phase: 'operator',
        blocks: 3,
        budget: 'bounded',
      })
    }
  })

  it('rejects stale operator replies across withdrawal and a replacement proposal', async () => {
    const journal = new MemoryJournal()
    const loop = new ReviewLoop(journal, 'tree-a')
    const firstReview = await begin(loop, candidate(1, 'a', 'S'))
    await block(loop, firstReview, 'a', [first])
    await loop.run({ kind: 'decision', review: firstReview, decision: design }, realCompare)
    const review = await begin(loop, candidate(1, 'b', 'S'))
    await block(loop, review, 'b', [first])
    const proposal = {
      ...design,
      action: 'Require callers to approve charge retries',
      kind: 'scope' as const,
    }
    const pending = await loop.run({ kind: 'decision', review, decision: proposal }, realCompare)
    if (pending.phase !== 'operator' || pending.decisionId === undefined) throw new Error('Expected proposal')
    const key = { tree: 'tree-a', review, sha: sha('b'), decisionId: pending.decisionId }
    const other = new ReviewLoop(journal, 'tree-a')
    other.withdraw(key, () => true)
    for (const action of ['confirm', 'keep', 'stop'] as const) {
      expect(() => loop.operator(review, action, key.decisionId)).toThrow()
    }
    const alternative = { ...design, action: 'Serialize charges through the purchase ledger' }
    const replacement = await other.run({ kind: 'decision', review, decision: alternative }, realCompare)
    if (replacement.phase !== 'operator' || replacement.decisionId === undefined)
      throw new Error('Expected replacement')
    expect(replacement.decisionId).not.toBe(key.decisionId)
    for (const action of ['confirm', 'keep', 'stop'] as const) {
      expect(() => loop.operator(review, action, key.decisionId)).toThrow()
    }
    expect(() => loop.withdraw(key, () => true)).toThrow()
    expect(loop.status()).toMatchObject({
      phase: 'operator',
      decision: alternative,
      decisionId: replacement.decisionId,
    })
    expect(loop.operator(review, 'confirm', replacement.decisionId)).toMatchObject({
      phase: 'correction',
      decision: alternative,
    })
  })

  it.each(['confirm', 'keep', 'stop'] as const)('rejects withdrawal after operator %s', async (action) => {
    const journal = new MemoryJournal()
    const loop = new ReviewLoop(journal, 'tree-a')
    const review = await begin(loop, candidate(1, 'a', 'S'))
    await block(loop, review, 'a', [first])
    const proposal = { ...design, kind: 'scope' as const }
    const pending = await loop.run({ kind: 'decision', review, decision: proposal }, realCompare)
    if (pending.phase !== 'operator' || pending.decisionId === undefined) throw new Error('Expected proposal')
    const key = { tree: 'tree-a', review, sha: sha('a'), decisionId: pending.decisionId }
    const other = new ReviewLoop(journal, 'tree-a')
    other.operator(review, action, key.decisionId)
    const snapshot = journal.read()
    const owns = vi.fn(() => true)
    expect(() => loop.withdraw(key, owns)).toThrow()
    expect(owns).not.toHaveBeenCalled()
    expect(journal.read()).toEqual(snapshot)
  })

  it('rejects withdrawal of a pending technical proposal', async () => {
    const journal = new MemoryJournal()
    const loop = new ReviewLoop(journal, 'tree-a')
    const firstReview = await begin(loop, candidate(1, 'a', 'S'))
    await block(loop, firstReview, 'a', [first])
    await loop.run({ kind: 'decision', review: firstReview, decision: design }, realCompare)
    const review = await begin(loop, candidate(1, 'b', 'S'))
    await block(loop, review, 'b', [first])
    const alternative = { ...design, action: 'Serialize charges through the purchase ledger' }
    const pending = await loop.run({ kind: 'decision', review, decision: alternative }, realCompare)
    if (pending.phase !== 'operator' || pending.decisionId === undefined) throw new Error('Expected proposal')
    const owns = vi.fn(() => true)
    const snapshot = journal.read()
    const key = { tree: 'tree-a', review, sha: sha('b'), decisionId: pending.decisionId }
    expect(() => loop.withdraw(key, owns)).toThrow('No matching pending mandate change')
    expect(owns).not.toHaveBeenCalled()
    expect(journal.read()).toEqual(snapshot)
    expect(loop.status()).toMatchObject({ phase: 'operator', decision: alternative })
  })

  it('rejects an asynchronous comparison after another instance stops the review', async () => {
    const journal = new MemoryJournal()
    const loop = new ReviewLoop(journal, 'tree-a')
    const a = await begin(loop, candidate(1, 'a'))
    await block(loop, a, 'a', [first])
    const b = await begin(loop, candidate(1, 'b'))
    const { promise, resolve } = Promise.withResolvers<Match[]>()
    const waiting: Compare = () => promise
    const pending = block(loop, b, 'b', [first], waiting)
    const other = new ReviewLoop(journal, 'tree-a')
    expect(answer(other, b, 'stop')).toMatchObject({ phase: 'stopped' })
    resolve([{ current: 0, review: a, previous: 0, axis: 'invariant', reason: 'same invariant' }])
    await expect(pending).rejects.toThrow('Stale journal')
    expect(new ReviewLoop(journal, 'tree-a').status()).toMatchObject({ phase: 'stopped', operator: 'stop' })
  })

  it('flags the exit gate only after the tier ceiling', async () => {
    const loop = new ReviewLoop(new MemoryJournal(), 'tree-a')
    const review = await begin(loop, candidate(1, 'a', 'S'))
    expect(loop.status()).toMatchObject({ blocks: 0, limit: 1, exitGate: false })
    expect(await block(loop, review, 'a', [first])).toMatchObject({ blocks: 1, limit: 1, exitGate: false })
    await loop.run({ kind: 'decision', review, decision: design }, realCompare)
    const next = await begin(loop, candidate(1, 'b', 'S'))
    expect(await block(loop, next, 'b', [first])).toMatchObject({ blocks: 2, limit: 1, exitGate: true })
  })

  it.each([
    ['confirm', 'ship', 'correction'],
    ['stop', 'stop', 'stopped'],
  ] as const)('records exit %s and replays it', async (action, exit, phase) => {
    const journal = new MemoryJournal()
    const loop = new ReviewLoop(journal, 'tree-a')
    const { review, decisionId } = await exhausted(loop)
    const answered = loop.operator(review, action, decisionId, '  note  ', exit)
    expect(answered).toMatchObject({
      phase,
      operator: action,
      operatorExit: exit,
      operatorFeedback: 'note',
      exitGate: true,
    })
    expect(journal.read().at(-1)?.event).toEqual({ kind: 'operator', review, action, feedback: 'note', exit })
    expect(proposalHistory(journal.read())).toMatchObject([
      { outcome: action === 'stop' ? 'stopped' : 'confirmed', exit },
    ])
    expect(new ReviewLoop(journal, 'tree-a').status()).toMatchObject({ phase, operatorExit: exit })
  })

  it('rejects an exit that does not match the action and leaves the journal unchanged', async () => {
    const journal = new MemoryJournal()
    const loop = new ReviewLoop(journal, 'tree-a')
    const { review, decisionId } = await exhausted(loop)
    const before = journal.read()
    expect(() => loop.operator(review, 'confirm', decisionId, undefined, 'stop')).toThrow(
      'Exit choice does not match the operator action',
    )
    expect(() => loop.operator(review, 'stop', decisionId, undefined, 'ship')).toThrow(
      'Exit choice does not match the operator action',
    )
    expect(() => loop.operator(review, 'stop', decisionId, undefined, 'simplify')).toThrow(
      'Exit choice does not match the operator action',
    )
    expect(() => loop.operator(review, 'keep', decisionId, 'redo', 'simplify')).toThrow(
      'Exit choice does not match the operator action',
    )
    expect(() => loop.operator(review, 'confirm', decisionId, undefined, 'later' as 'ship')).toThrow(
      'Invalid exit choice',
    )
    expect(journal.read()).toEqual(before)
    expect(loop.status()).toMatchObject({ phase: 'operator', operatorExit: undefined })
  })

  it('refuses simplify for a new technical decision and still ships Cat B findings', async () => {
    const journal = new MemoryJournal()
    const loop = new ReviewLoop(journal, 'tree-a')
    const { review, decisionId } = await exhausted(loop)
    const before = journal.read()
    expect(() => loop.operator(review, 'confirm', decisionId, undefined, 'simplify')).toThrow(
      'Simplify needs a plan that removes or splits the churning branch',
    )
    expect(journal.read()).toEqual(before)
    expect(loop.operator(review, 'confirm', decisionId, undefined, 'ship')).toMatchObject({
      phase: 'correction',
      operatorExit: 'ship',
    })
  })

  it('sends a cut proposed past the budget to the operator as a scope change, outside the exit gate', async () => {
    const loop = new ReviewLoop(new MemoryJournal(), 'tree-a')
    const firstReview = await begin(loop, candidate(1, 'a', 'S'))
    await block(loop, firstReview, 'a', [first])
    await loop.run({ kind: 'decision', review: firstReview, decision: design }, realCompare)
    const review = await begin(loop, candidate(1, 'b', 'S'))
    await block(loop, review, 'b', [{ ...first, category: 'B' }])
    const cut = { ...design, kind: 'scope' as const, action: 'Drop the CSV export from this PR' }
    const proposed = await loop.run({ kind: 'decision', review, decision: cut }, realCompare)
    expect(proposed).toMatchObject({ phase: 'operator', authority: 'operator', exitGate: true })
    if (proposed.phase !== 'operator') throw new Error('Expected proposal')
    expect(() => loop.operator(review, 'confirm', proposed.decisionId, undefined, 'simplify')).toThrow(
      'No exit gate is open',
    )
    expect(loop.operator(review, 'confirm', proposed.decisionId)).toMatchObject({ phase: 'correction' })
  })

  it.each([
    ['without a receipt', false],
    ['with appliedDecision', true],
  ])('counts a five-field plan as attempted only %s', async (_, receipt) => {
    const loop = new ReviewLoop(new MemoryJournal(), 'tree-a')
    const firstReview = await begin(loop, candidate(1, 'a', 'M'))
    await block(loop, firstReview, 'a', [first])
    await block(loop, await begin(loop, candidate(1, 'b', 'M')), 'b', [second])
    const diagnosed = loop.status()
    if (diagnosed.phase === 'idle') throw new Error('Expected a review')
    const applied = await loop.run({ kind: 'decision', review: diagnosed.review, decision: design }, realCompare)
    if (applied.phase === 'idle' || applied.decisionId === undefined) throw new Error('Expected a decision')
    const review = await begin(loop, {
      ...candidate(1, 'c', 'M'),
      ...(receipt && { appliedDecision: applied.decisionId }),
    })
    await block(loop, review, 'c', [second])
    const resubmitted = loop.run({ kind: 'decision', review, decision: design }, realCompare)
    if (receipt) await expect(resubmitted).rejects.toThrow('already failed for a matched finding')
    else await expect(resubmitted).resolves.toMatchObject({ review })
  })

  it('allows simplify only for a replayed remove or split, and refuses a replayed redesign', async () => {
    const removed = await legacyExit('remove')
    expect(removed.loop.operator(removed.review, 'confirm', removed.decisionId, undefined, 'simplify')).toMatchObject({
      phase: 'correction',
      operatorExit: 'simplify',
    })
    const split = await legacyExit('split')
    expect(split.loop.operator(split.review, 'confirm', split.decisionId, undefined, 'simplify')).toMatchObject({
      operatorExit: 'simplify',
    })
    const redesigned = await legacyExit('redesign')
    const before = redesigned.journal.read()
    expect(() =>
      redesigned.loop.operator(redesigned.review, 'confirm', redesigned.decisionId, undefined, 'simplify'),
    ).toThrow('Simplify needs a plan that removes or splits the churning branch')
    expect(redesigned.journal.read()).toEqual(before)
  })

  it.each([
    ['Cat A', { ...first, category: 'A' as const }],
    ['unclassified', first],
  ])('refuses ship while a %s finding is open', async (_, current) => {
    const { loop, journal, review, decisionId } = await legacyExit('remove', current)
    const before = journal.read()
    expect(() => loop.operator(review, 'confirm', decisionId, undefined, 'ship')).toThrow(
      'Ship needs every open finding classified Cat B',
    )
    expect(journal.read()).toEqual(before)
    expect(loop.operator(review, 'confirm', decisionId, undefined, 'simplify')).toMatchObject({
      phase: 'correction',
      operatorExit: 'simplify',
    })
  })

  it('rejects a finding category outside the blocking floor', async () => {
    const loop = new ReviewLoop(new MemoryJournal(), 'tree-a')
    const review = await begin(loop, candidate(1, 'a', 'S'))
    await expect(block(loop, review, 'a', [{ ...first, category: 'C' as 'A' }])).rejects.toThrow(
      'Supply complete blocking findings only',
    )
  })

  it('refuses an exit while no exit gate is open', async () => {
    const loop = new ReviewLoop(new MemoryJournal(), 'tree-a')
    const review = await begin(loop, candidate(1, 'a', 'S'))
    await block(loop, review, 'a', [first])
    const proposal = await loop.run(
      { kind: 'decision', review, decision: { ...design, kind: 'scope' as const } },
      realCompare,
    )
    if (proposal.phase !== 'operator') throw new Error('Expected proposal')
    expect(() => loop.operator(review, 'confirm', proposal.decisionId, undefined, 'ship')).toThrow(
      'No exit gate is open',
    )
  })

  it('never treats a shipped plan as an applied correction', async () => {
    const journal = new MemoryJournal()
    const loop = new ReviewLoop(journal, 'tree-a')
    const { review, decisionId } = await exhausted(loop)
    loop.operator(review, 'confirm', decisionId, undefined, 'ship')
    await expect(begin(loop, { ...candidate(1, 'c', 'S'), appliedDecision: decisionId })).rejects.toThrow(
      'Applied decision is not an authorized correction',
    )
    const documented = await begin(loop, candidate(1, 'c', 'S'))
    expect(loop.status()).toMatchObject({ review: documented, phase: 'reviewing' })
  })

  it('replays an operator event that has no exit', async () => {
    const journal = new MemoryJournal()
    const loop = new ReviewLoop(journal, 'tree-a')
    const { review } = await exhausted(loop)
    journal.append(journal.lastId(), 'tree-a', { kind: 'operator', review, action: 'confirm' })
    const restored = new ReviewLoop(journal, 'tree-a').status()
    expect(restored).toMatchObject({ phase: 'correction', operator: 'confirm', operatorExit: undefined })
    expect(proposalHistory(journal.read())[0]).not.toHaveProperty('exit')
  })

  it('clears operatorExit on the next decision and on withdrawal', async () => {
    const journal = new MemoryJournal()
    const loop = new ReviewLoop(journal, 'tree-a')
    const { review, decisionId } = await exhausted(loop)
    expect(loop.operator(review, 'confirm', decisionId, undefined, 'ship')).toMatchObject({
      phase: 'correction',
      operatorExit: 'ship',
    })
    const replacement = await loop.run(
      {
        kind: 'decision',
        review,
        decision: { ...design, action: 'Accept a narrower checkout', kind: 'scope' as const },
      },
      realCompare,
    )
    expect(replacement).toMatchObject({ phase: 'operator', operator: undefined, operatorExit: undefined })
    expect(new ReviewLoop(journal, 'tree-a').status()).toMatchObject({ phase: 'operator', operatorExit: undefined })

    const withdrawn = new ReviewLoop(new MemoryJournal(), 'tree-a')
    const held = await begin(withdrawn, candidate(1, 'a'))
    await block(withdrawn, held, 'a', [first])
    const pending = await withdrawn.run(
      { kind: 'decision', review: held, decision: { ...design, kind: 'scope' as const } },
      realCompare,
    )
    if (pending.phase !== 'operator' || pending.decisionId === undefined) throw new Error('Expected proposal')
    withdrawn.withdraw({ tree: 'tree-a', review: held, sha: sha('a'), decisionId: pending.decisionId }, () => true)
    expect(withdrawn.status()).toMatchObject({ phase: 'diagnosis', operator: undefined, operatorExit: undefined })
  })
})
