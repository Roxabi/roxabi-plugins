import { beforeEach, expect, it } from 'vitest'
import { admit, describe, missingStepBacks, type Request } from './cycle.ts'
import type { Entry } from './journal.ts'

let entries: Entry[]
beforeEach(() => {
  entries = []
})

// Records like the journal does, and returns the number of the event.
function record(request: Request) {
  const id = entries.length + 1
  entries.push({ id, at: id, event: admit(entries, request) })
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

it('holds the branch of the last refusal only, until each step back due on it is recorded', () => {
  refuse(1, { answers: [], branch: 'one' })
  expect(missingStepBacks(entries, 'one')).toBe('')
  const failed = refuse(1, { branch: 'one' })
  expect(missingStepBacks(entries, 'one')).toBe(`on refusal ${failed}, a diagnosis, owed by the author`)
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

it('rejects a number that names no decision', () => {
  const review = open(1, { answers: [] })
  expect(() => record({ kind: 'invalidation', decision: review, reason: 'Wrong' })).toThrow('not a recorded decision')
  expect(() => open(2, { answers: [], applies: [{ decision: 99 }] })).toThrow('99 is not a recorded decision')
})
