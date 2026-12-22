import type { StepBack } from './progress.ts'

/** Reviews, step backs and decisions are named by the journal identifier of the event that records them. */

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
  answers: number[]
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
  missing?: number[]
}

export type StepBackEvent = {
  kind: 'step-back'
  /** The refusal it is completed on. */
  review: number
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
