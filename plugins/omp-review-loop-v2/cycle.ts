import {
  type Attaching,
  type CycleEvent,
  type DecisionEvent,
  namedReviews,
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
export function admit(entries: readonly Entry[], past: Past, request: Request): CycleEvent & Attaching {
  requireSameAttachments(entries, past)
  const history = replay(entries, past)
  const event = request.kind === 'review' ? admitReview(history, past, request) : request
  if (event.kind === 'verdict') admitVerdict(history, event)
  if (event.kind === 'invalidation') findDecision(history, event.decision)
  // The progress rules reject the rest, such as a second verdict or a step back on an approval.
  replay([...entries, { id: (entries.at(-1)?.id ?? 0) + 1, at: Number.POSITIVE_INFINITY, event }], past)
  const journals = past.journals.map(({ journal }) => journal).filter((journal) => !past.attached.includes(journal))
  return journals.length > 0 ? { ...event, journals } : event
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
  const known = reviews.filter((review) => review.pr === pr)
  const pending = known.find(({ verdict }) => !verdict)
  if (pending) {
    throw new Error(`PR ${pr} already has a pending review: review ${pending.id} of commit ${pending.sha}`)
  }
  const refused = reviews.find((review) => review.sha === sha && review.verdict?.verdict === 'refused')
  if (refused) {
    throw new Error(`Commit ${sha} was already refused by review ${refused.id}. A correction is a new commit`)
  }
  if (known.length === 0 && !request.answers) {
    const refusals = unanswered(history).map((review) => `${review.id} (PR ${review.pr}, ${review.workstream})`)
    throw new Error(
      `This is the first review of PR ${pr}: name in answers the refusals it corrects, or pass [] to state that there are none. Unanswered refusals: ${refusals.join(', ') || 'none'}`,
    )
  }
  const linked = toAnswer(known)
  const answers = known.length > 0 ? linked : [...new Set(request.answers)]
  if (request.answers?.some((id) => !answers.includes(id))) {
    throw new Error(
      `PR ${pr} already has reviews, so its next one answers ${linked.length > 0 ? `refusal ${linked.join(', ')}` : 'no refusal'}. Omit answers`,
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
    throw new Error(`PR ${pr} cannot be reviewed before these step backs. Missing: ${listDue(history, answers)}`)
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

const listDue = (history: History, refusals: readonly ReviewRef[]) =>
  refusals.flatMap((id) => due(history, id).map((owed) => `on refusal ${id}, ${owed}`)).join('; ')

/** The journal of the current plugin that holds a review, or an empty string for a review of this plugin. */
const journalOf = (id: ReviewRef) => (typeof id === 'string' ? id.slice(0, id.lastIndexOf('-')) : '')

/**
 * What the next review of a PR answers, given its reviews: its last review in each journal, when refused.
 * An approval closes nothing in another journal. Only a review of the same PR that names the refusal does.
 */
function toAnswer(reviews: readonly Review[]): ReviewRef[] {
  const last = new Map(reviews.map((review) => [journalOf(review.id), review]))
  const named = new Set(reviews.flatMap(({ id, answers }) => (journalOf(id) ? [] : answers)))
  return [...last.values()].flatMap(({ id, verdict }) => (verdict?.verdict === 'refused' && !named.has(id) ? [id] : []))
}

/**
 * Refusals that no later review answers, whatever their workstream: what a wrong statement may have left out.
 * The current plugin never closes a refusal of this one.
 */
function unanswered({ reviews }: History): Review[] {
  const answered = new Set(
    [...reviews.values()].flatMap(({ id, answers }) =>
      journalOf(id) ? answers.filter((answer) => journalOf(answer)) : answers,
    ),
  )
  return [...reviews.values()].filter(({ id, verdict }) => verdict?.verdict === 'refused' && !answered.has(id))
}

/** The step backs due on the refusals recorded here on `branch` and still without a correction. Empty when there are none. */
export function missingStepBacks(entries: readonly Entry[], past: Past, branch: string): string {
  const history = replay(entries, past)
  const refusals = unanswered(history).filter((review) => review.branch === branch)
  return listDue(
    history,
    refusals.map(({ id }) => id),
  )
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
 * The two plugins share no order, only references: this one names refusals of the current plugin, never the reverse.
 * So each journal of the current plugin is read up to a refusal just before the event that names it, and the rest last.
 * A refusal that no review of its PR names yet thus follows the last refusal of that PR here.
 */
function timeline(
  entries: readonly Entry[],
  { journals }: Past,
  contested: ReadonlyMap<number, ReviewRef[]>,
): (PastEvent | { id: number; event: CycleEvent })[] {
  const ordered: ReturnType<typeof timeline> = []
  const queues = journals.map(({ events }) => ({ events, next: 0 }))
  for (const { id, event: recorded } of entries) {
    const event = recorded as CycleEvent
    const named = new Set([...namedReviews(event), ...(contested.get(id) ?? [])])
    for (const queue of queues) {
      const end = queue.events.findLastIndex(({ type, review }) => type === 'verdict' && named.has(review)) + 1
      ordered.push(...queue.events.slice(queue.next, end))
      queue.next = Math.max(queue.next, end)
    }
    ordered.push({ id, event })
  }
  return [...ordered, ...queues.flatMap(({ events, next }) => events.slice(next))]
}

/**
 * A review of the current plugin counts once it has a verdict. Before that, it is either pending there or was stopped.
 */
function replay(entries: readonly Entry[], past: Past): History {
  const contested = new Map(
    entries.flatMap(({ event: recorded }) => {
      const event = recorded as CycleEvent
      return event.kind === 'verdict' ? [[event.review, event.missing ?? []] as const] : []
    }),
  )
  const judged = new Set(pastEvents(past).flatMap(({ type, review }) => (type === 'verdict' ? [review] : [])))
  const reviews: History['reviews'] = new Map()
  const decisions: History['decisions'] = new Map()
  const facts: Fact[] = []
  // The last refusal of each PR in this plugin, unless it was approved since.
  const refused = new Map<number, ReviewRef>()
  // For each PR in each journal of the current plugin, the refusals its next review there answers.
  const open = new Map<string, ReviewRef[]>()

  const addReview = (id: ReviewRef, { kind: _, journals: __, ...review }: ReviewEvent & Attaching) => {
    reviews.set(id, { ...review, id, stepBacks: [] })
    facts.push({ type: 'review', review: String(id), answers: review.answers.map(String) })
  }
  const addVerdict = (id: ReviewRef, { verdict, reason, missing }: NonNullable<Review['verdict']>) => {
    const review = reviews.get(id)
    if (review) {
      review.verdict = { verdict, reason, missing }
      const journal = journalOf(id)
      if (journal) open.set(`${journal} ${review.pr}`, verdict === 'refused' ? [id] : [])
      else if (verdict === 'refused') refused.set(review.pr, id)
      else refused.delete(review.pr)
    }
    facts.push({ type: 'verdict', review: String(id), verdict })
  }

  for (const item of timeline(entries, past, contested)) {
    if ('type' in item) {
      if (item.type === 'review') {
        const { review, pr, sha, tier, stream: workstream, from, prerequisite } = item
        // A later PR names its predecessor in `from`; a prerequisite corrects nothing.
        const key = `${journalOf(review)} ${pr}`
        const source = open.has(key) || from === undefined || prerequisite ? pr : from
        const own = refused.get(source)
        const inherited = open.get(`${journalOf(review)} ${source}`) ?? []
        const answers = [...new Set([...inherited, ...(own === undefined ? [] : [own])])]
        open.set(key, answers)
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
      for (const { decision, evidence } of event.applies) apply(decisions.get(decision), id, evidence)
    } else if (event.kind === 'verdict') {
      addVerdict(event.review, event)
    } else if (event.kind === 'step-back') {
      const { kind: _, journals: __, review: on, ...stepBack } = event as StepBackEvent & Attaching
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
