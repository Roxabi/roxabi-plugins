import { beforeEach, expect, it } from 'vitest'
import { admit, describe, type Request } from './cycle.ts'
import { attachments, type ReviewRef } from './events.ts'
import type { Entry } from './journal.ts'
import type { Past, PastEvent } from './past.ts'

let entries: Entry[]
let past: Pick<Past, 'journals' | 'pending'>
beforeEach(() => {
  entries = []
  past = { journals: [], pending: [] }
})

// Read again before each action, like the tool does.
const known = (): Past => ({ ...attachments(entries), ...past })

// Records like the journal does, and returns the number of the event.
function record(request: Request) {
  const id = entries.length + 1
  entries.push({ id, at: id, event: admit(entries, known(), request) })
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
const close = (review: number, verdict: 'approved' | 'refused', missing?: ReviewRef[]) =>
  record({ kind: 'verdict', review, sha: commit(review), verdict, reason: 'Because', missing })
const refuse = (pr: number, options?: Opening) => {
  const review = open(pr, options)
  close(review, 'refused')
  return review
}
const stepBack = (review: ReviewRef, step: 'diagnosis' | 'assessment') =>
  record({ kind: 'step-back', review, stepBack: step, finding: 'Seen', decision: `Do ${review}`, check: 'Test' })
const reviewed = (id: ReviewRef) => describe(entries, known(), 'work').reviews?.find((review) => review.id === id)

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
  })
  expect(describe(entries, known()).pending).toMatchObject([
    { id: second, statement: `PR 2 answers refusals ${first}` },
  ])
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
  expect(describe(entries, known()).unanswered).toMatchObject([{ id: refusal }])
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
  expect(() => open(2)).toThrow(/a diagnosis, owed by the author; .*a strategic assessment, owed by the orchestrator/)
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
  expect(describe(entries, known(), 'work').decisions).toMatchObject([
    { id: decision, invalid: 'Too large', appliedBy: [] },
  ])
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

it('rejects a number that names no decision', () => {
  const review = open(1, { answers: [] })
  expect(() => record({ kind: 'invalidation', decision: review, reason: 'Wrong' })).toThrow('not a recorded decision')
  expect(() => open(2, { answers: [], applies: [{ decision: 99 }] })).toThrow('99 is not a recorded decision')
})

type Unnumbered<T> = T extends unknown ? Omit<T, 'entry'> : never
type PastReview = Partial<Extract<PastEvent, { type: 'review' }>>
// `at` is the instant of the verdict. Reviews of this plugin are recorded at 1, 2, 3 and so on.
const pastReview = (
  id: number,
  at: number,
  verdict?: 'approved' | 'refused',
  more: PastReview = {},
): Unnumbered<PastEvent>[] => {
  const review = `v1-1-${id}`
  return [
    { type: 'review', review, pr: 1, sha: commit(1000 + id), tier: 'M', stream: 'work', at, ...more },
    ...(verdict ? [{ type: 'verdict' as const, review, verdict, findings: [{ invariant: 'Kept' }], at }] : []),
  ]
}
const scope = (review: string, at = 0) => ({ type: 'decision' as const, review, decision: { kind: 'scope' }, at })
// The whole journal of the current plugin, numbered in the order given.
const know = (...events: Unnumbered<PastEvent>[][]) => {
  const numbered = events.flat().map((event, index) => ({ ...event, entry: index + 1 }) as PastEvent)
  past.journals = [{ journal: 'a', entry: numbered.length, at: numbered.at(-1)?.at ?? 0, events: numbered }]
}

it('links a PR to its last refusal in the current plugin, whose name never means a review of this one', () => {
  const other = open(7, { answers: [] })
  know(pastReview(1, 0, 'refused'))
  expect(describe(entries, known()).unanswered).toMatchObject([
    { id: 'v1-1-1', pr: 1, reason: 'Kept', failureCount: 0 },
  ])
  expect(() => open(2, { answers: [other] })).toThrow(`Review ${other} is not a recorded refusal`)
  expect(() => open(2)).toThrow('Unanswered refusals: v1-1-1 (PR 1, work)')
  expect(() => open(2, { answers: [], sha: commit(1001) })).toThrow('already refused by review v1-1-1')
  const correction = open(1)
  expect(reviewed(correction)?.statement).toBe('PR 1 answers refusals v1-1-1')
  close(correction, 'refused')
  expect(reviewed(correction)).toMatchObject({ failureCount: 1 })
})

it('continues a chain of the current plugin through a replacement PR, not through an approval or a prerequisite', () => {
  know(
    pastReview(1, 0, 'refused'),
    pastReview(2, 0, 'refused'),
    pastReview(3, 0, undefined, { pr: 2, from: 1 }),
    pastReview(4, 0, 'refused', { pr: 2 }),
    pastReview(5, 0, 'approved', { pr: 3, from: 1, prerequisite: true }),
    pastReview(6, 0, 'refused', { pr: 3 }),
  )
  expect(describe(entries, known(), 'work').reviews).toMatchObject([
    { id: 'v1-1-1', statement: 'PR 1 answers no refusal' },
    { id: 'v1-1-2', statement: 'PR 1 answers refusals v1-1-1' },
    { id: 'v1-1-4', statement: 'PR 2 answers refusals v1-1-2', failureCount: 2 },
    { id: 'v1-1-5', statement: 'PR 3 answers no refusal' },
    { id: 'v1-1-6', statement: 'PR 3 answers no refusal' },
  ])
})

it('names every step back that a chain of the current plugin owes, and takes it on that refusal', () => {
  know(pastReview(1, 0, 'refused'), pastReview(2, 0, 'refused'), pastReview(3, 0, 'refused'))
  const correction = () => open(2, { answers: ['v1-1-3'] })
  expect(correction).toThrow(/Missing: on refusal v1-1-3, a diagnosis, .*; on refusal v1-1-3, a strategic assessment/)
  stepBack('v1-1-3', 'diagnosis')
  expect(correction).toThrow(/Missing: on refusal v1-1-3, a strategic assessment/)
  stepBack('v1-1-3', 'assessment')
  close(correction(), 'refused')
  expect(reviewed(entries.length - 1)).toMatchObject({ failureCount: 3 })
})

it('holds any correction of a refusal of the current plugin until the operator answers there', () => {
  know(pastReview(1, 0, 'refused'), [scope('v1-1-1')])
  const message = 'before the operator answers the last decision on refusal v1-1-1 (PR 1). The answer is given in'
  expect(() => open(1)).toThrow(message)
  expect(() => open(2, { answers: ['v1-1-1'] })).toThrow(message)
  expect(reviewed('v1-1-1')).toMatchObject({ awaitingOperator: true })
  expect(describe(entries, known(), 'work').pastDecisions).toEqual([{ ...scope('v1-1-1'), entry: 3 }])

  // A statement that left it out does not lift the hold once contested.
  const hidden = open(2, { answers: [] })
  close(hidden, 'refused', ['v1-1-1'])
  stepBack(hidden, 'diagnosis')
  expect(() => open(2)).toThrow(message)

  know(pastReview(1, 0, 'refused'), [scope('v1-1-1'), { type: 'operator', review: 'v1-1-1', action: 'confirm', at: 0 }])
  open(2)
})

it('ignores a review of the current plugin that was stopped without a verdict', () => {
  know(pastReview(1, 0))
  open(1, { answers: [] })
  expect(describe(entries, known())).toMatchObject({ pending: [{ pr: 1 }], unanswered: [] })
})

it('follows a PR that passes to the current plugin and back, whatever the clock says', () => {
  know(pastReview(9, 5000, 'approved', { pr: 9 }))
  close(open(1, { answers: [] }), 'approved')
  // Both refusals are recorded after that approval, but dated before it.
  know(
    pastReview(9, 5000, 'approved', { pr: 9 }),
    pastReview(1, 0, 'refused'),
    [scope('v1-1-1')],
    pastReview(2, 0, 'refused', { pr: 3, from: 1 }),
  )
  const message = 'before the operator answers the last decision on refusal v1-1-1 (PR 1)'
  expect(() => open(1)).toThrow(message)
  expect(() => open(4, { answers: ['v1-1-1'] })).toThrow(message)
  expect(reviewed('v1-1-1')).toMatchObject({ awaitingOperator: true, statement: 'PR 1 answers no refusal' })
  expect(reviewed('v1-1-2')).toMatchObject({ statement: 'PR 3 answers refusals v1-1-1', failureCount: 1 })
})

it('continues in the current plugin the refusals of this one', () => {
  const filler = pastReview(9, 5000, 'approved', { pr: 9 })
  know(filler)
  const own = refuse(2, { answers: [] })
  know(filler, pastReview(1, 0, 'refused', { pr: 2 }))
  expect(reviewed('v1-1-1')).toMatchObject({ statement: `PR 2 answers refusals ${own}`, failureCount: 1 })
  expect(() => open(2)).toThrow('on refusal v1-1-1, a diagnosis')
})

it('orders by date a journal that was attached after the events of this plugin', () => {
  const own = refuse(1, { answers: [] })
  entries.push({ id: 3, at: 3, event: { kind: 'attach', journal: 'a' } })
  // An old approval must not hide the refusal, nor a newer refusal be hidden by it.
  know(pastReview(1, 0, 'approved'))
  expect(describe(entries, known()).unanswered).toMatchObject([{ id: own }])
  know(pastReview(1, 0, 'approved'), pastReview(2, 4, 'refused'))
  expect(describe(entries, known()).unanswered).toMatchObject([
    { id: 'v1-1-2', statement: `PR 1 answers refusals ${own}` },
  ])
})

it('still resolves the refusals it names when the clock was set back after them', () => {
  know(pastReview(1, 1000, 'refused'))
  const correction = refuse(1)
  expect(reviewed(correction)).toMatchObject({ statement: 'PR 1 answers refusals v1-1-1', failureCount: 1 })
})

it('refuses a PR that has a review pending in the current plugin', () => {
  past.pending = [{ pr: 1, sha: commit(1000), journal: 'a' }]
  expect(() => open(1, { answers: [] })).toThrow(`PR 1 has a pending review of commit ${commit(1000)}`)
  open(2, { answers: [] })
})

it('records nothing when a journal was attached or detached since the past was read', () => {
  const request: Request = {
    kind: 'review',
    pr: 1,
    sha: commit(1),
    tier: 'M',
    workstream: 'work',
    answers: [],
    applies: [],
  }
  const attach: Entry = { id: 1, at: 1, event: { kind: 'attach', journal: 'a' } }
  const detach: Entry = { id: 1, at: 1, event: { kind: 'detach' } }
  for (const [before, after] of [
    [[], [attach]],
    [[], [detach]],
    [[attach], [detach]],
    [[detach, { ...attach, id: 2 }], [detach]],
  ]) {
    expect(() => admit(after, { ...past, ...attachments(before) }, request)).toThrow('Nothing was recorded')
  }
})
