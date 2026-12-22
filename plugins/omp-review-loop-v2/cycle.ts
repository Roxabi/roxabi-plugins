import {
  attachedJournals,
  type CycleEvent,
  type DecisionEvent,
  namedReviews,
  type ReviewEvent,
  type ReviewRef,
  type StepBackEvent,
  type VerdictEvent,
} from './events.ts'
import type { Entry } from './journal.ts'
import { awaitingOperator } from './mandate.ts'
import type { Past } from './past.ts'
import { deriveProgress, type Fact, inherit, type Progress, type StepBack } from './progress.ts'

/** What an agent asks to record. On a PR already reviewed, `answers` is omitted: its last refusal is linked. */
export type Request = Exclude<CycleEvent, ReviewEvent> | (Omit<ReviewEvent, 'answers'> & { answers?: ReviewRef[] })

interface Review extends Omit<ReviewEvent, 'kind'> {
  id: ReviewRef
  verdict?: Pick<VerdictEvent, 'verdict' | 'reason' | 'missing'>
  stepBacks: (Omit<StepBackEvent, 'kind' | 'review'> & { id: number })[]
}

interface Decision extends Omit<DecisionEvent, 'kind'> {
  id: number
  /** Why it is invalid. Absent while it can be applied. */
  invalid?: string
  evidence: string[]
  appliedBy: number[]
}

interface History {
  reviews: Map<ReviewRef, Review>
  decisions: Map<number, Decision>
  progress: Map<string, Progress>
  /** Refusals whose last decision still awaits the operator. */
  held: Set<ReviewRef>
}

const OWED: Record<StepBack, string> = {
  diagnosis: 'a diagnosis, owed by the author',
  assessment: 'a strategic assessment, owed by the orchestrator, or by the author when there is none',
  opinion:
    'an independent opinion, owed by an agent that is neither the author nor the orchestrator; this version cannot record it yet, so the review stays refused',
}

/**
 * Turns a request into the event to record, or throws the reason to refuse it.
 * Pass it to `appendEvent`: the journal must not change between this check and the write.
 * `past` is what the current plugin recorded, read beforehand.
 */
export function admit(entries: readonly Entry[], past: Past, request: Request): CycleEvent {
  // Another session may have attached or detached a journal since `past` was read.
  if (attachedJournals(entries).join('\n') !== past.journals.join('\n')) {
    throw new Error(
      'The attached history of this clone has just changed. Nothing was recorded: read the state, then retry',
    )
  }
  const history = replay(entries, past)
  const event = request.kind === 'review' ? admitReview(history, request) : request
  if (event.kind === 'verdict') admitVerdict(history, event)
  if (event.kind === 'invalidation') findDecision(history, event.decision)
  // The progress rules reject the rest, such as a second verdict or a step back on an approval.
  replay([...entries, { id: (entries.at(-1)?.id ?? 0) + 1, at: Number.POSITIVE_INFINITY, event }], past)
  return event
}

function admitReview(history: History, request: Request & { kind: 'review' }): ReviewEvent {
  const { pr, sha, applies } = request
  const reviews = [...history.reviews.values()]
  const last = reviews.findLast((review) => review.pr === pr)
  if (last && !last.verdict) {
    throw new Error(`PR ${pr} already has a pending review: review ${last.id} of commit ${last.sha}`)
  }
  const refused = reviews.find((review) => review.sha === sha && review.verdict?.verdict === 'refused')
  if (refused) {
    throw new Error(`Commit ${sha} was already refused by review ${refused.id}. A correction is a new commit`)
  }
  if (!last && !request.answers) {
    const known = unanswered(history).map((review) => `${review.id} (PR ${review.pr}, ${review.workstream})`)
    throw new Error(
      `This is the first review of PR ${pr}: name in answers the refusals it corrects, or pass [] to state that there are none. Unanswered refusals: ${known.join(', ') || 'none'}`,
    )
  }
  const linked = last?.verdict?.verdict === 'refused' ? [last.id] : []
  const answers = last ? linked : [...new Set(request.answers)]
  if (request.answers?.some((id) => !answers.includes(id))) {
    throw new Error(
      `PR ${pr} already has reviews, so its next one answers ${linked.length > 0 ? `refusal ${linked[0]}` : 'no refusal'}. Omit answers`,
    )
  }
  // A contested review also answers the refusals its statement left out.
  const covered = answers.flatMap((id) => [id, ...(history.reviews.get(id)?.verdict?.missing ?? [])])
  const held = covered.filter((id) => history.held.has(id))
  if (held.length > 0) {
    const names = held.map((id) => `refusal ${id} (PR ${history.reviews.get(id)?.pr})`)
    throw new Error(
      `PR ${pr} cannot be reviewed before the operator answers the last decision on ${names.join(', ')}. The answer is given in the current review loop, not here`,
    )
  }
  if (inherit(history.progress, answers.map(String)).due.length > 0) {
    const missing = answers.flatMap((id) => due(history, id).map((owed) => `on refusal ${id}, ${owed}`))
    throw new Error(`PR ${pr} cannot be reviewed before these step backs. Missing: ${missing.join('; ')}`)
  }
  for (const { decision: id, evidence } of applies) {
    const decision = findDecision(history, id)
    if (decision.invalid && (!evidence || decision.evidence.includes(evidence))) {
      throw new Error(`Decision ${id} is invalid: ${decision.invalid}. Applying it again requires new evidence`)
    }
  }
  return { ...request, answers }
}

function admitVerdict(history: History, event: VerdictEvent) {
  const review = history.reviews.get(event.review)
  if (review && review.sha !== event.sha) {
    throw new Error(`Review ${event.review} covers commit ${review.sha}, not ${event.sha}`)
  }
  if (event.missing?.length && event.verdict === 'approved') {
    throw new Error('A review whose stated refusals are contested cannot be approved')
  }
}

function findDecision({ decisions }: History, id: number): Decision {
  const decision = decisions.get(id)
  if (!decision) throw new Error(`${id} is not a recorded decision`)
  return decision
}

const due = ({ progress }: History, id: ReviewRef) => (progress.get(String(id))?.due ?? []).map((step) => OWED[step])

/** Refusals that no later review answers, whatever their workstream: what a wrong statement may have left out. */
function unanswered({ reviews }: History): Review[] {
  const answered = new Set([...reviews.values()].flatMap(({ answers }) => answers))
  return [...reviews.values()].filter(({ id, verdict }) => verdict?.verdict === 'refused' && !answered.has(id))
}

/** Where the work stands. A workstream adds its whole history; the reviewer reads the statement to contest here. */
export function describe(entries: readonly Entry[], past: Past, workstream?: string) {
  const history = replay(entries, past)
  const all = [...history.reviews.values()]
  const view = (review: Review) => describeReview(history, review)
  return {
    pending: all.filter(({ verdict }) => !verdict).map(view),
    unanswered: unanswered(history).map(view),
    ...(workstream !== undefined && {
      reviews: all.filter((review) => review.workstream === workstream).map(view),
      decisions: [...history.decisions.values()].filter((decision) => decision.workstream === workstream),
      // Kept in their recorded form: they are read, never applied or invalidated here.
      pastDecisions: past.events.filter(
        ({ type, review }) =>
          (type === 'decision' || type === 'operator') && history.reviews.get(review)?.workstream === workstream,
      ),
    }),
  }
}

function describeReview(history: History, { answers, verdict, ...review }: Review) {
  const { id, pr } = review
  return {
    ...review,
    statement: `PR ${pr} answers ${answers.length > 0 ? `refusals ${answers.join(', ')}` : 'no refusal'}`,
    ...(verdict && { verdict: verdict.verdict, reason: verdict.reason, contested: verdict.missing }),
    failureCount: history.progress.get(String(id))?.n,
    due: due(history, id),
    ...(history.held.has(id) && { awaitingOperator: true }),
  }
}

/**
 * Replays both plugins in the order of time, since a PR can pass from one to the other and back.
 * A review of the current plugin counts once it has a verdict. Before that, it is either pending there, which the
 * caller of `admit` checks, or it was stopped.
 */
function replay(entries: readonly Entry[], past: Past): History {
  const events = entries.map(({ id, at, event }) => ({ id, at, event: event as CycleEvent }))
  const contested = new Map(
    events.flatMap(({ event }) => (event.kind === 'verdict' ? [[event.review, event.missing ?? []] as const] : [])),
  )
  const judgedAt = new Map(
    past.events.flatMap(({ type, review }, index) =>
      type === 'verdict' ? [[review as ReviewRef, index] as const] : [],
    ),
  )
  const reviews: History['reviews'] = new Map()
  const decisions: History['decisions'] = new Map()
  const facts: Fact[] = []
  // The refusals the next review of each PR answers: its last one, or none once approved.
  const open = new Map<number, ReviewRef[]>()

  const addReview = (id: ReviewRef, { kind: _, ...review }: ReviewEvent) => {
    reviews.set(id, { ...review, id, stepBacks: [] })
    facts.push({ type: 'review', review: String(id), answers: review.answers.map(String) })
  }
  const addVerdict = (id: ReviewRef, { verdict, reason, missing }: NonNullable<Review['verdict']>) => {
    const review = reviews.get(id)
    if (review) {
      review.verdict = { verdict, reason, missing }
      open.set(review.pr, verdict === 'refused' ? [id] : [])
    }
    facts.push({ type: 'verdict', review: String(id), verdict })
  }

  let next = 0
  const replayPast = (at: number, needed = -1) => {
    for (; next < past.events.length && (past.events[next].at <= at || next <= needed); next++) {
      const event = past.events[next]
      if (event.type === 'review') {
        const { review, pr, sha, tier, stream: workstream, from, prerequisite } = event
        // A later PR names its predecessor in `from`; a prerequisite corrects nothing.
        const answers = open.get(pr) ?? (from === undefined || prerequisite ? [] : (open.get(from) ?? []))
        open.set(pr, answers)
        if (judgedAt.has(review)) addReview(review, { kind: 'review', pr, sha, tier, workstream, answers, applies: [] })
      } else if (event.type === 'verdict') {
        const reason = event.findings.map(({ invariant }) => invariant).join('; ')
        addVerdict(event.review, { verdict: event.verdict, reason })
      }
    }
  }

  for (const { id, at, event } of events) {
    const missing = contested.get(id) ?? []
    // A review that an event names came before it, even if the clock was set back since.
    replayPast(at, Math.max(-1, ...[...namedReviews(event), ...missing].map((name) => judgedAt.get(name) ?? -1)))
    if (event.kind === 'review') {
      // A contested review counts as if it had named the missing refusals from the start.
      const answers = [...new Set([...event.answers, ...missing])]
      addReview(id, { ...event, answers })
      open.set(event.pr, answers)
      for (const { decision, evidence } of event.applies) apply(decisions.get(decision), id, evidence)
    } else if (event.kind === 'verdict') {
      addVerdict(event.review, event)
    } else if (event.kind === 'step-back') {
      const { kind: _, review: on, ...stepBack } = event
      const review = reviews.get(on)
      if (review) {
        review.stepBacks.push({ id, ...stepBack })
        decisions.set(id, newDecision(id, review.workstream, event.decision))
      }
      facts.push({ type: 'step-back', review: String(on), stepBack: event.stepBack })
    } else if (event.kind === 'decision') {
      decisions.set(id, newDecision(id, event.workstream, event.decision))
    } else if (event.kind === 'invalidation') {
      const decision = decisions.get(event.decision)
      if (decision) decision.invalid = event.reason
    }
  }
  replayPast(Number.POSITIVE_INFINITY)
  const held = new Set<ReviewRef>(awaitingOperator(past.events, [...reviews.keys()].map(String)))
  return { reviews, decisions, progress: deriveProgress(facts), held }
}

const newDecision = (id: number, workstream: string, decision: string): Decision => ({
  id,
  workstream,
  decision,
  evidence: [],
  appliedBy: [],
})

function apply(decision: Decision | undefined, review: number, evidence?: string) {
  if (!decision) return
  decision.appliedBy.push(review)
  if (evidence === undefined) return
  decision.evidence.push(evidence)
  delete decision.invalid
}
