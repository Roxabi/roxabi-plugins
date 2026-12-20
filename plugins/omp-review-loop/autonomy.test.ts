import { describe, expect, it } from 'vitest'
import { compare } from './compare'
import { delegationTargets, pendingReviews, proposalHistory, ReviewLoop } from './loop'
import type { Candidate, Compare, Decision, Entry, Finding, Journal, ReviewEvent, SessionGrant } from './types'

class MemoryJournal implements Journal {
  entries: Entry[] = []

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
const launch = { pid: 7, session: 'launch' }
const target = launch
const none: Compare = async () => []
const first: Finding = { invariant: 'One charge per purchase', surface: 'checkout', mechanism: 'duplicate insert' }

const assessed = {
  level: 'structural' as const,
  simplification: 'Remove the retry path',
  alternative: 'Locking each purchase',
  progress: 'First attempt',
}
const plan: Decision = {
  invariant: first.invariant,
  assumption: 'Submission runs only once',
  choice: 'redesign',
  plan: 'Persist a unique purchase key before charging',
  assessment: {
    level: 'structural',
    simplification: 'Remove the retry path',
    alternative: 'Locking each purchase',
    progress: 'First attempt',
  },
  brief: {
    goal: 'Let customers retry checkout safely',
    risk: 'A customer can pay twice on retry',
    severity: 'high',
    recommendation: 'Add a purchase key within the existing mandate',
    tradeoff: 'Requires a storage constraint',
    likelihood: 'unknown',
    basis: 'No retry rates are available',
    cause: 'confirmed',
    evidence: 'Two inserts succeed in the retry test',
    level: 'Purchase storage',
    check: 'Retry the same purchase and verify one charge',
  },
  impact: { kind: 'technical', criterion: 'One charge', before: 'Duplicates', after: 'One charge', why: 'Serialize' },
}

const local: Decision = { ...plan, assessment: { ...assessed, level: 'local' } }
const reviewed = { likelihood: 'medium' as const, basis: 'Retry trace', failedApproach: 'Retrying in place' }

type Setup = { standalone?: boolean; grant?: SessionGrant | undefined; stream?: string }
function setup({ standalone = true, stream = 'checkout' }: Setup = {}) {
  const journal = new MemoryJournal()
  // A live session mandate always names its holder. Standalone is a property of the frozen stream, not a missing target.
  let grant: SessionGrant | undefined = { id: 100, target, autonomy: 5 }
  const loop = new ReviewLoop(journal, 'tree', () => grant)
  const open = (pr: number, digit: string, extra: Partial<Candidate> = {}) =>
    loop.run(
      {
        kind: 'begin',
        stream,
        pr,
        sha: sha(digit),
        tier: 'L',
        budget: 'bounded',
        launch,
        autonomy: { id: 5, standalone },
        ...extra,
      },
      none,
    )
  const reviewing = async (pr: number, digit: string, extra: Partial<Candidate> = {}) => {
    const s = await open(pr, digit, extra)
    if (!('review' in s)) throw new Error('expected review')
    await loop.run({ kind: 'verdict', review: s.review, sha: sha(digit), verdict: 'block', findings: [first] }, none)
    return s.review
  }
  return { journal, loop, open, reviewing, revoke: () => (grant = undefined), set: (g: SessionGrant) => (grant = g) }
}

describe('autonomy freezing', () => {
  it('freezes only on a new bounded stream matching the live grant and keeps it on later heads', async () => {
    const t = setup()
    const s = await t.open(1, 'a')
    expect(s).toMatchObject({ autonomy: { id: 5, standalone: true } })
    expect(t.loop.hasStream('checkout')).toBe(true)
    const review = (s as { review: number }).review
    await t.loop.run({ kind: 'verdict', review, sha: sha('a'), verdict: 'approve', findings: [] }, none)
    expect(await t.open(1, 'b', { autonomy: undefined })).toMatchObject({ autonomy: { id: 5, standalone: true } })
  })

  it.each([
    ['strict budget', { budget: 'strict' as const }],
    ['another grant', { autonomy: { id: 9, standalone: true } }],
    ['no launch', { launch: undefined }],
  ])('never freezes for %s', async (_, extra) => {
    const t = setup()
    expect(await t.open(1, 'a', extra)).toMatchObject({ autonomy: undefined })
  })

  it('never upgrades an existing legacy stream or its later PR', async () => {
    const t = setup()
    const first = (await t.open(1, 'a', { autonomy: undefined })) as { review: number }
    await t.loop.run({ kind: 'verdict', review: first.review, sha: sha('a'), verdict: 'approve', findings: [] }, none)
    const legacy = (await t.open(2, 'b', { from: 1 })) as { autonomy?: unknown }
    expect(legacy.autonomy).toBeUndefined()
  })

  it('requires a linked predecessor and original dispatcher for a split of an opted-in stream', async () => {
    const t = setup()
    const review = (await t.open(1, 'a')) as { review: number }
    await t.loop.run({ kind: 'verdict', review: review.review, sha: sha('a'), verdict: 'approve', findings: [] }, none)
    await expect(t.open(2, 'b')).rejects.toThrow('Link the predecessor')
    await expect(t.open(2, 'b', { from: 1, launch: { pid: 8, session: 'other' } })).rejects.toThrow(
      'original dispatcher',
    )
    expect(await t.open(2, 'b', { from: 1, prerequisite: true })).toMatchObject({
      autonomy: { id: 5, standalone: true },
    })
  })

  it('does not record caller-supplied fields', async () => {
    const t = setup()
    await t.loop.run(
      { kind: 'begin', stream: 's', pr: 1, sha: sha('a'), tier: 'L', arbitration: { actor: 'independent' } } as never,
      none,
    )
    expect(Object.keys(t.journal.entries[0].event as object).sort()).toEqual(['kind', 'pr', 'sha', 'stream', 'tier'])
  })
})

describe('session grants and legacy work', () => {
  it('excludes a session grant from legacy reviews', async () => {
    const t = setup()
    await t.open(1, 'a', { autonomy: undefined })
    const resolve = () => ({ id: 100, target, autonomy: 5 })
    expect(delegationTargets(t.journal.read(), resolve)[0]).toMatchObject({ delegationId: undefined })
  })

  it('revoked, obsolete or manual grants never approve a structural plan on an opted-in or legacy stream', async () => {
    const t = setup({ standalone: false })
    const review = await t.reviewing(1, 'a', { coordinator: 7, coordinatorSession: 'launch' })
    t.revoke()
    const s = await t.loop.run({ kind: 'decision', review, decision: plan }, none)
    const decisionId = 'decisionId' in s ? s.decisionId : undefined
    if (typeof decisionId !== 'number') throw new Error('Expected a pending proposal')
    expect(s).toMatchObject({ phase: 'operator', authority: 'operator', arbitration: { actor: 'operator' } })
    // A later manual block grant, or a grant for another epoch, does not make the coordinator an approver.
    for (const manual of [
      { id: 101, target },
      { id: 102, target, autonomy: 99 },
    ] as const) {
      t.set(manual)
      expect(t.loop.status()).toMatchObject({ phase: 'operator', authority: 'operator' })
      expect(delegationTargets(t.journal.read(), () => manual)[0]).toMatchObject({ delegationId: undefined })
      expect(() => t.loop.coordinate(review, decisionId, 7, 'launch', 'confirm', 'Go')).toThrow()
    }

    const legacy = setup({ standalone: false })
    const blockGrant = { id: 101, target }
    legacy.set(blockGrant)
    const firstHead = await legacy.reviewing(1, 'a', {
      tier: 'S',
      autonomy: undefined,
      coordinator: 7,
      coordinatorSession: 'launch',
    })
    await legacy.loop.run({ kind: 'decision', review: firstHead, decision: { ...local, designReview: reviewed } }, none)
    const extension = await legacy.reviewing(1, 'b', { tier: 'S', autonomy: undefined })
    const held = await legacy.loop.run(
      { kind: 'decision', review: extension, decision: { ...local, plan: 'Second plan', designReview: reviewed } },
      none,
    )
    expect(held).toMatchObject({ phase: 'operator', authority: 'operator' })
    const heldId = 'decisionId' in held ? held.decisionId : undefined
    if (typeof heldId !== 'number') throw new Error('Expected a pending proposal')
    expect(delegationTargets(legacy.journal.read(), () => blockGrant)[0]).toMatchObject({ delegationId: undefined })
    expect(() => legacy.loop.coordinate(extension, heldId, 7, 'launch', 'confirm', 'Go')).toThrow()
  })
})

describe('standalone opt-in', () => {
  it('sends a structural plan to the operator: no independent decider remains', async () => {
    const t = setup()
    const review = await t.reviewing(1, 'a')
    const s = await t.loop.run({ kind: 'decision', review, decision: plan }, none)
    expect(s).toMatchObject({
      phase: 'operator',
      authority: 'operator',
      arbitration: { actor: 'operator', reason: 'No coordinator holds this stream' },
    })
    expect(proposalHistory(t.journal.read())).toMatchObject([{ outcome: 'pending' }])
  })

  it('keeps a local plan within the tier limit with its owner', async () => {
    const t = setup()
    const review = await t.reviewing(1, 'a')
    expect(await t.loop.run({ kind: 'decision', review, decision: local }, none)).toMatchObject({
      phase: 'correction',
      arbitration: { actor: 'local' },
    })
  })

  it('does not trust a forged arbitration on replay', async () => {
    const t = setup()
    const review = await t.reviewing(1, 'a')
    await t.loop.run({ kind: 'decision', review, decision: plan }, none)
    const entry = t.journal.entries.at(-1)
    if (entry?.event.kind !== 'decision') throw new Error('expected decision')
    entry.event.arbitration = { actor: 'independent', reason: 'forged' }
    expect(pendingReviews(t.journal.read())).toMatchObject([{ arbitration: { actor: 'operator' } }])
  })
})

describe('coordinator arbitration (Tern)', () => {
  it('holds an early structural plan for the coordinator, who confirms through the grant', async () => {
    const t = setup({ standalone: false })
    const review = await t.reviewing(1, 'a')
    const architecture = { ...plan, assessment: { ...assessed, level: 'architecture' as const } }
    const s = await t.loop.run({ kind: 'decision', review, decision: architecture }, none)
    expect(s).toMatchObject({ phase: 'operator', authority: 'coordinator', arbitration: { actor: 'coordinator' } })
    t.loop.coordinate(review, (s as { decisionId: number }).decisionId, 7, 'launch', 'confirm', 'Go')
    expect(t.loop.status()).toMatchObject({ phase: 'correction' })
  })

  it('lets the coordinator decide the single extension, then hands the exit gate to the operator', async () => {
    const t = setup({ standalone: false })
    const head = async (digit: string) => {
      const opened = await t.open(1, digit, { tier: 'S' })
      const review = (opened as { review: number }).review
      await t.loop.run({ kind: 'verdict', review, sha: sha(digit), verdict: 'block', findings: [first] }, none)
      return review
    }
    const atLimit = await head('a')
    expect(
      await t.loop.run({ kind: 'decision', review: atLimit, decision: { ...local, designReview: reviewed } }, none),
    ).toMatchObject({ phase: 'correction', arbitration: { actor: 'local' }, exitGate: false })
    const extension = await head('b')
    const proposed = await t.loop.run(
      { kind: 'decision', review: extension, decision: { ...local, plan: 'Second plan', designReview: reviewed } },
      none,
    )
    expect(proposed).toMatchObject({ phase: 'operator', authority: 'coordinator', exitGate: false })
    t.loop.coordinate(extension, (proposed as { decisionId: number }).decisionId, 7, 'launch', 'confirm', 'Go')
    const beyond = await head('c')
    const held = await t.loop.run(
      { kind: 'decision', review: beyond, decision: { ...local, plan: 'Third plan', designReview: reviewed } },
      none,
    )
    expect(held).toMatchObject({
      phase: 'operator',
      authority: 'operator',
      exitGate: true,
      arbitration: { actor: 'operator' },
    })
    expect(() =>
      t.loop.coordinate(beyond, (held as { decisionId: number }).decisionId, 7, 'launch', 'confirm', 'Go'),
    ).toThrow()
  })

  it('sends an unconfirmed cause to the operator', async () => {
    const t = setup({ standalone: false })
    const review = await t.reviewing(1, 'a')
    const suspected = { ...plan, brief: { ...plan.brief, cause: 'suspected' as const } }
    expect(await t.loop.run({ kind: 'decision', review, decision: suspected }, none)).toMatchObject({
      arbitration: { actor: 'operator', reason: 'The cause is not confirmed' },
    })
  })

  it('sends a mandate change to the operator regardless of grants', async () => {
    const t = setup({ standalone: false })
    const review = await t.reviewing(1, 'a')
    const change = { ...plan, impact: { ...plan.impact, kind: 'risk' as const } }
    expect(await t.loop.run({ kind: 'decision', review, decision: change }, none)).toMatchObject({
      phase: 'operator',
      arbitration: { actor: 'operator' },
    })
  })

  it('refuses a coordinator confirm once the grant is revoked', async () => {
    const t = setup({ standalone: false })
    const review = await t.reviewing(1, 'a')
    const s = await t.loop.run({ kind: 'decision', review, decision: plan }, none)
    t.revoke()
    expect(t.loop.status()).toMatchObject({ authority: 'operator' })
    expect(() =>
      t.loop.coordinate(review, (s as { decisionId: number }).decisionId, 7, 'launch', 'confirm', 'Go'),
    ).toThrow()
  })
})

describe('receipts on later heads', () => {
  it('refuses an earlier plan as the receipt of a later head', async () => {
    const t = setup()
    const review = await t.reviewing(1, 'a')
    const s = await t.loop.run({ kind: 'decision', review, decision: local }, none)
    const id = (s as { decisionId: number }).decisionId
    await t.open(1, 'b', { appliedDecision: id })
    const second = (t.loop.status() as { review: number }).review
    await t.loop.run({ kind: 'verdict', review: second, sha: sha('b'), verdict: 'block', findings: [first] }, none)
    const next = await t.loop.run(
      {
        kind: 'decision',
        review: second,
        decision: {
          ...local,
          plan: 'Second plan',
          assumption: 'Second assumption',
          assessment: { ...assessed, level: 'local', progress: 'Second' },
        },
      },
      none,
    )
    await expect(t.open(1, 'c', { appliedDecision: id })).rejects.toThrow('latest plan')
    expect((next as { decisionId: number }).decisionId).toBeGreaterThan(id)
  })
})

// A coordinator-confirmed structural plan on a supervised opted-in stream.
async function confirmed(t: { loop: ReviewLoop }, review: number) {
  const s = await t.loop.run({ kind: 'decision', review, decision: plan }, none)
  const decisionId = (s as { decisionId: number }).decisionId
  t.loop.coordinate(review, decisionId, 7, 'launch', 'confirm', 'Go')
  return decisionId
}

describe('journals written before 0.18.0', () => {
  const advice = { verdict: 'agree' as const, reason: 'The plan removes the race', model: 'judge' }
  // Rewrite recorded events into the shape the retired judge and invariant graph left behind.
  function legacy(entries: Entry[], arbitration: object) {
    for (const { event } of entries) {
      if (event.kind === 'compared')
        Object.assign(event, {
          additionalWitnesses: [{ current: 0, review: 1, previous: 0, axis: 'invariant', reason: 'x' }],
        })
      if (event.kind === 'decision') Object.assign(event, { arbitration })
    }
  }

  it('replays an independent agreement with advice, witnesses and assessment as an authorized correction', async () => {
    const t = setup()
    const review = await t.reviewing(1, 'a')
    const s = await t.loop.run({ kind: 'decision', review, decision: plan }, none)
    const decisionId = (s as { decisionId: number }).decisionId
    legacy(t.journal.entries, { actor: 'independent', reason: advice.reason, advice })
    const replay = new ReviewLoop(t.journal, 'tree', () => ({ id: 100, autonomy: 5 }))
    const status = replay.status()
    expect(status).toMatchObject({ phase: 'correction', decision: { assessment: plan.assessment } })
    expect('arbitration' in status && status.arbitration).toEqual({ actor: 'independent', reason: advice.reason })
    expect(pendingReviews(t.journal.read())).toEqual([])
    expect(proposalHistory(t.journal.read())).toMatchObject([
      { outcome: 'confirmed', responder: 'independent', feedback: advice.reason },
    ])
    const next = await replay.run(
      { kind: 'begin', stream: 'checkout', pr: 1, sha: sha('b'), tier: 'L', appliedDecision: decisionId },
      none,
    )
    const approval = (next as { review: number }).review
    await replay.run({ kind: 'verdict', review: approval, sha: sha('b'), verdict: 'approve', findings: [] }, none)
    expect(replay.delivery(approval)).toMatchObject([{ actor: 'independent', decisionId, reason: advice.reason }])
  })

  it('replays a coordinator question carrying advice and its confirmation, and keeps an escalation held', async () => {
    const t = setup({ standalone: false })
    const review = await t.reviewing(1, 'a')
    await confirmed(t, review)
    legacy(t.journal.entries, {
      actor: 'coordinator',
      reason: 'A structural correction awaits its coordinator',
      advice,
    })
    expect(new ReviewLoop(t.journal, 'tree').status()).toMatchObject({ phase: 'correction' })
    expect(proposalHistory(t.journal.read())).toMatchObject([{ outcome: 'confirmed', responder: 'coordinator' }])

    const u = setup()
    const held = await u.reviewing(1, 'a')
    await u.loop.run({ kind: 'decision', review: held, decision: plan }, none)
    legacy(u.journal.entries, { actor: 'operator', reason: 'Too risky', advice: { ...advice, verdict: 'escalate' } })
    expect(new ReviewLoop(u.journal, 'tree').status()).toMatchObject({
      phase: 'operator',
      authority: 'operator',
      arbitration: { actor: 'operator', reason: 'Too risky' },
    })
  })
})

describe('delivery recap', () => {
  it('does not consume another PR’s decisions when a parallel prerequisite lands first', async () => {
    const t = setup({ standalone: false })
    const review = await t.reviewing(1, 'a')
    const appliedDecision = await confirmed(t, review)
    const parent = (await t.open(1, 'b', { appliedDecision })) as { review: number }
    const split = new ReviewLoop(t.journal, 'parallel', () => ({ id: 100, autonomy: 5 }))
    const child = await split.run(
      {
        kind: 'begin',
        pr: 2,
        from: 1,
        prerequisite: true,
        stream: 'checkout',
        tier: 'L',
        sha: sha('c'),
        launch,
        budget: 'bounded',
      },
      none,
    )
    if (!('review' in child)) throw new Error('Expected review')
    await split.run({ kind: 'verdict', review: child.review, sha: sha('c'), verdict: 'approve', findings: [] }, none)
    expect(split.delivery(child.review)).toEqual([])
    await t.loop.run({ kind: 'verdict', review: parent.review, sha: sha('b'), verdict: 'approve', findings: [] }, none)
    expect(t.loop.delivery(parent.review)).toMatchObject([{ pr: 1, decisionId: appliedDecision }])
  })

  it('includes the exact correction a replacement PR ships, only in its first delivery', async () => {
    const t = setup({ standalone: false })
    const review = await t.reviewing(1, 'a')
    const appliedDecision = await confirmed(t, review)
    const replacement = (await t.open(2, 'b', { from: 1, appliedDecision })) as { review: number }
    await t.loop.run(
      { kind: 'verdict', review: replacement.review, sha: sha('b'), verdict: 'approve', findings: [] },
      none,
    )
    const replay = new ReviewLoop(t.journal, 'tree')
    expect(replay.delivery(replacement.review)).toMatchObject([
      { pr: 1, decisionId: appliedDecision, actor: 'coordinator' },
    ])
    const next = (await t.open(2, 'c')) as { review: number }
    await t.loop.run({ kind: 'verdict', review: next.review, sha: sha('c'), verdict: 'approve', findings: [] }, none)
    expect(replay.delivery(next.review)).toEqual([])
  })

  it('only includes autonomous confirmations since the previous approval of this PR', async () => {
    const t = setup({ standalone: false })
    const review = await t.reviewing(1, 'a')
    const appliedDecision = await confirmed(t, review)
    const open = await t.open(1, 'b', { appliedDecision })
    const approval = (open as { review: number }).review
    await t.loop.run({ kind: 'verdict', review: approval, sha: sha('b'), verdict: 'approve', findings: [] }, none)
    expect(t.loop.delivery(approval)).toMatchObject([
      { actor: 'coordinator', decisionId: appliedDecision, reason: 'Go' },
    ])
    const after = await t.open(1, 'c')
    const next = (after as { review: number }).review
    await t.loop.run({ kind: 'verdict', review: next, sha: sha('c'), verdict: 'approve', findings: [] }, none)
    expect(new ReviewLoop(t.journal, 'tree').delivery(next)).toEqual([])
  })
})

describe('authority edge cases', () => {
  it('returns to a local correction after a rejected risk exception', async () => {
    const u = setup()
    const other = await u.reviewing(1, 'b')
    const risk = await u.loop.run(
      { kind: 'decision', review: other, decision: { ...plan, impact: { ...plan.impact, kind: 'risk' } } },
      none,
    )
    u.loop.operator(other, 'keep', (risk as { decisionId: number }).decisionId, 'Stay within scope')
    expect(
      await u.loop.run(
        { kind: 'decision', review: other, decision: { ...local, plan: 'Fix the local retry flag' } },
        none,
      ),
    ).toMatchObject({
      phase: 'correction',
      arbitration: { actor: 'local' },
    })
  })
  it.each(['receipt', 'prerequisite'])(
    'requires explicit split provenance while the parent is reviewing, then accepts a %s',
    async (origin) => {
      const t = setup()
      const review = await t.reviewing(1, 'a')
      const s = await t.loop.run({ kind: 'decision', review, decision: local }, none)
      const appliedDecision = (s as { decisionId: number }).decisionId
      await expect(t.open(2, 'c', { from: 1 })).rejects.toThrow('appliedDecision')
      await t.open(1, 'b', { appliedDecision })
      const split = new ReviewLoop(t.journal, 'parallel', () => ({ id: 100, autonomy: 5 }))
      const open = (extra: Partial<Candidate>) =>
        split.run(
          {
            kind: 'begin',
            pr: 2,
            from: 1,
            stream: 'checkout',
            tier: 'L',
            sha: sha('c'),
            launch,
            budget: 'bounded',
            ...extra,
          },
          none,
        )
      const before = t.journal.lastId()
      await expect(open({})).rejects.toThrow('prerequisite')
      await expect(open({ appliedDecision, prerequisite: true })).rejects.toThrow('prerequisite')
      expect(t.journal.lastId()).toBe(before)
      expect(await open(origin === 'receipt' ? { appliedDecision } : { prerequisite: true })).toMatchObject({
        phase: 'reviewing',
        autonomy: { id: 5 },
      })
    },
  )
  it('keeps an excluded successor at the operator even below its tier limit', async () => {
    const t = setup({ standalone: false })
    const review = await t.reviewing(1, 'a')
    const original = await t.loop.run({ kind: 'decision', review, decision: plan }, none)
    t.loop.coordinate(review, (original as { decisionId: number }).decisionId, 7, 'launch', 'confirm', 'Yes')
    t.loop.exclude(1, review, 100)
    const other = await t.reviewing(2, 'b', { from: 1, prerequisite: true })
    expect(await t.loop.run({ kind: 'decision', review: other, decision: plan }, none)).toMatchObject({
      phase: 'operator',
      authority: 'operator',
    })
    expect(pendingReviews(t.journal.read())).toMatchObject([{ review: other, authority: 'operator' }])
    const id = pendingReviews(t.journal.read())[0].decisionId
    t.loop.operator(other, 'keep', id, 'Revise the design')
    expect(
      await t.loop.run(
        { kind: 'decision', review: other, decision: { ...plan, plan: 'Move the charge to checkout' } },
        none,
      ),
    ).toMatchObject({ phase: 'operator', authority: 'operator' })
  })
  it.each([false, true])(
    'holds a recurring local plan of an excluded successor (predecessor approved: %s)',
    async (approved) => {
      const real: Compare = (current, history) => compare(current, history, async () => [])
      const t = setup({ standalone: false })
      const review = await t.reviewing(1, 'a')
      const decisionId = await confirmed(t, review)
      let latest = review
      if (approved) {
        // The only retained witness predates this approval; the hold must survive it.
        const next = await t.loop.run(
          { kind: 'begin', stream: 'checkout', pr: 1, sha: sha('c'), tier: 'L', appliedDecision: decisionId },
          none,
        )
        latest = (next as { review: number }).review
        await t.loop.run({ kind: 'verdict', review: latest, sha: sha('c'), verdict: 'approve', findings: [] }, none)
      }
      t.loop.exclude(1, latest, 100)
      const opened = await t.open(2, 'b', { from: 1, prerequisite: true })
      const other = (opened as { review: number }).review
      expect(
        await t.loop.run({ kind: 'verdict', review: other, sha: sha('b'), verdict: 'block', findings: [first] }, real),
      ).toMatchObject({ matches: [{ axis: 'invariant' }] })
      const held = { phase: 'operator', authority: 'operator', arbitration: { actor: 'operator' } }
      const s = await t.loop.run(
        { kind: 'decision', review: other, decision: { ...local, designReview: reviewed } },
        real,
      )
      expect(s).toMatchObject(held)
      expect(new ReviewLoop(t.journal, 'tree').status()).toMatchObject(held)
      // Another writer's head applying the decision never releases a hold this version recorded.
      const opening = t.journal.entries.find((e) => e.id === other)?.event
      if (opening?.kind !== 'begin') throw new Error('Expected the successor begin')
      const id = t.journal.lastId()
      const appliedDecision = (s as { decisionId: number }).decisionId
      t.journal.append(id, 'tree', { ...opening, sha: sha('d'), prerequisite: undefined, appliedDecision })
      expect(pendingReviews(t.journal.read())).toMatchObject([{ review: other }])
      t.journal.append(id + 1, 'tree', { kind: 'verdict', review: id + 1, verdict: 'approve', findings: [] })
      // A writer before 0.18.0 recorded no arbitration: the accepted head proves it kept the plan
      // local, so replay neither holds the consumed review nor blocks new heads.
      const decision = t.journal.entries.find((e) => e.id === appliedDecision)?.event
      if (decision?.kind !== 'decision') throw new Error('Expected the decision')
      delete decision.arbitration
      const replay = new ReviewLoop(t.journal, 'tree')
      expect(pendingReviews(t.journal.read())).toEqual([])
      expect(
        await replay.run({ ...opening, sha: sha('e'), prerequisite: undefined, appliedDecision: undefined }, none),
      ).toMatchObject({ phase: 'reviewing' })
    },
  )
  it('keeps a local plan on a new finding of an excluded successor local beside a recurring one', async () => {
    const real: Compare = (current, history) => compare(current, history, async () => [])
    const t = setup({ standalone: false })
    const review = await t.reviewing(1, 'a')
    await confirmed(t, review)
    t.loop.exclude(1, review, 100)
    const opened = await t.open(2, 'b', { from: 1, prerequisite: true })
    const other = (opened as { review: number }).review
    const fresh: Finding = { invariant: 'Refunds reach the buyer', surface: 'refund', mechanism: 'lost callback' }
    await t.loop.run(
      { kind: 'verdict', review: other, sha: sha('b'), verdict: 'block', findings: [first, fresh] },
      real,
    )
    const decision = { ...local, invariant: fresh.invariant, designReview: reviewed }
    expect(await t.loop.run({ kind: 'decision', review: other, decision }, real)).toMatchObject({
      phase: 'correction',
    })
    expect(new ReviewLoop(t.journal, 'tree').status()).toMatchObject({ phase: 'correction' })
  })
  it.each(['analyze', 'keep'] as const)(
    'keeps a structural revision at its original level after %s',
    async (action) => {
      const t = setup({ standalone: action === 'keep' })
      const review = await t.reviewing(1, 'a')
      const s = await t.loop.run({ kind: 'decision', review, decision: plan }, none)
      if (s.phase !== 'operator' || !s.decisionId) throw new Error('Expected a pending proposal')
      if (action === 'analyze') t.loop.coordinate(review, s.decisionId, 7, 'launch', action, 'Which callers?')
      else t.loop.operator(review, action, s.decisionId, 'Try another approach')
      const revised: Decision = {
        ...plan,
        assessment: undefined,
        plan: action === 'keep' ? 'Store retries by order id' : plan.plan,
        designReview: { ...reviewed, callers: 'Checkout and retry', codeSmell: 'Duplicate ownership' },
      }
      for (const assessment of [undefined, { ...assessed, level: 'local' as const }])
        await expect(
          t.loop.run({ kind: 'decision', review, decision: { ...revised, assessment } }, none),
        ).rejects.toThrow('original level')
      expect(t.loop.gate('edit')).toMatchObject({ phase: 'diagnosis' })
      expect(
        await t.loop.run({ kind: 'decision', review, decision: { ...revised, assessment: assessed } }, none),
      ).toMatchObject({ phase: 'operator' })
      expect(pendingReviews(t.journal.read(), () => ({ id: 100, target, autonomy: 5 }))).toMatchObject([
        { authority: action === 'keep' ? 'operator' : 'coordinator' },
      ])
    },
  )
  it('lets a split implement its actual decision while a later predecessor head awaits a decision', async () => {
    const t = setup({ standalone: false })
    const review = await t.reviewing(1, 'a')
    const original = await t.loop.run({ kind: 'decision', review, decision: plan }, none)
    const appliedDecision = (original as { decisionId: number }).decisionId
    t.loop.coordinate(review, appliedDecision, 7, 'launch', 'confirm', 'Yes')
    const second = await t.reviewing(1, 'b', { appliedDecision })
    const pending = await t.loop.run(
      {
        kind: 'decision',
        review: second,
        decision: {
          ...plan,
          plan: 'Different plan',
          assumption: 'Another cause',
          assessment: { ...assessed, progress: 'New trace' },
        },
      },
      none,
    )
    expect(pending).toMatchObject({ phase: 'operator' })
    const split = new ReviewLoop(t.journal, 'split', () => ({ id: 100, target, autonomy: 5 }))
    const head = await split.run(
      {
        kind: 'begin',
        pr: 2,
        from: 1,
        stream: 'checkout',
        tier: 'L',
        sha: sha('c'),
        appliedDecision,
        launch,
        budget: 'bounded',
        autonomy: { id: 5, standalone: false },
      },
      none,
    )
    expect(head).toMatchObject({ phase: 'reviewing' })
  })
  it('never infers an unassessed correction on an explicit prerequisite', async () => {
    const t = setup()
    const review = await t.reviewing(1, 'a', { tier: 'S', autonomy: undefined })
    const unassessed = {
      ...plan,
      assessment: undefined,
      designReview: { basis: 'A trace', likelihood: 'medium' as const, failedApproach: 'The old approach' },
    }
    await t.loop.run({ kind: 'decision', review, decision: unassessed }, none)
    const real: Compare = (current, history) => compare(current, history, async () => [])
    const head = await t.open(2, 'b', { from: 1, prerequisite: true })
    const other = (head as { review: number }).review
    await t.loop.run({ kind: 'verdict', review: other, sha: sha('b'), verdict: 'block', findings: [first] }, real)
    expect(await t.loop.run({ kind: 'decision', review: other, decision: unassessed }, real)).toMatchObject({
      phase: 'correction',
    })
  })
  it('replays a coordinator answer on a shared prerequisite recorded before the link distinction', async () => {
    const t = setup({ standalone: false })
    for (const pr of [1, 2]) {
      const review = await t.reviewing(pr, pr === 1 ? 'a' : 'b', pr === 1 ? {} : { from: 1, prerequisite: true })
      const s = await t.loop.run({ kind: 'decision', review, decision: { ...plan, plan: `Plan ${pr}` } }, none)
      t.loop.coordinate(review, (s as { decisionId: number }).decisionId, 7, 'launch', 'confirm', 'Proceed')
    }
    const entries = t.journal.read()
    for (const { event } of entries) if (event.kind === 'begin') delete event.prerequisite
    expect(proposalHistory(entries)).toMatchObject([{ outcome: 'confirmed' }, { outcome: 'confirmed' }])
  })
  it('hands an exact repeat of a failed plan to the operator instead of rejecting it', async () => {
    const t = setup({ standalone: false })
    const real: Compare = (current, history) => compare(current, history, async () => [])
    const open = (digit: string, extra: Partial<Candidate> = {}) =>
      t.loop.run(
        {
          kind: 'begin',
          stream: 'checkout',
          pr: 1,
          sha: sha(digit),
          tier: 'L',
          budget: 'bounded',
          launch,
          autonomy: { id: 5, standalone: false },
          ...extra,
        },
        real,
      )
    const review = ((await open('a')) as { review: number }).review
    await t.loop.run({ kind: 'verdict', review, sha: sha('a'), verdict: 'block', findings: [first] }, real)
    const s = await t.loop.run({ kind: 'decision', review, decision: plan }, real)
    const id = (s as { decisionId: number }).decisionId
    t.loop.coordinate(review, id, 7, 'launch', 'confirm', 'Go')
    const next = ((await open('b', { appliedDecision: id })) as { review: number }).review
    await t.loop.run({ kind: 'verdict', review: next, sha: sha('b'), verdict: 'block', findings: [first] }, real)
    expect(
      await t.loop.run(
        {
          kind: 'decision',
          review: next,
          decision: {
            ...plan,
            designReview: { likelihood: 'medium', basis: 'Evidence', failedApproach: 'Purchase key' },
          },
        },
        real,
      ),
    ).toMatchObject({
      phase: 'operator',
      authority: 'operator',
      arbitration: { actor: 'operator' },
    })
  })

  it('never upgrades a strict or pre-consent split and keeps the operator on its structural plan', async () => {
    const t = setup({ standalone: false })
    const review = (await t.open(1, 'a')) as { review: number }
    await t.loop.run({ kind: 'verdict', review: review.review, sha: sha('a'), verdict: 'approve', findings: [] }, none)
    const strict = (await t.open(2, 'b', { from: 1, prerequisite: true, budget: 'strict', launch: undefined })) as {
      autonomy?: unknown
    }
    expect(strict.autonomy).toBeUndefined()
    await t.loop.run(
      {
        kind: 'verdict',
        review: (strict as { review: number }).review,
        sha: sha('b'),
        verdict: 'approve',
        findings: [],
      },
      none,
    )
    const loose = (await t.open(3, 'c', { from: 1, prerequisite: true, autonomy: undefined })) as { autonomy?: unknown }
    expect(loose.autonomy).toBeUndefined()
  })

  it('refuses a decision and a confirm on a head superseded in another worktree', async () => {
    const t = setup({ standalone: false })
    const review = await t.reviewing(1, 'a')
    const other = new ReviewLoop(t.journal, 'other', () => ({ id: 100, target, autonomy: 5 }))
    await other.run({ kind: 'begin', stream: 'checkout', pr: 1, sha: sha('b'), tier: 'L' }, none)
    await expect(t.loop.run({ kind: 'decision', review, decision: plan }, none)).rejects.toThrow('newer head')
  })

  it('does not journal a coordinator stop under a historical PR grant', async () => {
    const t = setup({ standalone: false })
    const review = await t.reviewing(1, 'a')
    const s = await t.loop.run({ kind: 'decision', review, decision: plan }, none)
    const decisionId = 'decisionId' in s ? s.decisionId : undefined
    if (typeof decisionId !== 'number') throw new Error('Expected a pending proposal')
    const before = t.journal.lastId()
    t.journal.append(before, 'tree', {
      kind: 'delegation',
      review,
      pr: 1,
      expectedDelegationId: 100,
      target: { pid: 9, session: 'x' },
      blockGrant: { id: 100, target, autonomy: 5 },
    })
    const after = t.journal.lastId()
    expect(after).toBeGreaterThan(before)
    expect(() => t.loop.coordinate(review, decisionId, 9, 'x', 'stop', 'No')).toThrow()
    expect(() => t.loop.coordinate(review, decisionId, 7, 'launch', 'stop', 'No')).toThrow()
    expect(t.journal.lastId()).toBe(after)
    expect(t.loop.status()).toMatchObject({ phase: 'operator', authority: 'operator' })
    expect(() => new ReviewLoop(t.journal, 'tree').status()).not.toThrow()
  })
})
