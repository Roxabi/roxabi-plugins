import type { Entry } from './journal.ts'
import type { StepBack } from './progress.ts'

/** Reviews, step backs and decisions are named by the journal identifier of the event that records them. */

/** A review of this plugin by its number, or one of the current plugin by its name in `past.ts`, such as `v1-3fa92c1b-42`. */
export type ReviewRef = number | string

/** One review of one exact commit. */
export type ReviewEvent = {
  kind: 'review'
  pr: number
  sha: string
  tier: 'S' | 'M' | 'L'
  workstream: string
  /** The branch checked out where the review was opened. Absent on a detached HEAD. */
  branch?: string
  /** The refusals this commit corrects, as stated when the review opened. Empty when the author states that there are none. */
  answers: ReviewRef[]
  /** The decisions this commit applies. An invalid one needs evidence that is new. */
  applies: { decision: number; evidence?: string }[]
}

export type VerdictEvent = {
  kind: 'verdict'
  review: number
  sha: string
  verdict: 'approved' | 'refused'
  /** Why, in one short sentence. */
  reason: string
  /** Contests the statement of the review: refusals its commit also had to answer. */
  missing?: ReviewRef[]
}

export type StepBackEvent = {
  kind: 'step-back'
  /** The refusal it is completed on. */
  review: ReviewRef
  stepBack: StepBack
  finding: string
  /** Can be applied or invalidated like any decision, under the identifier of this event. */
  decision: string
  check: string
}

export type DecisionEvent = {
  kind: 'decision'
  workstream: string
  decision: string
}

export type InvalidationEvent = {
  kind: 'invalidation'
  decision: number
  reason: string
}

export type CycleEvent = ReviewEvent | VerdictEvent | StepBackEvent | DecisionEvent | InvalidationEvent

/** Changes which journals of the current plugin belong to the history of the clone. Detaching is always the first event. */
export type HistoryEvent = { kind: 'attach' } | { kind: 'detach' }

/** Any event can attach journals of the current plugin: those it was recorded with and that no earlier event names. */
export type Attaching = { journals?: string[] }

/** What the journal of the clone says about its history in the current plugin. */
export type Attachments = { attached: string[]; detached: boolean }

export function attachments(entries: readonly Entry[]): Attachments {
  const events = entries.map(({ event }) => event as HistoryEvent & Attaching)
  return {
    attached: [...new Set(events.flatMap(({ journals }) => journals ?? []))],
    detached: events.some(({ kind }) => kind === 'detach'),
  }
}

/** Another session may have attached or detached a journal since `known` was read: what it allowed no longer holds. */
export function requireSameAttachments(entries: readonly Entry[], known: Attachments): void {
  const { attached, detached } = attachments(entries)
  if (detached !== known.detached || attached.join('\n') !== known.attached.join('\n')) {
    throw new Error(
      'The attached history of this clone has just changed. Nothing was recorded: read the state, then retry',
    )
  }
}

/** The reviews that an event names. */
export function namedReviews(event: CycleEvent): ReviewRef[] {
  if (event.kind === 'review') return event.answers
  if (event.kind === 'verdict') return [event.review, ...(event.missing ?? [])]
  return event.kind === 'step-back' ? [event.review] : []
}
