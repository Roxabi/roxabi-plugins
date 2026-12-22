import type { CycleEvent, DecisionEvent, ReviewEvent, ReviewRef, StepBackEvent, VerdictEvent } from './events.ts'
import type { Entry } from './journal.ts'
import { awaitingOperator } from './mandate.ts'
import type { PastEvent } from './past.ts'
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
export function admit(entries: readonly Entry[], past: readonly PastEvent[], request: Request): CycleEvent {
  const history = replay(entries, past)
  const event = request.kind === 'review' ? admitReview(history, request) : request
  if (event.kind === 'verdict') admitVerdict(history, event)
  if (event.kind === 'invalidation') findDecision(history, event.decision)
  // The progress rules reject the rest, such as a second verdict or a step back on an approval.
  replay([...entries, { id: (entries.at(-1)?.id ?? 0) + 1, at: 0, event }], past)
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
export function describe(entries: readonly Entry[], past: readonly PastEvent[], workstream?: string) {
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
      pastDecisions: past.filter(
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

function replay(entries: readonly Entry[], past: readonly PastEvent[]): History {
  const events = entries.map(({ id, event }) => ({ id, event: event as CycleEvent }))
  const contested = new Map(
    events.flatMap(({ event }) => (event.kind === 'verdict' ? [[event.review, event.missing ?? []] as const] : [])),
  )
  const reviews: History['reviews'] = new Map()
  const decisions: History['decisions'] = new Map()
  const facts = replayPast(past, reviews)

  for (const { id, event } of events) {
    if (event.kind === 'review') {
      const { kind: _, ...review } = event
      // A contested review counts as if it had named the missing refusals from the start.
      const answers = [...new Set([...review.answers, ...(contested.get(id) ?? [])])]
      reviews.set(id, { ...review, id, answers, stepBacks: [] })
      facts.push({ type: 'review', review: String(id), answers: answers.map(String) })
      for (const { decision, evidence } of event.applies) apply(decisions.get(decision), id, evidence)
    } else if (event.kind === 'verdict') {
      const review = reviews.get(event.review)
      if (review) review.verdict = event
      facts.push({ type: 'verdict', review: String(event.review), verdict: event.verdict })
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
  const held = new Set<ReviewRef>(awaitingOperator(past, [...reviews.keys()].map(String)))
  return { reviews, decisions, progress: deriveProgress(facts), held }
}

/**
 * Adds the reviews of the current plugin that have a verdict, and returns their facts. They come first: none answers
 * a review of this plugin. One without a verdict is either pending there, which its caller checks, or was stopped.
 */
function replayPast(past: readonly PastEvent[], reviews: History['reviews']): Fact[] {
  const judged = new Set(past.flatMap(({ type, review }) => (type === 'verdict' ? [review] : [])))
  const facts: Fact[] = []
  for (const event of past) {
    if (event.type === 'review' && judged.has(event.review)) {
      const { review: id, pr, sha, tier, stream: workstream, answers } = event
      reviews.set(id, { id, pr, sha, tier, workstream, answers: [...answers], applies: [], stepBacks: [] })
      facts.push(event)
    } else if (event.type === 'verdict') {
      const review = reviews.get(event.review)
      const reason = event.findings.map(({ invariant }) => invariant).join('; ')
      if (review) review.verdict = { verdict: event.verdict, reason }
      facts.push(event)
    }
  }
  return facts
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
