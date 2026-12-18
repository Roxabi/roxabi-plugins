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
    expect(await t.open(2, 'b', { from: 1 })).toMatchObject({ autonomy: { id: 5, standalone: true } })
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
    expect(a.assess).toHaveBeenCalledWith(expect.objectContaining({ failures: 2, expertRequired: true }))
    expect(state).toMatchObject({ phase: 'operator', authority: 'operator', arbitration: { actor: 'operator' } })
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
