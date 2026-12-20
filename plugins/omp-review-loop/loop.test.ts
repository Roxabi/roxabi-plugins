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
const design: Decision = {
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

async function exhausted(
  loop: ReviewLoop,
  choice: Decision['choice'] = 'remove',
  current: Finding = { ...first, category: 'B' },
) {
  const firstReview = await begin(loop, candidate(1, 'a', 'S'))
  await block(loop, firstReview, 'a', [first])
  await loop.run({ kind: 'decision', review: firstReview, decision: design }, realCompare)
  const review = await begin(loop, candidate(1, 'b', 'S'))
  await block(loop, review, 'b', [current])
  const proposal = await loop.run(
    {
      kind: 'decision',
      review,
      decision: { ...design, choice, plan: 'Serialize charges through the purchase ledger' },
    },
    realCompare,
  )
  if (proposal.phase !== 'operator' || proposal.decisionId === undefined) throw new Error('Expected proposal')
  return { review, decisionId: proposal.decisionId }
}

describe('delegated confirmation cap', () => {
  it.each(['pr', 'blocks'] as const)('caps %s grants across the stream until approval', async (scope) => {
    const journal = new MemoryJournal()
    const target = { pid: 42, session: 's', owner: 'owner' }
    const launch = { pid: 7, session: 'launch', owner: 'owner' }
    const resolve = scope === 'blocks' ? () => ({ id: 100, target }) : undefined
    const loop = new ReviewLoop(journal, 'tree-a', resolve)
    const start = await begin(loop, { ...candidate(1, 'a', 'S'), launch })
    await block(loop, start, 'a', [first])
    await loop.run({ kind: 'decision', review: start, decision: design }, realCompare)
    const review = await begin(loop, candidate(1, 'b', 'S'))
    await block(loop, review, 'b', [first])
    let proposal = await loop.run(
      { kind: 'decision', review, decision: { ...design, plan: 'Centralize the ledger' } },
      realCompare,
    )
    if (proposal.phase !== 'operator' || proposal.decisionId === undefined) throw new Error('Expected proposal')
    if (scope === 'pr') loop.setDelegation(1, review, undefined, target)
    expect(loop.status()).toMatchObject({ delegatedConfirms: 0, delegatedConfirmLimit: 1, delegatedCapReached: false })
    loop.coordinate(review, proposal.decisionId, 42, 's', 'revise', 'Use another plan')
    proposal = await loop.run(
      { kind: 'decision', review, decision: { ...design, plan: 'Own the purchase in the ledger' } },
      realCompare,
    )
    if (proposal.phase !== 'operator' || proposal.decisionId === undefined) throw new Error('Expected proposal')
    expect(proposal).toMatchObject({ delegatedConfirms: 0, analysisRequired: true })
    loop.coordinate(review, proposal.decisionId, 42, 's', 'analyze', 'Trace callers')
    proposal = await loop.run(
      {
        kind: 'decision',
        review,
        decision: {
          ...design,
          plan: 'Own the purchase in the ledger',
          designReview: {
            likelihood: 'high',
            basis: 'Both callers write independently',
            failedApproach: 'The guard only covers one caller',
            codeSmell: 'Duplicate ownership',
            callers: 'Checkout and retry',
          },
        },
      },
      realCompare,
    )
    if (proposal.phase !== 'operator' || proposal.decisionId === undefined) throw new Error('Expected proposal')
    expect(proposal).toMatchObject({ delegatedConfirms: 0, analysisRequired: false })
    loop.coordinate(review, proposal.decisionId, 42, 's', 'confirm', 'Proceed')
    expect(loop.status()).toMatchObject({ delegatedConfirms: 1 })
    const next = await begin(loop, candidate(1, 'c', 'S'))
    await block(loop, next, 'c', [first])
    proposal = await loop.run(
      { kind: 'decision', review: next, decision: { ...design, plan: 'Route purchase execution through storage' } },
      realCompare,
    )
    if (proposal.phase !== 'operator' || proposal.decisionId === undefined) throw new Error('Expected proposal')
    expect(proposal).toMatchObject({
      authority: 'operator',
      delegatedConfirms: 1,
      delegatedCapReached: true,
      analysisRequired: false,
    })
    expect(pendingReviews(journal.read(), resolve)).toMatchObject([{ delegatedCapReached: true, delegatedConfirms: 1 }])
    const cappedDecisionId = proposal.decisionId
    expect(() => loop.coordinate(next, cappedDecisionId, 42, 's', 'confirm', 'Proceed')).toThrow()
    expect(() => loop.coordinate(next, cappedDecisionId, 42, 's', 'analyze', 'Inspect')).toThrow()
    loop.coordinate(next, proposal.decisionId, 42, 's', 'revise', 'Choose another plan')
    proposal = await loop.run(
      { kind: 'decision', review: next, decision: { ...design, plan: 'Use a single purchase processor' } },
      realCompare,
    )
    if (proposal.phase !== 'operator' || proposal.decisionId === undefined) throw new Error('Expected proposal')
    expect(answer(loop, next, 'confirm')).toMatchObject({ phase: 'correction', delegatedConfirms: 1 })
    const replacement = await begin(loop, { ...candidate(2, 'd', 'S'), from: 1, launch })
    await block(loop, replacement, 'd', [first])
    await loop.run(
      { kind: 'decision', review: replacement, decision: { ...design, plan: 'Enforce uniqueness at insertion' } },
      realCompare,
    )
    const replacementHold = await begin(loop, candidate(2, 'e', 'S'))
    await block(loop, replacementHold, 'e', [first])
    proposal = await loop.run(
      {
        kind: 'decision',
        review: replacementHold,
        decision: { ...design, plan: 'Use an atomic purchase transaction' },
      },
      realCompare,
    )
    if (proposal.phase !== 'operator' || proposal.decisionId === undefined) throw new Error('Expected proposal')
    if (scope === 'pr') {
      const capped = { authority: 'operator', delegatedCapReached: true, delegatedConfirms: 1 }
      expect(proposal).toMatchObject(capped)
      expect(pendingReviews(journal.read())).toMatchObject([capped])
      loop.setDelegation(2, replacementHold, undefined, target)
    }
    expect(loop.status()).toMatchObject({ authority: 'operator', delegatedCapReached: true, delegatedConfirms: 1 })
    loop.coordinate(replacementHold, proposal.decisionId, 42, 's', 'stop', 'Stop safely')
    expect(loop.status()).toMatchObject({ phase: 'stopped', delegatedConfirms: 0 })
    const afterStop = await begin(loop, candidate(2, 'f', 'S'))
    await loop.run({ kind: 'verdict', review: afterStop, sha: sha('f'), verdict: 'approve', findings: [] }, realCompare)
    expect(loop.status()).toMatchObject({ phase: 'approved', delegatedConfirms: 0 })
  })

  it('replays multiple delegated confirmations recorded before the cap', async () => {
    const journal = new MemoryJournal()
    const loop = new ReviewLoop(journal, 'tree-a')
    const { review, decisionId } = await exhausted(loop)
    loop.setDelegation(1, review, undefined, { pid: 42, session: 's' })
    loop.coordinate(review, decisionId, 42, 's', 'confirm', 'Proceed')
    const firstConfirm = journal.read().at(-1)?.event
    if (firstConfirm?.kind !== 'coordinator') throw new Error('Expected recorded confirmation')

    const later = await begin(loop, candidate(1, 'c', 'S'))
    await block(loop, later, 'c', [first])
    const proposal = await loop.run(
      { kind: 'decision', review: later, decision: { ...design, plan: 'Serialize at storage' } },
      realCompare,
    )
    if (proposal.phase !== 'operator' || proposal.decisionId === undefined) throw new Error('Expected proposal')
    journal.append(journal.lastId(), 'tree-a', { ...firstConfirm, review: later, decisionId: proposal.decisionId })

    const reopened = new ReviewLoop(journal, 'tree-a')
    expect(reopened.status()).toMatchObject({ phase: 'correction', coordinatorConfirmed: true, delegatedConfirms: 2 })
  })

  it('resets the counter on approval and leaves other streams unchanged', async () => {
    const journal = new MemoryJournal()
    const loop = new ReviewLoop(journal, 'tree-a')
    const { review, decisionId } = await exhausted(loop)
    loop.setDelegation(1, review, undefined, { pid: 42, session: 's' })
    loop.coordinate(review, decisionId, 42, 's', 'confirm', 'Proceed')
    const approved = await begin(loop, candidate(1, 'c', 'S'))
    await loop.run({ kind: 'verdict', review: approved, sha: sha('c'), verdict: 'approve', findings: [] }, realCompare)
    expect(loop.status()).toMatchObject({ delegatedConfirms: 0, delegatedCapReached: false })
  })
})

describe('block delegation projection', () => {
  const launch = { pid: 7, session: 'launch', owner: 'owner-a' }
  const delegate = { pid: 8, session: 'resumed', owner: 'owner-a' }

  async function proposal(kind: Decision['impact']['kind'] = 'technical') {
    const journal = new MemoryJournal()
    let grant: { id: number; target?: typeof delegate } | undefined = { id: 100, target: delegate }
    const resolve = () => grant
    const loop = new ReviewLoop(journal, 'tree-a', resolve)
    const firstReview = await begin(loop, { ...candidate(1, 'a', 'S'), launch })
    await block(loop, firstReview, 'a', [first])
    await loop.run({ kind: 'decision', review: firstReview, decision: design }, realCompare)
    const review = await begin(loop, { ...candidate(1, 'b', 'S'), launch: { ...launch, pid: 99 } })
    await block(loop, review, 'b', [first])
    const result = await loop.run(
      {
        kind: 'decision',
        review,
        decision: {
          ...design,
          plan: 'Serialize charges through the purchase ledger',
          impact: { ...design.impact, kind },
        },
      },
      realCompare,
    )
    if (result.phase !== 'operator' || result.decisionId === undefined) throw new Error('Expected proposal')
    return {
      journal,
      loop,
      review,
      decisionId: result.decisionId,
      resolve,
      setGrant: (value: typeof grant) => {
        grant = value
      },
    }
  }

  it('freezes launch, applies inherited authority and replays decisions after policy removal', async () => {
    const { journal, loop, review, decisionId, resolve, setGrant } = await proposal()
    expect(delegationTargets(journal.read(), resolve)).toMatchObject([
      {
        launch,
        delegationScope: 'blocks',
        delegationId: 100,
        delegate: 8,
        delegateOwner: 'owner-a',
      },
    ])
    expect(pendingReviews(journal.read(), resolve)).toMatchObject([
      {
        authority: 'coordinator',
        delegationScope: 'blocks',
        coordinatorOwner: 'owner-a',
        coordinatorSession: 'resumed',
      },
    ])
    expect(() => loop.coordinate(review, decisionId, 8, 'resumed', 'confirm')).toThrow()
    expect(loop.coordinate(review, decisionId, 8, 'resumed', 'confirm', 'Proceed').phase).toBe('correction')
    setGrant(undefined)
    expect(new ReviewLoop(journal, 'tree-a', resolve).status()).toMatchObject({
      phase: 'correction',
      coordinatorAction: 'confirm',
    })
    expect(() => loop.coordinate(review, decisionId, 8, 'resumed', 'confirm', 'Again')).toThrow()
  })

  it('gives PR grants and tombstones precedence and rejects stale block overrides', async () => {
    const { journal, loop, review, resolve, setGrant } = await proposal()
    expect(() => loop.setDelegation(1, review, 100, undefined)).toThrow()
    setGrant({ id: 101, target: delegate })
    expect(() => loop.setDelegation(1, review, 100, undefined, 'blocks')).toThrow()
    loop.setDelegation(1, review, 101, { pid: 42, session: 'pr', owner: 'other' }, 'blocks')
    const prGrant = delegationTargets(journal.read(), resolve)[0]
    expect(prGrant).toMatchObject({ delegationScope: 'pr', delegate: 42 })
    setGrant({ id: 102, target: delegate })
    expect(loop.status()).toMatchObject({ delegationScope: 'pr', coordinator: 42 })
    expect(() => loop.setDelegation(1, review, 102, undefined, 'blocks')).toThrow()
    loop.setDelegation(1, review, prGrant.delegationId)
    expect(delegationTargets(journal.read(), resolve)[0]).toMatchObject({ delegationScope: 'pr', delegate: undefined })
    expect(new ReviewLoop(journal, 'tree-a', resolve).status()).toMatchObject({ authority: 'operator' })
  })

  it('permits only revision of risk and never delegates scope or criteria', async () => {
    const risk = await proposal('risk')
    expect(risk.loop.status()).toMatchObject({ authority: 'operator', reviewRiskOnly: true })
    expect(() => risk.loop.coordinate(risk.review, risk.decisionId, 8, 'resumed', 'confirm', 'Proceed')).toThrow()
    expect(() => risk.loop.coordinate(risk.review, risk.decisionId, 8, 'resumed', 'stop', 'Stop')).toThrow()
    expect(() => risk.loop.coordinate(risk.review, risk.decisionId, 8, 'resumed', 'analyze', 'Inspect')).toThrow()
    expect(risk.loop.coordinate(risk.review, risk.decisionId, 8, 'resumed', 'revise', 'Keep the mandate').phase).toBe(
      'diagnosis',
    )
    for (const kind of ['scope', 'criteria'] as const) {
      const item = await proposal(kind)
      expect(item.loop.status()).toMatchObject({ authority: 'operator', reviewRiskOnly: false })
      expect(() => item.loop.coordinate(item.review, item.decisionId, 8, 'resumed', 'revise', 'Change')).toThrow()
      expect(() => item.loop.coordinate(item.review, item.decisionId, 8, 'resumed', 'analyze', 'Inspect')).toThrow()
      expect(item.loop.status()).toMatchObject({ arbitrationCount: 0 })
    }
  })

  it('reports unreachable delegates without revealing their session or owner', async () => {
    const { journal, resolve } = await proposal()
    const status = new ReviewLoop(journal, 'tree-a', resolve, () => false).status()
    expect(status).toMatchObject({ authority: 'operator', reviewRiskOnly: false, reactivationRequired: true })
    expect(JSON.stringify(status)).not.toContain('owner-a')
    expect(JSON.stringify(status)).not.toContain('resumed')
  })

  it('prevents an inherited revocation from falling back to automatic bounded authority', async () => {
    const journal = new MemoryJournal()
    const resolve = () => ({ id: 100 })
    const loop = new ReviewLoop(journal, 'tree-a', resolve)
    const firstReview = await begin(loop, {
      ...candidate(1, 'a', 'S'),
      budget: 'bounded',
      coordinator: 7,
      coordinatorSession: 'launch',
      launch,
    })
    await block(loop, firstReview, 'a', [first])
    await loop.run({ kind: 'decision', review: firstReview, decision: design }, realCompare)
    const review = await begin(loop, candidate(1, 'b', 'S'))
    await block(loop, review, 'b', [first])
    const result = await loop.run(
      {
        kind: 'decision',
        review,
        decision: { ...design, plan: 'Serialize charges through the purchase ledger' },
      },
      realCompare,
    )
    expect(result).toMatchObject({ phase: 'operator', authority: 'operator', coordinator: undefined })
    expect(delegationTargets(journal.read(), resolve)[0]).toMatchObject({
      delegationScope: 'blocks',
      delegationId: 100,
      delegate: undefined,
    })
    if (result.phase !== 'operator' || result.decisionId === undefined) throw new Error('Expected proposal')
    const id = result.decisionId
    expect(() => loop.coordinate(review, id, 7, 'launch', 'confirm')).toThrow()
  })

  it('accepts one decision and rejects a different owner even with a matching process', async () => {
    const { journal, loop, review, decisionId } = await proposal()
    const mismatch = () => ({ id: 100, target: { ...delegate, owner: 'other' } })
    expect(pendingReviews(journal.read(), mismatch)).toMatchObject([{ authority: 'operator' }])
    const rival = new ReviewLoop(journal, 'tree-a', () => ({ id: 100, target: delegate }))
    loop.coordinate(review, decisionId, 8, 'resumed', 'revise', 'Use a single owner')
    expect(() => rival.coordinate(review, decisionId, 8, 'resumed', 'confirm', 'Proceed')).toThrow()
    expect(new ReviewLoop(journal, 'tree-a').status()).toMatchObject({ phase: 'diagnosis' })
  })

  it('does not infer strict legacy launches and only matches legacy bounded dispatchers exactly', async () => {
    const journal = new MemoryJournal()
    const resolve = () => ({ id: 1, target: { pid: 7, session: 'launch' } })
    const strict = new ReviewLoop(journal, 'strict', resolve)
    await begin(strict, { ...candidate(1, 'a'), coordinator: 7, coordinatorSession: 'launch' })
    const bounded = new ReviewLoop(journal, 'bounded', resolve)
    await begin(bounded, { ...candidate(2, 'b'), budget: 'bounded', coordinator: 7, coordinatorSession: 'launch' })
    expect(delegationTargets(journal.read(), resolve)).toMatchObject([
      { pr: 1, launch: undefined, delegationId: undefined },
      { pr: 2, launch: { pid: 7, session: 'launch' }, delegationScope: 'blocks' },
    ])
    expect(delegationTargets(journal.read(), () => ({ id: 2, target: { pid: 7, session: 'other' } }))[1]).toMatchObject(
      { delegationId: undefined },
    )
  })
})

describe('technical analysis and arbitration chains', () => {
  const analysis = {
    likelihood: 'high' as const,
    basis: 'Both paths insert independently into the same ledger',
    failedApproach: 'The form guard only covers the initial checkout',
    codeSmell: 'Duplicate ownership',
    callers: 'Checkout and retry',
  }

  it('holds for analysis, accepts the same justified plan and replays one request', async () => {
    const journal = new MemoryJournal()
    const loop = new ReviewLoop(journal, 'tree-a')
    const { review, decisionId } = await exhausted(loop)
    loop.setDelegation(1, review, undefined, { pid: 42, session: 's' })
    expect(loop.status()).toMatchObject({ arbitrationCount: 1, arbitrationChain: false, analysisRequired: false })
    expect(() => loop.coordinate(review, decisionId, 42, 's', 'analyze', '')).toThrow()
    expect(() => loop.coordinate(review, decisionId, 42, 's', 'analyze', 'x'.repeat(601))).toThrow()
    expect(loop.coordinate(review, decisionId, 42, 's', 'analyze', 'Inspect callers')).toMatchObject({
      phase: 'diagnosis',
      coordinatorAction: 'analyze',
      coordinatorFeedback: 'Inspect callers',
      analyzedDecisionId: decisionId,
      analyzedDecision: { plan: 'Serialize charges through the purchase ledger' },
      rejectedDecisionId: undefined,
      arbitrationCount: 1,
    })
    expect(() => loop.coordinate(review, decisionId, 42, 's', 'confirm', 'Old')).toThrow()
    const unchanged = { ...design, plan: 'Serialize charges through the purchase ledger' }
    await expect(loop.run({ kind: 'decision', review, decision: unchanged }, realCompare)).rejects.toThrow()
    for (const invalid of [
      { ...analysis, codeSmell: ' ' },
      { ...analysis, callers: 'x'.repeat(601) },
    ]) {
      await expect(
        loop.run(
          {
            kind: 'decision',
            review,
            decision: { ...unchanged, designReview: invalid },
          },
          realCompare,
        ),
      ).rejects.toThrow()
    }
    const next = await loop.run(
      { kind: 'decision', review, decision: { ...unchanged, designReview: analysis } },
      realCompare,
    )
    expect(next).toMatchObject({ phase: 'operator', authority: 'coordinator', arbitrationCount: 1 })
    if (next.phase !== 'operator' || next.decisionId === undefined) throw new Error('Expected proposal')
    expect(next.decisionId).not.toBe(decisionId)
    expect(new ReviewLoop(journal, 'tree-a').status()).toMatchObject({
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
        const loop = new ReviewLoop(journal, 'tree-a')
        const { review, decisionId } = await exhausted(loop)
        loop.setDelegation(1, review, undefined, { pid: 42, session: 's' })
        loop.coordinate(review, decisionId, 42, 's', 'analyze', 'Trace callers')
        const decision = {
          ...design,
          plan: 'Change the purchase workflow',
          impact: { ...design.impact, kind },
          designReview: analysis,
        }
        await expect(
          loop.run(
            { kind: 'decision', review, decision: { ...decision, designReview: design.designReview } },
            realCompare,
          ),
        ).rejects.toThrow()
        const proposal = await loop.run({ kind: 'decision', review, decision }, realCompare)
        expect(proposal).toMatchObject({
          phase: 'operator',
          authority: 'operator',
          arbitrationCount: 1,
          analysisRequired: false,
          decision: { impact: { kind }, designReview: analysis },
        })
        if (proposal.phase !== 'operator' || proposal.decisionId === undefined) throw new Error('Expected proposal')
        expect(proposal.decisionId).not.toBe(decisionId)
        expect(new ReviewLoop(journal, 'tree-a').status()).toMatchObject({
          phase: 'operator',
          authority: 'operator',
          arbitrationCount: 1,
          decision: { impact: { kind }, designReview: analysis },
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
    const loop = new ReviewLoop(journal, 'tree-a')
    const { review, decisionId } = await exhausted(loop)
    loop.setDelegation(1, review, undefined, { pid: 42, session: 's' })
    loop.coordinate(review, decisionId, 42, 's', 'analyze', 'Trace callers')
    journal.append(journal.lastId(), 'tree-a', {
      kind: 'decision',
      review,
      decision: { ...design, impact: { ...design.impact, kind: 'scope' } },
    })
    expect(() => new ReviewLoop(journal, 'tree-a').status()).toThrow()
    expect(() => pendingReviews(journal.read())).toThrow()
  })

  it('counts a technical hold answered by the operator before a later delegation', async () => {
    const journal = new MemoryJournal()
    const loop = new ReviewLoop(journal, 'tree-a')
    const { review } = await exhausted(loop)
    expect(loop.status()).toMatchObject({ authority: 'operator', arbitrationCount: 1 })
    expect(answer(loop, review, 'confirm').phase).toBe('correction')
    const later = await begin(loop, candidate(1, 'c', 'S'))
    await block(loop, later, 'c', [first])
    const proposal = await loop.run(
      { kind: 'decision', review: later, decision: { ...design, plan: 'Centralize purchase execution' } },
      realCompare,
    )
    expect(proposal).toMatchObject({ authority: 'operator', arbitrationCount: 2, arbitrationChain: true })
    loop.setDelegation(1, later, undefined, { pid: 42, session: 's' })
    expect(loop.status()).toMatchObject({ authority: 'coordinator', arbitrationCount: 2, analysisRequired: true })
    expect(new ReviewLoop(journal, 'tree-a').status()).toMatchObject({ arbitrationCount: 2, analysisRequired: true })
  })

  it('counts revised technical proposals but not ordinary or mandate-changing decisions', async () => {
    const journal = new MemoryJournal()
    const loop = new ReviewLoop(journal, 'tree-a')
    const firstReview = await begin(loop, candidate(1, 'a', 'S'))
    await block(loop, firstReview, 'a', [first])
    await loop.run({ kind: 'decision', review: firstReview, decision: design }, realCompare)
    expect(loop.status()).toMatchObject({ arbitrationCount: 0, arbitrationChain: false })
    const review = await begin(loop, candidate(1, 'b', 'S'))
    await block(loop, review, 'b', [first])
    const proposal = await loop.run(
      {
        kind: 'decision',
        review,
        decision: { ...design, plan: 'Serialize charges through the purchase ledger' },
      },
      realCompare,
    )
    if (proposal.phase !== 'operator' || proposal.decisionId === undefined) throw new Error('Expected proposal')
    loop.setDelegation(1, review, undefined, { pid: 42, session: 's' })
    loop.coordinate(review, proposal.decisionId, 42, 's', 'revise', 'Use another plan')
    const next = await loop.run(
      {
        kind: 'decision',
        review,
        decision: { ...design, plan: 'Move ownership into the ledger' },
      },
      realCompare,
    )
    expect(next).toMatchObject({
      arbitrationCount: 2,
      arbitrationChain: true,
      analysisRequired: true,
      previousArbitration: {
        review,
        decisionId: proposal.decisionId,
        plan: 'Serialize charges through the purchase ledger',
      },
    })
    expect(pendingReviews(journal.read())).toMatchObject([
      { arbitrationCount: 2, arbitrationChain: true, analysisRequired: true },
    ])
    expect(new ReviewLoop(journal, 'tree-a').status()).toMatchObject({ arbitrationCount: 2, analysisRequired: true })
    if (next.phase !== 'operator' || next.decisionId === undefined) throw new Error('Expected proposal')
    loop.coordinate(review, next.decisionId, 42, 's', 'analyze', 'Trace callers')
    const reply = await loop.run(
      {
        kind: 'decision',
        review,
        decision: { ...design, plan: 'Move ownership into the ledger', designReview: analysis },
      },
      realCompare,
    )
    expect(reply).toMatchObject({ arbitrationCount: 2, analysisRequired: false })
    expect(pendingReviews(journal.read())).toMatchObject([{ arbitrationCount: 2, analysisRequired: false }])
    if (reply.phase !== 'operator' || reply.decisionId === undefined) throw new Error('Expected analysis reply')
    loop.coordinate(review, reply.decisionId, 42, 's', 'revise', 'Use a different plan')
    const fresh = await loop.run(
      {
        kind: 'decision',
        review,
        decision: { ...design, plan: 'Centralize purchase execution', designReview: analysis },
      },
      realCompare,
    )
    expect(fresh).toMatchObject({ arbitrationCount: 3, analysisRequired: true })
    expect(new ReviewLoop(journal, 'tree-a').status()).toMatchObject({ analysisRequired: true })
    if (fresh.phase !== 'operator' || fresh.decisionId === undefined) throw new Error('Expected fresh proposal')
    loop.coordinate(review, fresh.decisionId, 42, 's', 'stop', 'Stop')
    expect(new ReviewLoop(journal, 'tree-a').status()).toMatchObject({
      arbitrationCount: 0,
      arbitrationChain: false,
      analysisRequired: false,
    })
  })

  it('escalates a later technical hold after a delegated confirm, including after risk revision', async () => {
    const journal = new MemoryJournal()
    const loop = new ReviewLoop(journal, 'tree-a')
    const { review, decisionId } = await exhausted(loop)
    loop.setDelegation(1, review, undefined, { pid: 42, session: 's' })
    loop.coordinate(review, decisionId, 42, 's', 'confirm', 'Proceed')

    const later = await begin(loop, candidate(1, 'c', 'S'))
    await block(loop, later, 'c', [first])
    const risk = await loop.run(
      {
        kind: 'decision',
        review: later,
        decision: { ...design, plan: 'Use an external payment processor', impact: { ...design.impact, kind: 'risk' } },
      },
      realCompare,
    )
    expect(risk).toMatchObject({ arbitrationCount: 1, reviewRiskOnly: true, analysisRequired: false })
    if (risk.phase !== 'operator' || risk.decisionId === undefined) throw new Error('Expected risk proposal')
    loop.coordinate(later, risk.decisionId, 42, 's', 'revise', 'Stay within the mandate')
    const technical = await loop.run(
      {
        kind: 'decision',
        review: later,
        decision: { ...design, plan: 'Centralize purchase execution', designReview: analysis },
      },
      realCompare,
    )
    expect(technical).toMatchObject({
      arbitrationCount: 2,
      arbitrationChain: true,
      analysisRequired: false,
      authority: 'operator',
      delegatedCapReached: true,
    })
    if (technical.phase !== 'operator' || technical.decisionId === undefined) throw new Error('Expected proposal')
    const technicalId = technical.decisionId
    expect(() => loop.coordinate(later, technicalId, 42, 's', 'analyze', 'Trace callers')).toThrow()
    loop.operator(later, 'confirm', technicalId)
    const final = await begin(loop, candidate(1, 'd', 'S'))
    const approved = await loop.run(
      { kind: 'verdict', review: final, sha: sha('d'), verdict: 'approve', findings: [] },
      realCompare,
    )
    expect(approved).toMatchObject({ arbitrationCount: 0, arbitrationChain: false, analysisRequired: false })
  })

  it('lets an automatic bounded launcher analyze and confirm without adding a budget extension', async () => {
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
        decision: { ...design, plan: 'Serialize charges through the purchase ledger' },
      },
      realCompare,
    )
    if (proposal.phase !== 'operator' || proposal.decisionId === undefined) throw new Error('Expected proposal')
    const id = proposal.decisionId
    expect(() => loop.coordinate(review, id, 7, 'launch', 'analyze')).toThrow()
    loop.coordinate(review, id, 7, 'launch', 'analyze', 'Inspect callers')
    const next = await loop.run(
      {
        kind: 'decision',
        review,
        decision: { ...design, plan: 'Serialize charges through the purchase ledger', designReview: analysis },
      },
      realCompare,
    )
    if (next.phase !== 'operator' || next.decisionId === undefined) throw new Error('Expected proposal')
    expect(loop.coordinate(review, next.decisionId, 7, 'launch', 'confirm').phase).toBe('correction')
    expect(new ReviewLoop(journal, 'tree-a').status()).toMatchObject({ phase: 'correction', budget: 'bounded' })
  })
})

describe('explicit review delegation', () => {
  it('requires an exact grant, pending vote, process, session and guidance on strict exhausted reviews', async () => {
    const journal = new MemoryJournal()
    const loop = new ReviewLoop(journal, 'tree-a')
    const { review, decisionId } = await exhausted(loop)
    expect(loop.status()).toMatchObject({ authority: 'operator' })
    loop.setDelegation(1, review, undefined, { pid: 42, session: 'session-one' })
    const grant = delegationTargets(journal.read())[0].delegationId
    expect(grant).toBeDefined()
    expect(pendingReviews(journal.read())).toMatchObject([
      {
        authority: 'coordinator',
        coordinator: 42,
        coordinatorSession: 'session-one',
        delegationId: grant,
      },
    ])
    expect(() => loop.coordinate(review, decisionId, 42, 'session-one', 'confirm')).toThrow()
    expect(() => loop.coordinate(review, decisionId, 42, 'session-one', 'confirm', ' '.repeat(2))).toThrow()
    expect(() => loop.coordinate(review, decisionId, 42, 'session-one', 'confirm', 'x'.repeat(601))).toThrow()
    expect(() => loop.coordinate(review, decisionId, 43, 'session-one', 'confirm', 'Proceed')).toThrow()
    expect(() => loop.coordinate(review, decisionId, 42, 'other-session', 'confirm', 'Proceed')).toThrow()
    expect(() => loop.coordinate(review, decisionId + 1, 42, 'session-one', 'confirm', 'Proceed')).toThrow()
    expect(loop.coordinate(review, decisionId, 42, 'session-one', 'confirm', 'Proceed')).toMatchObject({
      phase: 'correction',
      coordinatorAction: 'confirm',
      coordinatorConfirmed: true,
      coordinatorFeedback: 'Proceed',
    })
    expect(() => loop.coordinate(review, decisionId, 42, 'session-one', 'confirm', 'Proceed')).toThrow()
  })

  it('revises without extending the mandate, clears its guidance on resubmission and can arbitrate again', async () => {
    const journal = new MemoryJournal()
    const loop = new ReviewLoop(journal, 'tree-a')
    const { review, decisionId } = await exhausted(loop)
    loop.setDelegation(1, review, undefined, { pid: 42, session: 'session-one' })
    expect(loop.coordinate(review, decisionId, 42, 'session-one', 'revise', 'Use a single owner')).toMatchObject({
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
          decision: { ...design, impact: { ...design.impact, kind: 'risk' } },
        },
        realCompare,
      ),
    ).rejects.toThrow('original mandate')
    await expect(
      loop.run(
        {
          kind: 'decision',
          review,
          decision: { ...design, plan: 'Serialize charges through the purchase ledger' },
        },
        realCompare,
      ),
    ).rejects.toThrow('different plan')
    const next = await loop.run(
      {
        kind: 'decision',
        review,
        decision: { ...design, plan: 'Move the invariant into the purchase ledger' },
      },
      realCompare,
    )
    expect(next).toMatchObject({
      phase: 'operator',
      authority: 'coordinator',
      coordinatorFeedback: undefined,
      coordinatorAction: undefined,
    })
    if (next.phase !== 'operator' || next.decisionId === undefined) throw new Error('Expected replacement proposal')
    expect(() => loop.coordinate(review, decisionId, 42, 'session-one', 'confirm', 'Old vote')).toThrow()
    expect(loop.coordinate(review, next.decisionId, 42, 'session-one', 'stop', 'Do not proceed')).toMatchObject({
      phase: 'stopped',
      coordinatorAction: 'stop',
      coordinatorConfirmed: false,
    })
    const grant = delegationTargets(journal.read())[0].delegationId
    loop.setDelegation(1, review, grant)
    expect(loop.status().phase).toBe('stopped')
    expect(new ReviewLoop(journal, 'tree-a').status().phase).toBe('stopped')
  })

  async function handOffCorrection() {
    const journal = new MemoryJournal()
    const a = new ReviewLoop(journal, 'tree-a')
    const { review, decisionId } = await exhausted(a)
    a.setDelegation(1, review, undefined, { pid: 42, session: 'old-session' })
    a.coordinate(review, decisionId, 42, 'old-session', 'confirm', 'Proceed')
    const b = new ReviewLoop(journal, 'tree-b')
    const newer = await begin(b, candidate(1, 'c', 'S'))
    const grant = delegationTargets(journal.read())[0].delegationId
    const proposeRisk = async () => {
      const risk = await a.run(
        {
          kind: 'decision',
          review,
          decision: { ...design, plan: 'Expose purchase details', impact: { ...design.impact, kind: 'risk' } },
        },
        realCompare,
      )
      if (risk.phase !== 'operator' || risk.decisionId === undefined) throw new Error('Expected risk proposal')
      return risk.decisionId
    }
    return { journal, a, b, review, newer, grant, proposeRisk }
  }

  it('applies revocation to a later proposal from an older worktree, including on replay', async () => {
    const { journal, a, b, review, newer, grant, proposeRisk } = await handOffCorrection()
    b.setDelegation(1, newer, grant)
    const id = await proposeRisk()
    const unassigned = {
      review,
      authority: 'operator',
      reviewRiskOnly: false,
      coordinator: undefined,
      delegationId: undefined,
    }
    expect(pendingReviews(journal.read())).toMatchObject([{ ...unassigned, coordinatorSession: undefined }])
    expect(() => a.coordinate(review, id, 42, 'old-session', 'revise', 'Revise')).toThrow()
    expect(new ReviewLoop(journal, 'tree-a').status()).toMatchObject({ ...unassigned, phase: 'operator' })
  })

  it('propagates reassignment to an older active proposal but not to a replacement PR', async () => {
    const { journal, a, b, review, newer, grant, proposeRisk } = await handOffCorrection()
    const id = await proposeRisk()
    b.setDelegation(1, newer, grant, { pid: 43, session: 'new-session' })
    const revisedGrant = delegationTargets(journal.read())[0].delegationId
    expect(pendingReviews(journal.read())).toMatchObject([
      { review, reviewRiskOnly: true, authority: 'operator', coordinator: 43, coordinatorSession: 'new-session' },
    ])
    expect(() => a.coordinate(review, id, 42, 'old-session', 'revise', 'Revise')).toThrow()
    const c = new ReviewLoop(journal, 'tree-c')
    const replacement = await begin(c, { ...candidate(2, 'd', 'S'), from: 1 })
    expect(c.status()).toMatchObject({ review: replacement, coordinator: undefined, delegationId: undefined })
    expect(a.coordinate(review, id, 43, 'new-session', 'revise', 'Keep the original mandate').phase).toBe('diagnosis')
    expect(new ReviewLoop(journal, 'tree-a').status()).toMatchObject({
      review,
      phase: 'diagnosis',
      coordinator: 43,
      delegationId: revisedGrant,
    })
  })

  it('does not retroactively revoke a bounded automatic correction when delegation changes', async () => {
    const journal = new MemoryJournal()
    const loop = new ReviewLoop(journal, 'tree-a')
    const firstReview = await begin(loop, { ...candidate(1, 'a', 'S'), budget: 'bounded' })
    await block(loop, firstReview, 'a', [first])
    await loop.run({ kind: 'decision', review: firstReview, decision: design }, realCompare)
    const review = await begin(loop, candidate(1, 'b', 'S'))
    await block(loop, review, 'b', [first])
    const proposal = await loop.run(
      {
        kind: 'decision',
        review,
        decision: { ...design, plan: 'Serialize charges through the purchase ledger' },
      },
      realCompare,
    )
    expect(proposal.phase).toBe('correction')
    loop.setDelegation(1, review, undefined, { pid: 42, session: 's' })
    expect(loop.status().phase).toBe('correction')
    const grant = delegationTargets(journal.read())[0].delegationId
    loop.setDelegation(1, review, grant)
    expect(loop.status().phase).toBe('correction')
    expect(new ReviewLoop(journal, 'tree-a').status().phase).toBe('correction')
  })

  it('inherits an active grant only for the same PR across heads and worktrees', async () => {
    const journal = new MemoryJournal()
    const firstTree = new ReviewLoop(journal, 'tree-a')
    const firstReview = await begin(firstTree, candidate(1, 'a', 'S'))
    firstTree.setDelegation(1, firstReview, undefined, { pid: 42, session: 's' })
    const grant = delegationTargets(journal.read())[0].delegationId
    await firstTree.run(
      { kind: 'verdict', review: firstReview, sha: sha('a'), verdict: 'approve', findings: [] },
      realCompare,
    )
    const secondTree = new ReviewLoop(journal, 'tree-b')
    const nextReview = await begin(secondTree, candidate(1, 'b', 'S'))
    expect(secondTree.status()).toMatchObject({ coordinator: 42, delegationId: grant, budget: 'strict' })
    expect(delegationTargets(journal.read())).toMatchObject([
      { pr: 1, tree: 'tree-b', review: nextReview, delegate: 42, delegationId: grant },
    ])
    await secondTree.run(
      { kind: 'verdict', review: nextReview, sha: sha('b'), verdict: 'approve', findings: [] },
      realCompare,
    )
    const replacement = await begin(secondTree, { ...candidate(2, 'c', 'S'), from: 1 })
    expect(delegationTargets(journal.read()).find((target) => target.pr === 2)).toMatchObject({
      review: replacement,
      delegationId: undefined,
      delegate: undefined,
    })
  })

  it('anchors grants and revocations to the latest review and never restores implicit authority', async () => {
    const journal = new MemoryJournal()
    const a = new ReviewLoop(journal, 'tree-a')
    const initial = await begin(a, {
      ...candidate(1, 'a', 'S'),
      budget: 'bounded',
      coordinator: 9,
      coordinatorSession: 'implicit',
    })
    a.setDelegation(1, initial, undefined, { pid: 42, session: 'explicit' })
    const grant = delegationTargets(journal.read())[0].delegationId
    expect(() => a.setDelegation(1, initial, undefined, { pid: 43, session: 'other' })).toThrow()
    expect(() => a.setDelegation(1, initial, grant, { pid: 42, session: 'explicit' })).toThrow()
    a.setDelegation(1, initial, grant)
    const revoked = delegationTargets(journal.read())[0].delegationId
    expect(revoked).not.toBe(grant)
    expect(() => a.setDelegation(1, initial, revoked)).toThrow()
    await block(a, initial, 'a', [first])
    await a.run({ kind: 'decision', review: initial, decision: design }, realCompare)
    const b = new ReviewLoop(journal, 'tree-b')
    const review = await begin(b, candidate(1, 'b', 'S'))
    expect(() => a.setDelegation(1, initial, revoked, { pid: 42, session: 'explicit' })).toThrow()
    expect(delegationTargets(journal.read())).toMatchObject([
      { pr: 1, tree: 'tree-b', review, delegationId: revoked, delegate: undefined },
    ])
    await block(b, review, 'b', [first])
    const proposal = await b.run(
      {
        kind: 'decision',
        review,
        decision: { ...design, plan: 'Serialize charges through the purchase ledger' },
      },
      realCompare,
    )
    expect(proposal).toMatchObject({
      phase: 'operator',
      authority: 'operator',
      coordinator: undefined,
      delegationId: undefined,
    })
    if (proposal.phase !== 'operator' || proposal.decisionId === undefined) throw new Error('Expected proposal')
    const { decisionId } = proposal
    expect(() => b.coordinate(review, decisionId, 9, undefined, 'confirm')).toThrow()
    expect(b.operator(review, 'confirm', decisionId).phase).toBe('correction')
    const replacement = await begin(b, { ...candidate(2, 'c', 'S'), from: 1 })
    expect(delegationTargets(journal.read()).find((target) => target.pr === 2)).toMatchObject({
      review: replacement,
      delegationId: undefined,
      delegate: undefined,
    })
  })

  it('rejects stale grants and replayed events instead of granting a different proposal', async () => {
    const journal = new MemoryJournal()
    const loop = new ReviewLoop(journal, 'tree-a')
    const { review, decisionId } = await exhausted(loop)
    expect(() => loop.setDelegation(2, review, undefined, { pid: 42, session: 's' })).toThrow()
    expect(() => loop.setDelegation(1, review, undefined, { pid: 0, session: 's' })).toThrow()
    expect(() => loop.setDelegation(1, review, undefined, { pid: 42, session: '' })).toThrow()
    loop.setDelegation(1, review, undefined, { pid: 42, session: 's' })
    const grant = delegationTargets(journal.read())[0].delegationId
    loop.setDelegation(1, review, grant)
    expect(() => loop.coordinate(review, decisionId, 42, 's', 'confirm', 'Proceed')).toThrow()
    const entries = journal.read()
    const bad: Entry = {
      id: journal.lastId() + 1,
      at: 1,
      tree: 'tree-a',
      event: {
        kind: 'delegation',
        review,
        pr: 1,
        expectedDelegationId: grant,
        target: { pid: 42, session: 's' },
      },
    }
    expect(() => delegationTargets([...entries, bad])).toThrow('invalid delegation')
  })

  it('allows a later technical decision after the human rejects a mandate change', async () => {
    const journal = new MemoryJournal()
    const loop = new ReviewLoop(journal, 'tree-a')
    const { review, decisionId } = await exhausted(loop)
    loop.setDelegation(1, review, undefined, { pid: 42, session: 's' })
    expect(loop.coordinate(review, decisionId, 42, 's', 'confirm', 'Proceed').phase).toBe('correction')
    const exception = await loop.run(
      {
        kind: 'decision',
        review,
        decision: { ...design, plan: 'Expand purchase scope', impact: { ...design.impact, kind: 'scope' } },
      },
      realCompare,
    )
    if (exception.phase !== 'operator' || exception.decisionId === undefined) throw new Error('Expected exception')
    expect(exception.authority).toBe('operator')
    loop.operator(review, 'keep', exception.decisionId)
    await expect(
      loop.run(
        {
          kind: 'decision',
          review,
          decision: { ...design, plan: 'Expand purchase scope' },
        },
        realCompare,
      ),
    ).rejects.toThrow('different plan')
    const technical = await loop.run(
      {
        kind: 'decision',
        review,
        decision: { ...design, plan: 'Enforce uniqueness in the purchase ledger' },
      },
      realCompare,
    )
    if (technical.phase !== 'operator' || technical.decisionId === undefined)
      throw new Error('Expected technical decision')
    expect(technical.authority).toBe('operator')
    const technicalId = technical.decisionId
    expect(() => loop.coordinate(review, technicalId, 42, 's', 'confirm', 'Proceed within the mandate')).toThrow()
    expect(loop.operator(review, 'confirm', technicalId).phase).toBe('correction')
  })

  it('keeps scope, criteria and risk decisions with the human', async () => {
    for (const kind of ['scope', 'criteria', 'risk'] as const) {
      const journal = new MemoryJournal()
      const loop = new ReviewLoop(journal, 'tree-a')
      const review = await begin(loop, candidate(1, 'a', 'S'))
      loop.setDelegation(1, review, undefined, { pid: 42, session: 's' })
      await block(loop, review, 'a', [first])
      const proposal = await loop.run(
        {
          kind: 'decision',
          review,
          decision: {
            ...design,
            impact: { ...design.impact, kind },
          },
        },
        realCompare,
      )
      expect(proposal).toMatchObject({ authority: 'operator' })
      if (proposal.phase !== 'operator' || proposal.decisionId === undefined) throw new Error('Expected proposal')
      const { decisionId } = proposal
      expect(() => loop.coordinate(review, decisionId, 42, 's', 'confirm', 'Proceed')).toThrow()
      expect(loop.operator(review, 'confirm', decisionId).phase).toBe('correction')
    }
  })
})

describe('review loop', () => {
  it('requires an explicit structural assessment at the tier limit even without recurrence or for mandate changes', async () => {
    const journal = new MemoryJournal()
    const loop = new ReviewLoop(journal, 'tree-a')
    const review = await begin(loop, candidate(1, 'a', 'S'))
    expect(await block(loop, review, 'a', [first])).toMatchObject({ matches: [], blocks: 1, limit: 1 })
    const before = journal.read()
    for (const impact of [design.impact, { ...design.impact, kind: 'scope' as const }]) {
      await expect(
        loop.run({ kind: 'decision', review, decision: { ...design, designReview: undefined, impact } }, realCompare),
      ).rejects.toThrow('architectural flaw')
    }
    for (const assessment of [
      { ...design.designReview, likelihood: 'certain' },
      { ...design.designReview, basis: ' ' },
      { ...design.designReview, failedApproach: 'x'.repeat(601) },
      { likelihood: 'low', basis: ' Same evidence ', failedApproach: 'same   EVIDENCE' },
    ]) {
      await expect(
        loop.run(
          { kind: 'decision', review, decision: { ...design, designReview: assessment } as Decision },
          realCompare,
        ),
      ).rejects.toThrow('architectural flaw')
    }
    expect(journal.read()).toEqual(before)
    expect(await loop.run({ kind: 'decision', review, decision: design }, realCompare)).toMatchObject({
      phase: 'correction',
      decision: { designReview: { likelihood: 'unknown' } },
    })
  })

  it('validates an optional assessment below the threshold without requiring one', async () => {
    const journal = new MemoryJournal()
    const loop = new ReviewLoop(journal, 'tree-a')
    const review = await begin(loop, candidate(1, 'a', 'L'))
    await block(loop, review, 'a', [first])
    const proposal = { ...design, impact: { ...design.impact, kind: 'scope' as const } }
    const before = journal.read()
    await expect(
      loop.run(
        {
          kind: 'decision',
          review,
          decision: { ...proposal, designReview: { likelihood: 'low', basis: '', failedApproach: 'Old plan' } },
        },
        realCompare,
      ),
    ).rejects.toThrow('architectural flaw')
    expect(journal.read()).toEqual(before)
    expect(
      await loop.run({ kind: 'decision', review, decision: { ...proposal, designReview: undefined } }, realCompare),
    ).toMatchObject({ phase: 'operator' })
  })

  it('requires assessment for recurrence below the limit and rejects an old matched correction after restart', async () => {
    const journal = new MemoryJournal()
    const loop = new ReviewLoop(journal, 'tree-a')
    const firstReview = await begin(loop, candidate(1, 'a', 'L'))
    await block(loop, firstReview, 'a', [first])
    // A pre-assessment journal may contain a correction plan and remains replayable.
    const legacy: StoredDecision = { ...design, designReview: undefined }
    journal.append(journal.lastId(), 'tree-a', { kind: 'decision', review: firstReview, decision: legacy })
    const resumed = new ReviewLoop(journal, 'tree-a')
    expect(resumed.status()).toMatchObject({ phase: 'correction', decision: legacy })
    const review = await begin(resumed, candidate(1, 'b', 'L'))
    expect(await block(resumed, review, 'b', [first])).toMatchObject({
      phase: 'diagnosis',
      blocks: 2,
      limit: 3,
      cause: 'recurrence',
    })
    const before = journal.read()
    await expect(
      resumed.run({ kind: 'decision', review, decision: { ...design, designReview: undefined } }, realCompare),
    ).rejects.toThrow('architectural flaw')
    await expect(
      resumed.run(
        {
          kind: 'decision',
          review,
          decision: { ...design, plan: '  PERSIST  A unique purchase KEY before charging  ' },
        },
        realCompare,
      ),
    ).rejects.toThrow('matched finding')
    expect(journal.read()).toEqual(before)
    const fresh = { ...design, plan: 'Serialize charges through the purchase ledger' }
    expect(await resumed.run({ kind: 'decision', review, decision: fresh }, realCompare)).toMatchObject({
      phase: 'correction',
      blocks: 2,
      decision: fresh,
    })
    const beforeScope = journal.read()
    await expect(
      resumed.run(
        {
          kind: 'decision',
          review,
          decision: { ...design, impact: { ...design.impact, kind: 'scope' } },
        },
        realCompare,
      ),
    ).rejects.toThrow()
    expect(resumed.status()).toMatchObject({ phase: 'correction', decision: fresh })
    expect(pendingReviews(journal.read())).toEqual([])
    expect(journal.read()).toEqual(beforeScope)
  })

  it('rejects all failed plans in a replacement PR chain after restart', async () => {
    const journal = new MemoryJournal()
    const loop = new ReviewLoop(journal, 'tree-a')
    const original = await begin(loop, candidate(1, 'a', 'S'))
    await block(loop, original, 'a', [first])
    expect(await loop.run({ kind: 'decision', review: original, decision: design }, realCompare)).toMatchObject({
      phase: 'correction',
    })

    const replacement = await begin(loop, { ...candidate(2, 'b', 'S'), from: 1 })
    await block(loop, replacement, 'b', [first])
    const alternative = { ...design, plan: 'Serialize charges through the purchase ledger' }
    expect(await loop.run({ kind: 'decision', review: replacement, decision: alternative }, realCompare)).toMatchObject(
      {
        phase: 'correction',
      },
    )

    const third = await begin(loop, { ...candidate(3, 'c', 'S'), from: 2 })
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
        resumed.run({ kind: 'decision', review: third, decision: { ...design, plan } }, realCompare),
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

  it('recognizes the reviewed predecessor through a closer parallel witness, not vice versa', async () => {
    const journal = new MemoryJournal()
    const loop = new ReviewLoop(journal, 'tree-a')
    const sibling = new ReviewLoop(journal, 'tree-b')
    const original = await begin(loop, candidate(1, 'a', 'S'))
    const parallel = await begin(sibling, candidate(2, 'b', 'S'))
    await block(loop, original, 'a', [first])
    await loop.run({ kind: 'decision', review: original, decision: design }, realCompare)
    const replacement = await begin(loop, { ...candidate(3, 'c', 'S'), from: 1 })
    await block(sibling, parallel, 'b', [first])
    expect(await sibling.run({ kind: 'decision', review: parallel, decision: design }, realCompare)).toMatchObject({
      phase: 'correction',
    })
    expect(await block(loop, replacement, 'c', [first])).toMatchObject({ matches: [{ review: parallel }] })
    await expect(loop.run({ kind: 'decision', review: replacement, decision: design }, realCompare)).rejects.toThrow(
      'matched finding',
    )
    expect(loop.gate()).toMatchObject({ phase: 'diagnosis' })
  })

  it('does not carry a failed plan across unrelated findings on an intermediate review', async () => {
    const journal = new MemoryJournal()
    const loop = new ReviewLoop(journal, 'tree-a')
    const original = await begin(loop, candidate(1, 'a', 'S'))
    await block(loop, original, 'a', [first])
    await loop.run({ kind: 'decision', review: original, decision: design }, realCompare)

    const replacement = await begin(loop, { ...candidate(2, 'b', 'S'), from: 1 })
    await block(loop, replacement, 'b', [first, second])
    const alternative = { ...design, plan: 'Serialize charges through the purchase ledger' }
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

  it('rejects a failed predecessor plan when the displayed witness is an unrelated parallel review', async () => {
    const journal = new MemoryJournal()
    const source = new ReviewLoop(journal, 'tree-a')
    const sibling = new ReviewLoop(journal, 'tree-b')
    const original = await begin(source, candidate(1, 'a', 'S'))
    const parallel = await begin(sibling, candidate(2, 'b', 'S'))
    await block(sibling, parallel, 'b', [first])
    expect(await block(source, original, 'a', [first])).toMatchObject({
      phase: 'diagnosis',
      matches: [{ review: parallel }],
    })
    expect(await source.run({ kind: 'decision', review: original, decision: design }, realCompare)).toMatchObject({
      phase: 'correction',
    })

    const replacement = await begin(source, { ...candidate(3, 'c', 'S'), from: 1 })
    expect(await block(source, replacement, 'c', [first])).toMatchObject({
      phase: 'diagnosis',
      matches: [{ review: parallel }],
    })
    const resumed = new ReviewLoop(journal, 'tree-a')
    const before = journal.read()
    await expect(
      resumed.run({ kind: 'decision', review: replacement, decision: design }, realCompare),
    ).rejects.toThrow()
    expect(resumed.gate()).toMatchObject({ review: replacement, phase: 'diagnosis' })
    expect(journal.read()).toEqual(before)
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

  it('does not transfer a failed plan through an unrelated displayed witness', async () => {
    const journal = new MemoryJournal()
    const source = new ReviewLoop(journal, 'tree-a')
    const sibling = new ReviewLoop(journal, 'tree-b')
    const refunds = finding('Each refund is issued once', 'refund creation', 'duplicate refund insert')
    const approval = finding('Refunds require approval', 'retry refund operation', 'approval bypass')
    const returnedRefunds = finding(refunds.invariant, approval.surface, 'retry duplicates a refund')
    const importApproval = finding(approval.invariant, 'batch import operation', 'import bypasses approval')
    const plan = {
      ...design,
      invariant: refunds.invariant,
      plan: 'Persist a unique refund key before issuing a refund',
    }

    const original = await begin(source, candidate(1, 'a', 'S'))
    await block(source, original, 'a', [refunds])
    expect(await source.run({ kind: 'decision', review: original, decision: plan }, realCompare)).toMatchObject({
      phase: 'correction',
    })

    const witness = await begin(sibling, candidate(2, 'b', 'L'))
    expect(await block(sibling, witness, 'b', [approval])).toMatchObject({
      phase: 'correction',
      matches: [],
    })
    const replacement = await begin(source, { ...candidate(3, 'c', 'S'), from: 1 })
    expect(await block(source, replacement, 'c', [returnedRefunds])).toMatchObject({
      phase: 'diagnosis',
      matches: [{ review: witness, axis: 'surface' }],
    })
    await expect(source.run({ kind: 'decision', review: replacement, decision: plan }, realCompare)).rejects.toThrow()
    const alternative = { ...plan, plan: 'Serialize refunds through a refund ledger' }
    expect(
      await source.run({ kind: 'decision', review: replacement, decision: alternative }, realCompare),
    ).toMatchObject({
      phase: 'correction',
    })

    const resumed = new ReviewLoop(journal, 'tree-c')
    const batch = await begin(resumed, candidate(4, 'd', 'S'))
    expect(await block(resumed, batch, 'd', [importApproval])).toMatchObject({
      phase: 'diagnosis',
      matches: [{ review: witness, axis: 'invariant' }],
    })
    expect(await resumed.run({ kind: 'decision', review: batch, decision: plan }, realCompare)).toMatchObject({
      phase: 'correction',
      decision: plan,
    })

    const repeated = new ReviewLoop(journal, 'tree-d')
    const repeat = await begin(repeated, { ...candidate(5, 'e', 'S'), from: 3 })
    const batchRefunds = finding(refunds.invariant, importApproval.surface, 'duplicate refunds in import')
    expect(await block(repeated, repeat, 'e', [batchRefunds])).toMatchObject({
      phase: 'diagnosis',
      matches: [{ review: batch, axis: 'surface' }],
    })
    const before = journal.read()
    await expect(repeated.run({ kind: 'decision', review: repeat, decision: plan }, realCompare)).rejects.toThrow(
      'matched finding',
    )
    expect(repeated.gate()).toMatchObject({ review: repeat, phase: 'diagnosis' })
    expect(journal.read()).toEqual(before)
  })

  it('does not reopen a stopped review when a direct plan comparison finishes late', async () => {
    const loop = new ReviewLoop(new MemoryJournal(), 'tree-a')
    const original = await begin(loop, candidate(1, 'a', 'S'))
    await block(loop, original, 'a', [first])
    await loop.run({ kind: 'decision', review: original, decision: design }, realCompare)
    const correction = await begin(loop, { ...candidate(2, 'b', 'S'), from: 1 })
    await block(loop, correction, 'b', [first, second])
    await loop.run(
      { kind: 'decision', review: correction, decision: { ...design, plan: 'Serialize purchases' } },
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
      const plan = { ...design, plan: `Enforce purchase uniqueness at correction round ${n}` }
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
      const plan: Decision = { ...design, invariant: second.invariant, plan: `Reserve stock with strategy ${digit}` }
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
      decision: { ...design, impact: { ...design.impact, kind: 'scope' as const } },
    } as const
    expect((await loop.run(changed, realCompare)).phase).toBe('operator')
    expect(answer(loop, review, 'keep')).toMatchObject({ phase: 'diagnosis', decision: undefined })
    const resumed = new ReviewLoop(journal, 'tree-a')
    expect(() => answer(loop, review, 'confirm')).toThrow()
    await expect(resumed.run(changed, realCompare)).rejects.toThrow()
    expect(resumed.gate()).toMatchObject({ review, phase: 'diagnosis' })
    const alternative = { ...design, plan: 'Serialize submissions without changing the contract' }
    expect(await resumed.run({ kind: 'decision', review, decision: alternative }, realCompare)).toMatchObject({
      phase: 'correction',
      decision: alternative,
      stats: { operatorConfirmed: 0 },
    })
    await begin(resumed, candidate(1, 'b', 'S'))
    expect(resumed.status()).toMatchObject({ priorDecision: alternative })
  })

  it('returns a technical proposal with feedback without granting a delegated extension', async () => {
    const journal = new MemoryJournal()
    const loop = new ReviewLoop(journal, 'tree-a')
    const firstReview = await begin(loop, {
      ...candidate(1, 'a', 'S'),
      budget: 'bounded',
      coordinator: 42,
      coordinatorSession: 'coordinator-session',
    })
    await block(loop, firstReview, 'a', [first])
    await loop.run({ kind: 'decision', review: firstReview, decision: design }, realCompare)
    const review = await begin(loop, candidate(1, 'b', 'S'))
    await block(loop, review, 'b', [first])
    const pending = await loop.run(
      { kind: 'decision', review, decision: { ...design, plan: 'Lock the purchase row before charging' } },
      realCompare,
    )
    if (pending.phase !== 'operator' || pending.decisionId === undefined) throw new Error('Expected proposal')
    expect(pending.authority).toBe('coordinator')
    expect(() => loop.operator(review, 'keep', pending.decisionId)).toThrow()
    const before = journal.read()
    for (const invalid of ['', '  ', 'x'.repeat(601), null, 42]) {
      expect(() => loop.operator(review, 'keep', pending.decisionId, invalid as string)).toThrow()
    }
    expect(journal.read()).toEqual(before)
    expect(loop.operator(review, 'keep', pending.decisionId, '  Try another design  ')).toMatchObject({
      phase: 'diagnosis',
      operator: 'keep',
      operatorFeedback: 'Try another design',
      rejectedDecisionId: pending.decisionId,
      decision: undefined,
      stats: { operatorConfirmed: 0 },
    })
    expect(loop.approved(1, sha('b'))).toBe(false)
    const originalId = pending.decisionId
    expect(() => loop.coordinate(review, originalId, 42, undefined, 'confirm')).toThrow()
    const restored = new ReviewLoop(journal, 'tree-a')
    expect(restored.status()).toMatchObject({
      phase: 'diagnosis',
      operatorFeedback: 'Try another design',
      rejectedDecisionId: pending.decisionId,
    })
    await expect(
      restored.run(
        { kind: 'decision', review, decision: { ...design, impact: { ...design.impact, kind: 'scope' } } },
        realCompare,
      ),
    ).rejects.toThrow('original mandate')
    const replacement = await restored.run(
      { kind: 'decision', review, decision: { ...design, plan: 'Serialize charges through the purchase ledger' } },
      realCompare,
    )
    expect(replacement).toMatchObject({
      phase: 'operator',
      authority: 'operator',
      operatorFeedback: undefined,
      blocks: 2,
      limit: 1,
    })
    if (replacement.phase !== 'operator' || replacement.decisionId === undefined)
      throw new Error('Expected replacement')
    const replacementId = replacement.decisionId
    expect(() => restored.coordinate(review, replacementId, 42, undefined, 'confirm')).toThrow()
    expect(() => restored.operator(review, 'confirm', pending.decisionId, 'stale')).toThrow('proposal')
    expect(journal.read()).toContainEqual(
      expect.objectContaining({ event: { kind: 'operator', review, action: 'keep', feedback: 'Try another design' } }),
    )
    expect(new ReviewLoop(journal, 'tree-a').status()).toMatchObject({
      phase: 'operator',
      operatorFeedback: undefined,
      authority: 'operator',
    })
  })

  it('replays a mandate return with or without feedback and clears it on a new proposal', async () => {
    for (const feedback of [undefined, '  Reconsider the approach  ', 'x'.repeat(600)]) {
      const journal = new MemoryJournal()
      const loop = new ReviewLoop(journal, 'tree-a')
      const review = await begin(loop, candidate(1, 'a', 'S'))
      await block(loop, review, 'a', [first])
      const proposal = { ...design, impact: { ...design.impact, kind: 'scope' as const } }
      const pending = await loop.run({ kind: 'decision', review, decision: proposal }, realCompare)
      if (pending.phase !== 'operator' || pending.decisionId === undefined) throw new Error('Expected proposal')
      const expected = feedback?.trim()
      expect(loop.operator(review, 'keep', pending.decisionId, feedback)).toMatchObject({
        phase: 'diagnosis',
        operatorFeedback: expected,
        rejectedDecisionId: pending.decisionId,
      })
      const last = journal.read().at(-1)?.event
      expect(last).toEqual(
        expected === undefined
          ? { kind: 'operator', review, action: 'keep' }
          : { kind: 'operator', review, action: 'keep', feedback: expected },
      )
      const restored = new ReviewLoop(journal, 'tree-a')
      expect(restored.status()).toMatchObject({ phase: 'diagnosis', operatorFeedback: expected })
      await expect(restored.run({ kind: 'decision', review, decision: design }, realCompare)).rejects.toThrow(
        'different plan',
      )
      const alternative = { ...design, plan: 'Serialize charges through the existing purchase ledger' }
      expect(await restored.run({ kind: 'decision', review, decision: alternative }, realCompare)).toMatchObject({
        phase: 'correction',
        operatorFeedback: undefined,
      })
      expect(new ReviewLoop(journal, 'tree-a').status()).toMatchObject({ operatorFeedback: undefined })
    }
  })

  it.each(['confirm', 'stop'] as const)(
    'does not change %s authorization when feedback is supplied',
    async (action) => {
      const journal = new MemoryJournal()
      const loop = new ReviewLoop(journal, 'tree-a')
      const review = await begin(loop, candidate(1, 'a', 'S'))
      await block(loop, review, 'a', [first])
      const proposal = { ...design, impact: { ...design.impact, kind: 'risk' as const } }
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
      impact: { ...design.impact, kind: 'scope' as const },
      plan: 'Require callers to supply a unique token',
    }
    await loop.run({ kind: 'decision', review, decision: proposal }, realCompare)
    expect(answer(loop, review, 'keep').phase).toBe('diagnosis')
    const resumed = new ReviewLoop(journal, 'tree-a')
    const alternative = { ...design, plan: 'Serialize charges through the purchase ledger' }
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
      impact: { ...design.impact, kind: 'scope' as const },
      plan: 'Require unique submission tokens',
    }
    const original = await loop.run({ kind: 'decision', review, decision: proposal }, realCompare)
    if (original.phase !== 'operator') throw new Error('Expected a pending proposal')
    expect(answer(loop, review, 'confirm').phase).toBe('correction')
    const other = new ReviewLoop(journal, 'tree-a')
    const revised = { ...proposal, plan: 'Require a token and a shared caller ledger' }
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
      decision: { ...design, impact: { ...design.impact, kind: 'scope' as const } },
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
      { kind: 'decision', review: b, decision: { ...design, impact: { ...design.impact, kind: 'scope' as const } } },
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
    const extraDesign = { ...design, plan: 'Serialize charges through the purchase ledger' }
    expect(await resumed.run({ kind: 'decision', review: extra, decision: extraDesign }, realCompare)).toMatchObject({
      phase: 'correction',
      budget: 'bounded',
      blocks: 2,
      exitGate: false,
    })
    const exhausted = await begin(resumed, candidate(1, 'c', 'S'))
    await block(resumed, exhausted, 'c', [first])
    const exhaustedDesign = { ...design, plan: 'Use an atomic outbox for all purchase charges' }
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
    const proposal = { ...design, impact: { ...design.impact, kind: 'scope' as const } }
    const next = { ...proposal, plan: 'Move the requirement to the purchase ledger' }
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

  it('binds coordinator authorization to the exact pending proposal and PID', async () => {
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
    const extraDesign = { ...design, plan: 'Serialize charges through the purchase ledger' }
    const proposal = await loop.run({ kind: 'decision', review: extra, decision: extraDesign }, realCompare)
    if (proposal.phase !== 'operator' || proposal.decisionId === undefined) throw new Error('Expected proposal')
    expect(proposal).toMatchObject({ authority: 'coordinator', coordinator: 123 })
    expect(pendingReviews(journal.read())).toMatchObject([
      {
        tree: 'tree-a',
        review: extra,
        decisionId: proposal.decisionId,
        at: proposal.decisionAt,
        authority: 'coordinator',
        decision: extraDesign,
      },
    ])
    const id = proposal.decisionId
    expect(() => loop.coordinate(extra, id, 124, undefined, 'confirm')).toThrow('matching')
    expect(() => loop.coordinate(extra, id + 1, 123, undefined, 'confirm')).toThrow('matching')
    expect(() => loop.coordinate(extra, id, 123, undefined, 'confirm')).toThrow('matching')
    expect(() => loop.coordinate(extra, id, 123, 'restarted', 'confirm')).toThrow('matching')
    expect(loop.coordinate(extra, id, 123, 'original', 'confirm')).toMatchObject({
      phase: 'correction',
      coordinator: 123,
      coordinatorConfirmed: true,
    })
    expect(pendingReviews(journal.read())).toEqual([])
    expect(() => loop.coordinate(extra, id, 123, undefined, 'confirm')).toThrow()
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
          plan: 'Require callers to approve charge retries',
          impact: { ...design.impact, kind: 'risk' },
        },
      },
      realCompare,
    )
    answer(loop, b, 'keep')
    const replacement = await loop.run(
      { kind: 'decision', review: b, decision: { ...design, plan: 'Serialize charges through the purchase ledger' } },
      realCompare,
    )
    if (replacement.phase !== 'operator' || replacement.decisionId === undefined) throw new Error('Expected proposal')
    expect(replacement.authority).toBe('operator')
    const id = replacement.decisionId
    expect(() => loop.coordinate(b, id, 123, undefined, 'confirm')).toThrow('matching')
    expect(answer(loop, b, 'confirm').phase).toBe('correction')
  })

  it('does not queue an incomplete assessment, but accepts explicit uncertainty', async () => {
    const journal = new MemoryJournal()
    const loop = new ReviewLoop(journal, 'tree-a')
    const review = await begin(loop, candidate(1, 'a', 'S'))
    await block(loop, review, 'a', [first])
    const plan = { ...design, impact: { ...design.impact, kind: 'scope' as const } }
    const brief = { ...design.brief, cause: 'unknown' as const, evidence: 'No trace for the second insert' }
    await expect(
      loop.run({ kind: 'decision', review, decision: { ...plan, brief: { ...brief, basis: ' ' } } }, realCompare),
    ).rejects.toThrow('brief')
    expect(loop.status().phase).toBe('diagnosis')
    expect(pendingReviews(journal.read())).toEqual([])
    await loop.run({ kind: 'decision', review, decision: { ...plan, brief } }, realCompare)
    expect(pendingReviews(journal.read())).toMatchObject([
      { review, stream: 'checkout', budget: 'strict', findings: [first], decision: { brief } },
    ])
  })

  it.each([
    ['goal', 80],
    ['risk', 100],
    ['level', 50],
    ['recommendation', 140],
    ['tradeoff', 110],
    ['before', 120],
  ] as const)('enforces the %s limit in UTF-16 code units', async (field, max) => {
    const journal = new MemoryJournal()
    const loop = new ReviewLoop(journal, 'tree-a')
    const review = await begin(loop, candidate(1, 'a', 'S'))
    await block(loop, review, 'a', [first])
    const decision = (value: string): Decision =>
      field === 'before'
        ? { ...design, impact: { ...design.impact, before: value } }
        : { ...design, brief: { ...design.brief, [field]: value } }
    const snapshot = journal.read()
    for (const bad of ['', ' ', 'x'.repeat(max + 1), `${'𐀀'.repeat(max / 2)}x`]) {
      await expect(loop.run({ kind: 'decision', review, decision: decision(bad) }, realCompare)).rejects.toThrow()
    }
    expect(journal.read()).toEqual(snapshot)
    const valid = decision('𐀀'.repeat(max / 2))
    expect(await loop.run({ kind: 'decision', review, decision: valid }, realCompare)).toMatchObject({
      phase: 'correction',
      decision: valid,
    })
  })

  it('requires the new brief fields and a valid severity on new decisions', async () => {
    const journal = new MemoryJournal()
    const loop = new ReviewLoop(journal, 'tree-a')
    const review = await begin(loop, candidate(1, 'a', 'S'))
    await block(loop, review, 'a', [first])
    const snapshot = journal.read()
    for (const brief of [
      { ...design.brief, severity: undefined },
      { ...design.brief, severity: 'critical' },
      { ...design.brief, recommendation: undefined },
      { ...design.brief, tradeoff: undefined },
    ]) {
      await expect(
        loop.run({ kind: 'decision', review, decision: { ...design, brief } as Decision }, realCompare),
      ).rejects.toThrow('brief')
    }
    expect(journal.read()).toEqual(snapshot)
  })

  it('replays 0.3 decisions without inventing fields or validating old lengths', async () => {
    const journal = new MemoryJournal()
    const loop = new ReviewLoop(journal, 'tree-a')
    const review = await begin(loop, candidate(1, 'a', 'S'))
    await block(loop, review, 'a', [first])
    const { severity: _severity, recommendation: _recommendation, tradeoff: _tradeoff, ...brief } = design.brief
    const legacy: StoredDecision = {
      ...design,
      designReview: undefined,
      brief: { ...brief, goal: 'x'.repeat(81) },
      impact: { ...design.impact, kind: 'scope', before: 'x'.repeat(121) },
    }
    await expect(loop.run({ kind: 'decision', review, decision: legacy as Decision }, realCompare)).rejects.toThrow()
    journal.append(journal.lastId(), 'tree-a', { kind: 'decision', review, decision: legacy })
    const snapshot = journal.read()
    expect(new ReviewLoop(journal, 'tree-a').status()).toMatchObject({ phase: 'operator', decision: legacy })
    expect(pendingReviews(journal.read())).toMatchObject([{ review, authority: 'operator', decision: legacy }])
    expect(journal.read()).toEqual(snapshot)
  })

  it('replays legacy pending decisions without accepting legacy new inputs', async () => {
    const journal = new MemoryJournal()
    const loop = new ReviewLoop(journal, 'tree-a')
    const review = await begin(loop, candidate(1, 'a', 'S'))
    await block(loop, review, 'a', [first])
    const legacy = {
      invariant: design.invariant,
      assumption: design.assumption,
      choice: design.choice,
      plan: design.plan,
      changesScope: true,
    }
    await expect(
      loop.run({ kind: 'decision', review, decision: legacy as unknown as Decision }, realCompare),
    ).rejects.toThrow()
    journal.append(journal.lastId(), 'tree-a', { kind: 'decision', review, decision: legacy })
    const snapshot = journal.read()
    expect(new ReviewLoop(journal, 'tree-a').status()).toMatchObject({
      phase: 'operator',
      budget: 'strict',
      decision: legacy,
    })
    expect(pendingReviews(journal.read())).toMatchObject([{ review, authority: 'operator', decision: legacy }])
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
    const integration: Decision = { ...design, impact: { ...design.impact, kind: 'integration' } }
    await loop.run({ kind: 'decision', review: merged, decision: integration }, realCompare)
    const recurrent = await begin(loop, { ...candidate(1, 'c', 'S'), integrationParent: sha('a') })
    expect(await block(loop, recurrent, 'c', [first])).toMatchObject({ cause: 'recurrence', blocks: 2 })
    await expect(loop.run({ kind: 'decision', review: recurrent, decision: integration }, realCompare)).rejects.toThrow(
      'no recurrence',
    )
  })

  it('validates every new impact field and optional unblocks', async () => {
    const loop = new ReviewLoop(new MemoryJournal(), 'tree-a')
    const review = await begin(loop, candidate(1, 'a', 'S'))
    await block(loop, review, 'a', [first])
    for (const bad of ['', ' ', 'x'.repeat(601)]) {
      for (const key of ['criterion', 'before', 'after', 'why'] as const) {
        await expect(
          loop.run(
            {
              kind: 'decision',
              review,
              decision: {
                ...design,
                impact: { ...design.impact, [key]: bad },
              },
            },
            realCompare,
          ),
        ).rejects.toThrow('impact')
      }
      await expect(
        loop.run({ kind: 'decision', review, decision: { ...design, unblocks: bad } }, realCompare),
      ).rejects.toThrow('impact')
    }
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
    const proposal = { ...design, impact: { ...design.impact, kind: 'scope' as const } }
    const pending = await loop.run({ kind: 'decision', review, decision: proposal }, realCompare)
    if (pending.phase !== 'operator' || pending.decisionId === undefined) throw new Error('Expected proposal')
    const key = { tree: 'tree-a', review, sha: sha('a'), decisionId: pending.decisionId }
    const owns = vi.fn((decision: StoredDecision) => decision.plan === proposal.plan)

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
    const proposal = { ...design, impact: { ...design.impact, kind: 'risk' as const } }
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
      plan: 'Require callers to approve charge retries',
      impact: { ...design.impact, kind: 'criteria' as const },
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
    const alternative = { ...design, plan: 'Serialize charges through the purchase ledger' }
    const replacement = await restored.run({ kind: 'decision', review, decision: alternative }, realCompare)
    expect(replacement).toMatchObject({ phase: expectedPhase, budget, blocks: 2, matches: blocked.matches })
    expect(journal.read().filter((entry) => entry.event.kind === 'operator')).toEqual([])
    if (budget === 'strict') {
      expect(replacement).toMatchObject({ authority: 'operator' })
    } else {
      const next = await begin(restored, candidate(1, 'c', 'S'))
      await block(restored, next, 'c', [first])
      const nextDesign = { ...design, plan: 'Use an atomic outbox for all purchase charges' }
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
      plan: 'Require callers to approve charge retries',
      impact: { ...design.impact, kind: 'scope' as const },
    }
    const pending = await loop.run({ kind: 'decision', review, decision: proposal }, realCompare)
    if (pending.phase !== 'operator' || pending.decisionId === undefined) throw new Error('Expected proposal')
    const key = { tree: 'tree-a', review, sha: sha('b'), decisionId: pending.decisionId }
    const other = new ReviewLoop(journal, 'tree-a')
    other.withdraw(key, () => true)
    for (const action of ['confirm', 'keep', 'stop'] as const) {
      expect(() => loop.operator(review, action, key.decisionId)).toThrow()
    }
    const alternative = { ...design, plan: 'Serialize charges through the purchase ledger' }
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
    const proposal = { ...design, impact: { ...design.impact, kind: 'scope' as const } }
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
    const alternative = { ...design, plan: 'Serialize charges through the purchase ledger' }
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
    ['confirm', 'simplify', 'correction'],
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

  it('refuses a simplify that cuts nothing past the budget', async () => {
    const journal = new MemoryJournal()
    const loop = new ReviewLoop(journal, 'tree-a')
    const { review, decisionId } = await exhausted(loop, 'redesign')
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

  it.each([
    ['Cat A', { ...first, category: 'A' as const }],
    ['unclassified', first],
  ])('refuses ship while a %s finding is open', async (_, current) => {
    const journal = new MemoryJournal()
    const loop = new ReviewLoop(journal, 'tree-a')
    const { review, decisionId } = await exhausted(loop, 'remove', current)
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
      { kind: 'decision', review, decision: { ...design, impact: { ...design.impact, kind: 'scope' } } },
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
        decision: { ...design, plan: 'Accept a narrower checkout', impact: { ...design.impact, kind: 'scope' } },
      },
      realCompare,
    )
    expect(replacement).toMatchObject({ phase: 'operator', operator: undefined, operatorExit: undefined })
    expect(new ReviewLoop(journal, 'tree-a').status()).toMatchObject({ phase: 'operator', operatorExit: undefined })

    const withdrawn = new ReviewLoop(new MemoryJournal(), 'tree-a')
    const held = await begin(withdrawn, candidate(1, 'a'))
    await block(withdrawn, held, 'a', [first])
    const pending = await withdrawn.run(
      { kind: 'decision', review: held, decision: { ...design, impact: { ...design.impact, kind: 'scope' } } },
      realCompare,
    )
    if (pending.phase !== 'operator' || pending.decisionId === undefined) throw new Error('Expected proposal')
    withdrawn.withdraw({ tree: 'tree-a', review: held, sha: sha('a'), decisionId: pending.decisionId }, () => true)
    expect(withdrawn.status()).toMatchObject({ phase: 'diagnosis', operator: undefined, operatorExit: undefined })
  })
})
