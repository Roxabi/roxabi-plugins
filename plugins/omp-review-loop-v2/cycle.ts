import type {
  CycleEvent,
  DecisionEvent,
  InvalidationEvent,
  ReleaseEvent,
  ReviewEvent,
  StepBackEvent,
  StopEvent,
  TakeoverEvent,
  VerdictEvent,
} from './events.ts'
import type { Entry } from './journal.ts'
import { deriveProgress, type Fact, inherit, type Progress, type StepBack } from './progress.ts'

/** What an agent asks to record. On a PR already reviewed, `answers` is omitted: its last refusal is linked. */
export type Request =
  | (Omit<ReviewEvent, 'answers' | 'orchestrator'> & { answers?: number[] })
  | VerdictEvent
  | StepBackEvent
  | DecisionEvent
  | InvalidationEvent
  | TakeoverEvent
  | StopEvent
  | Omit<ReleaseEvent, 'successor'>

/** The session that asks, and the one that launched it, if any. */
export interface Actor {
  session: string
  orchestrator?: string
}

/** Who writes and who directs, for one PR. */
interface Roles {
  /** Every session that followed the PR, oldest first. Only the last one can write. */
  authors: string[]
  orchestrator?: string
  /** Orchestrators whose role ended. Their former workers do not bring them back. */
  released: string[]
  /** Why the orchestrator stopped the PR. */
  stopped?: string
}

interface Review extends Omit<ReviewEvent, 'kind' | 'orchestrator'> {
  id: number
  verdict?: VerdictEvent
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
  reviews: Map<number, Review>
  decisions: Map<number, Decision>
  progress: Map<string, Progress>
  /** By PR. */
  roles: Map<number, Roles>
}

const OWED: Record<StepBack, (roles?: Roles) => string> = {
  diagnosis: (roles) => `a diagnosis, owed by the author, session ${roles?.authors.at(-1)}`,
  assessment: (roles) =>
    roles?.orchestrator
      ? `a strategic assessment, owed by the orchestrator, session ${roles.orchestrator}`
      : `a strategic assessment, owed by the author, session ${roles?.authors.at(-1)}, as there is no orchestrator`,
  opinion: () =>
    'an independent opinion, owed by an agent that is neither the author nor the orchestrator; this version cannot record it yet, so the review stays refused',
}

/**
 * Turns a request into the event to record, or throws the reason to refuse it.
 * Pass it to `appendEvent`: the journal must not change between this check and the write.
 */
export function admit(entries: readonly Entry[], request: Request, actor: Actor): CycleEvent {
  const history = replay(entries)
  const { session } = actor
  const event: CycleEvent = {
    ...(request.kind === 'review' ? admitReview(history, request, actor) : request),
    session,
  }
  if (event.kind === 'verdict') admitVerdict(history, event, session)
  if (event.kind === 'step-back') admitStepBack(history, event, session)
  if (event.kind === 'decision') requireNotReplaced(history, pullRequests(history, event.workstream), session)
  if (event.kind === 'invalidation') admitInvalidation(history, event, session)
  if (event.kind === 'takeover' && findRoles(history, event.pr).authors.at(-1) === session) {
    throw new Error(`This session already follows PR ${event.pr}`)
  }
  if (event.kind === 'stop' || event.kind === 'resume' || event.kind === 'release') {
    admitDirection(history, event, session)
  }
  // The progress rules reject the rest, such as a second verdict or a step back on an approval.
  replay([...entries, { id: (entries.at(-1)?.id ?? 0) + 1, at: 0, event }])
  return event
}

function admitReview(history: History, request: Request & { kind: 'review' }, actor: Actor): ReviewEvent {
  const { pr, sha, applies } = request
  requireAuthor(history, pr, actor.session)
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
  const standing = inherit(history.progress, answers.map(String))
  for (const from of lineage(history, [pr, ...answered(history, answers)])) {
    const { stopped, orchestrator } = history.roles.get(from) ?? {}
    if (stopped === undefined) continue
    throw new Error(
      `PR ${pr} cannot be reviewed: PR ${from} was stopped by its orchestrator${orchestrator ? `, session ${orchestrator}, which alone can resume it` : ''}. Reason: ${stopped}`,
    )
  }
  if (standing.due.length > 0) {
    throw new Error(`PR ${pr} cannot be reviewed before these step backs. Missing: ${listDue(history, answers)}`)
  }
  for (const { decision: id, evidence } of applies) {
    const decision = findDecision(history, id)
    if (decision.invalid && (!evidence || decision.evidence.includes(evidence))) {
      throw new Error(`Decision ${id} is invalid: ${decision.invalid}. Applying it again requires new evidence`)
    }
  }
  const current = history.roles.get(pr)
  if (current) return { ...request, answers, orchestrator: current.orchestrator }
  const [orchestrator, other] = candidates(history, answers, actor.orchestrator)
  if (other) {
    throw new Error(
      `PR ${pr} cannot have two orchestrators: sessions ${orchestrator} and ${other}. A PR keeps the orchestrator of the refusals it answers. Only that orchestrator or the operator can end its role`,
    )
  }
  return { ...request, answers, orchestrator }
}

/**
 * The orchestrators a new PR would have: those of the refusals it answers, then the one that launched its author,
 * unless its role ended on that work.
 */
function candidates(history: History, answers: readonly number[], launcher?: string): string[] {
  const parents = answered(history, answers).flatMap((pr) => history.roles.get(pr) ?? [])
  const launched = parents.some(({ released }) => launcher && released.includes(launcher)) ? undefined : launcher
  return [...new Set([...parents.map(({ orchestrator }) => orchestrator), launched])].filter((id) => id !== undefined)
}

/** The PRs of the given reviews. */
const answered = ({ reviews }: History, ids: readonly number[]) => ids.flatMap((id) => reviews.get(id)?.pr ?? [])

/** These PRs and all those they replace, directly or not. */
function lineage(history: History, prs: readonly number[]): Set<number> {
  const found = new Set(prs)
  // The loop also visits the PRs it adds.
  for (const pr of found) {
    for (const review of history.reviews.values()) {
      if (review.pr === pr) for (const parent of answered(history, review.answers)) found.add(parent)
    }
  }
  return found
}

const pullRequests = ({ reviews }: History, workstream: string) =>
  [...reviews.values()].filter((review) => review.workstream === workstream).map(({ pr }) => pr)

function findRoles({ roles }: History, pr: number): Roles {
  const found = roles.get(pr)
  if (!found) throw new Error(`PR ${pr} has no recorded review`)
  return found
}

function requireAuthor({ roles }: History, pr: number, session: string) {
  const author = roles.get(pr)?.authors.at(-1)
  if (author !== undefined && author !== session) {
    throw new Error(`PR ${pr} is followed by session ${author}. To continue it from this session, declare a takeover`)
  }
}

function requireOrchestrator(history: History, pr: number, session: string): Roles {
  const roles = findRoles(history, pr)
  if (roles.orchestrator !== session) {
    const holder = roles.orchestrator ? `session ${roles.orchestrator}` : 'it has none'
    throw new Error(`Only the orchestrator of PR ${pr} can do this: ${holder}`)
  }
  return roles
}

/** Decisions belong to the workstream, not to one PR: only a session replaced on this work loses them. */
function requireNotReplaced({ roles }: History, prs: readonly number[], session: string) {
  const known = prs.flatMap((pr) => roles.get(pr) ?? [])
  const active = known.some(({ authors, orchestrator }) => authors.at(-1) === session || orchestrator === session)
  if (!active && known.some(({ authors }) => authors.includes(session))) {
    throw new Error('Another session took over this work. To continue it from this session, declare a takeover')
  }
}

function admitStepBack(history: History, event: StepBackEvent, session: string) {
  const pr = history.reviews.get(event.review)?.pr
  // The progress rules reject an unknown review.
  if (pr === undefined) return
  if (event.stepBack === 'assessment' && history.roles.get(pr)?.orchestrator) requireOrchestrator(history, pr, session)
  else requireAuthor(history, pr, session)
}

function admitInvalidation(history: History, event: InvalidationEvent, session: string) {
  const { workstream } = findDecision(history, event.decision)
  const source = [...history.reviews.values()].find(({ stepBacks }) =>
    stepBacks.some(({ id }) => id === event.decision),
  )
  requireNotReplaced(history, source ? [source.pr] : pullRequests(history, workstream), session)
}

function admitDirection(history: History, { kind, pr }: StopEvent | ReleaseEvent, session: string) {
  const { stopped } = requireOrchestrator(history, pr, session)
  if (kind === 'resume' && stopped === undefined) throw new Error(`PR ${pr} is not stopped`)
  // Nobody could lift it afterwards.
  if (kind === 'release' && stopped !== undefined) throw new Error(`PR ${pr} is stopped. Resume it before leaving it`)
}

function admitVerdict(history: History, event: VerdictEvent, session: string) {
  const review = history.reviews.get(event.review)
  if (review) requireAuthor(history, review.pr, session)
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

function due({ progress, reviews, roles }: History, id: number): string[] {
  const pr = reviews.get(id)?.pr
  return (progress.get(String(id))?.due ?? []).map((step) => OWED[step](pr === undefined ? undefined : roles.get(pr)))
}

const listDue = (history: History, refusals: readonly number[]) =>
  refusals.flatMap((id) => due(history, id).map((owed) => `on refusal ${id}, ${owed}`)).join('; ')

/** Refusals that no later review answers, whatever their workstream: what a wrong statement may have left out. */
function unanswered({ reviews }: History): Review[] {
  const answered = new Set([...reviews.values()].flatMap(({ answers }) => answers))
  return [...reviews.values()].filter(({ id, verdict }) => verdict?.verdict === 'refused' && !answered.has(id))
}

/** The step backs due on the refusals recorded on `branch` and still without a correction. Empty when there are none. */
export function missingStepBacks(entries: readonly Entry[], branch: string): string {
  const history = replay(entries)
  const refusals = unanswered(history).filter((review) => review.branch === branch)
  return listDue(
    history,
    refusals.map(({ id }) => id),
  )
}

/** Where the work stands. A workstream adds its whole history; the reviewer reads the statement to contest here. */
export function describe(entries: readonly Entry[], workstream?: string) {
  const history = replay(entries)
  const all = [...history.reviews.values()]
  const view = (review: Review) => describeReview(history, review)
  return {
    pending: all.filter(({ verdict }) => !verdict).map(view),
    unanswered: unanswered(history).map(view),
    ...(workstream !== undefined && {
      reviews: all.filter((review) => review.workstream === workstream).map(view),
      decisions: [...history.decisions.values()].filter((decision) => decision.workstream === workstream),
    }),
  }
}

function describeReview(history: History, { answers, verdict, ...review }: Review) {
  const { id, pr } = review
  const { authors, orchestrator, stopped } = findRoles(history, pr)
  return {
    ...review,
    author: authors.at(-1),
    orchestrator,
    stopped,
    statement: `PR ${pr} answers ${answers.length > 0 ? `refusals ${answers.join(', ')}` : 'no refusal'}`,
    ...(verdict && { verdict: verdict.verdict, reason: verdict.reason, contested: verdict.missing }),
    failureCount: history.progress.get(String(id))?.n,
    due: due(history, id),
  }
}

function replay(entries: readonly Entry[]): History {
  const events = entries.map(({ id, event }) => ({ id, event: event as CycleEvent }))
  const contested = new Map(
    events.flatMap(({ event }) => (event.kind === 'verdict' ? [[event.review, event.missing ?? []] as const] : [])),
  )
  const reviews: History['reviews'] = new Map()
  const decisions: History['decisions'] = new Map()
  const roles: History['roles'] = new Map()
  const history: History = { reviews, decisions, roles, progress: new Map() }
  const facts: Fact[] = []

  for (const { id, event } of events) {
    if (event.kind === 'review') {
      const { kind: _, session, orchestrator, ...review } = event
      // A contested review counts as if it had named the missing refusals from the start.
      const answers = [...new Set([...review.answers, ...(contested.get(id) ?? [])])]
      const directors = candidates(history, answers, orchestrator)
      const current = roles.get(event.pr)
      if (!current) {
        roles.set(event.pr, {
          authors: [session],
          orchestrator: directors[0],
          released: answered(history, answers).flatMap((pr) => roles.get(pr)?.released ?? []),
        })
      } else {
        // A later contest can still reveal work that has an orchestrator.
        current.orchestrator ??= directors.find((id) => !current.released.includes(id))
      }
      reviews.set(id, { ...review, id, answers, stepBacks: [] })
      facts.push({ type: 'review', review: String(id), answers: answers.map(String) })
      for (const { decision, evidence } of event.applies) apply(decisions.get(decision), id, evidence)
    } else if (event.kind === 'verdict') {
      const review = reviews.get(event.review)
      if (review) review.verdict = event
      facts.push({ type: 'verdict', review: String(event.review), verdict: event.verdict })
    } else if (event.kind === 'step-back') {
      const { kind: _, session: __, review: on, ...stepBack } = event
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
    } else {
      const current = roles.get(event.pr)
      if (current) changeRoles(current, event)
    }
  }
  history.progress = deriveProgress(facts)
  return history
}

function changeRoles(roles: Roles, event: CycleEvent & (TakeoverEvent | StopEvent | ReleaseEvent)) {
  if (event.kind === 'takeover') {
    roles.authors.push(event.session)
  } else if (event.kind === 'release') {
    if (roles.orchestrator) roles.released.push(roles.orchestrator)
    roles.orchestrator = event.successor
  } else {
    roles.stopped = event.kind === 'stop' ? event.reason : undefined
  }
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
