import type {
  AnswerEvent,
  ContestEvent,
  CycleEvent,
  DecisionEvent,
  InterventionEvent,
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
  | ContestEvent
  | TakeoverEvent
  | StopEvent
  | Omit<ReleaseEvent, 'successor'>

/** How the operator steps in on a PR. Only the human command records it, through `admitIntervention`. */
export type Intervention = InterventionEvent | ReleaseEvent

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
  /** Why the operator holds or stopped the PR. */
  held?: { act: 'hold' | 'stop'; reason: string }
  /** From the operator, oldest first, with those of the refusals the PR answers. */
  instructions: string[]
}

interface Review extends Omit<ReviewEvent, 'kind' | 'orchestrator'> {
  id: number
  verdict?: VerdictEvent
  stepBacks: (Omit<StepBackEvent, 'kind' | 'review'> & { id: number })[]
}

interface Decision extends Omit<DecisionEvent, 'kind'> {
  id: number
  /** The session that took it. */
  by: string
  contests: { by: string; reason: string; review?: number }[]
  /** The last answer of the operator. */
  answer?: Omit<AnswerEvent, 'kind' | 'decision'>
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
  if (event.kind === 'decision') admitDecision(history, event, session)
  if (event.kind === 'invalidation') admitInvalidation(history, event, session)
  if (event.kind === 'contest') admitContest(history, event, session)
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

/**
 * Turns the answer of the operator into the event to record. `shown` is what `presentDecision` returned: when the
 * decision has changed since, nothing is recorded.
 */
export function admitAnswer(
  entries: readonly Entry[],
  reference: string,
  shown: string,
  answer: Omit<AnswerEvent, 'kind' | 'decision'>,
  session: string,
): CycleEvent {
  const { id, text, invalid } = presentDecision(entries, reference)
  if (text !== shown) {
    throw new Error(`${reference} changed while it was shown. Nothing was recorded. Open it again`)
  }
  if (invalid !== undefined) throw new Error(`${reference} is no longer proposed: ${invalid}`)
  return { kind: 'answer', decision: id, ...answer, session }
}

/** Turns an intervention of the operator into the event to record, or throws when it would change nothing. */
export function admitIntervention(entries: readonly Entry[], request: Intervention, session: string): CycleEvent {
  const { orchestrator, stopped, held } = findRoles(replay(entries), request.pr)
  if (request.kind === 'release' && orchestrator === request.successor) {
    throw new Error(
      `PR ${request.pr} ${orchestrator ? `already has session ${orchestrator} as orchestrator` : 'has no orchestrator'}`,
    )
  }
  if (request.kind === 'intervention' && request.act === 'resume' && stopped === undefined && !held) {
    throw new Error(`PR ${request.pr} is neither held nor stopped`)
  }
  return { ...request, session }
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
  for (const from of [pr, ...answered(history, answers)]) {
    const { stopped, held, orchestrator } = history.roles.get(from) ?? {}
    if (held) throw new Error(`PR ${pr} cannot be reviewed: ${describeHeld(from, held)}`)
    if (stopped === undefined) continue
    throw new Error(
      `PR ${pr} cannot be reviewed: PR ${from} was stopped by its orchestrator${orchestrator ? `, session ${orchestrator}` : ''}. Only ${orchestrator ? 'it or ' : ''}the operator can resume it. Reason: ${stopped}`,
    )
  }
  if (inherit(history.progress, answers.map(String)).due.length > 0) {
    throw new Error(`PR ${pr} cannot be reviewed before these step backs. Missing: ${listDue(history, answers)}`)
  }
  requireOperator(history, answers, applies)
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

/** A decision that is not technical, or that is contested, needs the operator until its author withdraws it. */
const needsOperator = ({ nature, contests, answer }: Decision) =>
  !answer && (nature !== 'technical' || contests.length > 0)
const isWaiting = (decision: Decision) => needsOperator(decision) && decision.invalid === undefined

/** The reviews a decision is about: its refusal, those of the commits that apply it, those that contest it. */
const involved = ({ review, appliedBy, contests }: Decision) =>
  [review, ...appliedBy, ...contests.map((contest) => contest.review)].filter((id) => id !== undefined)

/**
 * Refuses work that depends on a decision the operator has not accepted: a commit that applies it, or one that
 * answers, even through other refusals, a review it is about.
 */
function requireOperator(history: History, answers: readonly number[], applies: ReviewEvent['applies']) {
  const chain = new Set(answers)
  // A set also visits what is added on the way.
  for (const id of chain) for (const parent of history.reviews.get(id)?.answers ?? []) chain.add(parent)
  for (const decision of history.decisions.values()) {
    const { id, reference, nature, answer } = decision
    const applied = applies.some((application) => application.decision === id)
    const linked = involved(decision).some((review) => chain.has(review))
    if (!applied && !linked) continue
    const name = `Decision ${id} (${reference})`
    if (isWaiting(decision)) {
      throw new Error(
        `${name} waits for the operator, ${nature === 'technical' ? 'as it is contested' : `as it is about: ${nature}`}. The operator answers with /review-loop-v2 ${reference}. Its author can withdraw it with an invalidation`,
      )
    }
    if (linked && nature === 'dead-end' && answer?.answer === 'accepted') {
      throw new Error(`The operator accepted ${name}, a dead end: this work stops. ${decision.decision}`)
    }
    if (!applied) continue
    if (needsOperator(decision)) {
      throw new Error(`${name} was withdrawn before the operator answered. To propose it again, record a new decision`)
    }
    if (answer && answer.answer !== 'accepted') {
      throw new Error(
        `The operator ${answer.answer} ${name}${answer.instruction ? `: ${answer.instruction}` : ''}. It cannot be applied`,
      )
    }
  }
}

const describeHeld = (pr: number, { act, reason }: NonNullable<Roles['held']>) =>
  `the operator ${act === 'hold' ? 'holds' : 'stopped'} PR ${pr}, and alone can lift this, with /review-loop-v2 resume ${pr}. Reason: ${reason}`

/** The PRs of the given reviews. */
const answered = ({ reviews }: History, ids: readonly number[]) => ids.flatMap((id) => reviews.get(id)?.pr ?? [])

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

/** A decision taken outside a step back belongs to no PR: only a session replaced in the workstream loses it. */
function requireNotReplaced({ reviews, roles }: History, workstream: string, session: string) {
  const known = [...reviews.values()].flatMap((review) =>
    review.workstream === workstream ? (roles.get(review.pr) ?? []) : [],
  )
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

function admitDecision(history: History, { review, workstream }: DecisionEvent, session: string) {
  if (review === undefined) {
    requireNotReplaced(history, workstream, session)
    return
  }
  const refusal = history.reviews.get(review)
  if (refusal?.verdict?.verdict !== 'refused') throw new Error(`Review ${review} is not a recorded refusal`)
  if (history.roles.get(refusal.pr)?.orchestrator !== session) requireAuthor(history, refusal.pr, session)
}

function admitContest(history: History, event: ContestEvent, session: string) {
  const decision = findDecision(history, event.decision)
  requireContestable(decision)
  if (decision.by === session) {
    throw new Error(`This session took decision ${event.decision}. Withdraw it with an invalidation instead`)
  }
  const own = answered(history, involved(decision)).find((pr) => history.roles.get(pr)?.authors.at(-1) === session)
  if (own !== undefined) {
    throw new Error(
      `The author of PR ${own} cannot contest its decisions. The reviewer does, in contests of the verdict, or the orchestrator`,
    )
  }
}

function requireContestable({ id, nature, invalid, answer }: Decision) {
  if (answer) throw new Error(`The operator already answered decision ${id}: ${answer.answer}`)
  if (invalid !== undefined) throw new Error(`Decision ${id} is already invalid: ${invalid}`)
  if (nature !== 'technical')
    throw new Error(`Decision ${id} already waits for the operator, as it is about: ${nature}`)
}

/**
 * Only its author withdraws a question to the operator, or the session that took its place. When the question is about
 * a refusal, the roles of that PR decide, whatever the sessions do on the others.
 */
function requireWithdrawal(history: History, decision: Decision, session: string) {
  const { id, by, review } = decision
  const reviews = review === undefined ? involved(decision) : [review]
  const roles = answered(history, reviews).map((pr) => findRoles(history, pr))
  const succeeds = roles.some(
    ({ authors, orchestrator, released }) =>
      (authors.includes(by) && authors.at(-1) === session) ||
      ((orchestrator === by || released.includes(by)) && orchestrator === session),
  )
  const replaced = review !== undefined && roles.some((held) => held.authors.includes(by) || held.released.includes(by))
  if (!succeeds && (by !== session || replaced)) {
    throw new Error(
      `Decision ${id} waits for the operator. Only session ${by}, which took it, can withdraw it, or the one that replaced it on the PR`,
    )
  }
}

function admitInvalidation(history: History, event: InvalidationEvent, session: string) {
  const decision = findDecision(history, event.decision)
  const [pr] = answered(history, decision.review === undefined ? [] : [decision.review])
  if (pr === undefined) requireNotReplaced(history, decision.workstream, session)
  if (isWaiting(decision)) requireWithdrawal(history, decision, session)
  else if (pr !== undefined && history.roles.get(pr)?.orchestrator !== session) requireAuthor(history, pr, session)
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
  if (event.contests?.length && event.verdict === 'approved') {
    throw new Error('A review that contests a decision cannot be approved')
  }
  for (const id of event.contests ?? []) requireContestable(findDecision(history, id))
  // The question may have come after the review opened.
  if (review && event.verdict === 'approved') requireOperator(history, review.answers, review.applies)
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

/** Why the operator holds the last branch reviewed for a PR. Empty when nothing holds `branch`. */
export function operatorHold(entries: readonly Entry[], branch: string): string {
  const { reviews, roles } = replay(entries)
  const all = [...reviews.values()]
  for (const [pr, { held }] of roles) {
    if (held && all.findLast((review) => review.pr === pr)?.branch === branch) return describeHeld(pr, held)
  }
  return ''
}

/** A decision as the operator reads it. Its text changes with anything that could change the answer. */
export function presentDecision(entries: readonly Entry[], reference: string) {
  const history = replay(entries)
  const decision = [...history.decisions.values()].find((known) => known.reference === reference)
  if (!decision) throw new Error(`${reference} was numbered but never recorded, after an interruption`)
  const { id, nature, workstream, invalid, contests, answer, evidence } = decision
  const review = decision.review === undefined ? undefined : history.reviews.get(decision.review)
  const stepBack = review?.stepBacks.find((known) => known.id === id)
  const lines = [
    `${reference} · ${nature} · ${workstream}`,
    review && `PR ${review.pr}, refusal ${review.id}: ${review.verdict?.reason}`,
    stepBack && `Finding: ${stepBack.finding}`,
    `Decision: ${decision.decision}`,
    stepBack && `Check: ${stepBack.check}`,
    ...evidence.map((text) => `Evidence: ${text}`),
    ...contests.map(({ by, reason, review: at }) => `Contested by ${at ? `review ${at}` : `session ${by}`}: ${reason}`),
    answer && `Your last answer: ${answer.answer}${answer.instruction ? `, ${answer.instruction}` : ''}`,
    invalid !== undefined && `Withdrawn: ${invalid}`,
  ]
  return { id, invalid, text: lines.filter(Boolean).join('\n') }
}

/** What the operator reads before an intervention. */
export function presentPr(entries: readonly Entry[], pr: number): string {
  const { authors, orchestrator, stopped, held } = findRoles(replay(entries), pr)
  return [
    `Author: session ${authors.at(-1)}`,
    `Orchestrator: ${orchestrator ? `session ${orchestrator}` : 'none'}`,
    stopped !== undefined && `Stopped by its orchestrator: ${stopped}`,
    held && `${held.act === 'hold' ? 'Held' : 'Stopped'} by you: ${held.reason}`,
  ]
    .filter(Boolean)
    .join('\n')
}

/** Where the work stands. A workstream adds its whole history; the reviewer reads the statement to contest here. */
export function describe(entries: readonly Entry[], workstream?: string) {
  const history = replay(entries)
  const all = [...history.reviews.values()]
  const view = (review: Review) => describeReview(history, review)
  return {
    pending: all.filter(({ verdict }) => !verdict).map(view),
    unanswered: unanswered(history).map(view),
    waiting: [...history.decisions.values()].filter(isWaiting).map(({ id, reference, nature, review, decision }) => ({
      id,
      nature,
      review,
      decision,
      operatorCommand: `/review-loop-v2 ${reference}`,
    })),
    ...(workstream !== undefined && {
      reviews: all.filter((review) => review.workstream === workstream).map(view),
      decisions: [...history.decisions.values()].filter((decision) => decision.workstream === workstream),
    }),
  }
}

function describeReview(history: History, { answers, verdict, ...review }: Review) {
  const { id, pr } = review
  const { authors, orchestrator, stopped, held, instructions } = findRoles(history, pr)
  return {
    ...review,
    author: authors.at(-1),
    orchestrator,
    stopped,
    ...(held && { heldByOperator: held }),
    ...(instructions.length > 0 && { operatorInstructions: instructions }),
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
      if (!roles.has(event.pr)) {
        roles.set(event.pr, { authors: [session], orchestrator, released: [], instructions: [] })
        linkRoles(history, event.pr, event.answers)
      }
      reviews.set(id, { ...review, id, answers, stepBacks: [] })
      facts.push({ type: 'review', review: String(id), answers: answers.map(String) })
      for (const { decision, evidence } of event.applies) apply(decisions.get(decision), id, evidence)
    } else if (event.kind === 'verdict') {
      const review = reviews.get(event.review)
      if (review) review.verdict = event
      // From the contest on, never before: what the orchestrator in place already recorded stays valid.
      if (review) linkRoles(history, review.pr, event.missing ?? [])
      for (const contested of event.contests ?? []) {
        decisions.get(contested)?.contests.push({ by: event.session, reason: event.reason, review: event.review })
      }
      facts.push({ type: 'verdict', review: String(event.review), verdict: event.verdict })
    } else if (event.kind === 'step-back') {
      const { kind: _, session: __, review: on, ...stepBack } = event
      const review = reviews.get(on)
      if (review) {
        review.stepBacks.push({ id, ...stepBack })
        decisions.set(id, newDecision(id, { ...event, workstream: review.workstream }))
      }
      facts.push({ type: 'step-back', review: String(on), stepBack: event.stepBack })
    } else if (event.kind === 'decision') {
      decisions.set(id, newDecision(id, event))
    } else if (event.kind === 'invalidation') {
      const decision = decisions.get(event.decision)
      if (decision) decision.invalid = event.reason
    } else if (event.kind === 'contest') {
      decisions.get(event.decision)?.contests.push({ by: event.session, reason: event.reason })
    } else if (event.kind === 'answer') {
      const decision = decisions.get(event.decision)
      if (decision) decision.answer = { answer: event.answer, instruction: event.instruction }
    } else if (event.kind === 'intervention') {
      const current = roles.get(event.pr)
      if (current) intervene(current, event)
    } else {
      const current = roles.get(event.pr)
      if (current) changeRoles(current, event)
    }
  }
  history.progress = deriveProgress(facts)
  return history
}

/**
 * Carries to a PR the orchestrator of the refusals it answers, the roles that ended on them and the instructions of
 * the operator.
 * An orchestrator in place stays: a link ends no role.
 */
function linkRoles(history: History, pr: number, refusals: readonly number[]) {
  const roles = findRoles(history, pr)
  const parents = answered(history, refusals).map((parent) => findRoles(history, parent))
  roles.orchestrator ??= parents
    .map(({ orchestrator }) => orchestrator)
    .find((id) => id !== undefined && !roles.released.includes(id))
  roles.released.push(...parents.flatMap(({ released }) => released))
  roles.instructions = [...new Set([...parents.flatMap(({ instructions }) => instructions), ...roles.instructions])]
}

function intervene(roles: Roles, { act, text }: InterventionEvent) {
  if (act === 'instruct') roles.instructions.push(text)
  else if (act === 'resume') {
    roles.held = undefined
    roles.stopped = undefined
  } else roles.held = { act, reason: text }
}

function changeRoles(roles: Roles, event: CycleEvent & (TakeoverEvent | StopEvent | ReleaseEvent)) {
  if (event.kind === 'takeover') {
    roles.authors.push(event.session)
  } else if (event.kind === 'release') {
    if (roles.orchestrator) roles.released.push(roles.orchestrator)
    roles.orchestrator = event.successor
    // The operator can give the role back.
    roles.released = roles.released.filter((id) => id !== event.successor)
  } else {
    roles.stopped = event.kind === 'stop' ? event.reason : undefined
  }
}

const newDecision = (
  id: number,
  { workstream, decision, nature, review, reference, session }: Omit<DecisionEvent, 'kind'> & { session: string },
): Decision => ({
  id,
  reference,
  nature,
  workstream,
  decision,
  review,
  by: session,
  contests: [],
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
