import type { StepBack } from './progress.ts'

/** Reviews, step backs and decisions are named by the journal identifier of the event that records them. */

/** What a decision changes. The operator alone answers the ones that are not technical. */
export const NATURES = ['technical', 'scope', 'criteria', 'risk', 'dead-end'] as const
export type Nature = (typeof NATURES)[number]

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
  /** The session that directs the PR when the review opens. Absent when there is none. */
  orchestrator?: string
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
  /** Decisions declared technical that the reviewer contests, for the same reason. */
  contests?: number[]
}

export type StepBackEvent = {
  kind: 'step-back'
  /** The refusal it is completed on. */
  review: number
  stepBack: StepBack
  finding: string
  /** Can be applied or invalidated like any decision, under the identifier of this event. */
  decision: string
  nature: Nature
  check: string
  /** The number that the operator uses, such as `R001`. Given when the event is recorded. */
  reference?: string
}

export type DecisionEvent = {
  kind: 'decision'
  workstream: string
  decision: string
  nature: Nature
  /** The refusal it is about. */
  review?: number
  /** As in a step back. */
  reference?: string
}

/** Holds a decision declared technical until its author withdraws it, with an invalidation, or the operator answers. */
export type ContestEvent = {
  kind: 'contest'
  decision: number
  reason: string
}

export type InvalidationEvent = {
  kind: 'invalidation'
  decision: number
  reason: string
}

/** The session that records it becomes the author of the PR. Nothing else changes. */
export type TakeoverEvent = {
  kind: 'takeover'
  pr: number
}

/** The orchestrator stops a PR, or lifts its stop. No review of the PR, or that answers its refusals, opens meanwhile. */
export type StopEvent = {
  kind: 'stop' | 'resume'
  pr: number
  reason: string
}

/** Ends the role of the orchestrator of a PR. */
export type ReleaseEvent = {
  kind: 'release'
  pr: number
  reason: string
  /** The session that takes the role. Only the operator can name one. */
  successor?: string
}

/** The operator answers a decision. The last answer counts. It approves neither a PR nor a merge. */
export type AnswerEvent = {
  kind: 'answer'
  decision: number
  answer: 'accepted' | 'refused' | 'returned'
  /** What to propose instead of a returned decision. */
  instruction?: string
}

/** The operator steps in on a PR. `resume` also lifts the stop of an orchestrator. */
export type InterventionEvent = {
  kind: 'intervention'
  pr: number
  act: 'hold' | 'stop' | 'instruct' | 'resume'
  /** The reason, or the instruction. */
  text: string
}

/** `session` is the one that records the event: for a review, the author of the PR. */
export type CycleEvent = { session: string } & (
  | ReviewEvent
  | VerdictEvent
  | StepBackEvent
  | DecisionEvent
  | InvalidationEvent
  | ContestEvent
  | TakeoverEvent
  | StopEvent
  | ReleaseEvent
  | AnswerEvent
  | InterventionEvent
)
