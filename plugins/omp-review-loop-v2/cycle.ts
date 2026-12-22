import {
  type CycleEvent,
  type DecisionEvent,
  type Positioned,
  positions,
  type ReviewEvent,
  type ReviewRef,
  requireSameAttachments,
  type StepBackEvent,
  type VerdictEvent,
} from './events.ts'
import type { Entry } from './journal.ts'
import { awaitingOperator } from './mandate.ts'
import type { Past, PastEvent } from './past.ts'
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
export function admit(entries: readonly Entry[], past: Past, request: Request): CycleEvent & Positioned {
  requireSameAttachments(entries, past)
  const history = replay(entries, past)
  const event = request.kind === 'review' ? admitReview(history, past, request) : request
  if (event.kind === 'verdict') admitVerdict(history, event)
  if (event.kind === 'invalidation') findDecision(history, event.decision)
  const read = positions(past.journals)
  const positioned = read.length > 0 ? { ...event, read } : event
  // The progress rules reject the rest, such as a second verdict or a step back on an approval.
  replay([...entries, { id: (entries.at(-1)?.id ?? 0) + 1, at: Number.POSITIVE_INFINITY, event: positioned }], past)
  return positioned
}

function admitReview(history: History, past: Past, request: Request & { kind: 'review' }): ReviewEvent {
  const { pr, sha, applies } = request
  const elsewhere = past.pending.find((review) => review.pr === pr)
  if (elsewhere) {
    throw new Error(
      `PR ${pr} has a pending review of commit ${elsewhere.sha} in the current review loop. Record its verdict or stop it there first. Journal: ${elsewhere.journal}`,
    )
  }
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
      pastDecisions: pastEvents(past).filter(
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

const pastEvents = ({ journals }: Past) => journals.flatMap(({ events }) => events)

/**
 * The only place that orders the events of both plugins, since a PR can pass from one to the other and back.
 * An event of this plugin comes after the entries it had read. The clock only decides where nothing was noted:
 * between two journals of the current plugin, or with one attached later.
 */
function timeline(entries: readonly Entry[], { journals }: Past): (PastEvent | { id: number; event: CycleEvent })[] {
  const ordered: ReturnType<typeof timeline> = []
  const queues = journals.map(({ journal, events }) => ({ journal, events, next: 0 }))
  const advance = (precedes: (event: PastEvent, journal: string) => boolean) => {
    for (;;) {
      const ready = queues.filter(
        ({ journal, events, next }) => next < events.length && precedes(events[next], journal),
      )
      if (ready.length === 0) return
      const first = ready.reduce((a, b) => (b.events[b.next].at < a.events[a.next].at ? b : a))
      ordered.push(first.events[first.next++])
    }
  }
  for (const { id, at, event: recorded } of entries) {
    const { read = [], ...event } = recorded as CycleEvent & Positioned
    const last = new Map(read.map(({ journal, entry }) => [journal, entry]))
    advance((past, journal) => (last.has(journal) ? past.entry <= (last.get(journal) as number) : past.at <= at))
    ordered.push({ id, event })
  }
  advance(() => true)
  return ordered
}

/**
 * A review of the current plugin counts once it has a verdict. Before that, it is either pending there or was stopped.
 */
function replay(entries: readonly Entry[], past: Past): History {
  const events = timeline(entries, past)
  const contested = new Map(
    events.flatMap((item) =>
      'event' in item && item.event.kind === 'verdict' ? [[item.event.review, item.event.missing ?? []] as const] : [],
    ),
  )
  const judged = new Set(events.flatMap((item) => ('type' in item && item.type === 'verdict' ? [item.review] : [])))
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

  for (const item of events) {
    if ('type' in item) {
      if (item.type === 'review') {
        const { review, pr, sha, tier, stream: workstream, from, prerequisite } = item
        // A later PR names its predecessor in `from`; a prerequisite corrects nothing.
        const answers = open.get(pr) ?? (from === undefined || prerequisite ? [] : (open.get(from) ?? []))
        open.set(pr, answers)
        if (judged.has(review)) addReview(review, { kind: 'review', pr, sha, tier, workstream, answers, applies: [] })
      } else if (item.type === 'verdict') {
        const reason = item.findings.map(({ invariant }) => invariant).join('; ')
        addVerdict(item.review, { verdict: item.verdict, reason })
      }
      continue
    }
    const { id, event } = item
    if (event.kind === 'review') {
      // A contested review counts as if it had named the missing refusals from the start.
      const answers = [...new Set([...event.answers, ...(contested.get(id) ?? [])])]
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
  const held = new Set<ReviewRef>(awaitingOperator(pastEvents(past), [...reviews.keys()].map(String)))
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
