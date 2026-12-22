import { beforeEach, expect, it } from 'vitest'
import { type Actor, admit, describe, missingStepBacks, type Request } from './cycle.ts'
import type { Entry } from './journal.ts'

let entries: Entry[]
let actor: Actor
beforeEach(() => {
  entries = []
  actor = { session: 'author' }
})

/** Runs `act` as another session, launched by `orchestrator` if given. */
function as<T>(session: string, act: () => T, orchestrator?: string): T {
  const before = actor
  actor = { session, orchestrator }
  try {
    return act()
  } finally {
    actor = before
  }
}

// Records like the journal does, and returns the number of the event.
function record(request: Request) {
  const id = entries.length + 1
  entries.push({ id, at: id, event: admit(entries, request, actor) })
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
    ...options,
  })
const close = (review: number, verdict: 'approved' | 'refused', missing?: number[]) =>
  record({ kind: 'verdict', review, sha: commit(review), verdict, reason: 'Because', missing })
const refuse = (pr: number, options?: Opening) => {
  const review = open(pr, options)
  close(review, 'refused')
  return review
}
const stepBack = (review: number, step: 'diagnosis' | 'assessment') =>
  record({ kind: 'step-back', review, stepBack: step, finding: 'Seen', decision: `Do ${review}`, check: 'Test' })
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
  expect(() => record({ kind: 'verdict', review, sha: commit(99), verdict: 'approved', reason: 'Because' })).toThrow(
    `Review ${review} covers commit ${commit(review)}, not ${commit(99)}`,
  )
  close(review, 'approved')
  expect(() => close(review, 'refused')).toThrow(`Review ${review} is not awaiting a verdict`)
  expect(() => close(99, 'approved')).toThrow('Review 99 is not awaiting a verdict')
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

it('keeps the review refused while an independent opinion is due, and says that it cannot be recorded yet', () => {
  refuse(1, { answers: [] })
  stepBack(refuse(1), 'diagnosis')
  stepBack(refuse(1), 'assessment')
  refuse(1)
  expect(() => open(1)).toThrow(/an independent opinion, owed by an agent .* cannot record it yet/)
})

it('rejects a step back on anything but a refusal', () => {
  const review = open(1, { answers: [] })
  expect(() => stepBack(review, 'diagnosis')).toThrow(`Review ${review} is not a recorded refusal`)
})

it('does not count a decision that was never applied as a failed correction', () => {
  const refusal = refuse(1, { answers: [] })
  const decision = record({ kind: 'decision', workstream: 'work', decision: 'Rewrite' })
  record({ kind: 'invalidation', decision, reason: 'Too large' })
  expect(reviewed(refusal)).toMatchObject({ failureCount: 0, due: [] })
  expect(describe(entries, 'work').decisions).toMatchObject([{ id: decision, invalid: 'Too large', appliedBy: [] }])
})

it('requires evidence that is new each time an invalid decision is applied', () => {
  const decision = record({ kind: 'decision', workstream: 'work', decision: 'Rewrite' })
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
  actor = { session: 'worker', orchestrator: 'lead' }
  refuse(1, { answers: [] })
  stepBack(refuse(1), 'diagnosis')
  const failed = refuse(1)
  expect(roles(failed)).toEqual({ author: 'worker', orchestrator: 'lead', stopped: undefined })
  expect(() => open(1)).toThrow('a strategic assessment, owed by the orchestrator, session lead')
  expect(() => stepBack(failed, 'assessment')).toThrow('Only the orchestrator of PR 1 can do this: session lead')

  // Another launcher, or none after a restore, changes nothing on a known PR.
  actor = { session: 'worker' }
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
  actor = { session: 'worker', orchestrator: 'lead' }
  refuse(1, { answers: [] })
  const failed = refuse(1)
  as('lead', () => {
    expect(() => stepBack(failed, 'diagnosis')).toThrow('declare a takeover')
    expect(() => open(1)).toThrow('declare a takeover')
  })
})

it('lets one session write on a PR, until another declares a takeover', () => {
  actor = { session: 'worker', orchestrator: 'lead' }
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
  const decide = () => record({ kind: 'decision', workstream: 'work', decision: 'Rewrite' })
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
  actor = { session: 'worker', orchestrator: 'lead' }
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
  actor = { session: 'worker 2', orchestrator: 'lead 2' }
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
  actor = { session: 'worker', orchestrator: 'lead' }
  const refusal = refuse(1, { answers: [] })
  expect(() => direct('stop', 1)).toThrow('Only the orchestrator of PR 1 can do this: session lead')
  as('lead', () => {
    expect(() => direct('resume', 1)).toThrow('PR 1 is not stopped')
    direct('stop', 1)
    expect(() => direct('release', 1)).toThrow('Resume it before leaving it')
  })
  as('other', () => takeOver(1))
  for (const act of [() => as('other', () => open(1)), () => open(2, { answers: [refusal] })]) {
    expect(act).toThrow('PR 1 was stopped by its orchestrator, session lead, which alone can resume it. Reason: Wrong')
  }
  expect(() => direct('resume', 1)).toThrow('Only the orchestrator')
  open(4, { answers: [] })
  as('lead', () => direct('resume', 1))
  open(2, { answers: [refusal] })
})

it('lets a replacement already open continue until it is stopped itself', () => {
  actor = { session: 'worker', orchestrator: 'lead' }
  const refusal = refuse(1, { answers: [] })
  stepBack(refuse(2, { answers: [refusal] }), 'diagnosis')
  as('lead', () => direct('stop', 1))
  close(open(2), 'approved')
  as('lead', () => direct('stop', 2))
  expect(() => open(2)).toThrow('PR 2 was stopped by its orchestrator, session lead')
})

it('closes a review that was pending when its PR was stopped', () => {
  actor = { session: 'worker', orchestrator: 'lead' }
  const review = open(1, { answers: [] })
  as('lead', () => direct('stop', 1))
  close(review, 'refused')
})

it('ends the role of the orchestrator for good, also on the PRs that follow', () => {
  actor = { session: 'worker', orchestrator: 'lead' }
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
  actor = { session: 'worker', orchestrator: 'lead' }
  const refusal = refuse(1, { answers: [] })
  // The operator records it; no agent can ask for it.
  const event = { kind: 'release', pr: 1, reason: 'Gone', successor: 'lead 2', session: 'operator' }
  entries.push({ id: entries.length + 1, at: 0, event })
  expect(roles(refusal)).toMatchObject({ orchestrator: 'lead 2' })
  expect(roles(open(2, { answers: [refusal] }))).toMatchObject({ orchestrator: 'lead 2' })
})

it('rejects a number that names no decision', () => {
  const review = open(1, { answers: [] })
  expect(() => record({ kind: 'invalidation', decision: review, reason: 'Wrong' })).toThrow('not a recorded decision')
  expect(() => open(2, { answers: [], applies: [{ decision: 99 }] })).toThrow('99 is not a recorded decision')
})
