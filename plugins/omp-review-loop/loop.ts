import type {
  Arbitration,
  Candidate,
  Compare,
  Decision,
  Dispatcher,
  Entry,
  ExitChoice,
  Finding,
  Journal,
  Match,
  Prior,
  ResolveMandate,
  ReviewEvent,
  SessionGrant,
  StoredDecision,
} from './types.ts'
import { changesMandate, cutsBranch, isCurrent, mandateKind, planOf, shippable } from './types.ts'

const normalized = (value: string) => value.trim().replace(/\s+/g, ' ').toLowerCase()

export type Action =
  | ({ kind: 'begin'; implicitBudget?: boolean } & Candidate)
  | { kind: 'verdict'; review: number; sha: string; verdict: 'approve' | 'block'; findings: Finding[] }
  | { kind: 'retry'; review: number }
  | { kind: 'decision'; review: number; decision: Decision }
  | { kind: 'status' }

type Confirmation = {
  id: number
  answeredAt: number
  decisionId: number
  at: number
  pr: number
  actor: 'independent' | 'coordinator'
  decision: StoredDecision
  reason?: string
}

type Review = Candidate & {
  id: number
  tree: string
  checkout?: string
  repository?: string
  verdict?: 'approve' | 'block'
  verdictId?: number
  findings: Finding[]
  matches?: Match[]
  decision?: StoredDecision
  decisionId?: number
  decisionAt?: number
  withdrawn?: number
  operator?: Extract<ReviewEvent, { kind: 'operator' }>['action']
  operatorFeedback?: string
  operatorExit?: ExitChoice
  coordinatorConfirmed?: boolean
  coordinatorAction?: 'confirm' | 'revise' | 'stop' | 'analyze'
  coordinatorFeedback?: string
  confirmations?: Confirmation[]
  binding: {
    delegation?: { id: number; target?: Dispatcher }
    arbitrations?: { review: number; decisionId: number; plan: string }[]
  }
  arbitrationId?: number
  arbitration?: Arbitration
  minimumLevel?: 'structural' | 'architecture'
  // Replay held this decision although its writer recorded no arbitration.
  derivedHold?: boolean
  // Descends from an explicitly excluded opted-in PR: the operator keeps every decision.
  excluded?: boolean
  analysisReplyId?: number
  analyzed?: { id: number; decision: StoredDecision }
  rejectedPlans?: string[]
  rejected?: { id: number; decision: StoredDecision }
  guarded: boolean
  blocks: number
  attempt?: { review: number; decisionId: number; decision: StoredDecision }
  stopId?: number
  failedFindings?: number[]
}

const limit = { S: 1, M: 2, L: 3 }

type Phase = 'reviewing' | 'approved' | 'comparing' | 'diagnosis' | 'operator' | 'stopped' | 'correction'
function phase(r: Review): Phase {
  if (r.operator === 'stop' || r.coordinatorAction === 'stop') return 'stopped'
  if (!r.verdict) return 'reviewing'
  if (r.verdict === 'approve') return 'approved'
  if (!r.matches) return 'comparing'
  if (r.operator === 'confirm' || r.coordinatorConfirmed) return 'correction'
  // At the limit one design-led correction remains. Only its failure exhausts the extension.
  if (
    !r.decision &&
    (r.matches.length ||
      r.blocks >= limit[r.tier] ||
      r.rejected !== undefined ||
      r.coordinatorAction === 'analyze' ||
      r.withdrawn !== undefined)
  )
    return 'diagnosis'
  if (r.decision && changesMandate(r.decision)) return 'operator'
  if (r.decision && (r.arbitration?.actor === 'operator' || r.arbitration?.actor === 'coordinator')) return 'operator'
  // A pre-0.18.0 independent agreement authorized itself; the tier limit no longer holds it.
  if (r.decision && r.arbitration?.actor === 'independent') return 'correction'
  if (r.decision && r.blocks > limit[r.tier] && (!extension(r) || r.coordinator !== undefined)) return 'operator'
  return 'correction'
}

// The bounded budget's single extension is still within budget: the exit gate opens after it.
// An opted-in stream gets the same single extension; past it the operator chooses the exit.
function extension(r: Review) {
  return !r.excluded && r.budget === 'bounded' && r.blocks === limit[r.tier] + 1 && !r.rejected
}

function exitGate(r: Review) {
  return r.blocks > limit[r.tier] && !extension(r)
}

// Ship accepts the remaining findings as Known limits; it never authorizes the declined plan.
function authorizesPlan(r: Review) {
  return phase(r) === 'correction' && r.operatorExit !== 'ship'
}

function held(r: Review) {
  return ['reviewing', 'comparing', 'diagnosis', 'operator'].includes(phase(r))
}

export function pausePreview(entries: Entry[]) {
  const reviews = new Map<number, Review>()
  for (const entry of entries) apply(reviews, entry)
  const heldReviews = []
  const budgets = []
  for (const review of reviews.values()) {
    if (review.budget) budgets.push({ review: review.id, pr: review.pr, stream: review.stream, budget: review.budget })
    if (held(review)) heldReviews.push({ review: review.id, pr: review.pr, stream: review.stream })
  }
  return { held: heldReviews, budgets }
}

// Only a direct witness against the frozen source proves failure on this changed head.
function markFailures(review: Review, matches: Match[]) {
  if (!review.attempt) return
  for (const match of matches) {
    if (match.review !== review.attempt.review) continue
    review.failedFindings ??= []
    review.failedFindings.push(match.current)
  }
}

// A receipt names the authorized correction a head actually applies. Only the decision id on
// this stream, a distinct commit, the same PR or the named predecessor, and an authorized phase
// qualify; the predecessor's later heads are irrelevant.
function receipt(reviews: Iterable<Review>, c: Candidate) {
  if (c.appliedDecision === undefined) return undefined
  for (const x of reviews)
    if (
      x.stream === c.stream &&
      x.decisionId === c.appliedDecision &&
      (x.pr === c.pr || x.pr === c.from) &&
      x.sha !== c.sha &&
      authorizesPlan(x)
    )
      return x
}

// A revision rejects one plan, not a change of mandate. Historical keep votes
// remain binding even with feedback; a risk-only return rejects the exception.
function originalMandateOnly(r: Review) {
  return (
    r.operator === 'keep' ||
    r.withdrawn !== undefined ||
    (r.coordinatorAction === 'revise' && r.rejected !== undefined && mandateKind(r.rejected.decision) === 'risk')
  )
}

function rejectPlan(r: Review) {
  if (r.decision && r.decisionId !== undefined) {
    r.rejected = { id: r.decisionId, decision: r.decision }
    r.rejectedPlans ??= []
    r.rejectedPlans.push(normalized(planOf(r.decision)))
  }
  r.decision = undefined
  r.decisionId = undefined
  r.decisionAt = undefined
  r.arbitration = undefined
}

// `uuid:checkout`. The uuid is the clone; the suffix is one worktree's token.
function sameClone(a: string | undefined, b: string | undefined) {
  if (a === undefined || b === undefined) return a === b
  const left = a.indexOf(':')
  const right = b.indexOf(':')
  return (left <= 0 ? a : a.slice(0, left)) === (right <= 0 ? b : b.slice(0, right))
}

// Tagged reviews bind by checkout token. Untagged history still binds by path.
function samePlace(review: { tree: string; checkout?: string }, entry: { tree: string; checkout?: string }) {
  if (review.checkout !== undefined || entry.checkout !== undefined)
    return review.checkout !== undefined && review.checkout === entry.checkout
  return review.tree === entry.tree
}

// A different clone keeps an exclusion, not the other session's grant.
function isolatedBinding(latest: Review): Review['binding'] {
  const grant = latest.binding.delegation
  const exclusion = grant && !grant.target ? grant : undefined
  return {
    ...(latest.binding.arbitrations && { arbitrations: [...latest.binding.arbitrations] }),
    ...(exclusion && { delegation: exclusion }),
  }
}

function apply(reviews: Map<number, Review>, entry: Entry) {
  const { id, at, tree, event, checkout } = entry
  if (event.kind === 'begin') {
    const { kind: _, ...candidate } = event
    let latest: Review | undefined
    let predecessor: Review | undefined
    for (const prior of reviews.values()) {
      if (prior.pr === candidate.pr) latest = prior
      else if (prior.pr === candidate.from) predecessor = prior
    }
    // A head accepted with this applied decision proves its writer authorized it: a hold that
    // replay derived without a recorded arbitration yields. Live, receipt() rejects such a head first.
    if (candidate.appliedDecision !== undefined)
      for (const x of reviews.values())
        if (
          x.derivedHold &&
          x.decisionId === candidate.appliedDecision &&
          (x.pr === candidate.pr || x.pr === candidate.from)
        ) {
          x.arbitration = undefined
          x.derivedHold = undefined
        }
    // Resolve the receipt once, on this journal prefix. Never consult the mutable
    // source review again: a later exception can replace or withdraw its decision.
    const applied = receipt(reviews.values(), candidate)
    const prior = latest ?? predecessor
    // Only decisions recorded before appliedDecision existed are inferred as applied; a five-field
    // decision counts as attempted only through an explicit appliedDecision receipt.
    const legacy =
      prior?.decision && !isCurrent(prior.decision) && !('assessment' in prior.decision && prior.decision.assessment)
    const source = applied ?? (legacy && !candidate.prerequisite ? prior : undefined)
    const budget = latest?.budget ?? candidate.budget ?? 'strict'
    // A different clone shares the frozen budget and exclusions, not the other session's grant.
    const foreign = !!latest && !sameClone(latest.checkout, checkout)
    // Exclusion follows the PR and its descendants; it never revives the launch coordinator.
    const launch =
      latest && !foreign
        ? latest.launch
        : (candidate.launch ??
          (candidate.budget === 'bounded' && candidate.coordinator !== undefined && candidate.coordinatorSession
            ? { pid: candidate.coordinator, session: candidate.coordinatorSession }
            : undefined))
    const autonomy = frozenAutonomy(reviews, candidate, budget, launch, latest, predecessor)
    // Exclusion (or a descendant that did not keep its predecessor's opt-in) stays with the
    // operator; it never gains the legacy coordinator or the legacy extension.
    const excluded = isExcluded(latest) || isExcluded(predecessor) || (!latest && !autonomy && !!predecessor?.autonomy)
    reviews.set(id, {
      ...candidate,
      autonomy,
      budget,
      coordinator: latest && !foreign ? latest.coordinator : candidate.coordinator,
      coordinatorSession: latest && !foreign ? latest.coordinatorSession : candidate.coordinatorSession,
      launch,
      excluded: excluded || undefined,
      binding: latest && foreign ? isolatedBinding(latest) : (latest?.binding ?? {}),
      id,
      tree,
      checkout,
      repository: entry.repository,
      findings: [],
      guarded: false,
      blocks: 0,
      attempt:
        source?.decision && source.decisionId !== undefined && source.sha !== candidate.sha && authorizesPlan(source)
          ? { review: source.id, decisionId: source.decisionId, decision: source.decision }
          : undefined,
    })
    return
  }
  const r = reviews.get(event.review)
  if (!r || !samePlace(r, entry)) throw new Error('Review journal contains an unbound transition')
  switch (event.kind) {
    case 'verdict':
      r.verdict = event.verdict
      r.verdictId = id
      r.findings = event.findings
      if (r.verdict === 'block')
        r.blocks = [...reviews.values()].filter((x) => x.pr === r.pr && x.verdict === 'block').length
      else r.binding.arbitrations = []
      break
    case 'compared':
      // Journals before 0.18.0 may carry additionalWitnesses for the retired invariant graph; replay ignores them.
      r.matches = event.matches
      markFailures(r, event.matches)
      break
    case 'decision': {
      const afterAnalysis = r.coordinatorAction === 'analyze'
      if (afterAnalysis) validateAnalysisDecision(event.decision)
      r.decision = event.decision
      r.decisionId = id
      r.decisionAt = at
      r.withdrawn = undefined
      r.operator = undefined
      r.operatorFeedback = undefined
      r.operatorExit = undefined
      r.coordinatorConfirmed = false
      r.coordinatorAction = undefined
      r.coordinatorFeedback = undefined
      r.arbitration = replayArbitration(r, event)
      r.derivedHold = (event.arbitration === undefined && r.arbitration?.actor === 'operator') || undefined
      // Revisions inherit technical obligations, not a rejected mandate exception.
      if ((r.autonomy || r.excluded) && !changesMandate(event.decision)) {
        const level = planLevel(r, event.decision)
        if (level !== 'local') r.minimumLevel = level
      }
      if (phase(r) === 'operator' && !changesMandate(event.decision)) {
        r.binding.arbitrations ??= []
        const requests = r.binding.arbitrations
        const current = { review: r.id, decisionId: id, plan: planOf(event.decision) }
        // An analysis reply supersedes the proposal within the same request.
        const index = afterAnalysis ? requests.findLastIndex((item) => item.decisionId === r.arbitrationId) : -1
        if (index >= 0) requests[index] = current
        else requests.push(current)
        r.arbitrationId = id
        r.analysisReplyId = index >= 0 ? id : undefined
      }
      break
    }
    case 'withdraw':
      if (phase(r) !== 'operator' || r.decisionId !== event.decisionId || !r.decision || !changesMandate(r.decision))
        throw new Error('Review journal contains an invalid withdrawal')
      r.withdrawn = event.decisionId
      r.arbitration = undefined
      r.decision = undefined
      r.decisionId = undefined
      r.decisionAt = undefined
      r.operator = undefined
      r.operatorExit = undefined
      break
    case 'operator':
      r.operator = event.action
      r.operatorFeedback = event.feedback
      r.operatorExit = event.exit
      if (event.action === 'keep' || event.action === 'revise') rejectPlan(r)
      if (event.action === 'stop') {
        r.stopId = id
        r.binding.arbitrations = []
      }
      break
    // Since 0.19.0 only a PR exclusion of the session mandate is written. Per-PR grants and block
    // grants recorded before stay readable and mask the session mandate (see effectiveGrant).
    case 'delegation': {
      const latest = [...reviews.values()].findLast((item) => item.pr === event.pr)
      const inherited =
        event.blockGrant && validGrant(r.launch, event.blockGrant) && grantApplies(r, event.blockGrant)
          ? event.blockGrant
          : undefined
      const previous = r.binding.delegation ?? inherited
      if (
        latest !== r ||
        event.pr !== r.pr ||
        (event.blockGrant !== undefined && (r.binding.delegation !== undefined || !inherited)) ||
        event.expectedDelegationId !== previous?.id ||
        (event.target !== undefined && !validDispatcher(event.target)) ||
        (event.target === undefined && !previous?.target) ||
        (event.target !== undefined &&
          r.binding.delegation !== undefined &&
          sameDispatcher(previous?.target, event.target))
      )
        throw new Error('Review journal contains an invalid delegation')
      r.binding.delegation = { id, target: event.target }
      break
    }
    case 'coordinator': {
      if (event.delegationId !== undefined) {
        const inherited =
          event.blockGrant && validGrant(r.launch, event.blockGrant) && grantApplies(r, event.blockGrant)
            ? event.blockGrant
            : undefined
        const grant = event.blockGrant ? inherited : r.binding.delegation
        if (
          (event.blockGrant !== undefined && r.binding.delegation !== undefined) ||
          phase(r) !== 'operator' ||
          !canCoordinate(r, event.action, grant) ||
          r.decisionId !== event.decisionId ||
          grant?.id !== event.delegationId ||
          grant.target?.pid !== event.coordinator ||
          grant.target.session !== event.session ||
          !text(event.feedback)
        )
          throw new Error('Review journal contains an invalid coordinator decision')
        r.coordinatorAction = event.action
        r.coordinatorFeedback = event.feedback
        if (event.action === 'revise') rejectPlan(r)
        if (event.action === 'analyze') analyzePlan(r)
        r.coordinatorConfirmed = event.action === 'confirm'
      } else {
        // Before 0.19.0 a bounded launch let its coordinator decide the single extension without any
        // grant. Nothing writes this answer any more; replay keeps its recorded meaning.
        if (r.binding.delegation !== undefined || r.autonomy !== undefined)
          throw new Error('Review journal contains an unbound coordinator decision')
        if (event.action === 'analyze') {
          if (
            phase(r) !== 'operator' ||
            r.excluded ||
            r.budget !== 'bounded' ||
            r.blocks !== limit[r.tier] + 1 ||
            r.rejected ||
            !r.decision ||
            changesMandate(r.decision) ||
            r.arbitration?.actor === 'operator' ||
            r.decisionId !== event.decisionId ||
            r.coordinator !== event.coordinator ||
            r.coordinatorSession !== event.session ||
            !text(event.feedback)
          )
            throw new Error('Review journal contains an invalid coordinator analysis')
          r.coordinatorAction = 'analyze'
          r.coordinatorFeedback = event.feedback
          analyzePlan(r)
        } else r.coordinatorConfirmed = true
      }
      if (event.action === 'stop') {
        r.stopId = id
        r.binding.arbitrations = []
      }
      break
    }
    case 'guard':
      r.guarded = true
      break
  }
  // An exception can replace a proposal on the same review. Keep the decision
  // actually authorized, with the journal position of its confirmation.
  if (
    r.decision &&
    r.decisionId !== undefined &&
    r.decisionAt !== undefined &&
    ((event.kind === 'decision' && r.arbitration?.actor === 'independent') ||
      (event.kind === 'coordinator' && r.coordinatorConfirmed))
  ) {
    r.confirmations ??= []
    r.confirmations.push({
      id,
      answeredAt: at,
      decisionId: r.decisionId,
      at: r.decisionAt,
      pr: r.pr,
      actor: event.kind === 'coordinator' ? 'coordinator' : 'independent',
      decision: r.decision,
      reason: event.kind === 'coordinator' ? event.feedback : r.arbitration?.reason,
    })
  }
}

const text = (value: unknown, max = 600): value is string =>
  typeof value === 'string' && value.trim().length > 0 && value.length <= max

function isExcluded(r: Review | undefined) {
  return !!r && (r.excluded || (!!r.autonomy && !!r.binding.delegation && !r.binding.delegation.target))
}

// The same dispatcher, or the same owner across a confirmed restart.
function sameLineage(a: Dispatcher | undefined, b: Dispatcher) {
  return a !== undefined && (a.owner !== undefined ? a.owner === b.owner : sameDispatcher(a, b))
}

function validAutonomy(a: Candidate['autonomy']): a is NonNullable<Candidate['autonomy']> {
  return !!a && Number.isSafeInteger(a.id) && a.id >= 1 && typeof a.standalone === 'boolean'
}

// Autonomy is frozen once, on the first head of a new bounded stream. Later heads of a PR keep
// it; a linked split keeps it only from a predecessor with the same dispatcher. Nothing else,
// existing legacy, strict or excluded work included, is ever upgraded.
function frozenAutonomy(
  reviews: Map<number, Review>,
  c: Candidate,
  budget: 'strict' | 'bounded',
  launch: Dispatcher | undefined,
  latest: Review | undefined,
  predecessor: Review | undefined,
): Review['autonomy'] {
  if (latest) return latest.autonomy
  if ([...reviews.values()].some((x) => x.stream === c.stream)) {
    const from = predecessor?.stream === c.stream ? predecessor : undefined
    if (!from?.autonomy || budget !== 'bounded' || !launch || isExcluded(from) || !sameLineage(from.launch, launch))
      return undefined
    // A standalone stream continues for its owner; a supervised one only when the host confirmed
    // the same live opt-in for this dispatcher (work dispatched before consent never joins).
    if (from.autonomy.standalone) return { id: from.autonomy.id, standalone: true }
    return c.autonomy?.id === from.autonomy.id && !c.autonomy.standalone
      ? { id: from.autonomy.id, standalone: false }
      : undefined
  }
  return budget === 'bounded' && launch && validAutonomy(c.autonomy)
    ? { id: c.autonomy.id, standalone: c.autonomy.standalone }
    : undefined
}

function sessionGrant(r: Review, grant: { id: number; autonomy?: number } | undefined) {
  return r.autonomy !== undefined && grant?.autonomy === r.autonomy.id
}

const declaredLevel = (d: StoredDecision) => ('impact' in d ? d.assessment?.level : undefined)

// The plan's own invariant recurs when compare.ts matched it on the invariant axis to another
// blocked commit. Compare keeps one witness per finding, so the removed graph's per-cycle rule
// cannot be rebuilt; any such match counts and replay errs to a hold. A new decision names no
// invariant: any invariant match on its review counts.
function recurs(r: Review, d: StoredDecision) {
  if (isCurrent(d)) return !!r.matches?.some((m) => m.axis === 'invariant')
  const target = normalized(d.invariant)
  return !!r.matches?.some(
    (m) => m.axis === 'invariant' && normalized(r.findings?.[m.current]?.invariant ?? '') === target,
  )
}

// The level a plan carries: its declared assessment, raised to structural when its invariant
// recurs, and never below an earlier plan on this review.
function planLevel(r: Review, d: StoredDecision) {
  const declared = declaredLevel(d)
  if (declared === 'architecture') return 'architecture'
  if (r.minimumLevel) return r.minimumLevel
  return declared === 'structural' || recurs(r, d) ? 'structural' : 'local'
}

// An extension beyond the tier limit or a structural plan needs a decider. Everything else stays
// a local correction.
function needsDecider(r: Review, d: StoredDecision) {
  return r.blocks > limit[r.tier] || planLevel(r, d) !== 'local'
}

// Replay never trusts a recorded arbitration beyond what the journal itself proves. Anything it
// cannot prove falls back to the operator; it never widens authority. Journals written before
// 0.18.0 may carry the retired independent judge's `advice`: an `independent` actor still needs
// its recorded agreement, and the advice itself is not kept.
const excludedHold: Arbitration = {
  actor: 'operator',
  reason: 'The predecessor did not delegate this technical correction',
}

function replayArbitration(r: Review, event: Extract<ReviewEvent, { kind: 'decision' }>) {
  const a = event.arbitration
  const d = event.decision
  if (r.excluded && needsDecider(r, d)) return excludedHold
  if (!r.autonomy) return undefined
  const closed: Arbitration = { actor: 'operator', reason: 'Unverifiable autonomous arbitration' }
  // An opted-in plan that needs a decider never proceeds without a recorded arbitration.
  if (a === undefined) return !('changesScope' in d) && needsDecider(r, d) ? closed : undefined
  if (!['independent', 'coordinator', 'operator', 'local'].includes(a.actor) || !text(a.reason)) return closed
  const clean: Arbitration = { actor: a.actor, reason: a.reason }
  if (a.actor === 'operator') return clean
  if ('changesScope' in d || changesMandate(d)) return closed
  // Only what the plan itself declared: a recorded local answer predates any recurrence rule change.
  const declared = declaredLevel(d)
  if (a.actor === 'local')
    return r.blocks <= limit[r.tier] && (!declared || declared === 'local') && a.advice === undefined ? clean : closed
  if (a.actor === 'independent')
    return r.autonomy.standalone && a.advice?.verdict === 'agree' && text(a.advice.reason) ? clean : closed
  // A coordinator only receives the question; its confirmation is checked on its own event.
  return !r.autonomy.standalone && (a.advice === undefined || a.advice.verdict === 'agree') ? clean : closed
}

function analyzePlan(r: Review) {
  if (!r.decision || r.decisionId === undefined) throw new Error('No decision to analyze')
  r.analyzed = { id: r.decisionId, decision: r.decision }
  r.arbitration = undefined
  r.decision = undefined
  r.decisionId = undefined
  r.decisionAt = undefined
}

// A new decision answers an analysis with its five fields; a 0.19 reply carried a design review.
function validateAnalysisDecision(decision: StoredDecision) {
  if (isCurrent(decision)) return
  if (
    !('impact' in decision) ||
    !decision.designReview ||
    !['low', 'medium', 'high', 'unknown'].includes(decision.designReview.likelihood) ||
    !text(decision.designReview.basis) ||
    !text(decision.designReview.failedApproach) ||
    !text(decision.designReview.codeSmell) ||
    !text(decision.designReview.callers)
  )
    throw new Error('Analysis requires a design review with code smell and callers')
}

function validDispatcher(target: Dispatcher) {
  return (
    Number.isSafeInteger(target.pid) &&
    target.pid > 0 &&
    text(target.session) &&
    (target.owner === undefined || text(target.owner))
  )
}

function sameDispatcher(a: Dispatcher | undefined, b: Dispatcher) {
  return a?.pid === b.pid && a.session === b.session && a.owner === b.owner
}

// A grant binds the launch's own session; a pre-0.19.0 launch without owner, its exact instance.
function validGrant(launch: Dispatcher | undefined, grant: SessionGrant) {
  if (!launch || !validDispatcher(launch) || !Number.isSafeInteger(grant.id) || grant.id < 1) return false
  if (!grant.target) return true
  return (
    validDispatcher(grant.target) &&
    (launch.owner !== undefined
      ? launch.owner === grant.target.owner
      : launch.pid === grant.target.pid && launch.session === grant.target.session)
  )
}

// A session grant opted in one stream at launch; it never reaches legacy, existing or excluded work.
function grantApplies(r: Review, grant: SessionGrant) {
  return r.autonomy ? sessionGrant(r, grant) : grant.autonomy === undefined
}

// The session mandate this review was frozen under, unless a PR override masks it: an exclusion, or
// a per-PR grant written before 0.19.0, keeps the PR with the operator. Work never opted in, legacy
// block grants included, has no delegated authority.
function effectiveGrant(r: Review, resolveMandate?: ResolveMandate) {
  if (!r.autonomy || r.binding.delegation || !r.launch) return undefined
  const grant = resolveMandate?.(r.launch)
  return grant && validGrant(r.launch, grant) && sessionGrant(r, grant) ? grant : undefined
}

// A plan fails when a later head applying it is matched against the review that proposed it.
// Only these direct witnesses establish a failed attempt.
async function repeatsFailedPlan(reviews: Map<number, Review>, review: Review, decision: Decision, compare: Compare) {
  const proposed = normalized(planOf(decision))
  const failures: Prior[] = []
  for (const prior of reviews.values()) {
    if (prior.stream !== review.stream || !prior.attempt || normalized(planOf(prior.attempt.decision)) !== proposed)
      continue
    if (!review.matches?.length || !prior.failedFindings) continue
    const failed = prior.failedFindings
    if (prior === review || review.matches?.some((m) => m.review === prior.id && failed.includes(m.previous)))
      return true
    failures.push({
      review: prior.id,
      pr: prior.pr,
      sha: prior.sha,
      findings: failed.map((index) => prior.findings[index]),
    })
  }
  if (!failures.length) return false
  const current = review.matches?.map((m) => review.findings[m.current]) ?? []
  return (await compare(current, failures)).length > 0
}

const decisionFields = ['kind', 'problem', 'action', 'cost', 'check']

function validateDecision(d: Decision) {
  if (
    !d ||
    typeof d !== 'object' ||
    Object.keys(d).some((key) => !decisionFields.includes(key)) ||
    !['technical', 'scope', 'criteria', 'risk'].includes(d.kind) ||
    ![d.problem, d.action, d.cost, d.check].every((value) => text(value))
  )
    throw new Error(
      'Submit exactly kind (technical, scope, criteria or risk), problem, action, cost and check, each one short sentence',
    )
}

function validateCandidate(c: Candidate, all: Review[]) {
  if (
    !/^[\w][\w.:/-]{0,99}$/.test(c.stream) ||
    !Number.isSafeInteger(c.pr) ||
    c.pr < 1 ||
    !Object.hasOwn(limit, c.tier)
  )
    throw new Error('Use a stable workstream key, a positive PR number and its original S/M/L tier')
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(c.sha)) throw new Error('Pin the full reviewed commit SHA')
  if (c.budget !== undefined && !['strict', 'bounded'].includes(c.budget)) throw new Error('Invalid review budget')
  if (c.coordinator !== undefined && (!Number.isSafeInteger(c.coordinator) || c.coordinator < 1))
    throw new Error('Coordinator must be a positive process ID')
  if (c.launch !== undefined && !validDispatcher(c.launch)) throw new Error('Invalid review launch dispatcher')
  const previous = all.filter((x) => x.pr === c.pr)
  if (
    c.integrationParent !== undefined &&
    (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(c.integrationParent) ||
      !previous.some((x) => x.sha === c.integrationParent && x.verdict === 'approve'))
  )
    throw new Error('Integration parent must be an approved SHA on this PR')
  if (previous.some((x) => held(x))) throw new Error('This PR already has a pending review in another worktree')
  if (
    previous.some(
      (x) => x.stream !== c.stream || x.tier !== c.tier || (c.budget !== undefined && x.budget !== c.budget),
    )
  )
    throw new Error('Cannot change a PR’s workstream or budget')
  if (
    previous.some(
      (x) =>
        (c.coordinator !== undefined && x.coordinator !== c.coordinator) ||
        (c.coordinatorSession !== undefined && x.coordinatorSession !== c.coordinatorSession),
    )
  )
    throw new Error('Cannot change a PR’s coordinator')
  if (previous.some((x) => x.sha === c.sha && (x.verdict || !x.operator)))
    throw new Error('Already reviewed: consolidate all axes once per PR and SHA')
  if (c.from !== undefined && (c.from === c.pr || !all.some((x) => x.pr === c.from && x.stream === c.stream)))
    throw new Error('Link a known predecessor PR from the same workstream')
  if (c.prerequisite && (!c.from || previous.length || c.appliedDecision !== undefined))
    throw new Error('A prerequisite is a new linked PR without an applied decision')
  if (c.appliedDecision !== undefined && !receipt(all, c))
    throw new Error('Applied decision is not an authorized correction on this PR or its predecessor')
  // An opted-in stream cannot be continued through an unlinked PR or by another dispatcher, and
  // a head cannot name an older plan to skip the latest one. An omitted receipt is allowed but
  // sends every later plan of the cycle to the operator (see `unreceipted`).
  const base = previous.at(-1) ?? (c.from !== undefined ? all.findLast((x) => x.pr === c.from) : undefined)
  if (!previous.length && all.some((x) => x.stream === c.stream && x.autonomy)) {
    // Any linked successor is allowed, including a strict chain; only a bounded continuation
    // of an opted-in predecessor must come from its original dispatcher. A standalone stream is
    // continued only by its own session, never by a dispatched worker of the same lineage.
    if (!base) throw new Error('Link the predecessor PR of an opted-in stream')
    if (
      base.autonomy &&
      c.budget === 'bounded' &&
      !isExcluded(base) &&
      (!c.launch || !sameLineage(base.launch, c.launch) || (base.autonomy.standalone && c.coordinator !== undefined))
    )
      throw new Error('An opted-in stream continues only from its original dispatcher')
    // A parallel split can implement a plan from an earlier head. No phase
    // of the current predecessor proves what code was carried over.
    if (c.appliedDecision === undefined && !c.prerequisite)
      throw new Error(
        'Linked PR: name the correction in appliedDecision, or set prerequisite: true if none was applied',
      )
  }
  if (
    previous.length &&
    base?.autonomy &&
    c.appliedDecision !== undefined &&
    base.decisionId !== undefined &&
    c.appliedDecision !== base.decisionId
  )
    throw new Error('Name the latest plan of this PR, not an earlier one')
}

function previousBlockers(r: Review, all: Review[]): Prior[] {
  const history: Prior[] = []
  for (const other of all) {
    if (
      other.stream === r.stream &&
      other.sha !== r.sha &&
      other.verdict === 'block' &&
      other.verdictId !== undefined &&
      r.verdictId !== undefined &&
      other.verdictId < r.verdictId
    )
      history.push({ review: other.id, pr: other.pr, sha: other.sha, findings: other.findings })
  }
  return history.sort((a, b) => Number(b.pr === r.pr) - Number(a.pr === r.pr) || b.review - a.review)
}

// Live, `grant` is the session mandate (effectiveGrant); on replay, the grant the event recorded,
// which may predate 0.19.0. An opted-in stream is decided only through its own session grant.
function authority(r: Review, grant: SessionGrant | undefined): 'operator' | 'coordinator' {
  if (r.arbitration?.actor === 'operator') return 'operator'
  if (r.autonomy && !sessionGrant(r, grant)) return 'operator'
  return grant?.target && r.decision && !changesMandate(r.decision) ? 'coordinator' : 'operator'
}

// A delegate can send an unsupported risk claim back for a different, in-mandate
// plan. This never grants authority to accept exposure or start editing.
function reviewRiskOnly(r: Review, grant: SessionGrant | undefined) {
  return !!grant?.target && !!r.decision && mandateKind(r.decision) === 'risk'
}

function analysisRequired(r: Review, grant: SessionGrant | undefined) {
  return (
    phase(r) === 'operator' &&
    authority(r, grant) === 'coordinator' &&
    (r.binding.arbitrations?.length ?? 0) >= 2 &&
    r.arbitrationId === r.decisionId &&
    r.analysisReplyId !== r.decisionId
  )
}

function canCoordinate(r: Review, action: string | undefined, grant: SessionGrant | undefined) {
  if (reviewRiskOnly(r, grant)) return action === 'revise'
  return (
    authority(r, grant) === 'coordinator' &&
    (action === 'confirm' || action === 'revise' || action === 'stop' || action === 'analyze')
  )
}

export type PendingReview = {
  tree: string
  stream: string
  budget: 'strict' | 'bounded'
  findings: Finding[]
  pr: number
  sha: string
  review: number
  decisionId: number
  at: number
  tier: Candidate['tier']
  blocks: number
  limit: number
  authority: 'operator' | 'coordinator'
  reviewRiskOnly: boolean
  decision: StoredDecision
  autonomy?: Candidate['autonomy']
  arbitration?: Arbitration
  coordinator?: number
  coordinatorSession?: string
  coordinatorOwner?: string
  delegationId?: number
  arbitrationCount: number
  arbitrationChain: boolean
  analysisRequired: boolean
  previousArbitration?: { review: number; decisionId: number; plan: string }
  exitGate: boolean
  repository?: string
  checkout?: string
}

export type ProposalKey = Pick<PendingReview, 'tree' | 'review' | 'sha' | 'decisionId'>

function toPending(r: Review, resolveMandate?: ResolveMandate, settled = false): PendingReview | undefined {
  if (
    (phase(r) !== 'operator' && !settled) ||
    r.decision === undefined ||
    r.decisionId === undefined ||
    r.decisionAt === undefined
  )
    return undefined
  const grant = effectiveGrant(r, resolveMandate)
  return {
    tree: r.tree,
    stream: r.stream,
    budget: r.budget ?? 'strict',
    findings: r.findings,
    pr: r.pr,
    sha: r.sha,
    review: r.id,
    decisionId: r.decisionId,
    at: r.decisionAt,
    tier: r.tier,
    blocks: r.blocks,
    limit: limit[r.tier],
    authority: authority(r, grant),
    reviewRiskOnly: reviewRiskOnly(r, grant),
    decision: r.decision,
    ...(r.autonomy && { autonomy: r.autonomy }),
    ...(r.arbitration && { arbitration: r.arbitration }),
    coordinator: grant ? grant.target?.pid : r.coordinator,
    coordinatorSession: grant ? grant.target?.session : r.coordinatorSession,
    coordinatorOwner: grant?.target?.owner,
    delegationId: grant?.target ? grant.id : undefined,
    arbitrationCount: r.binding.arbitrations?.length ?? 0,
    arbitrationChain: (r.binding.arbitrations?.length ?? 0) >= 2,
    analysisRequired: analysisRequired(r, grant),
    previousArbitration: r.binding.arbitrations?.findLast((item) => item.decisionId !== r.arbitrationId),
    exitGate: exitGate(r),
    ...(r.repository !== undefined && { repository: r.repository }),
    ...(r.checkout !== undefined && { checkout: r.checkout }),
  }
}

// A scoped journal has no repository. A mixed physical journal names one on every entry.
function byRepository(entries: Entry[]): Entry[][] {
  if (!entries.some((entry) => entry.repository !== undefined)) return [entries]
  const groups = new Map<string, Entry[]>()
  for (const entry of entries) {
    const key = entry.repository ?? ''
    const group = groups.get(key)
    if (group) group.push(entry)
    else groups.set(key, [entry])
  }
  return [...groups.values()]
}

function pendingIn(
  entries: Entry[],
  resolveMandate?: ResolveMandate,
  onConfirmation?: (item: Confirmation, tree: string, review: number) => void,
): PendingReview[] {
  const reviews = new Map<number, Review>()
  for (const entry of entries) apply(reviews, entry)
  const pending: PendingReview[] = []
  for (const r of reviews.values()) {
    const item = toPending(r, resolveMandate)
    if (item) pending.push(item)
    if (onConfirmation && r.confirmations) for (const settled of r.confirmations) onConfirmation(settled, r.tree, r.id)
  }
  return pending
}

export function pendingReviews(
  entries: Entry[],
  resolveMandate?: ResolveMandate,
  onConfirmation?: (item: Confirmation, tree: string, review: number) => void,
): PendingReview[] {
  const parts = byRepository(entries)
  if (parts.length === 1) return pendingIn(parts[0], resolveMandate, onConfirmation)
  const pending: PendingReview[] = []
  const callbacks: { id: number; item: Confirmation; tree: string; review: number }[] = []
  for (const part of parts) {
    pending.push(
      ...pendingIn(
        part,
        resolveMandate,
        onConfirmation &&
          ((item, tree, review) => {
            callbacks.push({ id: item.id, item, tree, review })
          }),
      ),
    )
  }
  callbacks.sort((a, b) => a.id - b.id)
  for (const row of callbacks) onConfirmation?.(row.item, row.tree, row.review)
  pending.sort((a, b) => a.review - b.review)
  return pending
}

export type DecisionOutcome =
  | 'pending'
  | 'confirmed'
  | 'kept'
  | 'stopped'
  | 'revised'
  | 'analyzed'
  | 'withdrawn'
  | 'replaced'
export type Proposal = PendingReview & {
  outcome: DecisionOutcome
  responder?: 'operator' | 'coordinator' | 'independent'
  feedback?: string
  answeredAt?: number
  exit?: ExitChoice
}

const operatorOutcome = { confirm: 'confirmed', keep: 'kept', revise: 'revised', stop: 'stopped' } as const
const coordinatorOutcome = { confirm: 'confirmed', revise: 'revised', stop: 'stopped', analyze: 'analyzed' } as const

// One replay yields every proposal that reached the operator phase, in journal order. Only a
// reply to the proposal still current on its review answers it; later replies never reopen it.
function proposalHistoryIn(entries: Entry[]): Proposal[] {
  const reviews = new Map<number, Review>()
  const open = new Map<number, Proposal>()
  const history: Proposal[] = []
  for (const entry of entries) {
    const { event, at } = entry
    const before = event.kind === 'begin' ? undefined : reviews.get(event.review)
    const target = before && samePlace(before, entry) ? open.get(before.id) : undefined
    const answers = target !== undefined && before?.decisionId === target.decisionId
    apply(reviews, entry)
    if (event.kind === 'begin') continue
    const close = (
      outcome: DecisionOutcome,
      responder?: 'operator' | 'coordinator' | 'independent',
      feedback?: string,
      exit?: ExitChoice,
    ) => {
      if (!target) return
      target.outcome = outcome
      target.responder = responder
      target.feedback = feedback
      target.answeredAt = at
      if (exit) target.exit = exit
      open.delete(target.review)
    }
    switch (event.kind) {
      case 'decision': {
        close('replaced')
        const r = reviews.get(event.review)
        const proposal = r && toPending(r)
        if (r && !proposal && r.arbitration?.actor === 'independent') {
          // An autonomous outcome never waits for a human, but stays visible in the history.
          const settled = toPending(r, undefined, true)
          if (settled)
            history.push({
              ...settled,
              outcome: 'confirmed',
              responder: 'independent',
              feedback: r.arbitration.reason,
              answeredAt: at,
            })
        }
        if (proposal) {
          const item: Proposal = { ...proposal, outcome: 'pending' }
          history.push(item)
          open.set(proposal.review, item)
        }
        break
      }
      case 'withdraw':
        if (target?.decisionId === event.decisionId) close('withdrawn')
        break
      case 'operator':
        if (answers) close(operatorOutcome[event.action], 'operator', event.feedback, event.exit)
        break
      case 'coordinator':
        if (answers && target.decisionId === event.decisionId)
          close(event.action ? coordinatorOutcome[event.action] : 'confirmed', 'coordinator', event.feedback)
        break
    }
  }
  return history
}

export function proposalHistory(entries: Entry[]): Proposal[] {
  const parts = byRepository(entries)
  if (parts.length === 1) return proposalHistoryIn(parts[0])
  return parts.flatMap(proposalHistoryIn).sort((a, b) => a.decisionId - b.decisionId)
}

function delegationIn(entries: Entry[], resolveMandate?: ResolveMandate) {
  const reviews = new Map<number, Review>()
  for (const entry of entries) apply(reviews, entry)
  const latest = new Map<number, Review>()
  const first = new Map<number, number>()
  for (const review of reviews.values()) {
    if (!first.has(review.pr)) first.set(review.pr, review.id)
    latest.set(review.pr, review)
  }
  return [...latest.values()].map((r) => {
    const grant = effectiveGrant(r, resolveMandate)
    return {
      firstId: first.get(r.pr) ?? r.id,
      row: {
        pr: r.pr,
        tree: r.tree,
        sha: r.sha,
        review: r.id,
        delegationId: grant?.id,
        delegate: grant?.target?.pid,
        delegateSession: grant?.target?.session,
        delegateOwner: grant?.target?.owner,
        launch: r.launch,
        ...(r.repository !== undefined && { repository: r.repository }),
        ...(r.checkout !== undefined && { checkout: r.checkout }),
      },
    }
  })
}

export function delegationTargets(entries: Entry[], resolveMandate?: ResolveMandate) {
  const parts = byRepository(entries)
  const rows = parts.flatMap((part) => delegationIn(part, resolveMandate))
  if (parts.length === 1) return rows.map((item) => item.row)
  return rows.sort((a, b) => a.firstId - b.firstId).map((item) => item.row)
}

function stats(all: Review[]) {
  const blocks = all.filter((x) => x.verdict === 'block')
  const recurrent = blocks.filter((x) => x.matches?.length)
  return {
    verdicts: all.filter((x) => x.verdict).length,
    blocks: blocks.length,
    recurrences: recurrent.length,
    crossPR: recurrent.filter((x) => x.matches?.some((m) => all.some((y) => y.id === m.review && y.pr !== x.pr)))
      .length,
    diagnoses: all.filter((x) => x.decision || x.withdrawn !== undefined).length,
    operatorConfirmed: all.filter((x) => x.operator === 'confirm').length,
    stopped: all.filter((x) => x.operator === 'stop').length,
    heldToolAttempts: all.filter((x) => x.guarded).length,
  }
}

// Structural checks for one migration preview. Live budget and coordinator-change rules are not reapplied.
function validateBeginLink(event: Extract<ReviewEvent, { kind: 'begin' }>, reviews: Map<number, Review>) {
  if (event.from !== undefined) {
    if (event.from === event.pr) throw new Error(`Predecessor PR ${event.from} is not in this partition`)
    const predecessors = [...reviews.values()].filter((item) => item.pr === event.from)
    if (!predecessors.length) throw new Error(`Predecessor PR ${event.from} is not in this partition`)
    if (!predecessors.some((item) => item.stream === event.stream))
      throw new Error(`Predecessor PR ${event.from} is not in workstream ${event.stream}`)
  }
  if (event.appliedDecision !== undefined && !receipt(reviews.values(), event))
    throw new Error('Applied decision is not an authorized correction on this PR or its predecessor')
  const previous = [...reviews.values()].filter((item) => item.pr === event.pr)
  if (
    event.integrationParent !== undefined &&
    (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(event.integrationParent) ||
      !previous.some((item) => item.sha === event.integrationParent && item.verdict === 'approve'))
  )
    throw new Error('Integration parent must be an approved SHA on this PR')
}

function validateMatches(
  review: Review,
  matches: Match[],
  reviews: Map<number, Review>,
  elsewhere: ReadonlySet<number>,
) {
  for (const match of matches) {
    const prior = reviews.get(match.review)
    // A comparison recorded against another repository in this plan stays evidence.
    // It does not pull that review into this partition.
    if (!prior) {
      if (elsewhere.has(match.review)) continue
      throw new Error(`Match on review ${review.id} does not reference a prior blocker in this partition`)
    }
    if (
      prior.stream !== review.stream ||
      prior.verdict !== 'block' ||
      prior.verdictId === undefined ||
      review.verdictId === undefined ||
      prior.verdictId >= review.verdictId ||
      prior.sha === review.sha ||
      match.current < 0 ||
      match.current >= review.findings.length ||
      match.previous < 0 ||
      match.previous >= prior.findings.length
    )
      throw new Error(`Match on review ${review.id} does not reference a prior blocker in this partition`)
  }
}

export function validatePartition(entries: Entry[], assignedElsewhere: readonly number[] = []) {
  if (new Set(entries.map((entry) => entry.repository ?? '')).size > 1)
    throw new Error('Migration preview must be a single repository partition')
  const reviews = new Map<number, Review>()
  const decisions = new Set<number>()
  const elsewhere = new Set(assignedElsewhere)
  for (const entry of entries) {
    const cited =
      entry.event.kind === 'begin'
        ? entry.event.appliedDecision
        : entry.event.kind === 'withdraw' || entry.event.kind === 'coordinator'
          ? entry.event.decisionId
          : undefined
    if (cited !== undefined && !decisions.has(cited)) throw new Error(`Decision ${cited} is not in this partition`)
    if (entry.event.kind === 'begin') validateBeginLink(entry.event, reviews)
    apply(reviews, entry)
    if (entry.event.kind === 'decision') decisions.add(entry.id)
    if (entry.event.kind === 'compared') {
      const review = reviews.get(entry.event.review)
      if (!review) throw new Error('Review journal contains an unbound transition')
      validateMatches(review, entry.event.matches, reviews, elsewhere)
    }
  }
  for (const review of reviews.values()) {
    if (review.checkout === 'unbound' && held(review))
      throw new Error(`Held review ${review.id} needs an explicit original checkout`)
  }
}

export class ReviewLoop {
  private reviews = new Map<number, Review>()
  private version = 0
  private latest?: Review

  constructor(
    private readonly journal: Journal,
    private readonly tree: string,
    private readonly resolveMandate?: ResolveMandate,
    private readonly reachable?: (target: Dispatcher) => boolean,
    private readonly checkout?: string,
    private readonly paused?: { prs: ReadonlySet<number>; streams: ReadonlySet<string> },
  ) {}

  private refuseDeferred(action: Extract<Action, { kind: 'begin' }>) {
    const paused = this.paused
    if (!paused) return
    if (paused.prs.has(action.pr))
      throw new Error(`PR ${action.pr} is deferred; consolidate that journal before reusing it`)
    if (paused.streams.has(action.stream))
      throw new Error(`Workstream ${action.stream} is deferred; consolidate that journal before reusing it`)
    if (action.from !== undefined && paused.prs.has(action.from))
      throw new Error(`Predecessor PR ${action.from} is deferred; consolidate that journal before reusing it`)
  }

  private owns(r: Review) {
    if (this.checkout !== undefined) return r.checkout === this.checkout
    return r.checkout === undefined && r.tree === this.tree
  }

  private current() {
    if (this.journal.lastId() !== this.version) {
      const entries = this.journal.read()
      this.reviews.clear()
      for (const entry of entries) apply(this.reviews, entry)
      this.version = entries.at(-1)?.id ?? 0
      this.latest = undefined
      for (const r of this.reviews.values()) if (this.owns(r)) this.latest = r
    }
    return this.latest
  }

  private record(event: ReviewEvent) {
    const bound = event.kind === 'begin' ? undefined : this.reviews.get(event.review)
    const entry = this.journal.append(this.version, bound?.tree ?? this.tree, event)
    apply(this.reviews, entry)
    if (event.kind === 'begin') this.latest = this.reviews.get(entry.id)
    this.version = entry.id
  }

  // Another worktree may have opened a newer head of the same PR since this review began.
  private superseded(r: Review) {
    for (const x of this.reviews.values()) if (x.pr === r.pr && x.id > r.id) return true
    return false
  }

  hasStream(stream: string): boolean {
    this.current()
    return [...this.reviews.values()].some((r) => r.stream === stream)
  }

  private pending(id: number) {
    const r = this.current()
    if (!r || r.id !== id || !held(r)) throw new Error('Not the active review. Check review_loop status.')
    return r
  }

  hasPR(pr: number): boolean {
    this.current()
    return [...this.reviews.values()].some((r) => r.pr === pr)
  }

  approved(pr: number, sha: string): boolean {
    this.current()
    for (const r of this.reviews.values()) {
      if (r.pr === pr && r.sha === sha && r.verdict === 'approve') return true
    }
    return false
  }

  gate(tool?: string) {
    const r = this.current()
    if (!r || !held(r)) return undefined
    if (tool && !r.guarded) this.record({ kind: 'guard', review: r.id, tool })
    return { review: r.id, phase: phase(r), pr: r.pr, sha: r.sha, decisionId: r.decisionId } as const
  }

  legacyProposal() {
    const r = this.current()
    if (!r || r.operator === 'stop') return
    const returned = r.operator === 'keep' || r.operator === 'revise'
    const decision = returned ? r.rejected?.decision : r.decision
    const decisionId = returned ? r.rejected?.id : r.decisionId
    if (!decision || !('changesScope' in decision) || decisionId === undefined) return
    return { tree: this.tree, sha: r.sha, review: r.id, decisionId, decision }
  }

  status() {
    return this.snapshot(this.current())
  }

  // A prerequisite can finish before its parent. Each PR has its own delivery
  // cycle; only an explicit receipt imports a predecessor's confirmation.
  delivery(review: number) {
    this.current()
    const end = this.reviews.get(review)
    if (end?.verdict !== 'approve' || !end.verdictId) return []
    let start = 0
    for (const r of this.reviews.values()) {
      if (r.pr !== end.pr) continue
      const boundary = r.verdict === 'approve' ? r.verdictId : r.stopId
      if (boundary && boundary < end.verdictId && boundary > start) start = boundary
    }
    const decisions = new Map<number, Confirmation>()
    for (const r of this.reviews.values()) {
      if (r.id >= end.verdictId) break
      if (r.pr !== end.pr) continue
      if (r.confirmations)
        for (const item of r.confirmations)
          if (item.id > start && item.id < end.verdictId) decisions.set(item.decisionId, item)
      if (r.id <= start || !r.from || !r.attempt || r.appliedDecision !== r.attempt.decisionId) continue
      const source = this.reviews.get(r.attempt.review)
      if (source?.pr !== r.from) continue
      const carried = source.confirmations?.find((item) => item.decisionId === r.appliedDecision)
      if (carried) decisions.set(carried.decisionId, carried)
    }
    return [...decisions.values()].sort((a, b) => a.id - b.id)
  }

  private snapshot(r: Review | undefined) {
    const all = [...this.reviews.values()]
    const bindings = new Map(all.map((x) => [x.pr, { pr: x.pr, stream: x.stream, tier: x.tier }]))
    const base = { stats: stats(all), bindings: [...bindings.values()] }
    if (!r) return { ...base, phase: 'idle' as const }
    const previous = all.findLast(
      (x) => x.stream === r.stream && x.id !== r.id && x.decision && phase(x) === 'correction',
    )
    const grant = effectiveGrant(r, this.resolveMandate)
    const stale =
      phase(r) === 'operator' &&
      !!grant?.target &&
      !!this.reachable &&
      !this.reachable(grant.target) &&
      (authority(r, grant) === 'coordinator' || reviewRiskOnly(r, grant))
    return {
      ...base,
      phase: phase(r),
      tree: this.tree,
      review: r.id,
      pr: r.pr,
      stream: r.stream,
      from: r.from,
      sha: r.sha,
      tier: r.tier,
      budget: r.budget ?? 'strict',
      coordinator: grant ? grant.target?.pid : r.coordinator,
      delegationId: grant?.target ? grant.id : undefined,
      coordinatorConfirmed: r.coordinatorConfirmed,
      coordinatorAction: r.coordinatorAction,
      coordinatorFeedback: r.coordinatorFeedback,
      integrationParent: r.integrationParent,
      cause:
        r.matches === undefined
          ? undefined
          : r.matches.length
            ? ('recurrence' as const)
            : r.integrationParent
              ? ('integration' as const)
              : ('new' as const),
      authority: stale ? ('operator' as const) : authority(r, grant),
      reviewRiskOnly: !stale && phase(r) === 'operator' && reviewRiskOnly(r, grant),
      reactivationRequired: stale ? (true as const) : undefined,
      decisionAt: r.decisionAt,
      blocks: r.blocks,
      limit: limit[r.tier],
      verdict: r.verdict,
      findings: r.findings,
      matches: r.matches?.map((m) => {
        const anchor = this.reviews.get(m.review)
        return { ...m, pr: anchor?.pr, sha: anchor?.sha, finding: anchor?.findings[m.previous] }
      }),
      decision: r.decision,
      decisionId: r.decisionId,
      autonomy: r.autonomy,
      arbitration: r.arbitration,
      withdrawn: r.withdrawn,
      rejectedDecisionId: r.rejected?.id,
      originalMandateOnly: originalMandateOnly(r) || undefined,
      analyzedDecisionId: r.analyzed?.id,
      analyzedDecision: r.analyzed?.decision,
      arbitrationCount: r.binding.arbitrations?.length ?? 0,
      arbitrationChain: (r.binding.arbitrations?.length ?? 0) >= 2,
      analysisRequired: !stale && analysisRequired(r, grant),
      previousArbitration: r.binding.arbitrations?.findLast((item) => item.decisionId !== r.arbitrationId),
      operator: r.operator,
      operatorFeedback: r.operatorFeedback,
      operatorExit: r.operatorExit,
      exitGate: exitGate(r),
      priorDecision: previous?.decision,
    } as const
  }

  withdraw(key: ProposalKey, owns: (decision: StoredDecision) => boolean) {
    const r = this.pending(key.review)
    // The recorded tree stays on the review. A moved checkout's status names its current tree.
    if (
      (key.tree !== r.tree && !(this.owns(r) && key.tree === this.tree)) ||
      r.sha !== key.sha ||
      r.decisionId !== key.decisionId ||
      phase(r) !== 'operator' ||
      !r.decision ||
      !changesMandate(r.decision)
    )
      throw new Error('No matching pending mandate change in this worktree')
    if (!owns(r.decision)) throw new Error('Only the original proposing session can withdraw this exception')
    this.record({ kind: 'withdraw', review: r.id, decisionId: key.decisionId })
    return this.status()
  }

  operator(
    review: number,
    action: NonNullable<Review['operator']>,
    decisionId: number | undefined,
    feedback?: string,
    exit?: ExitChoice,
  ) {
    const r = this.pending(review)
    if (r.decisionId !== decisionId) throw new Error('The active proposal has changed')
    if (action !== 'stop' && phase(r) !== 'operator') throw new Error('No operator decision is pending')
    if (feedback !== undefined) {
      if (typeof feedback !== 'string' || !text(feedback.trim())) throw new Error('Invalid operator feedback')
      feedback = feedback.trim()
    }
    const gate = exitGate(r) && r.decision !== undefined && !changesMandate(r.decision)
    if (exit !== undefined) {
      if (exit !== 'ship' && exit !== 'simplify' && exit !== 'stop') throw new Error('Invalid exit choice')
      if (exit === 'stop' ? action !== 'stop' : action !== 'confirm')
        throw new Error('Exit choice does not match the operator action')
      if (!gate) throw new Error('No exit gate is open')
      if (exit === 'simplify' && r.decision && !cutsBranch(r.decision))
        throw new Error('Simplify needs a plan that removes or splits the churning branch')
      if (exit === 'ship' && !shippable(r.findings))
        throw new Error(
          'Ship needs every open finding classified Cat B; a Cat A or unclassified finding stays blocking',
        )
    }
    if (action === 'keep' && (!r.decision || !changesMandate(r.decision)))
      throw new Error('No change of mandate is proposed')
    if (action === 'revise' && feedback === undefined) throw new Error('A revision requires operator feedback')
    this.record({
      kind: 'operator',
      review,
      action,
      ...(feedback !== undefined && { feedback }),
      ...(exit && { exit }),
    })
    return this.status()
  }

  // Exclude this PR, and the PRs linked after it, from the session mandate. Nothing restores it.
  exclude(pr: number, review: number, expectedDelegationId: number) {
    this.current()
    const r = [...this.reviews.values()].findLast((item) => item.pr === pr)
    const grant = r && effectiveGrant(r, this.resolveMandate)
    if (!r || r.id !== review || !this.owns(r) || !grant?.target || grant.id !== expectedDelegationId)
      throw new Error('Delegation target changed; check the latest PR review')
    this.record({
      kind: 'delegation',
      review,
      pr,
      expectedDelegationId,
      blockGrant: { id: grant.id, target: grant.target, autonomy: grant.autonomy },
    })
  }

  coordinate(
    review: number,
    decisionId: number,
    coordinator: number,
    sessionFingerprint: string | undefined,
    action: 'confirm' | 'revise' | 'stop' | 'analyze',
    feedback?: string,
  ) {
    const r = this.pending(review)
    const grant = effectiveGrant(r, this.resolveMandate)
    // Every coordinator answer goes through the live session mandate and carries its justification.
    if (
      phase(r) !== 'operator' ||
      this.superseded(r) ||
      !grant?.target ||
      !canCoordinate(r, action, grant) ||
      r.decisionId !== decisionId ||
      grant.target.pid !== coordinator ||
      grant.target.session !== sessionFingerprint ||
      !text(feedback)
    )
      throw new Error('No matching coordinator proposal is pending')
    this.record({
      kind: 'coordinator',
      review,
      decisionId,
      coordinator,
      delegationId: grant.id,
      blockGrant: { id: grant.id, target: grant.target, autonomy: grant.autonomy },
      session: grant.target.session,
      action,
      feedback: feedback.trim(),
    })
    return this.status()
  }

  // Candidate metadata is host-only: build the event from known fields and freeze autonomy
  // only for a new bounded stream that matches the live session grant.
  private beginEvent(c: Candidate, known: boolean): Candidate {
    // A new bounded stream freezes the live opt-in; a supervised continuation re-proves it for
    // the same epoch. A standalone continuation needs no grant (its owner is the lineage).
    const autonomy =
      validAutonomy(c.autonomy) &&
      c.budget === 'bounded' &&
      c.launch !== undefined &&
      (!known || !c.autonomy.standalone)
        ? (() => {
            const grant = this.resolveMandate?.(c.launch)
            return grant?.target && validGrant(c.launch, grant) && grant.autonomy === c.autonomy.id
              ? { id: c.autonomy.id, standalone: c.autonomy.standalone }
              : undefined
          })()
        : undefined
    return {
      stream: c.stream,
      pr: c.pr,
      sha: c.sha,
      tier: c.tier,
      ...(c.from !== undefined && { from: c.from }),
      ...(c.appliedDecision !== undefined && { appliedDecision: c.appliedDecision }),
      ...(c.prerequisite && { prerequisite: true as const }),
      ...(c.budget !== undefined && { budget: c.budget }),
      ...(c.coordinator !== undefined && { coordinator: c.coordinator }),
      ...(c.coordinatorSession !== undefined && { coordinatorSession: c.coordinatorSession }),
      ...(c.launch !== undefined && { launch: c.launch }),
      ...(c.integrationParent !== undefined && { integrationParent: c.integrationParent }),
      ...(autonomy && { autonomy }),
    }
  }

  // Who may authorize this plan, decided before any correction and never retried automatically.
  // The owner corrects locally within the tier limit; a live coordinator decides structural plans
  // and the single extension; past it the operator chooses the exit.
  private arbitrate(r: Review, grant: SessionGrant | undefined, d: Decision): Arbitration {
    if (changesMandate(d)) return { actor: 'operator', reason: 'The proposal changes risk, criteria or scope' }
    if (!needsDecider(r, d)) return { actor: 'local', reason: 'Local correction within the tier limit' }
    if (exitGate(r)) return { actor: 'operator', reason: 'Past the tier limit and its extension; choose the exit' }
    // A revoked, obsolete or excluded opt-in neither falls back to legacy nor to a launch coordinator.
    if (!grant) return { actor: 'operator', reason: 'The opted-in session authority is no longer live' }
    if (r.autonomy?.standalone || !grant.target)
      return { actor: 'operator', reason: 'No coordinator holds this stream' }
    return { actor: 'coordinator', reason: 'A technical extension awaits its coordinator' }
  }

  async run(action: Action, compare: Compare) {
    if (action.kind === 'status') return this.status()
    if (action.kind === 'begin') {
      this.refuseDeferred(action)
      if (this.gate()) throw new Error('Finish the pending review before opening another')
      const all = [...this.reviews.values()]
      // Decide on the snapshot guarded by append, not the one used to offer consent.
      const known = all.some((x) => x.stream === action.stream)
      const candidate =
        known && action.implicitBudget
          ? { ...action, budget: undefined, launch: undefined, autonomy: undefined }
          : action
      validateCandidate(candidate, all)
      this.record({ kind: 'begin', ...this.beginEvent(candidate, known) })
      return this.status()
    }
    if (action.kind === 'decision') {
      const r = this.current()
      if (!r || r.id !== action.review) throw new Error('Not the active review. Check review_loop status.')
      // A new mandate requires arbitration even on an otherwise routine first correction.
      validateDecision(action.decision)
      const change = changesMandate(action.decision)
      const live = effectiveGrant(r, this.resolveMandate)
      if (r.autonomy && this.superseded(r)) throw new Error('A newer head of this PR exists; use its review')
      // A technical plan inherits the review's minimum level (planLevel); it cannot lower it.
      const currentPhase = phase(r)
      if (currentPhase !== 'diagnosis' && !(currentPhase === 'correction' && change))
        throw new Error('No design decision for this active review')
      if (change && originalMandateOnly(r)) throw new Error('Design a correction within the original mandate')
      if (r.rejectedPlans?.includes(normalized(action.decision.action)))
        throw new Error('The rejected plan requires a different plan')
      const version = this.version
      const repeated = await repeatsFailedPlan(this.reviews, r, action.decision, compare)
      if (version !== this.version) throw new Error('Review state changed during comparison; check status and retry')
      // An opted-in stream hands an exact repeat to the operator instead of rejecting it.
      if (repeated && !r.autonomy)
        throw new Error(
          'This correction plan already failed for a matched finding; propose a materially different plan',
        )
      // An excluded hold is recorded so that replay never mistakes it for a pre-0.18.0 local plan.
      const arbitration = !r.autonomy
        ? r.excluded && needsDecider(r, action.decision)
          ? excludedHold
          : undefined
        : repeated
          ? ({ actor: 'operator', reason: 'This plan already failed for a matched finding' } satisfies Arbitration)
          : this.arbitrate(r, live, action.decision)
      this.record({ kind: 'decision', review: r.id, decision: action.decision, ...(arbitration && { arbitration }) })
      // Ownership follows this append, never a later proposal from a concurrent writer.
      return this.snapshot(r)
    }
    const r = this.pending(action.review)
    if (action.kind === 'verdict') {
      if (phase(r) !== 'reviewing' || action.sha !== r.sha)
        throw new Error('Verdict must match the pending review and pinned SHA')
      const { verdict, findings } = action
      if (
        !['approve', 'block'].includes(verdict) ||
        (verdict === 'block') !== findings.length > 0 ||
        findings.some(
          (f) =>
            ![f.invariant, f.mechanism, f.surface].every((value) => text(value)) ||
            (f.category !== undefined && f.category !== 'A' && f.category !== 'B'),
        )
      )
        throw new Error('Supply complete blocking findings only. Approvals carry none.')
      this.record({ kind: 'verdict', review: r.id, verdict, findings })
      if (verdict === 'approve') return this.status()
    } else if (action.kind !== 'retry' || phase(r) !== 'comparing') throw new Error('No comparison to retry')

    // Persist the blocker first. A provider error or a stale write leaves the gate held.
    const history = previousBlockers(r, [...this.reviews.values()])
    const version = this.version
    const matches = history.length ? await compare(r.findings, history) : []
    if (version !== this.version) throw new Error('Review state changed during comparison; check status and retry')
    this.record({ kind: 'compared', review: r.id, matches })
    return this.status()
  }
}
