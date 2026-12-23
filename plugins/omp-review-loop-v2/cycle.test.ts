import { beforeEach, expect, it } from 'vitest'
import {
  type Actor,
  admit,
  admitIntervention,
  admitRuling,
  buildCase,
  describe,
  type Intervention,
  missingStepBacks,
  operatorHold,
  presentDecision,
  presentHistory,
  type Request,
} from './cycle.ts'
import type { InterventionEvent, Nature, RulingEvent } from './events.ts'
import type { Entry } from './journal.ts'

let entries: Entry[]
let actor: Actor
beforeEach(() => {
  entries = []
  actor = { session: 'author', agent: 'Main' }
})

/** Runs `act` as another session, launched by `orchestrator` if given. */
function as<T>(session: string, act: () => T, orchestrator?: string, agent = 'Main'): T {
  const before = actor
  actor = { session, agent, orchestrator }
  try {
    return act()
  } finally {
    actor = before
  }
}

// Records like the journal does, and returns the number of the event.
function record(request: Request) {
  const id = entries.length + 1
  const event = admit(entries, request, actor)
  const numbered = event.kind === 'decision' || event.kind === 'step-back' || event.kind === 'answer'
  entries.push({ id, at: id, event: numbered ? { ...event, reference: `R${id}` } : event })
  return id
}

const commit = (n: number) => n.toString(16).padStart(40, '0')
type Opening = Partial<Omit<Request & { kind: 'review' }, 'kind'>>
// Every review covers a new commit unless a test says otherwise.
const open = (pr: number, options: Opening = {}) =>
  record({
    kind: 'review',
    pr,
    sha: commit(entries.length + 1),
    tier: 'M',
    workstream: 'work',
    applies: [],
    goal: `Goal of PR ${pr}`,
    ...options,
  })
const close = (review: number, verdict: 'approved' | 'refused', missing?: number[]) =>
  record({
    kind: 'verdict',
    review,
    sha: commit(review),
    verdict,
    reason: 'Because',
    reviewers: ['Reviewer'],
    findings: [],
    missing,
  })
const refuse = (pr: number, options?: Opening) => {
  const review = open(pr, options)
  close(review, 'refused')
  return review
}
const stepBack = (review: number, step: 'diagnosis' | 'assessment') =>
  record({
    kind: 'step-back',
    review,
    stepBack: step,
    finding: 'Seen',
    decision: `Do ${review}`,
    nature: 'technical',
    check: 'Test',
  })
const reviewed = (id: number) => describe(entries, 'work').reviews?.find((review) => review.id === id)

it('records the PR, commit, tier, workstream and stated refusals of a review', () => {
  const first = refuse(1, { answers: [] })
  const second = open(2, { answers: [first], tier: 'L' })
  expect(entries.at(-1)?.event).toEqual({
    kind: 'review',
    pr: 2,
    sha: commit(second),
    tier: 'L',
    workstream: 'work',
    answers: [first],
    applies: [],
    goal: 'Goal of PR 2',
    session: 'author',
  })
  expect(describe(entries).pending).toMatchObject([{ id: second, statement: `PR 2 answers refusals ${first}` }])
})

it('links a PR to its last refusal, and to nothing after an approval', () => {
  const other = refuse(9, { answers: [] })
  const first = refuse(1, { answers: [] })
  expect(() => open(1, { answers: [other] })).toThrow(`its next one answers refusal ${first}. Omit answers`)
  const second = open(1)
  expect(reviewed(second)?.statement).toBe(`PR 1 answers refusals ${first}`)
  close(second, 'approved')

  // Naming the closed refusal again would carry its failures into a new chain.
  expect(() => open(1, { answers: [first] })).toThrow('its next one answers no refusal. Omit answers')
  const third = open(1)
  expect(reviewed(third)?.statement).toBe('PR 1 answers no refusal')
  close(third, 'refused')
  expect(reviewed(third)).toMatchObject({ failureCount: 0, due: [] })
})

it('requires a new PR to name its refusals or state that there are none, and lists those it may have missed', () => {
  expect(() => open(1)).toThrow('Unanswered refusals: none')
  const refusal = refuse(1, { answers: [] })
  expect(() => open(2)).toThrow(`Unanswered refusals: ${refusal} (PR 1, work)`)
  open(2, { answers: [], workstream: 'another name' })
  expect(describe(entries).unanswered).toMatchObject([{ id: refusal }])
})

it('rejects an answer that is not a refusal', () => {
  const approved = open(1, { answers: [] })
  close(approved, 'approved')
  expect(() => open(2, { answers: [approved] })).toThrow(`Review ${approved} is not a recorded refusal`)
  expect(() => open(2, { answers: [99] })).toThrow('Review 99 is not a recorded refusal')
})

it('counts a contested review as if it had named the missing refusals', () => {
  refuse(1, { answers: [] })
  const failed = refuse(1)
  const hidden = open(2, { answers: [] })
  expect(() => close(hidden, 'approved', [failed])).toThrow('contested cannot be approved')
  expect(() => close(hidden, 'refused', [99])).toThrow('Review 99 is not a recorded refusal')
  close(hidden, 'refused', [failed])
  expect(reviewed(hidden)).toMatchObject({ failureCount: 2, contested: [failed] })
  // The diagnosis that the statement had hidden is still due.
  expect(() => open(2)).toThrow(/a diagnosis, owed by the author, .*a strategic assessment, owed by the author, /)
})

it('allows one pending review per PR and one verdict on its exact commit', () => {
  const review = open(1, { answers: [] })
  expect(() => open(1)).toThrow(`PR 1 already has a pending review: review ${review} of commit ${commit(review)}`)
  open(2, { answers: [] })
  expect(() =>
    record({ kind: 'verdict', review, sha: commit(99), verdict: 'approved', reason: 'Because', reviewers: ['A'] }),
  ).toThrow(`Review ${review} covers commit ${commit(review)}, not ${commit(99)}`)
  close(review, 'approved')
  expect(() => close(review, 'refused')).toThrow(`Review ${review} is not awaiting a verdict`)
  expect(() => close(99, 'approved')).toThrow('Review 99 is not awaiting a verdict')
})

it('records what blocks with its category, and shows it to the independent agent and the operator', () => {
  const review = open(1, { answers: [] })
  const verdict = { kind: 'verdict' as const, review, sha: commit(review), reason: 'Because', reviewers: ['A'] }
  const findings = [{ category: 'B' as const, finding: 'The export omits its header' }]
  expect(() => record({ ...verdict, verdict: 'refused' })).toThrow('[] states that there are none')
  expect(() => record({ ...verdict, verdict: 'approved', findings })).toThrow('cannot be approved')
  record({ ...verdict, verdict: 'refused', findings })
  expect(buildCase(entries, review).reviews).toMatchObject([{ id: review, findings }])
  expect(presentHistory(entries, 1)).toContain('B: The export omits its header')
})

it('still reads a refusal recorded before findings were', () => {
  const review = refuse(1, { answers: [] })
  entries = entries.map((entry) => ({ ...entry, event: { ...entry.event, findings: undefined } }))
  expect(buildCase(entries, review).reviews).toMatchObject([{ id: review, reason: 'Because' }])
  expect(presentHistory(entries, 1)).toContain('refused: Because')
  expect(open(1)).toBe(3)
})

it('does not take a second review of a refused commit for a correction, even on another PR', () => {
  const refusal = refuse(1, { answers: [] })
  const sha = commit(refusal)
  expect(() => open(1, { sha })).toThrow('A correction is a new commit')
  expect(() => open(2, { sha, answers: [] })).toThrow('A correction is a new commit')
})

it('refuses a correction until the step back due is recorded, on the same PR or a new one', () => {
  refuse(1, { answers: [] })
  const failed = refuse(1)
  const message = `Missing: on refusal ${failed}, a diagnosis, owed by the author`
  expect(() => open(1)).toThrow(message)
  expect(() => open(2, { answers: [failed], workstream: 'renamed' })).toThrow(message)
  // Work that answers nothing stays free.
  open(3, { answers: [] })

  stepBack(failed, 'diagnosis')
  expect(reviewed(failed)?.stepBacks).toMatchObject([{ finding: 'Seen', decision: `Do ${failed}`, check: 'Test' }])
  open(1)
})

it('holds the branch of the last refusal only, until each step back due on it is recorded', () => {
  refuse(1, { answers: [], branch: 'one' })
  expect(missingStepBacks(entries, 'one')).toBe('')
  const failed = refuse(1, { branch: 'one' })
  expect(missingStepBacks(entries, 'one')).toBe(`on refusal ${failed}, a diagnosis, owed by the author, session author`)
  expect(missingStepBacks(entries, 'two')).toBe('')

  // Contesting the statement moves the obligation to the refusal that inherits it.
  const hidden = open(2, { answers: [], branch: 'two' })
  close(hidden, 'refused', [failed])
  expect(missingStepBacks(entries, 'one')).toBe('')
  expect(missingStepBacks(entries, 'two')).toMatch(/a diagnosis.*; .*a strategic assessment/)
  stepBack(hidden, 'diagnosis')
  expect(missingStepBacks(entries, 'two')).not.toContain('a diagnosis')
  stepBack(hidden, 'assessment')
  expect(missingStepBacks(entries, 'two')).toBe('')
})

it('names each refusal that lacks its step back', () => {
  refuse(1, { answers: [] })
  const one = refuse(1)
  refuse(2, { answers: [] })
  const two = refuse(2)
  stepBack(one, 'diagnosis')
  expect(() => open(3, { answers: [one, two] })).toThrow(`Missing: on refusal ${two}, a diagnosis`)
})

it('requires the goal of a new PR only', () => {
  expect(() => open(1, { answers: [], goal: undefined })).toThrow('first review of PR 1: state its goal')
  refuse(1, { answers: [] })
  open(1, { goal: undefined })
})

const advise = (review: number, session = 'outsider', agent = 'Outsider', contests?: number[]) =>
  as(
    session,
    () =>
      record({
        kind: 'opinion',
        review,
        finding: 'Too complex',
        recommendation: 'Delete it',
        objections: 'Why?',
        contests,
      }),
    undefined,
    agent,
  )
const answer = (opinion: number, nature: Nature = 'technical') =>
  record({ kind: 'answer', opinion, answer: 'Agreed', decision: 'Delete', nature, check: 'Test' })
/** Three failed corrections on PR 1, with an opinion due on the last. */
const exhaust = () => {
  refuse(1, { answers: [], branch: 'one' })
  stepBack(refuse(1, { branch: 'one' }), 'diagnosis')
  const second = refuse(1, { branch: 'one' })
  const assess = () => stepBack(second, 'assessment')
  if (actor.orchestrator) as(actor.orchestrator, assess)
  else assess()
  return refuse(1, { branch: 'one' })
}

it('restarts the cycle once the required opinion is filed, then answered', () => {
  const failed = exhaust()
  expect(() => open(1)).toThrow('an independent opinion, owed by an agent with no other role')
  const opinion = advise(failed)
  const owed = `an answer to opinion ${opinion}, owed by the author, session author, as there is no orchestrator`
  expect(() => open(1)).toThrow(owed)
  expect(missingStepBacks(entries, 'one')).toContain(owed)
  expect(reviewed(failed)).toMatchObject({ failureCount: 3 })

  const decision = answer(opinion)
  expect(missingStepBacks(entries, 'one')).toBe('')
  expect(reviewed(failed)).toMatchObject({
    failureCount: 0,
    due: [],
    opinions: [{ id: opinion, agent: 'Outsider', session: 'outsider', objections: 'Why?', answeredBy: decision }],
    stepBacks: [{ id: decision, stepBack: 'opinion', opinion, finding: 'Agreed' }],
  })
  expect(reviewed(refuse(1, { applies: [{ decision }] }))).toMatchObject({ failureCount: 1 })
  record({ kind: 'invalidation', decision, reason: 'Wrong' })
})

it('takes the answer from the orchestrator only, when there is one', () => {
  actor = { session: 'worker', agent: 'Main', orchestrator: 'lead' }
  const opinion = advise(exhaust())
  expect(() => open(1)).toThrow(`an answer to opinion ${opinion}, owed by the orchestrator, session lead`)
  expect(() => answer(opinion)).toThrow('Only the orchestrator of PR 1 can do this: session lead')
  as('lead', () => answer(opinion))
  open(1)
})

it('keeps every opinion, and waits for the answer to each', () => {
  const failed = exhaust()
  const first = advise(failed)
  const second = advise(failed, 'outsider 2')
  expect(() => open(1)).toThrow(new RegExp(`an answer to opinion ${first}, .*an answer to opinion ${second}, `))
  answer(first)
  expect(() => answer(first)).toThrow(`Opinion ${first} already has its answer`)
  expect(() => open(1)).toThrow(`an answer to opinion ${second}, owed`)
  answer(second)
  // Asked again after a complete step back: the new objections are due as well.
  const third = advise(failed)
  expect(() => open(1)).toThrow(`an answer to opinion ${third}, owed`)
  answer(third)
  expect(reviewed(failed)?.opinions.map(({ id }) => id)).toEqual([first, second, third])
  open(1)
  expect(() => answer(failed)).toThrow(`${failed} is not a recorded opinion`)
})

it('holds a correction until an early opinion is answered, which completes only itself', () => {
  refuse(1, { answers: [] })
  const failed = refuse(1)
  const opinion = advise(failed)
  expect(() => open(1)).toThrow(/a diagnosis, .*an answer to opinion/)
  answer(opinion)
  expect(reviewed(failed)).toMatchObject({ failureCount: 0 })
  expect(() => open(1)).toThrow('a diagnosis')
})

it('holds a replacement already refused until a later opinion on the refusal it answers is answered', () => {
  const refusal = refuse(1, { answers: [] })
  const replacement = refuse(2, { answers: [refusal], branch: 'two' })
  stepBack(replacement, 'diagnosis')
  const opinion = advise(refusal)
  expect(() => open(2)).toThrow(`an answer to opinion ${opinion}, owed`)
  expect(missingStepBacks(entries, 'two')).toContain(`an answer to opinion ${opinion}, owed`)
  answer(opinion)
  close(open(2), 'approved')
  // The approval closed the chain: a late opinion stays visible and holds nothing.
  const late = advise(refusal)
  expect(reviewed(refusal)?.opinions).toMatchObject([{ id: opinion }, { id: late }])
  open(2)
})

it('owes the answer to the same opinion through a contested statement, and no second opinion', () => {
  const refusal = refuse(1, { answers: [] })
  const opinion = advise(refusal)
  const hidden = open(2, { answers: [] })
  close(hidden, 'refused', [refusal])
  stepBack(hidden, 'diagnosis')
  const other = advise(hidden)
  answer(other)
  expect(() => open(2)).toThrow(`Missing: on refusal ${hidden}, an answer to opinion ${opinion}, owed`)
  answer(opinion)
  open(2)
})

it('asks no second opinion of a contested refusal when the required one was already filed', () => {
  const failed = exhaust()
  const opinion = advise(failed)
  const hidden = open(2, { answers: [] })
  close(hidden, 'refused', [failed])
  expect(reviewed(hidden)).toMatchObject({ failureCount: 4 })
  expect(() => open(2)).toThrow(
    new RegExp(`a diagnosis, [^;]*; on refusal ${hidden}, an answer to opinion ${opinion}, `),
  )
  expect(() => open(2)).not.toThrow('an independent opinion')
  stepBack(hidden, 'diagnosis')
  answer(opinion)
  // Its own failure is the first one since that opinion.
  expect(reviewed(hidden)).toMatchObject({ failureCount: 1, due: [] })
  open(2)
})

it('gives no PR to direct to a session that filed an opinion', () => {
  advise(refuse(1, { answers: [] }))
  const launched = () => as('worker', () => open(2, { answers: [] }), 'outsider')
  expect(launched).toThrow('PR 2 cannot be directed by session outsider, which filed an independent opinion')
})

it('finds the goal of a PR whose workstream was renamed after an approval', () => {
  const approved = open(1, { answers: [], workstream: 'old name' })
  close(approved, 'approved')
  const refusal = refuse(1, { workstream: 'new name', goal: undefined })
  expect(buildCase(entries, refusal).goals).toEqual([{ review: approved, pr: 1, goal: 'Goal of PR 1' }])
})

it('refuses the opinion of any session with a role in the work', () => {
  actor = { session: 'worker', agent: 'Main', orchestrator: 'lead' }
  const failed = exhaust()
  as('next', () => takeOver(1))
  as('lead', () => direct('release', 1))
  as('elsewhere', () => open(2, { answers: [] }), 'lead 2')
  for (const session of ['worker', 'next', 'lead', 'elsewhere', 'lead 2']) {
    expect(() => advise(failed, session), session).toThrow('This session has another role in the recorded work')
  }
  advise(failed)
})

it('refuses the opinion of the reviewers of the refused commit, by agent or by session', () => {
  const review = open(1, { answers: [] })
  record({
    kind: 'verdict',
    findings: [],
    review,
    sha: commit(review),
    verdict: 'refused',
    reason: 'Because',
    reviewers: ['Critic', 'reviewing session'],
  })
  expect(() => advise(review, 'fresh', 'Critic')).toThrow('Agent Critic reviewed the commit')
  expect(() => advise(review, 'reviewing session')).toThrow('reviewed the commit')
  advise(review, 'fresh')
})

it('lets the agent that filed an opinion record nothing else', () => {
  const failed = exhaust()
  const opinion = advise(failed)
  as('outsider', () => {
    for (const act of [
      () => answer(opinion),
      () => takeOver(1),
      () => open(3, { answers: [] }),
      () => record({ kind: 'decision', workstream: 'work', decision: 'Rewrite', nature: 'technical' }),
    ]) {
      expect(act).toThrow('This session filed an independent opinion, so it can record nothing else')
    }
  })
  advise(failed)
})

it('takes an opinion on the refused last commit of a PR only', () => {
  const old = refuse(1, { answers: [] })
  const last = open(1)
  expect(() => advise(old)).toThrow(`Refusal ${old} is no longer the last review of PR 1: review ${last} is`)
  expect(() => advise(last)).toThrow(`Review ${last} is not a recorded refusal`)
  expect(() => buildCase(entries, last)).toThrow(`Review ${last} is not a recorded refusal`)
})

it('builds the case from the whole lineage, whatever the name of the workstream', () => {
  const first = refuse(1, { answers: [], workstream: 'old name' })
  const decision = record({ kind: 'decision', workstream: 'old name', decision: 'Rewrite', nature: 'technical' })
  const sibling = refuse(2, { answers: [], workstream: 'old name' })
  refuse(3, { answers: [], workstream: 'unrelated' })
  const failed = refuse(4, { answers: [first], workstream: 'new name' })
  const diagnosis = stepBack(failed, 'diagnosis')
  const last = refuse(4, { workstream: 'new name', goal: undefined, applies: [{ decision: diagnosis }] })
  const opinion = advise(last)

  const file = buildCase(entries, last)
  expect(file.request).toContain('not another code review')
  expect(file.goals).toEqual([
    { review: first, pr: 1, goal: 'Goal of PR 1' },
    { review: sibling, pr: 2, goal: 'Goal of PR 2' },
    { review: failed, pr: 4, goal: 'Goal of PR 4' },
  ])
  expect(file.failedCorrections).toEqual([failed, last])
  expect(file.reviews).toMatchObject([
    { id: first, verdict: 'refused', reason: 'Because' },
    { id: sibling },
    { id: failed, stepBacks: [{ id: diagnosis, finding: 'Seen' }] },
    { id: last, opinions: [{ id: opinion }] },
  ])
  expect(file.decisions).toMatchObject([
    { id: decision, decision: 'Rewrite' },
    { id: diagnosis, appliedBy: [last] },
  ])
})

it('rejects a step back on anything but a refusal', () => {
  const review = open(1, { answers: [] })
  expect(() => stepBack(review, 'diagnosis')).toThrow(`Review ${review} is not a recorded refusal`)
})

it('does not count a decision that was never applied as a failed correction', () => {
  const refusal = refuse(1, { answers: [] })
  const decision = record({ kind: 'decision', workstream: 'work', decision: 'Rewrite', nature: 'technical' })
  record({ kind: 'invalidation', decision, reason: 'Too large' })
  expect(reviewed(refusal)).toMatchObject({ failureCount: 0, due: [] })
  expect(describe(entries, 'work').decisions).toMatchObject([{ id: decision, invalid: 'Too large', appliedBy: [] }])
})

it('requires evidence that is new each time an invalid decision is applied', () => {
  const decision = record({ kind: 'decision', workstream: 'work', decision: 'Rewrite', nature: 'technical' })
  const apply = (pr: number, evidence?: string) => open(pr, { answers: [], applies: [{ decision, evidence }] })
  const invalidate = (reason: string) => record({ kind: 'invalidation', decision, reason })
  apply(1)
  invalidate('Too slow')
  expect(() => apply(2)).toThrow(`Decision ${decision} is invalid: Too slow`)
  apply(2, 'A benchmark')
  apply(3)
  invalidate('Slow again')
  expect(() => apply(4, 'A benchmark')).toThrow(`Decision ${decision} is invalid: Slow again`)
  apply(4, 'Another benchmark')
})

it('invalidates the decision of a step back like any other', () => {
  refuse(1, { answers: [] })
  const decision = stepBack(refuse(1), 'diagnosis')
  record({ kind: 'invalidation', decision, reason: 'Disproved' })
  expect(() => open(1, { applies: [{ decision }] })).toThrow(`Decision ${decision} is invalid: Disproved`)
  open(1)
})

const takeOver = (pr: number) => record({ kind: 'takeover', pr })
const direct = (kind: 'stop' | 'resume' | 'release', pr: number) => record({ kind, pr, reason: 'Wrong approach' })
const roles = (id: number) => {
  const { author, orchestrator, stopped } = reviewed(id) ?? {}
  return { author, orchestrator, stopped }
}

it('takes the assessment of a launched worker from its orchestrator only', () => {
  actor = { session: 'worker', agent: 'Main', orchestrator: 'lead' }
  refuse(1, { answers: [] })
  stepBack(refuse(1), 'diagnosis')
  const failed = refuse(1)
  expect(roles(failed)).toEqual({ author: 'worker', orchestrator: 'lead', stopped: undefined })
  expect(() => open(1)).toThrow('a strategic assessment, owed by the orchestrator, session lead')
  expect(() => stepBack(failed, 'assessment')).toThrow('Only the orchestrator of PR 1 can do this: session lead')

  // Another launcher, or none after a restore, changes nothing on a known PR.
  actor = { session: 'worker', agent: 'Main' }
  expect(() => stepBack(failed, 'assessment')).toThrow('session lead')
  as('lead', () => stepBack(failed, 'assessment'))
  expect(roles(open(1))).toMatchObject({ orchestrator: 'lead' })
})

it('takes the assessment from the author when there is no orchestrator', () => {
  refuse(1, { answers: [] })
  stepBack(refuse(1), 'diagnosis')
  const failed = refuse(1)
  expect(() => as('other', () => stepBack(failed, 'assessment'))).toThrow('PR 1 is followed by session author')
  stepBack(failed, 'assessment')
  open(1)
})

it('does not let the orchestrator do the work of the author', () => {
  actor = { session: 'worker', agent: 'Main', orchestrator: 'lead' }
  refuse(1, { answers: [] })
  const failed = refuse(1)
  as('lead', () => {
    expect(() => stepBack(failed, 'diagnosis')).toThrow('declare a takeover')
    expect(() => open(1)).toThrow('declare a takeover')
  })
})

it('lets one session write on a PR, until another declares a takeover', () => {
  actor = { session: 'worker', agent: 'Main', orchestrator: 'lead' }
  refuse(1, { answers: [] })
  const failed = refuse(1)
  const next = <T>(act: () => T) => as('next', act)
  expect(() => next(() => stepBack(failed, 'diagnosis'))).toThrow('PR 1 is followed by session worker')
  expect(() => next(() => takeOver(9))).toThrow('PR 9 has no recorded review')
  next(() => takeOver(1))
  expect(() => next(() => takeOver(1))).toThrow('already follows PR 1')

  expect(roles(failed)).toEqual({ author: 'next', orchestrator: 'lead', stopped: undefined })
  expect(() => next(() => open(1))).toThrow('a diagnosis, owed by the author, session next')
  expect(() => stepBack(failed, 'diagnosis')).toThrow('PR 1 is followed by session next')
  expect(() => open(1)).toThrow('PR 1 is followed by session next')
  next(() => stepBack(failed, 'diagnosis'))
  const review = next(() => open(1))
  expect(() => close(review, 'approved')).toThrow('PR 1 is followed by session next')
  next(() => close(review, 'approved'))
})

it('keeps two PRs of a workstream with their own authors', () => {
  refuse(1, { answers: [] })
  as('other', () => refuse(2, { answers: [] }))
  open(1)
  as('other', () => open(2))
})

it('answers a refusal from a new PR without taking over the old one', () => {
  const refusal = refuse(1, { answers: [] })
  as('other', () => open(2, { answers: [refusal] }))
  expect(roles(refusal)).toMatchObject({ author: 'author' })
  open(1)
})

it('keeps the decisions of the work from a replaced session only', () => {
  const decide = () => record({ kind: 'decision', workstream: 'work', decision: 'Rewrite', nature: 'technical' })
  const decision = as('newcomer', decide)
  refuse(1, { answers: [] })
  const diagnosis = stepBack(refuse(1), 'diagnosis')
  as('newcomer', () => {
    decide()
    takeOver(1)
  })
  const message = 'Another session took over this work'
  expect(decide).toThrow(message)
  const invalidate = (id: number) => record({ kind: 'invalidation', decision: id, reason: 'Wrong' })
  expect(() => invalidate(decision)).toThrow(message)
  // Following another PR gives back the shared decisions, not those of the PR that was taken over.
  open(2, { answers: [] })
  decide()
  invalidate(decision)
  expect(() => invalidate(diagnosis)).toThrow('PR 1 is followed by session newcomer')
})

it('leaves the decision of a step back to the author and the orchestrator of its PR', () => {
  actor = { session: 'worker', agent: 'Main', orchestrator: 'lead' }
  refuse(1, { answers: [] })
  const diagnosis = stepBack(refuse(1), 'diagnosis')
  const invalidate = () => record({ kind: 'invalidation', decision: diagnosis, reason: 'Wrong' })
  as('worker 2', () => {
    open(2, { answers: [] })
    expect(invalidate).toThrow(
      'PR 1 is followed by session worker. To continue it from this session, declare a takeover',
    )
  })
  open(1, { applies: [{ decision: diagnosis }] })
  invalidate()
  as('lead', invalidate)
})

it('keeps the orchestrator of the refusals a new PR answers', () => {
  const refusal = as('worker', () => refuse(1, { answers: [] }), 'lead')
  const undirected = refuse(3, { answers: [] })
  expect(() => as('worker 2', () => open(2, { answers: [refusal] }), 'lead 2')).toThrow(
    'PR 2 cannot have two orchestrators: sessions lead and lead 2',
  )
  expect(roles(open(2, { answers: [undirected, refusal] }))).toMatchObject({ author: 'author', orchestrator: 'lead' })
  expect(roles(as('worker 2', () => open(4, { answers: [undirected] }), 'lead 2'))).toMatchObject({
    orchestrator: 'lead 2',
  })
})

it.each([1, 2])('gives the orchestrator back to a PR that hid the refusal it answers, contested at review %i', (at) => {
  const refusal = as('worker', () => refuse(1, { answers: [] }), 'lead')
  if (at === 2) refuse(2, { answers: [] })
  const hidden = open(2, at === 1 ? { answers: [] } : {})
  close(hidden, 'refused', [refusal])
  expect(roles(hidden)).toMatchObject({ orchestrator: 'lead' })
  as('lead', () => direct('stop', 2))
  expect(() => open(2)).toThrow('PR 2 was stopped by its orchestrator, session lead')
})

it.each([
  ['stopped', 'stop'],
  ['released', 'release'],
] as const)('does not let a contest give away the role on a PR that its own orchestrator has %s', (_name, kind) => {
  const refusal = as('worker', () => refuse(1, { answers: [] }), 'lead')
  actor = { session: 'worker 2', agent: 'Main', orchestrator: 'lead 2' }
  const hidden = open(2, { answers: [] })
  as('lead 2', () => direct(kind, 2))
  close(hidden, 'refused', [refusal])
  // Once its role has ended, nobody holds it any more: the orchestrator of the refusal answered gets it.
  expect(roles(hidden)).toMatchObject({ orchestrator: kind === 'stop' ? 'lead 2' : 'lead' })
  if (kind === 'release') return
  expect(() => as('lead', () => direct('resume', 2))).toThrow('Only the orchestrator of PR 2 can do this')
  as('lead 2', () => direct('resume', 2))
  stepBack(hidden, 'diagnosis')
  open(2)
})

it('stops a PR and the new ones that answer it, until its orchestrator resumes it', () => {
  actor = { session: 'worker', agent: 'Main', orchestrator: 'lead' }
  const refusal = refuse(1, { answers: [] })
  expect(() => direct('stop', 1)).toThrow('Only the orchestrator of PR 1 can do this: session lead')
  as('lead', () => {
    expect(() => direct('resume', 1)).toThrow('PR 1 is not stopped')
    direct('stop', 1)
    expect(() => direct('release', 1)).toThrow('Resume it before leaving it')
  })
  as('other', () => takeOver(1))
  for (const act of [() => as('other', () => open(1)), () => open(2, { answers: [refusal] })]) {
    expect(act).toThrow(
      'PR 1 was stopped by its orchestrator, session lead. Only it or the operator can resume it. Reason: Wrong',
    )
  }
  expect(() => direct('resume', 1)).toThrow('Only the orchestrator')
  open(4, { answers: [] })
  as('lead', () => direct('resume', 1))
  open(2, { answers: [refusal] })
})

it('lets a replacement already open continue until it is stopped itself', () => {
  actor = { session: 'worker', agent: 'Main', orchestrator: 'lead' }
  const refusal = refuse(1, { answers: [] })
  stepBack(refuse(2, { answers: [refusal] }), 'diagnosis')
  as('lead', () => direct('stop', 1))
  close(open(2), 'approved')
  as('lead', () => direct('stop', 2))
  expect(() => open(2)).toThrow('PR 2 was stopped by its orchestrator, session lead')
})

it('closes a review that was pending when its PR was stopped', () => {
  actor = { session: 'worker', agent: 'Main', orchestrator: 'lead' }
  const review = open(1, { answers: [] })
  as('lead', () => direct('stop', 1))
  close(review, 'refused')
})

it('ends the role of the orchestrator for good, also on the PRs that follow', () => {
  actor = { session: 'worker', agent: 'Main', orchestrator: 'lead' }
  refuse(1, { answers: [] })
  stepBack(refuse(1), 'diagnosis')
  const failed = refuse(1)
  expect(() => direct('release', 1)).toThrow('Only the orchestrator')
  as('lead', () => direct('release', 1))
  expect(() => as('lead', () => direct('stop', 1))).toThrow('Only the orchestrator of PR 1 can do this: it has none')
  stepBack(failed, 'assessment')
  expect(roles(open(1))).toMatchObject({ orchestrator: undefined })
  const replacement = refuse(2, { answers: [failed] })
  expect(roles(replacement)).toMatchObject({ orchestrator: undefined })
})

it.each(['stated', 'contested'])('does not bring back a released orchestrator through a %s link', (link) => {
  const worker = <T>(act: () => T) => as('worker', act, 'lead')
  const refusal = worker(() => refuse(1, { answers: [] }))
  as('lead', () => direct('release', 1))
  const middle = open(2, { answers: link === 'stated' ? [refusal] : [] })
  close(middle, 'refused', link === 'stated' ? undefined : [refusal])
  stepBack(middle, 'diagnosis')
  const last = worker(() => open(3, { answers: [middle] }))
  expect(roles(last)).toEqual({ author: 'worker', orchestrator: undefined, stopped: undefined })
  expect(() => as('lead', () => direct('stop', 3))).toThrow('Only the orchestrator of PR 3 can do this: it has none')
})

it('gives the work of a replaced orchestrator to its successor, also on the PRs that follow', () => {
  actor = { session: 'worker', agent: 'Main', orchestrator: 'lead' }
  const refusal = refuse(1, { answers: [] })
  intervene({ kind: 'release', pr: 1, reason: 'Gone', successor: 'lead 2' })
  expect(roles(refusal)).toMatchObject({ orchestrator: 'lead 2' })
  expect(roles(open(2, { answers: [refusal] }))).toMatchObject({ orchestrator: 'lead 2' })
})

it('rejects a number that names no decision', () => {
  const review = open(1, { answers: [] })
  expect(() => record({ kind: 'invalidation', decision: review, reason: 'Wrong' })).toThrow('not a recorded decision')
  expect(() => open(2, { answers: [], applies: [{ decision: 99 }] })).toThrow('99 is not a recorded decision')
})

const decide = (nature: Nature, review?: number) =>
  record({ kind: 'decision', workstream: 'work', decision: 'Drop it', nature, review })
const contest = (decision: number) => record({ kind: 'contest', decision, reason: 'Changes the scope' })
const withdraw = (decision: number) => record({ kind: 'invalidation', decision, reason: 'Another way' })
const rule = (decision: number, given: RulingEvent['ruling'], instruction?: string) => {
  const reference = `R${decision}`
  const { text } = presentDecision(entries, reference)
  const event = admitRuling(entries, reference, text, { ruling: given, instruction }, 'operator')
  entries.push({ id: entries.length + 1, at: 0, event })
}
const intervene = (request: Intervention) =>
  entries.push({ id: entries.length + 1, at: 0, event: admitIntervention(entries, request, 'operator') })
const act = (kind: InterventionEvent['act'], pr: number) =>
  intervene({ kind: 'intervention', pr, act: kind, text: `To ${kind}` })
const waiting = () => describe(entries).waiting.map(({ id }) => id)

it.each(['scope', 'criteria', 'risk', 'dead-end'] as const)(
  'waits for the operator on a decision about %s, whatever the PR that answers its refusal',
  (nature) => {
    const refusal = refuse(1, { answers: [] })
    const decision = decide(nature, refusal)
    const message = `Decision ${decision} (R${decision}) waits for the operator, as it is about: ${nature}`
    expect(() => open(1)).toThrow(message)
    expect(() => open(2, { answers: [refusal], workstream: 'renamed' })).toThrow(message)
    // A technical decision recorded next does not answer the question.
    decide('technical', refusal)
    expect(() => open(1)).toThrow(message)
    open(3, { answers: [] })
    expect(waiting()).toEqual([decision])
    rule(decision, 'refused')
    expect(waiting()).toEqual([])
    open(1)
  },
)

it('never waits for the operator on a technical decision', () => {
  const decision = decide('technical', refuse(1, { answers: [] }))
  expect(waiting()).toEqual([])
  close(open(1, { applies: [{ decision }] }), 'approved')
})

it('waits on the decision of a step back like on any other', () => {
  refuse(1, { answers: [] })
  const failed = refuse(1)
  const step = { kind: 'step-back', review: failed, stepBack: 'diagnosis', finding: 'Seen', check: 'Test' } as const
  const decision = record({ ...step, decision: 'Narrow it', nature: 'scope' })
  expect(() => open(1)).toThrow(`Decision ${decision} (R${decision}) waits for the operator`)
  expect(presentDecision(entries, `R${decision}`).text).toBe(
    `R${decision} · scope · work\nPR 1, refusal ${failed}: Because\nFinding: Seen\nDecision: Narrow it\nCheck: Test`,
  )
  rule(decision, 'accepted')
  open(1, { applies: [{ decision }] })
})

it.each([
  ['refused', undefined, 'The operator refused'],
  ['returned', 'Keep the export', 'Keep the export. It cannot be applied'],
] as const)(
  'does not apply a decision that the operator has %s, even with new evidence',
  (given, instruction, message) => {
    const decision = decide('risk')
    expect(() => open(1, { answers: [], applies: [{ decision }] })).toThrow('waits for the operator')
    rule(decision, given, instruction)
    withdraw(decision)
    expect(() => open(1, { answers: [], applies: [{ decision, evidence: 'New' }] })).toThrow(message)
  },
)

it('does not get around the operator by withdrawing a decision, then applying it with evidence', () => {
  const decision = decide('scope')
  withdraw(decision)
  expect(() => open(1, { answers: [], applies: [{ decision, evidence: 'New' }] })).toThrow('record a new decision')
})

it('ends the work that an accepted dead end is about, until the operator answers otherwise', () => {
  const refusal = refuse(1, { answers: [] })
  const decision = decide('dead-end', refusal)
  rule(decision, 'accepted')
  expect(() => open(2, { answers: [refusal] })).toThrow('a dead end: this work stops')
  rule(decision, 'refused')
  open(2, { answers: [refusal] })
})

it('holds a technical decision contested by the reviewer, also on the next correction', () => {
  const decision = decide('technical', refuse(1, { answers: [] }))
  const review = open(1, { applies: [{ decision }] })
  const verdict = {
    kind: 'verdict' as const,
    findings: [],
    review,
    sha: commit(review),
    reason: 'Changes the scope',
    reviewers: ['A'],
  }
  expect(() => record({ ...verdict, verdict: 'approved', contests: [decision] })).toThrow('cannot be approved')
  record({ ...verdict, verdict: 'refused', contests: [decision] })
  stepBack(review, 'diagnosis')
  expect(() => open(1)).toThrow(`Decision ${decision} (R${decision}) waits for the operator, as it is contested`)
  expect(presentDecision(entries, `R${decision}`).text).toContain(`Contested by review ${review}: Changes the scope`)
  rule(decision, 'accepted')
  open(1, { applies: [{ decision }] })
  expect(() => as('lead', () => contest(decision))).toThrow('The operator already answered')
})

it('does not approve a commit that applies a decision contested since its review opened', () => {
  actor = { session: 'worker', agent: 'Main', orchestrator: 'lead' }
  const decision = decide('technical')
  const review = open(1, { answers: [], applies: [{ decision }] })
  as('lead', () => contest(decision))
  expect(() => close(review, 'approved')).toThrow('waits for the operator, as it is contested')
  rule(decision, 'accepted')
  close(review, 'approved')
})

it('leaves the withdrawal of a held decision to its author, or to the session that replaced it', () => {
  actor = { session: 'worker', agent: 'Main', orchestrator: 'lead' }
  const refusal = refuse(1, { answers: [] })
  const first = decide('technical', refusal)
  const second = decide('technical', refusal)
  as('lead', () => {
    contest(first)
    contest(second)
    expect(() => withdraw(second)).toThrow('Only session worker, which took it, can withdraw it')
  })
  withdraw(first)
  expect(waiting()).toEqual([second])
  as('next', () => {
    takeOver(1)
    withdraw(second)
    open(1)
  })
})

it('takes the withdrawal from the PR of the refusal, not from a session active elsewhere in the workstream', () => {
  actor = { session: 'worker', agent: 'Main', orchestrator: 'lead' }
  const refusal = refuse(1, { answers: [] })
  open(2, { answers: [] })
  const question = decide('scope', refusal)
  const directed = as('lead', () => decide('risk', refusal))
  const technical = decide('technical', refusal)
  as('next', () => takeOver(1))
  intervene({ kind: 'release', pr: 1, reason: 'Changed', successor: 'lead 2' })
  expect(() => withdraw(question)).toThrow('or the one that replaced it on the PR')
  expect(() => as('lead', () => withdraw(directed))).toThrow('or the one that replaced it on the PR')
  expect(() => withdraw(technical)).toThrow('PR 1 is followed by session next')
  expect(waiting()).toEqual([question, directed])
  as('next', () => withdraw(question))
  as('lead 2', () => withdraw(directed))
  as('next', () => open(1))
})

it('does not tie a decision already reserved to another PR through a contest', () => {
  const decision = decide('scope', refuse(1, { answers: [] }))
  const review = open(2, { answers: [] })
  const verdict = {
    kind: 'verdict' as const,
    findings: [],
    review,
    sha: commit(review),
    verdict: 'refused' as const,
    reason: 'Because',
    reviewers: ['A'],
  }
  const message = `Decision ${decision} already waits for the operator, as it is about: scope`
  expect(() => record({ ...verdict, contests: [decision] })).toThrow(message)
  expect(() => as('independent', () => contest(decision))).toThrow(message)
  record(verdict)
  open(2)
})

it.each(['about a refusal', 'of the workstream'])(
  'takes the contest of a decision %s from the orchestrator in place only',
  (about) => {
    actor = { session: 'worker', agent: 'Main', orchestrator: 'lead' }
    const refusal = refuse(1, { answers: [] })
    const decision = decide('technical', about === 'about a refusal' ? refusal : undefined)
    as('other lead', () => open(9, { answers: [], workstream: 'other' }), 'other lead')
    as('next', () => takeOver(1))
    intervene({ kind: 'release', pr: 1, reason: 'Changed', successor: 'lead 2' })
    // The replaced author, the present one, the replaced orchestrator, that of another workstream, and a stranger.
    for (const session of ['worker', 'next', 'lead', 'other lead', 'stranger']) {
      expect(() => as(session, () => contest(decision))).toThrow(
        `Only the orchestrator of a PR that decision ${decision} concerns can contest it with this action. The reviewer contests in its verdict, and an independent agent in its opinion`,
      )
    }
    expect(waiting()).toEqual([])
    as('lead 2', () => contest(decision))
    expect(waiting()).toEqual([decision])
  },
)

it('takes the contest from the orchestrator of a PR that applies a decision about the refusal of another', () => {
  const decision = decide('technical', refuse(1, { answers: [] }))
  as('worker', () => open(2, { answers: [], applies: [{ decision }] }), 'lead')
  as('lead', () => contest(decision))
  expect(waiting()).toEqual([decision])

  const next = as('worker', () => decide('technical'))
  as('lead', () => {
    direct('release', 2)
    expect(() => contest(next)).toThrow(`Only the orchestrator of a PR that decision ${next} concerns`)
  })
})

it('takes a decision about a refusal from the author or the orchestrator of its PR only', () => {
  const refusal = refuse(1, { answers: [] })
  expect(() => as('other', () => decide('scope', refusal))).toThrow('PR 1 is followed by session author')
  expect(() => decide('scope', refusal + 1)).toThrow(`Review ${refusal + 1} is not a recorded refusal`)
})

it('answers only the decision shown', () => {
  as('worker', () => open(1, { answers: [] }), 'lead')
  const decision = decide('technical')
  const { text } = presentDecision(entries, `R${decision}`)
  as('lead', () => contest(decision))
  const before = entries.length
  expect(() => admitRuling(entries, `R${decision}`, text, { ruling: 'accepted' }, 'operator')).toThrow('Open it again')
  expect(entries).toHaveLength(before)
})

it.each([
  ['hold', 'the operator holds PR 1'],
  ['stop', 'the operator stopped PR 1'],
] as const)('keeps a PR and the new ones that answer it closed after a %s of the operator', (kind, message) => {
  actor = { session: 'worker', agent: 'Main', orchestrator: 'lead' }
  const refusal = refuse(1, { answers: [], branch: 'one' })
  act(kind, 1)
  expect(() => open(1)).toThrow(message)
  expect(() => open(2, { answers: [refusal] })).toThrow(message)
  expect(operatorHold(entries, 'one')).toContain(message)
  expect(operatorHold(entries, 'two')).toBe('')
  // The orchestrator lifts its own stop only.
  as('lead', () => {
    expect(() => direct('resume', 1)).toThrow('PR 1 is not stopped')
    direct('stop', 1)
    direct('resume', 1)
  })
  expect(() => open(1)).toThrow(message)
  act('resume', 1)
  expect(operatorHold(entries, 'one')).toBe('')
  open(1)
  expect(() => act('resume', 1)).toThrow('PR 1 is neither held nor stopped')
})

it('lets the operator lift the stop of an orchestrator that it removed', () => {
  actor = { session: 'worker', agent: 'Main', orchestrator: 'lead' }
  refuse(1, { answers: [] })
  as('lead', () => direct('stop', 1))
  intervene({ kind: 'release', pr: 1, reason: 'Gone' })
  expect(() => open(1)).toThrow('PR 1 was stopped by its orchestrator. Only the operator can resume it')
  act('resume', 1)
  expect(roles(open(1))).toMatchObject({ orchestrator: undefined, stopped: undefined })
})

it('gives the role back to an orchestrator that the operator had replaced', () => {
  actor = { session: 'worker', agent: 'Main', orchestrator: 'lead' }
  const refusal = refuse(1, { answers: [] })
  for (const successor of ['lead 2', 'lead']) intervene({ kind: 'release', pr: 1, reason: 'Changed', successor })
  expect(roles(open(2, { answers: [refusal] }))).toMatchObject({ orchestrator: 'lead' })
})

it('carries the instructions of the operator to the PRs that answer the refusals', () => {
  const refusal = refuse(1, { answers: [] })
  act('instruct', 1)
  const next = open(2, { answers: [refusal] })
  expect(reviewed(next)).toMatchObject({ operatorInstructions: ['To instruct'] })
})

it('lets an independent agent contest a technical decision in its opinion only', () => {
  const refusal = refuse(1, { answers: [] })
  const decision = decide('technical', refusal)
  const opinion = advise(refusal, undefined, undefined, [decision])
  expect(presentDecision(entries, `R${decision}`).text).toContain(`Contested by opinion ${opinion}: Why?`)
  expect(() => as('outsider', () => contest(decision))).toThrow('can record nothing else')
  answer(opinion)
  expect(() => open(1)).toThrow(`Decision ${decision} (R${decision}) waits for the operator, as it is contested`)
  withdraw(decision)
  open(1)
  const question = decide('scope', refusal)
  close(entries.length - 1, 'refused')
  const last = entries.length - 2
  expect(() => advise(last, 'second', 'Second', [question])).toThrow('already waits for the operator')
  expect(() => advise(last, 'second', 'Second', [99])).toThrow('99 is not a recorded decision')
})

it('waits on the decision that answers an opinion like on any other', () => {
  const refusal = refuse(1, { answers: [] })
  const decision = answer(advise(refusal), 'dead-end')
  expect(() => open(2, { answers: [refusal] })).toThrow(`Decision ${decision} (R${decision}) waits for the operator`)
  expect(presentDecision(entries, `R${decision}`).text).toContain('Finding: Agreed\nDecision: Delete\nCheck: Test')
  expect(buildCase(entries, refusal).decisions).toMatchObject([{ id: decision, nature: 'dead-end' }])
  rule(decision, 'refused')
  open(2, { answers: [refusal] })
})

it('does not give the role of orchestrator to a session that filed an opinion', () => {
  const refusal = refuse(1, { answers: [] })
  advise(refusal)
  const give = (successor: string) => intervene({ kind: 'release', pr: 1, reason: 'Changed', successor })
  expect(() => give('outsider')).toThrow(
    'PR 1 cannot be directed by session outsider, which filed an independent opinion',
  )
  expect(roles(refusal)).toMatchObject({ orchestrator: undefined })
  give('lead 2')
})

it('tells the history of a PR and of the PRs it answers directly, oldest first', () => {
  const origin = refuse(1, { answers: [] })
  const parent = refuse(2, { answers: [origin] })
  const diagnosis = stepBack(parent, 'diagnosis')
  const scope = decide('scope')
  const elsewhere = record({ kind: 'decision', workstream: 'other', decision: 'Unrelated', nature: 'technical' })
  rule(scope, 'returned', 'Keep it')
  rule(scope, 'accepted')
  const child = open(3, { answers: [parent], applies: [{ decision: diagnosis }] })
  refuse(4, { answers: [], workstream: 'other' })
  close(child, 'refused')
  const opinion = advise(child, 'outsider', 'Outsider', [diagnosis])
  const answered = answer(opinion)
  act('hold', 3)

  const [linked, ...lines] = presentHistory(entries, 3).split('\n')
  expect(linked).toBe('Linked PRs, by the refusals answered: 2')
  expect(lines.map((line) => line.replace(/^\d{4}-\d\d-\d\d \d\d:\d\d · /, '- '))).toEqual([
    `- Review ${parent} (PR 2) of commit ${commit(parent).slice(0, 8)}, answers refusals ${origin} (PR 1)`,
    `- Review ${parent} (PR 2) refused, failed correction: Because`,
    `- Step back on refusal ${parent} (PR 2), diagnosis: Seen`,
    `  R${diagnosis}, technical: Do ${parent}`,
    '  Check: Test',
    `- Decision in work, R${scope}, scope: Drop it`,
    `- R${scope} returned by you: Keep it`,
    `- R${scope} accepted by you`,
    `- Review ${child} (PR 3) of commit ${commit(child).slice(0, 8)}, answers refusals ${parent} (PR 2), applies R${diagnosis}`,
    `- Review ${child} (PR 3) refused, failed correction: Because`,
    `- Opinion ${opinion} on refusal ${child} (PR 3): Too complex`,
    '  Recommendation: Delete it',
    '  Objections: Why?',
    `  Contests R${diagnosis}`,
    `- Step back, answer to opinion ${opinion}: Agreed`,
    `  R${answered}, technical: Delete`,
    '  Check: Test',
    '- PR 3, hold by you: To hold',
  ])
  expect(presentHistory(entries, 3)).not.toContain(`R${elsewhere}`)
  // The PR that is replaced shows nothing of its successor, even when an opinion there contests its decision.
  expect(presentHistory(entries, 2)).toContain('Linked PRs, by the refusals answered: 1')
  expect(presentHistory(entries, 2)).toContain(`R${diagnosis}, technical`)
  expect(presentHistory(entries, 2)).not.toContain('PR 3')
})
