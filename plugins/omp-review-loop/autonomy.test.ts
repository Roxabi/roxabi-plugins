import { describe, expect, it, vi } from 'vitest'
import { compare } from './compare'
import { delegationTargets, pendingReviews, proposalHistory, ReviewLoop } from './loop'
import type {
  Advice,
  Arbiter,
  BlockGrant,
  Candidate,
  Compare,
  Decision,
  Entry,
  Finding,
  Journal,
  ReviewEvent,
} from './types'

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

const agree: Advice = { verdict: 'agree', reason: 'The plan removes the race', model: 'judge' }

function arbiter(advice: Advice | Error = agree, valid = true) {
  const assess = vi.fn(async () => {
    if (advice instanceof Error) throw advice
    return advice
  })
  const guarded = vi.fn((_l: unknown, _g: BlockGrant, commit: () => void, _standalone: boolean) => {
    if (valid) commit()
    return valid
  })
  return { assess, guarded } satisfies Arbiter
}

type Setup = { standalone?: boolean; grant?: BlockGrant | undefined; stream?: string }
function setup({ standalone = true, stream = 'checkout' }: Setup = {}) {
  const journal = new MemoryJournal()
  let grant: BlockGrant | undefined = { id: 100, target: standalone ? undefined : target, autonomy: 5 }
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
  return { journal, loop, open, reviewing, revoke: () => (grant = undefined), set: (g: BlockGrant) => (grant = g) }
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

  it('revoked, obsolete or manual grants never approve a structural plan on an opted-in stream', async () => {
    const t = setup({ standalone: false })
    const review = await t.reviewing(1, 'a', { coordinator: 7, coordinatorSession: 'launch' })
    t.revoke()
    const s = await t.loop.run({ kind: 'decision', review, decision: plan }, none, arbiter())
    expect(s).toMatchObject({ phase: 'operator', authority: 'operator', arbitration: { actor: 'operator' } })
    // A later manual grant for the same launch does not make the coordinator an approver.
    t.set({ id: 101, target })
    expect(t.loop.status()).toMatchObject({ phase: 'operator', authority: 'operator' })
    expect(() =>
      t.loop.coordinate(review, (s as { decisionId: number }).decisionId, 7, 'launch', 'confirm', 'Go'),
    ).toThrow()
  })

  it('requires an assessment for a threshold diagnosis even without a live grant', async () => {
    const t = setup()
    const open = await t.open(1, 'a', { tier: 'S' })
    const review = (open as { review: number }).review
    await t.loop.run({ kind: 'verdict', review, sha: sha('a'), verdict: 'block', findings: [first] }, none)
    t.revoke()
    const { assessment: _, ...rest } = plan
    const bare = {
      ...rest,
      designReview: { likelihood: 'low' as const, basis: 'No evidence', failedApproach: 'Retrying' },
    }
    await expect(t.loop.run({ kind: 'decision', review, decision: bare }, none, arbiter())).rejects.toThrow(
      'requires an assessment',
    )
  })
})

describe('independent arbitration (standalone)', () => {
  it('agreement authorizes an early structural plan through the guarded commit and is visible in history', async () => {
    const t = setup()
    const review = await t.reviewing(1, 'a')
    const a = arbiter()
    const s = await t.loop.run({ kind: 'decision', review, decision: plan }, none, a)
    expect(s).toMatchObject({ phase: 'correction', arbitration: { actor: 'independent', advice: agree } })
    expect(a.guarded).toHaveBeenCalledWith(
      launch,
      expect.objectContaining({ id: 100, autonomy: 5 }),
      expect.any(Function),
      true,
    )
    expect(a.assess).toHaveBeenCalledWith(expect.objectContaining({ failures: 0, expertRequired: false }))
    expect(proposalHistory(t.journal.read())).toMatchObject([{ outcome: 'confirmed', responder: 'independent' }])
    expect(pendingReviews(t.journal.read())).toEqual([])
  })

  it.each([
    ['escalation', { verdict: 'escalate', reason: 'Too risky', model: 'judge' } as Advice | Error],
    ['failure', new Error('down')],
    ['inconclusive advice', { verdict: 'agree', reason: ' ', model: 'judge' } as Advice],
  ])('%s holds for the operator before any correction', async (_, advice) => {
    const t = setup()
    const review = await t.reviewing(1, 'a')
    const s = await t.loop.run({ kind: 'decision', review, decision: plan }, none, arbiter(advice))
    expect(s).toMatchObject({ phase: 'operator', authority: 'operator', arbitration: { actor: 'operator' } })
    expect(pendingReviews(t.journal.read())).toMatchObject([{ arbitration: { actor: 'operator' } }])
    // A different plan cannot bypass the escalation within the cycle.
    t.loop.operator(review, 'keep', (s as { decisionId: number }).decisionId, 'redo')
    const again = await t.loop.run(
      { kind: 'decision', review, decision: { ...plan, plan: 'Serialize charges through a ledger' } },
      none,
      arbiter(),
    )
    expect(again).toMatchObject({ phase: 'operator', arbitration: { actor: 'operator' } })
  })

  it('records the operator when the authority changes before the commit', async () => {
    const t = setup()
    const review = await t.reviewing(1, 'a')
    const s = await t.loop.run({ kind: 'decision', review, decision: plan }, none, arbiter(agree, false))
    expect(s).toMatchObject({ phase: 'operator', arbitration: { actor: 'operator' } })
  })

  it('stays local without an assessment and requires one for a threshold diagnosis', async () => {
    const t = setup()
    const review = await t.reviewing(1, 'a')
    const { assessment: _, ...bare } = plan
    const local = { ...plan, assessment: { ...assessed, level: 'local' as const } }
    const a = arbiter()
    expect(await t.loop.run({ kind: 'decision', review, decision: local }, none, a)).toMatchObject({
      phase: 'correction',
      arbitration: { actor: 'local' },
    })
    expect(a.assess).not.toHaveBeenCalled()
    const u = setup()
    const r1 = await u.open(1, 'a', { tier: 'S' })
    const id = (r1 as { review: number }).review
    await u.loop.run({ kind: 'verdict', review: id, sha: sha('a'), verdict: 'block', findings: [first] }, none)
    await expect(
      u.loop.run(
        {
          kind: 'decision',
          review: id,
          decision: {
            ...bare,
            designReview: plan.designReview ?? { likelihood: 'unknown', basis: 'x', failedApproach: 'y' },
          },
        },
        none,
        a,
      ),
    ).rejects.toThrow('requires an assessment')
  })

  it('does not trust a forged arbitration on replay', async () => {
    const t = setup()
    const review = await t.reviewing(1, 'a')
    await t.loop.run({ kind: 'decision', review, decision: plan }, none, arbiter(agree, false))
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
    const a = arbiter()
    const s = await t.loop.run({ kind: 'decision', review, decision: plan }, none, a)
    expect(s).toMatchObject({ phase: 'operator', authority: 'coordinator', arbitration: { actor: 'coordinator' } })
    expect(a.assess).not.toHaveBeenCalled()
    t.loop.coordinate(review, (s as { decisionId: number }).decisionId, 7, 'launch', 'confirm', 'Go')
    expect(t.loop.status()).toMatchObject({ phase: 'correction' })
  })

  it('needs independent agreement for an architecture plan even in Tern', async () => {
    const t = setup({ standalone: false })
    const review = await t.reviewing(1, 'a')
    const architecture = { ...plan, assessment: { ...assessed, level: 'architecture' as const } }
    const a = arbiter()
    expect(await t.loop.run({ kind: 'decision', review, decision: architecture }, none, a)).toMatchObject({
      phase: 'operator',
      arbitration: { actor: 'coordinator', advice: agree },
    })
    expect(a.assess).toHaveBeenCalledWith(expect.objectContaining({ expertRequired: true }))
    const u = setup({ standalone: false })
    const other = await u.reviewing(1, 'a')
    expect(
      await u.loop.run({ kind: 'decision', review: other, decision: architecture }, none, arbiter(new Error('x'))),
    ).toMatchObject({
      arbitration: { actor: 'operator' },
    })
  })

  it('sends a mandate change to the operator regardless of grants', async () => {
    const t = setup({ standalone: false })
    const review = await t.reviewing(1, 'a')
    const change = { ...plan, impact: { ...plan.impact, kind: 'risk' as const } }
    expect(await t.loop.run({ kind: 'decision', review, decision: change }, none, arbiter())).toMatchObject({
      phase: 'operator',
      arbitration: { actor: 'operator' },
    })
  })

  it('refuses a coordinator confirm once the grant is revoked', async () => {
    const t = setup({ standalone: false })
    const review = await t.reviewing(1, 'a')
    const s = await t.loop.run({ kind: 'decision', review, decision: plan }, none, arbiter())
    t.revoke()
    expect(t.loop.status()).toMatchObject({ authority: 'operator' })
    expect(() =>
      t.loop.coordinate(review, (s as { decisionId: number }).decisionId, 7, 'launch', 'confirm', 'Go'),
    ).toThrow()
  })
})

describe('receipts on later heads', () => {
  it('sends later plans to the operator when a head omits the plan it follows, and refuses an older receipt', async () => {
    const t = setup()
    const review = await t.reviewing(1, 'a')
    const s = await t.loop.run({ kind: 'decision', review, decision: plan }, none, arbiter())
    const decisionId = (s as { decisionId: number }).decisionId
    expect(await t.open(1, 'b', { autonomy: undefined })).toMatchObject({ autonomy: { id: 5 } })
    const next = (t.loop.status() as { review: number }).review
    await t.loop.run({ kind: 'verdict', review: next, sha: sha('b'), verdict: 'block', findings: [first] }, none)
    const again = await t.loop.run(
      { kind: 'decision', review: next, decision: { ...plan, plan: 'Another plan', assumption: 'Another assumption' } },
      none,
      arbiter(),
    )
    expect(again).toMatchObject({ arbitration: { actor: 'operator' } })
    expect(decisionId).toBeGreaterThan(0)
  })

  it('refuses an earlier plan as the receipt of a later head', async () => {
    const t = setup()
    const review = await t.reviewing(1, 'a')
    const s = await t.loop.run({ kind: 'decision', review, decision: plan }, none, arbiter())
    const id = (s as { decisionId: number }).decisionId
    await t.open(1, 'b', { appliedDecision: id })
    const second = (t.loop.status() as { review: number }).review
    await t.loop.run({ kind: 'verdict', review: second, sha: sha('b'), verdict: 'block', findings: [first] }, none)
    const next = await t.loop.run(
      {
        kind: 'decision',
        review: second,
        decision: {
          ...plan,
          plan: 'Second plan',
          assumption: 'Second assumption',
          assessment: { ...assessed, progress: 'Second' },
        },
      },
      none,
      arbiter(),
    )
    await expect(t.open(1, 'c', { appliedDecision: id })).rejects.toThrow('latest plan')
    expect((next as { decisionId: number }).decisionId).toBeGreaterThan(id)
  })
})

describe('convergence end to end (Tern)', () => {
  it('confirms three successive plans, consults the expert at two failed receipts and escalates after the third failure', async () => {
    const t = setup({ standalone: false })
    const real: Compare = (current, history) => compare(current, history, async () => [])
    const a = arbiter()
    const design = (n: number): Decision => ({
      ...plan,
      assumption: `Assumption ${n}`,
      plan: `Plan number ${n} for the purchase key`,
      assessment: { ...assessed, progress: `Progress ${n}` },
      designReview: { likelihood: 'medium', basis: `Evidence ${n}`, failedApproach: `Approach ${n} failed` },
    })
    let decisionId = 0
    let confirmed = 0
    const heads = ['a', 'b', 'c', 'd']
    let state: { phase: string; arbitration?: { actor: string }; decisionId?: number } = { phase: 'idle' }
    for (const [i, digit] of heads.entries()) {
      const open = await t.loop.run(
        {
          kind: 'begin',
          stream: 'checkout',
          pr: 1,
          sha: sha(digit),
          tier: 'S',
          budget: 'bounded',
          launch,
          autonomy: { id: 5, standalone: false },
          ...(i > 0 && { appliedDecision: decisionId }),
        },
        real,
      )
      const review = (open as { review: number }).review
      await t.loop.run({ kind: 'verdict', review, sha: sha(digit), verdict: 'block', findings: [first] }, real)
      state = await t.loop.run({ kind: 'decision', review, decision: design(i + 1) }, real, a)
      decisionId = state.decisionId ?? 0
      if (i < 3) {
        expect(state).toMatchObject({
          phase: 'operator',
          authority: 'coordinator',
          arbitration: { actor: 'coordinator' },
        })
        t.loop.coordinate(review, decisionId, 7, 'launch', 'confirm', 'Proceed')
        confirmed++
      }
    }
    expect(confirmed).toBe(3)
    // The expert was consulted once, when two failed receipts existed; the fourth plan reaches the operator.
    expect(a.assess).toHaveBeenCalledTimes(1)
    expect(a.assess).toHaveBeenCalledWith(
      expect.objectContaining({ failures: 2, expertRequired: true, failedPlans: [design(1).plan, design(2).plan] }),
    )
    expect(state).toMatchObject({ phase: 'operator', authority: 'operator', arbitration: { actor: 'operator' } })
    const pending = pendingReviews(t.journal.read(), () => ({ id: 100, target, autonomy: 5 }))[0]
    expect(pending.delegatedCapReached).toBe(false)
    for (const action of ['revise', 'stop'] as const) {
      expect(() => t.loop.coordinate(pending.review, decisionId, 7, 'launch', action, 'Change direction')).toThrow()
      expect(pendingReviews(t.journal.read())).toMatchObject([{ authority: 'operator', decisionId }])
    }
  })

  it('sends an unconfirmed cause to the operator', async () => {
    const t = setup()
    const review = await t.reviewing(1, 'a')
    const suspected = { ...plan, brief: { ...plan.brief, cause: 'suspected' as const } }
    expect(await t.loop.run({ kind: 'decision', review, decision: suspected }, none, arbiter())).toMatchObject({
      arbitration: { actor: 'operator' },
    })
  })
})

describe('delivery recap', () => {
  it('does not consume another PR’s decisions when a parallel prerequisite lands first', async () => {
    const t = setup()
    const review = await t.reviewing(1, 'a')
    const confirmed = await t.loop.run({ kind: 'decision', review, decision: plan }, none, arbiter())
    const appliedDecision = (confirmed as { decisionId: number }).decisionId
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
    const t = setup()
    const review = await t.reviewing(1, 'a')
    const confirmed = await t.loop.run({ kind: 'decision', review, decision: plan }, none, arbiter())
    const appliedDecision = (confirmed as { decisionId: number }).decisionId
    const replacement = (await t.open(2, 'b', { from: 1, appliedDecision })) as { review: number }
    await t.loop.run(
      { kind: 'verdict', review: replacement.review, sha: sha('b'), verdict: 'approve', findings: [] },
      none,
    )
    const replay = new ReviewLoop(t.journal, 'tree')
    expect(replay.delivery(replacement.review)).toMatchObject([
      { pr: 1, decisionId: appliedDecision, actor: 'independent' },
    ])
    const next = (await t.open(2, 'c')) as { review: number }
    await t.loop.run({ kind: 'verdict', review: next.review, sha: sha('c'), verdict: 'approve', findings: [] }, none)
    expect(replay.delivery(next.review)).toEqual([])
  })

  it('only includes autonomous confirmations since the previous approval of this PR', async () => {
    const t = setup()
    const review = await t.reviewing(1, 'a')
    const confirmed = await t.loop.run({ kind: 'decision', review, decision: plan }, none, arbiter())
    const appliedDecision = (confirmed as { decisionId: number }).decisionId
    const open = await t.open(1, 'b', { appliedDecision })
    const approval = (open as { review: number }).review
    await t.loop.run({ kind: 'verdict', review: approval, sha: sha('b'), verdict: 'approve', findings: [] }, none)
    expect(t.loop.delivery(approval)).toMatchObject([
      { actor: 'independent', decisionId: appliedDecision, reason: agree.reason },
    ])
    const after = await t.open(1, 'c')
    const next = (after as { review: number }).review
    await t.loop.run({ kind: 'verdict', review: next, sha: sha('c'), verdict: 'approve', findings: [] }, none)
    expect(new ReviewLoop(t.journal, 'tree').delivery(next)).toEqual([])
  })
})

describe('authority edge cases', () => {
  it('requires fresh major-design advice after analysis, but not after a rejected risk exception', async () => {
    const t = setup({ standalone: false })
    const review = await t.reviewing(1, 'a')
    const major = { ...plan, assessment: { ...assessed, level: 'architecture' as const } }
    const s = await t.loop.run({ kind: 'decision', review, decision: major }, none, arbiter())
    t.loop.coordinate(review, (s as { decisionId: number }).decisionId, 7, 'launch', 'analyze', 'Inspect ownership')
    const revision = {
      ...major,
      plan: 'Move idempotency into payments',
      designReview: {
        basis: 'Payment attempts race',
        likelihood: 'high' as const,
        failedApproach: 'Read before write',
        callers: 'Checkout and retry',
        codeSmell: 'Duplicate ownership',
      },
    }
    await expect(
      t.loop.run({ kind: 'decision', review, decision: { ...revision, assessment: assessed } }, none, arbiter()),
    ).rejects.toThrow('original level')
    const a = arbiter(new Error('offline'))
    expect(await t.loop.run({ kind: 'decision', review, decision: revision }, none, a)).toMatchObject({
      authority: 'operator',
      phase: 'operator',
    })
    expect(a.assess).toHaveBeenCalledWith(expect.objectContaining({ expertRequired: true }))
    const u = setup()
    const other = await u.reviewing(1, 'b')
    const risk = await u.loop.run(
      { kind: 'decision', review: other, decision: { ...plan, impact: { ...plan.impact, kind: 'risk' } } },
      none,
    )
    u.loop.operator(other, 'keep', (risk as { decisionId: number }).decisionId, 'Stay within scope')
    const local = { ...plan, plan: 'Fix the local retry flag', assessment: { ...assessed, level: 'local' as const } }
    expect(await u.loop.run({ kind: 'decision', review: other, decision: local }, none, a)).toMatchObject({
      phase: 'correction',
      arbitration: { actor: 'local' },
    })
    expect(a.assess).toHaveBeenCalledTimes(1)
  })
  it.each(['receipt', 'prerequisite'])(
    'requires explicit split provenance while the parent is reviewing, then accepts a %s',
    async (origin) => {
      const t = setup()
      const review = await t.reviewing(1, 'a')
      const s = await t.loop.run({ kind: 'decision', review, decision: plan }, none, arbiter())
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
    const original = await t.loop.run({ kind: 'decision', review, decision: plan }, none, arbiter())
    t.loop.coordinate(review, (original as { decisionId: number }).decisionId, 7, 'launch', 'confirm', 'Yes')
    t.loop.setDelegation(1, review, 100, undefined, 'blocks')
    const other = await t.reviewing(2, 'b', { from: 1, prerequisite: true })
    expect(await t.loop.run({ kind: 'decision', review: other, decision: plan }, none, arbiter())).toMatchObject({
      phase: 'operator',
      authority: 'operator',
    })
    expect(pendingReviews(t.journal.read())).toMatchObject([{ review: other, authority: 'operator' }])
    const id = pendingReviews(t.journal.read())[0].decisionId
    t.loop.operator(other, 'keep', id, 'Revise the design')
    for (const assessment of [undefined, { ...assessed, level: 'local' as const }]) {
      await expect(
        t.loop.run(
          { kind: 'decision', review: other, decision: { ...plan, plan: 'Move the charge to checkout', assessment } },
          none,
        ),
      ).rejects.toThrow('original level')
    }
    expect(
      await t.loop.run(
        { kind: 'decision', review: other, decision: { ...plan, plan: 'Move the charge to checkout' } },
        none,
      ),
    ).toMatchObject({ phase: 'operator', authority: 'operator' })
  })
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
    const blocked = await split.run(
      {
        kind: 'verdict',
        review: (head as { review: number }).review,
        sha: sha('c'),
        verdict: 'block',
        findings: [first],
      },
      none,
    )
    expect(blocked).toMatchObject({ convergence: { failures: 1, previousPlan: plan.plan } })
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
  it('keeps the original failed local receipt after the source replaces its proposal with a rejected exception', async () => {
    const t = setup({ standalone: false })
    const review = await t.reviewing(1, 'a')
    const s = await t.loop.run(
      { kind: 'decision', review, decision: { ...plan, assessment: { ...assessed, level: 'local' } } },
      none,
    )
    const split = new ReviewLoop(t.journal, 'split', () => ({ id: 100, target, autonomy: 5 }))
    const opened = await split.run(
      {
        kind: 'begin',
        pr: 2,
        from: 1,
        stream: 'checkout',
        tier: 'L',
        sha: sha('b'),
        appliedDecision: (s as { decisionId: number }).decisionId,
        launch,
        budget: 'bounded',
        autonomy: { id: 5, standalone: false },
      },
      none,
    )
    const risk = await t.loop.run(
      {
        kind: 'decision',
        review,
        decision: { ...plan, plan: 'Accept duplicate charges', impact: { ...plan.impact, kind: 'risk' } },
      },
      none,
    )
    t.loop.operator(review, 'keep', (risk as { decisionId: number }).decisionId)
    const real: Compare = (current, history) => compare(current, history, async () => [])
    const other = (opened as { review: number }).review
    await split.run({ kind: 'verdict', review: other, sha: sha('b'), verdict: 'block', findings: [first] }, real)
    const a = arbiter()
    await split.run(
      {
        kind: 'decision',
        review: other,
        decision: {
          ...plan,
          plan: 'New proposal',
          assessment: { ...assessed, level: 'architecture' },
          designReview: { likelihood: 'medium', basis: 'Trace', failedApproach: 'Retry' },
        },
      },
      real,
      a,
    )
    expect(a.assess).toHaveBeenCalledWith(expect.objectContaining({ failedPlans: [plan.plan], failures: 0 }))
  })
  it('includes local failures without charging them, and invalidates a held agreement on new evidence', async () => {
    const real: Compare = (current, history) => compare(current, history, async () => [])
    const local = { ...plan, assessment: { ...assessed, level: 'local' as const } }
    const t = setup()
    const review = await t.reviewing(1, 'a')
    const firstDecision = await t.loop.run({ kind: 'decision', review, decision: local }, none, arbiter())
    const next = await t.open(1, 'b', { appliedDecision: (firstDecision as { decisionId: number }).decisionId })
    const second = (next as { review: number }).review
    await t.loop.run({ kind: 'verdict', review: second, sha: sha('b'), verdict: 'block', findings: [first] }, real)
    const a = arbiter()
    const design = {
      ...plan,
      plan: 'Store a purchase identifier before submitting',
      designReview: { basis: 'Retries fail', likelihood: 'medium' as const, failedApproach: plan.plan },
    }
    await t.loop.run({ kind: 'decision', review: second, decision: design }, real, a)
    expect(a.assess).toHaveBeenCalledWith(expect.objectContaining({ failures: 0, failedPlans: [plan.plan] }))
    const u = setup({ standalone: false })
    const prior = await u.reviewing(1, 'a')
    const source = await u.loop.run({ kind: 'decision', review: prior, decision: local }, none)
    const linked = await u.reviewing(2, 'b', { from: 1, prerequisite: true })
    const held = await u.loop.run(
      { kind: 'decision', review: linked, decision: { ...design, assessment: { ...assessed, level: 'architecture' } } },
      none,
      arbiter(),
    )
    expect(held).toMatchObject({ authority: 'coordinator', arbitration: { advice: agree } })
    const sibling = new ReviewLoop(u.journal, 'sibling', () => ({ id: 100, target, autonomy: 5 }))
    const opened = await sibling.run(
      {
        kind: 'begin',
        pr: 1,
        tier: 'L',
        sha: sha('c'),
        stream: 'checkout',
        appliedDecision: (source as { decisionId: number }).decisionId,
      },
      real,
    )
    await sibling.run(
      {
        kind: 'verdict',
        review: (opened as { review: number }).review,
        sha: sha('c'),
        verdict: 'block',
        findings: [first],
      },
      real,
    )
    expect(u.loop.status()).toMatchObject({ phase: 'operator', authority: 'operator' })
    if (!('decisionId' in held) || !held.decisionId) throw new Error('Expected a pending linked decision')
    const id = held.decisionId
    expect(() => u.loop.coordinate(linked, id, 7, 'launch', 'confirm', 'Go')).toThrow()
    expect(pendingReviews(u.journal.read()).find((p) => p.decisionId === id)?.outdatedEvidence).toBe(true)
    const cursor = u.journal.lastId()
    for (const action of ['confirm', 'keep', 'stop'] as const) {
      expect(u.loop.operator(linked, action, id, undefined, 'respond')).toMatchObject({
        phase: 'operator',
        decisionId: id,
      })
    }
    expect(u.journal.lastId()).toBe(cursor)
    expect(u.loop.operator(linked, 'confirm', id).phase).toBe('correction')
  })
  it.each(['analyze', 'keep'] as const)(
    'does not make the structural decision local after %s without assessment',
    async (action) => {
      const t = setup({ standalone: action === 'keep' })
      const review = await t.reviewing(1, 'a')
      const s = await t.loop.run({ kind: 'decision', review, decision: plan }, none, arbiter(new Error('unavailable')))
      if (s.phase !== 'operator' || !s.decisionId) throw new Error('Expected a pending proposal')
      if (action === 'analyze') t.loop.coordinate(review, s.decisionId, 7, 'launch', action, 'Which callers?')
      else t.loop.operator(review, action, s.decisionId, 'Try another approach')
      const revised: Decision = {
        ...plan,
        assessment: undefined,
        plan: action === 'keep' ? 'Store retries by order id' : plan.plan,
        designReview: {
          basis: 'Payment attempts race',
          likelihood: 'high',
          failedApproach: 'Read before write',
          callers: 'Checkout and retry',
          codeSmell: 'Duplicate ownership',
        },
      }
      await expect(t.loop.run({ kind: 'decision', review, decision: revised }, none, arbiter())).rejects.toThrow(
        'original level',
      )
      expect(t.loop.gate()).toMatchObject({ phase: 'diagnosis' })
      const result = await t.loop.run(
        { kind: 'decision', review, decision: { ...revised, assessment: assessed } },
        none,
        arbiter(),
      )
      expect(result.phase).toBe('operator')
      expect(t.loop.gate('edit')).toMatchObject({ phase: 'operator' })
      expect(pendingReviews(t.journal.read(), () => ({ id: 100, target, autonomy: 5 }))).toMatchObject([
        { authority: action === 'keep' ? 'operator' : 'coordinator' },
      ])
    },
  )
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
    const s = await t.loop.run({ kind: 'decision', review, decision: plan }, real, arbiter())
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
        arbiter(),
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
    await expect(t.loop.run({ kind: 'decision', review, decision: plan }, none, arbiter())).rejects.toThrow(
      'newer head',
    )
  })

  it('does not journal a coordinator stop under a PR delegation that replay would refuse', async () => {
    const t = setup({ standalone: false })
    const review = await t.reviewing(1, 'a')
    const s = await t.loop.run({ kind: 'decision', review, decision: plan }, none, arbiter())
    const before = t.journal.lastId()
    t.loop.setDelegation(1, review, 100, { pid: 9, session: 'x' }, 'blocks')
    const after = t.journal.lastId()
    expect(() => t.loop.coordinate(review, (s as { decisionId: number }).decisionId, 9, 'x', 'stop', 'No')).toThrow()
    expect(t.journal.lastId()).toBe(after)
    expect(after).toBeGreaterThanOrEqual(before)
    expect(() => new ReviewLoop(t.journal, 'tree').status()).not.toThrow()
  })
})
