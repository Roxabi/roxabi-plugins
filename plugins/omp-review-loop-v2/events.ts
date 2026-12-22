import type { StepBack } from './progress.ts'

/** Reviews, step backs and decisions are named by the journal identifier of the event that records them. */

/** One review of one exact commit. */
export type ReviewEvent = {
  kind: 'review'
  pr: number
  sha: string
  tier: 'S' | 'M' | 'L'
  workstream: string
  /** What the PR must achieve, for an outside reader. Required on its first review. */
  goal?: string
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
  /** The agents that reviewed the commit, by agent identifier, or by session identifier for a top-level one. */
  reviewers: string[]
  /** Contests the statement of the review: refusals its commit also had to answer. */
  missing?: number[]
}

export type StepBackEvent = {
  kind: 'step-back'
  /** The refusal it is completed on. */
  review: number
  /** An opinion takes two events instead: the opinion, then its answer. */
  stepBack: Exclude<StepBack, 'opinion'>
  finding: string
  /** Can be applied or invalidated like any decision, under the identifier of this event. */
  decision: string
  check: string
}

/** Advice on the strategy, from an agent that records nothing else. It completes nothing until it is answered. */
export type OpinionEvent = {
  kind: 'opinion'
  /** The refusal it is about. */
  review: number
  /** The identifier of the agent that files it. */
  agent: string
  finding: string
  recommendation: string
  objections: string
}

/** Completes the step back, once no opinion on the refusal lacks its answer. */
export type AnswerEvent = {
  kind: 'answer'
  opinion: number
  answer: string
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
  /** The session that takes the role. Only the operator can name one (#1186). */
  successor?: string
}

/** `session` is the one that records the event: for a review, the author of the PR. */
export type CycleEvent = { session: string } & (
  | ReviewEvent
  | VerdictEvent
  | StepBackEvent
  | OpinionEvent
  | AnswerEvent
  | DecisionEvent
  | InvalidationEvent
  | TakeoverEvent
  | StopEvent
  | ReleaseEvent
)
