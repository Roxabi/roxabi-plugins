import type { Charge, Convergence, Traced } from './convergence.ts'
import { chargeable, converge, decisionLevel, normalized, project } from './convergence.ts'
import type {
  Advice,
  Arbiter,
  Arbitration,
  BlockGrant,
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
  ResolveBlocks,
  ReviewEvent,
  StoredDecision,
} from './types.ts'
import { changesMandate, cutsBranch, decisionLimits, shippable } from './types.ts'

export type { Convergence } from './convergence.ts'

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
  escalations?: { id: number; target: string }[]
  unreceipted?: boolean
  // Revisions inherit technical obligations, not a rejected mandate exception.
  minimumLevel?: 'structural' | 'architecture'
  evidence?: number[]
  // Descends from an explicitly excluded opted-in PR: the operator keeps every decision.
  excluded?: boolean
  analysisReplyId?: number
  analyzed?: { id: number; decision: StoredDecision }
  rejectedPlans?: string[]
  rejected?: { id: number; decision: StoredDecision }
  guarded: boolean
  blocks: number
  delegatedConfirms: number
  attempt?: Traced['attempt']
  charge?: Charge
  stopId?: number
  comparedId?: number
  witnesses?: Match[]
  failedFindings?: number[]
}

const limit = { S: 1, M: 2, L: 3 }
const DELEGATED_TECHNICAL_CONFIRMS_MAX = 1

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
      r.operator === 'keep' ||
      r.coordinatorAction === 'revise' ||
      r.coordinatorAction === 'analyze' ||
      r.withdrawn !== undefined)
  )
    return 'diagnosis'
  if (r.decision && changesMandate(r.decision)) return 'operator'
  if (r.decision && (r.arbitration?.actor === 'operator' || r.arbitration?.actor === 'coordinator')) return 'operator'
  // An independently agreed extension authorizes itself; the tier limit no longer holds it.
  if (r.decision && r.arbitration?.actor === 'independent') return 'correction'
  if (r.decision && r.blocks > limit[r.tier] && (!extension(r) || r.coordinator !== undefined)) return 'operator'
  return 'correction'
}

// The bounded budget's single extension is still within budget: the exit gate opens after it.
function extension(r: Review) {
  return !r.autonomy && !r.excluded && r.budget === 'bounded' && r.blocks === limit[r.tier] + 1 && !r.rejected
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

// Freeze what a new head is meant to correct, on the evidence the decision was made on. Only an
// assessed in-mandate plan at structural level or above, explicitly applied, can consume an attempt.
function freezeCharge(reviews: Map<number, Review>, x: Review | undefined): Charge | undefined {
  const d = x?.decision
  if (!x || !d || x.decisionId === undefined || !('impact' in d) || !d.assessment || changesMandate(d)) return undefined
  const target = normalized(d.invariant)
  const level = decisionLevel(d, project([...reviews.values()], x.stream, x.decisionId).recurs(target))
  return chargeable(level) ? { review: x.id, decisionId: x.decisionId, level, target, plan: d.plan } : undefined
}

function rejectPlan(r: Review) {
  if (r.decision && r.decisionId !== undefined) {
    r.rejected = { id: r.decisionId, decision: r.decision }
    r.rejectedPlans ??= []
    r.rejectedPlans.push(normalized(r.decision.plan))
  }
  r.decision = undefined
  r.decisionId = undefined
  r.decisionAt = undefined
  r.arbitration = undefined
}

function apply(reviews: Map<number, Review>, { id, at, tree, event }: Entry) {
  if (event.kind === 'begin') {
    const { kind: _, ...candidate } = event
    let latest: Review | undefined
    let predecessor: Review | undefined
    for (const prior of reviews.values()) {
      if (prior.pr === candidate.pr) latest = prior
      else if (prior.pr === candidate.from) predecessor = prior
    }
    // Resolve the receipt once, on this journal prefix. Never consult the mutable
    // source review again: a later exception can replace or withdraw its decision.
    const applied = receipt(reviews.values(), candidate)
    const prior = latest ?? predecessor
    const legacy = prior?.decision && !('assessment' in prior.decision && prior.decision.assessment)
    const source = applied ?? (legacy && !candidate.prerequisite ? prior : undefined)
    const budget = latest?.budget ?? candidate.budget ?? 'strict'
    // Exclusion follows the PR and its descendants; it never revives the launch coordinator.
    const launch = latest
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
      coordinator: latest ? latest.coordinator : candidate.coordinator,
      coordinatorSession: latest ? latest.coordinatorSession : candidate.coordinatorSession,
      launch,
      excluded: excluded || undefined,
      // The head of an opted-in stream that does not apply the plan it follows hides its failure
      // from the convergence evidence, so every later plan in the cycle reaches the operator.
      unreceipted: owesReceipt(latest, applied) || undefined,
      binding: latest?.binding ?? {},
      id,
      tree,
      findings: [],
      guarded: false,
      blocks: 0,
      delegatedConfirms:
        [...reviews.values()].findLast((item) => item.stream === candidate.stream)?.delegatedConfirms ?? 0,
      charge: freezeCharge(reviews, applied),
      attempt:
        source?.decision && source.decisionId !== undefined && source.sha !== candidate.sha && authorizesPlan(source)
          ? { review: source.id, decisionId: source.decisionId, decision: source.decision }
          : undefined,
    })
    return
  }
  const r = reviews.get(event.review)
  if (!r || r.tree !== tree) throw new Error('Review journal contains an unbound transition')
  const setStreamConfirms = (count: number) => {
    for (const item of reviews.values()) if (item.stream === r.stream) item.delegatedConfirms = count
  }
  switch (event.kind) {
    case 'verdict':
      r.verdict = event.verdict
      r.verdictId = id
      r.findings = event.findings
      if (r.verdict === 'block')
        r.blocks = [...reviews.values()].filter((x) => x.pr === r.pr && x.verdict === 'block').length
      else {
        r.binding.arbitrations = []
        setStreamConfirms(0)
      }
      break
    case 'compared':
      r.matches = event.matches
      r.comparedId = id
      r.witnesses = event.additionalWitnesses ? [...event.matches, ...event.additionalWitnesses] : event.matches
      if (!r.charge) markFailures(r, r.witnesses)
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
      r.arbitration = replayArbitration(reviews, r, id, event)
      if (r.arbitration?.actor === 'operator' && !changesMandate(event.decision)) {
        r.escalations ??= []
        r.escalations.push({ id, target: normalized(event.decision.invariant) })
      }
      if ((r.autonomy || r.excluded) && !changesMandate(event.decision)) {
        const all = [...reviews.values()]
        const { level } = decideLevel(all, r, event.decision, id)
        if (level === 'architecture' || level === 'structural') r.minimumLevel = level
        r.evidence = r.arbitration?.actor === 'coordinator' ? [...failedPlans(all, r).keys()] : undefined
      }
      if (phase(r) === 'operator' && !changesMandate(event.decision)) {
        r.binding.arbitrations ??= []
        const requests = r.binding.arbitrations
        const current = { review: r.id, decisionId: id, plan: event.decision.plan }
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
      if (event.action === 'keep') rejectPlan(r)
      if (event.action === 'stop') {
        r.stopId = id
        r.binding.arbitrations = []
        setStreamConfirms(0)
      }
      break
    case 'delegation': {
      const latest = [...reviews.values()].findLast((item) => item.pr === event.pr)
      const inherited =
        event.blockGrant && validBlockGrant(r.launch, event.blockGrant) && grantApplies(r, event.blockGrant)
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
          event.blockGrant && validBlockGrant(r.launch, event.blockGrant) && grantApplies(r, event.blockGrant)
            ? event.blockGrant
            : undefined
        const grant = event.blockGrant ? inherited : r.binding.delegation
        if (
          (event.blockGrant !== undefined && r.binding.delegation !== undefined) ||
          phase(r) !== 'operator' ||
          !canCoordinate(r, event.action, grant, true) ||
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
        if (r.binding.delegation !== undefined || r.autonomy !== undefined)
          throw new Error('Review journal contains an unbound coordinator decision')
        if (event.action === 'analyze') {
          if (
            phase(r) !== 'operator' ||
            !canCoordinate(r, 'analyze', undefined, true) ||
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
        setStreamConfirms(0)
      } else if (event.action === 'confirm' || (event.delegationId === undefined && event.action === undefined)) {
        setStreamConfirms(r.delegatedConfirms + 1)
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

// An integration-only head applies no correction, so it owes no receipt.
function owesReceipt(base: Review | undefined, applied: Review | undefined) {
  const d = base?.decision
  if (!base?.autonomy || !d || !('impact' in d) || !d.assessment || d.impact.kind === 'integration') return false
  return authorizesPlan(base) && applied?.decisionId !== base.decisionId
}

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

function validAdvice(a: Advice | undefined): a is Advice {
  return !!a && (a.verdict === 'agree' || a.verdict === 'escalate') && text(a.reason) && text(a.model)
}

// The level a plan carries and whether it needs a decider: a structural claim or an extension
// beyond the tier limit. Everything else stays a local correction.
function decideLevel(all: Review[], r: Review, d: StoredDecision, upTo: number) {
  const stated = decisionLevel(d, project(all, r.stream, upTo).recurs(normalized(d.invariant)))
  const level = stated === 'tradeoff' || stated === 'architecture' ? stated : (r.minimumLevel ?? stated)
  return { level, needs: r.blocks > limit[r.tier] || level !== 'local' }
}

// Conditions that always reach the operator before any correction, whoever else could decide.
function forcedOperator(all: Review[], r: Review, d: StoredDecision, conv: Convergence | undefined) {
  const now = project(all, r.stream)
  const target = normalized(d.invariant)
  const obligations = new Set([target, ...r.findings.map((f) => normalized(f.invariant))].map((k) => now.root(k)))
  const progress = (x: StoredDecision) =>
    'impact' in x && x.assessment ? normalized(x.assessment.progress) : undefined
  // Only an unresolved escalation on the same obligation taints it; unrelated ones do not.
  if (escalated(all, r, d)) return 'An earlier autonomous assessment of this obligation escalated; the operator decides'
  if (all.some((x) => x.stream === r.stream && x.unreceipted && x.id > now.cutoff))
    return 'A head did not name the plan it follows; the operator decides'
  if (conv?.operatorRequired) return 'Convergence evidence requires the operator'
  for (const attempt of now.firstFailure.values()) {
    const charge = attempt.charge
    if (!charge || !obligations.has(now.root(charge.target))) continue
    if (charge.level === 'architecture') return 'A major redesign already failed on this obligation'
    if (!now.same(charge.target, target)) continue
    const source = attempt.attempt?.decision
    if (source && normalized(source.assumption) === normalized(d.assumption))
      return 'The failed design assumption is unchanged'
    if (source && progress(source) !== undefined && progress(source) === progress(d))
      return 'The reported progress repeats the failed attempt'
  }
  if (!('brief' in d) || d.brief.cause !== 'confirmed') return 'The cause is not confirmed'
}

// An obligation whose autonomous assessment already reached the operator stays with the operator.
function escalated(all: Review[], r: Review, d: StoredDecision) {
  const now = project(all, r.stream)
  const target = normalized(d.invariant)
  return all.some(
    (x) => x.stream === r.stream && x.escalations?.some((e) => e.id > now.cutoff && now.same(e.target, target)),
  )
}

// Every failed attempt, on any obligation the review currently blocks on, in journal order.
function failedPlans(all: Review[], r: Review) {
  const now = project(all, r.stream)
  const obligations = new Set(r.findings.map((f) => now.root(normalized(f.invariant))))
  const plans = new Map<number, string>()
  for (const attempt of all) {
    if (attempt.stream !== r.stream || !attempt.comparedId || attempt.comparedId <= now.cutoff) continue
    if (attempt.charge) {
      if (now.failed(attempt) && obligations.has(now.root(attempt.charge.target)))
        plans.set(attempt.charge.decisionId, attempt.charge.plan)
      continue
    }
    // A failed local correction informs the next assessment without spending
    // a structural attempt. Use the same direct witnesses as plan rejection.
    if (
      !attempt.attempt ||
      !attempt.failedFindings?.some((i) => obligations.has(now.root(normalized(attempt.findings[i].invariant))))
    )
      continue
    const { decisionId, decision } = attempt.attempt
    if (decisionId > now.cutoff) plans.set(decisionId, decision.plan)
  }
  return plans
}

// Evidence that arrived after a coordinator hold was recorded (a late link, a sibling's failure)
// can only move the decision to the operator; it never leaves a stale proposal confirmable.
function outdated(r: Review, reviews: Iterable<Review>) {
  if (!r.autonomy || r.arbitration?.actor !== 'coordinator' || !r.decision || r.decisionId === undefined) return false
  const all = [...reviews]
  // Reconstruct the evidence at proposal time during replay. New failures
  // invalidate an answer even if the numeric threshold has not changed.
  const current = failedPlans(all, r)
  if (current.size !== r.evidence?.length || r.evidence.some((id) => !current.has(id))) return true
  const conv = converge(r, all)
  const { level } = decideLevel(all, r, r.decision, Number.POSITIVE_INFINITY)
  return (
    !!forcedOperator(all, r, r.decision, conv) ||
    (expertNeeded(conv, level) && r.arbitration.advice?.verdict !== 'agree')
  )
}

const expertNeeded = (conv: Convergence | undefined, level: string) =>
  conv ? conv.expertRequired : level === 'architecture'

// Replay never trusts a recorded arbitration beyond what the journal itself proves. Anything it
// cannot prove falls back to the operator; it never widens authority.
function replayArbitration(
  reviews: Map<number, Review>,
  r: Review,
  id: number,
  event: Extract<ReviewEvent, { kind: 'decision' }>,
) {
  const a = event.arbitration
  if (r.excluded && decideLevel([...reviews.values()], r, event.decision, id).needs)
    return {
      actor: 'operator',
      reason: 'The predecessor did not delegate this technical correction',
    } satisfies Arbitration
  if (!r.autonomy) return undefined
  const closed: Arbitration = { actor: 'operator', reason: 'Unverifiable autonomous arbitration' }
  if (a === undefined) {
    // An opted-in plan that needs a decider never proceeds without a recorded arbitration.
    const d = event.decision
    return 'impact' in d && decideLevel([...reviews.values()], r, d, id).needs ? closed : undefined
  }
  if (!['independent', 'coordinator', 'operator', 'local'].includes(a.actor) || !text(a.reason)) return closed
  if (a.advice !== undefined && !validAdvice(a.advice)) return closed
  const clean: Arbitration = { actor: a.actor, reason: a.reason, ...(a.advice && { advice: a.advice }) }
  if (a.actor === 'operator') return clean
  const d = event.decision
  if (!('impact' in d) || changesMandate(d)) return closed
  const all = [...reviews.values()]
  const { level, needs } = decideLevel(all, r, d, id)
  if (a.actor === 'local') return !needs && !a.advice && !escalated(all, r, d) ? clean : closed
  if (!needs || forcedOperator(all, r, d, converge(r, all))) return closed
  const expert = expertNeeded(converge(r, all), level)
  if (a.actor === 'independent') return r.autonomy.standalone && a.advice?.verdict === 'agree' ? clean : closed
  // coordinator
  return !r.autonomy.standalone && (!expert || a.advice?.verdict === 'agree') ? clean : closed
}

function analyzePlan(r: Review) {
  if (!r.decision || r.decisionId === undefined) throw new Error('No decision to analyze')
  r.analyzed = { id: r.decisionId, decision: r.decision }
  r.arbitration = undefined
  r.decision = undefined
  r.decisionId = undefined
  r.decisionAt = undefined
}

function validateAnalysisDecision(decision: StoredDecision) {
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

function validBlockGrant(launch: Dispatcher | undefined, grant: BlockGrant) {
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
function grantApplies(r: Review, grant: BlockGrant) {
  return r.autonomy ? sessionGrant(r, grant) : grant.autonomy === undefined
}

function effectiveGrant(r: Review, resolveBlocks?: ResolveBlocks) {
  if (r.binding.delegation) return { ...r.binding.delegation, scope: 'pr' as const }
  // Only the grant family this review belongs to is consulted, so one never masks the other.
  const grant = r.launch && resolveBlocks?.(r.launch, !!r.autonomy)
  return grant && validBlockGrant(r.launch, grant) && grantApplies(r, grant)
    ? { ...grant, scope: 'blocks' as const }
    : undefined
}

async function repeatsFailedPlan(reviews: Map<number, Review>, review: Review, decision: Decision, compare: Compare) {
  const proposed = normalized(decision.plan)
  const obligation = normalized(decision.invariant)
  // Assessed plans have a validated target; older plans may instead summarize a group of blockers.
  const targeted = review.findings.some((f) => normalized(f.invariant) === obligation)
  const failures: Prior[] = []
  let cycle: ReturnType<typeof project> | undefined
  for (const prior of reviews.values()) {
    if (prior.stream !== review.stream || !prior.attempt || normalized(prior.attempt.decision.plan) !== proposed)
      continue
    // Structural rejection and the expertise threshold must see exactly the same failures,
    // including semantic links learned from a sibling after the attempt was recorded.
    if (prior.charge) {
      cycle ??= project([...reviews.values()], review.stream)
      const { failed, same } = cycle
      const { target } = prior.charge
      if (
        failed(prior) &&
        (targeted ? same(obligation, target) : review.findings.some((f) => same(normalized(f.invariant), target)))
      )
        return true
      continue
    }
    // Legacy plans have no target. Only their direct witnesses establish a failed attempt.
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

// The single witness chosen for display can hide the plan source. Check only those
// findings again against that source, preserving their original indices for replay.
async function additionalWitnesses(r: Review, matches: Match[], history: Prior[], compare: Compare) {
  if (!r.attempt) return
  const source = history.find((prior) => prior.review === r.attempt?.review)
  if (!source) return
  const hidden = matches.filter((match) => match.review !== source.review)
  if (!hidden.length) return
  const direct = await compare(
    hidden.map((match) => r.findings[match.current]),
    [source],
  )
  if (direct.length) return direct.map((match) => ({ ...match, current: hidden[match.current].current }))
}

function validateDecision(d: Decision, requiresDesignReview: boolean) {
  if (
    d.assessment !== undefined &&
    (!['local', 'structural', 'architecture', 'tradeoff'].includes(d.assessment.level) ||
      ![d.assessment.simplification, d.assessment.alternative, d.assessment.progress].every((value) => text(value)))
  )
    throw new Error('Assess the level with a simplification, an alternative and the progress made')
  if (d.assessment?.level === 'tradeoff' && !changesMandate(d))
    throw new Error('A tradeoff assessment requires a change of mandate: scope, criteria or risk impact')
  const assessment = d.designReview
  if (
    (requiresDesignReview && !assessment) ||
    (assessment !== undefined &&
      (!assessment ||
        !['low', 'medium', 'high', 'unknown'].includes(assessment.likelihood) ||
        !text(assessment.basis) ||
        !text(assessment.failedApproach) ||
        normalized(assessment.basis) === normalized(assessment.failedApproach)))
  )
    throw new Error(
      'Assess the likelihood of an architectural flaw, its evidence or uncertainty, and the failed approach separately',
    )
  if (
    ![d.invariant, d.assumption, d.plan].every((value) => text(value)) ||
    new Set([d.invariant, d.assumption, d.plan].map((s) => s.trim())).size !== 3
  )
    throw new Error('Give the violated invariant, invalidated design assumption and concrete plan separately')
  if (!['redesign', 'remove', 'split'].includes(d.choice)) throw new Error('Choose redesign, remove or split')
  if (
    !d.impact ||
    !['technical', 'integration', 'scope', 'criteria', 'risk'].includes(d.impact.kind) ||
    ![d.impact.criterion, d.impact.after, d.impact.why].every((value) => text(value)) ||
    !text(d.impact.before, decisionLimits.before) ||
    (d.unblocks !== undefined && !text(d.unblocks)) ||
    'changesScope' in d
  )
    throw new Error('Provide a complete impact; describe the failure before in at most 120 characters')
  const b = d.brief
  if (
    !b ||
    !text(b.goal, decisionLimits.goal) ||
    !text(b.risk, decisionLimits.risk) ||
    !text(b.level, decisionLimits.level) ||
    !text(b.recommendation, decisionLimits.recommendation) ||
    !text(b.tradeoff, decisionLimits.tradeoff) ||
    ![b.basis, b.evidence, b.check].every((value) => text(value)) ||
    !['low', 'medium', 'high', 'unknown'].includes(b.severity) ||
    !['low', 'medium', 'high', 'unknown'].includes(b.likelihood) ||
    !['confirmed', 'suspected', 'unknown'].includes(b.cause)
  )
    throw new Error(
      'Provide a concise brief: goal, risk, severity, recommendation, tradeoff, likelihood and cause; mark unknowns explicitly',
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
    // of an opted-in predecessor must come from its original dispatcher.
    if (!base) throw new Error('Link the predecessor PR of an opted-in stream')
    if (
      base.autonomy &&
      c.budget === 'bounded' &&
      !isExcluded(base) &&
      (!c.launch || !sameLineage(base.launch, c.launch))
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

function delegatedCapReached(r: Review, grant?: { id: number; autonomy?: number }) {
  // The session opt-in has no single-confirm cap: the engine escalates on evidence instead.
  if (sessionGrant(r, grant)) return false
  return (
    phase(r) === 'operator' &&
    !!r.decision &&
    !changesMandate(r.decision) &&
    r.delegatedConfirms >= DELEGATED_TECHNICAL_CONFIRMS_MAX
  )
}

function authority(r: Review, grant = r.binding.delegation, replay = false): 'operator' | 'coordinator' {
  if (r.arbitration?.actor === 'operator') return 'operator'
  // An opted-in stream is decided only through its own session grant, never a manual or launch one.
  if (r.autonomy && !sessionGrant(r, grant)) return 'operator'
  if (!replay && delegatedCapReached(r, grant)) return 'operator'
  if (grant !== undefined) return grant.target && r.decision && !changesMandate(r.decision) ? 'coordinator' : 'operator'
  return !r.excluded &&
    r.budget === 'bounded' &&
    r.blocks === limit[r.tier] + 1 &&
    r.coordinator !== undefined &&
    r.coordinatorSession !== undefined &&
    !r.rejected &&
    r.decision !== undefined &&
    !changesMandate(r.decision)
    ? 'coordinator'
    : 'operator'
}

// A delegate can send an unsupported risk claim back for a different, in-mandate
// plan. This never grants authority to accept exposure or start editing.
function reviewRiskOnly(r: Review, grant = r.binding.delegation) {
  return !!grant?.target && !!r.decision && 'impact' in r.decision && r.decision.impact.kind === 'risk'
}

function analysisRequired(r: Review, grant = r.binding.delegation) {
  return (
    phase(r) === 'operator' &&
    authority(r, grant) === 'coordinator' &&
    (r.binding.arbitrations?.length ?? 0) >= 2 &&
    r.arbitrationId === r.decisionId &&
    r.analysisReplyId !== r.decisionId
  )
}

function canCoordinate(r: Review, action: string | undefined, grant = r.binding.delegation, replay = false) {
  if (reviewRiskOnly(r, grant)) return action === 'revise'
  if (!replay && delegatedCapReached(r, grant))
    return authority(r, grant, true) === 'coordinator' && !!grant?.target && (action === 'revise' || action === 'stop')
  return (
    authority(r, grant, replay) === 'coordinator' &&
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
  delegatedConfirms: number
  delegatedConfirmLimit: number
  delegatedCapReached: boolean
  authority: 'operator' | 'coordinator'
  reviewRiskOnly: boolean
  decision: StoredDecision
  autonomy?: Candidate['autonomy']
  arbitration?: Arbitration
  coordinator?: number
  coordinatorSession?: string
  coordinatorOwner?: string
  delegationId?: number
  delegationScope?: 'blocks' | 'pr'
  arbitrationCount: number
  arbitrationChain: boolean
  analysisRequired: boolean
  previousArbitration?: { review: number; decisionId: number; plan: string }
  convergence?: Convergence
  exitGate: boolean
}

export type ProposalKey = Pick<PendingReview, 'tree' | 'review' | 'sha' | 'decisionId'>

function toPending(
  r: Review,
  all: Map<number, Review>,
  resolveBlocks?: ResolveBlocks,
  settled = false,
): PendingReview | undefined {
  if (
    (phase(r) !== 'operator' && !settled) ||
    r.decision === undefined ||
    r.decisionId === undefined ||
    r.decisionAt === undefined
  )
    return undefined
  const grant = effectiveGrant(r, resolveBlocks)
  const convergence = converge(r, [...all.values()])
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
    delegatedConfirms: r.delegatedConfirms,
    delegatedConfirmLimit: DELEGATED_TECHNICAL_CONFIRMS_MAX,
    delegatedCapReached: delegatedCapReached(r, grant),
    authority: outdated(r, all.values()) ? 'operator' : authority(r, grant),
    reviewRiskOnly: reviewRiskOnly(r, grant),
    decision: r.decision,
    ...(r.autonomy && { autonomy: r.autonomy }),
    ...(r.arbitration && { arbitration: r.arbitration }),
    coordinator: grant ? grant.target?.pid : r.coordinator,
    coordinatorSession: grant ? grant.target?.session : r.coordinatorSession,
    coordinatorOwner: grant?.target?.owner,
    delegationId: grant?.target ? grant.id : undefined,
    delegationScope: grant?.target ? grant.scope : undefined,
    arbitrationCount: r.binding.arbitrations?.length ?? 0,
    arbitrationChain: (r.binding.arbitrations?.length ?? 0) >= 2,
    analysisRequired: analysisRequired(r, grant),
    previousArbitration: r.binding.arbitrations?.findLast((item) => item.decisionId !== r.arbitrationId),
    exitGate: exitGate(r),
    ...(convergence && { convergence }),
  }
}

export function pendingReviews(
  entries: Entry[],
  resolveBlocks?: ResolveBlocks,
  onConfirmation?: (item: Confirmation, tree: string, review: number) => void,
): PendingReview[] {
  const reviews = new Map<number, Review>()
  for (const entry of entries) apply(reviews, entry)
  const pending: PendingReview[] = []
  for (const r of reviews.values()) {
    const item = toPending(r, reviews, resolveBlocks)
    if (item) pending.push(item)
    if (onConfirmation && r.confirmations) for (const settled of r.confirmations) onConfirmation(settled, r.tree, r.id)
  }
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

const operatorOutcome = { confirm: 'confirmed', keep: 'kept', stop: 'stopped' } as const
const coordinatorOutcome = { confirm: 'confirmed', revise: 'revised', stop: 'stopped', analyze: 'analyzed' } as const

// One replay yields every proposal that reached the operator phase, in journal order. Only a
// reply to the proposal still current on its review answers it; later replies never reopen it.
export function proposalHistory(entries: Entry[]): Proposal[] {
  const reviews = new Map<number, Review>()
  const open = new Map<number, Proposal>()
  const history: Proposal[] = []
  for (const entry of entries) {
    const { event, at } = entry
    const before = event.kind === 'begin' ? undefined : reviews.get(event.review)
    const target = before && before.tree === entry.tree ? open.get(before.id) : undefined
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
        const proposal = r && toPending(r, reviews)
        if (r && !proposal && r.arbitration?.actor === 'independent') {
          // An autonomous outcome never waits for a human, but stays visible in the history.
          const settled = toPending(r, reviews, undefined, true)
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

export function delegationTargets(entries: Entry[], resolveBlocks?: ResolveBlocks) {
  const reviews = new Map<number, Review>()
  for (const entry of entries) apply(reviews, entry)
  const latest = new Map<number, Review>()
  for (const review of reviews.values()) latest.set(review.pr, review)
  return [...latest.values()].map((r) => {
    const grant = effectiveGrant(r, resolveBlocks)
    return {
      pr: r.pr,
      tree: r.tree,
      sha: r.sha,
      review: r.id,
      delegationId: grant?.id,
      delegationScope: grant?.scope,
      delegate: grant?.target?.pid,
      delegateSession: grant?.target?.session,
      delegateOwner: grant?.target?.owner,
      launch: r.launch,
    }
  })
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

export class ReviewLoop {
  private reviews = new Map<number, Review>()
  private version = 0
  private latest?: Review

  constructor(
    private readonly journal: Journal,
    private readonly tree: string,
    private readonly resolveBlocks?: ResolveBlocks,
    private readonly reachable?: (target: Dispatcher) => boolean,
  ) {}

  private current() {
    if (this.journal.lastId() !== this.version) {
      const entries = this.journal.read()
      this.reviews.clear()
      for (const entry of entries) apply(this.reviews, entry)
      this.version = entries.at(-1)?.id ?? 0
      this.latest = undefined
      for (const r of this.reviews.values()) if (r.tree === this.tree) this.latest = r
    }
    return this.latest
  }

  private record(event: ReviewEvent) {
    const entry = this.journal.append(this.version, this.tree, event)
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
    const decision = r.operator === 'keep' ? r.rejected?.decision : r.decision
    const decisionId = r.operator === 'keep' ? r.rejected?.id : r.decisionId
    if (!decision || !('changesScope' in decision) || decisionId === undefined) return
    return { tree: r.tree, sha: r.sha, review: r.id, decisionId, decision }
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
    const grant = effectiveGrant(r, this.resolveBlocks)
    const convergence = converge(r, all)
    const stale =
      phase(r) === 'operator' &&
      !!grant?.target &&
      !!this.reachable &&
      !this.reachable(grant.target) &&
      (authority(r, grant) === 'coordinator' || reviewRiskOnly(r, grant) || delegatedCapReached(r, grant))
    // A bounded launch without grant has nothing to reactivate: its dead dispatcher leaves the operator.
    const lost =
      !stale &&
      phase(r) === 'operator' &&
      !grant &&
      authority(r, grant) === 'coordinator' &&
      r.coordinator !== undefined &&
      r.coordinatorSession !== undefined &&
      !!this.reachable &&
      !this.reachable({ pid: r.coordinator, session: r.coordinatorSession })
    return {
      ...base,
      phase: phase(r),
      tree: r.tree,
      review: r.id,
      pr: r.pr,
      stream: r.stream,
      from: r.from,
      sha: r.sha,
      tier: r.tier,
      budget: r.budget ?? 'strict',
      coordinator: grant ? grant.target?.pid : r.coordinator,
      delegationId: grant?.target ? grant.id : undefined,
      delegationScope: grant?.target ? grant.scope : undefined,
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
      authority: stale || lost || outdated(r, all) ? ('operator' as const) : authority(r, grant),
      reviewRiskOnly: !stale && phase(r) === 'operator' && reviewRiskOnly(r, grant),
      reactivationRequired: stale ? (true as const) : undefined,
      decisionAt: r.decisionAt,
      blocks: r.blocks,
      limit: limit[r.tier],
      delegatedConfirms: r.delegatedConfirms,
      delegatedConfirmLimit: DELEGATED_TECHNICAL_CONFIRMS_MAX,
      delegatedCapReached: delegatedCapReached(r, grant),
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
      analyzedDecisionId: r.analyzed?.id,
      analyzedDecision: r.analyzed?.decision,
      arbitrationCount: r.binding.arbitrations?.length ?? 0,
      arbitrationChain: (r.binding.arbitrations?.length ?? 0) >= 2,
      analysisRequired: !stale && !lost && analysisRequired(r, grant),
      previousArbitration: r.binding.arbitrations?.findLast((item) => item.decisionId !== r.arbitrationId),
      operator: r.operator,
      operatorFeedback: r.operatorFeedback,
      operatorExit: r.operatorExit,
      exitGate: exitGate(r),
      priorDecision: previous?.decision,
      ...(convergence && { convergence }),
    } as const
  }

  withdraw(key: ProposalKey, owns: (decision: StoredDecision) => boolean) {
    const r = this.pending(key.review)
    if (
      r.tree !== key.tree ||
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
    if (action === 'keep' && (!r.decision || (!changesMandate(r.decision) && feedback === undefined)))
      throw new Error('No change of mandate is proposed')
    this.record({
      kind: 'operator',
      review,
      action,
      ...(feedback !== undefined && { feedback }),
      ...(exit && { exit }),
    })
    return this.status()
  }

  setDelegation(
    pr: number,
    review: number,
    expectedDelegationId: number | undefined,
    target?: Dispatcher,
    expectedScope?: 'pr' | 'blocks',
  ) {
    this.current()
    const r = [...this.reviews.values()].findLast((item) => item.pr === pr)
    const grant = r && effectiveGrant(r, this.resolveBlocks)
    if (
      !r ||
      r.id !== review ||
      r.tree !== this.tree ||
      grant?.id !== expectedDelegationId ||
      (expectedScope !== undefined ? grant?.scope !== expectedScope : grant?.scope === 'blocks')
    )
      throw new Error('Delegation target changed; check the latest PR review')
    if (
      (target !== undefined && !validDispatcher(target)) ||
      (target === undefined && !grant?.target) ||
      (target !== undefined && grant?.scope === 'pr' && sameDispatcher(grant.target, target))
    )
      throw new Error('Invalid or already applied delegation')
    const blockGrant =
      grant?.scope === 'blocks'
        ? { id: grant.id, target: grant.target, ...(grant.autonomy !== undefined && { autonomy: grant.autonomy }) }
        : undefined
    this.record({ kind: 'delegation', review, pr, expectedDelegationId, target, blockGrant })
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
    const grant = effectiveGrant(r, this.resolveBlocks)
    if (
      phase(r) !== 'operator' ||
      (r.autonomy && this.superseded(r)) ||
      !canCoordinate(r, action, grant) ||
      r.decisionId !== decisionId ||
      outdated(r, this.reviews.values())
    )
      throw new Error('No matching coordinator proposal is pending')
    if (grant?.target) {
      const { pid, session } = grant.target
      if (pid !== coordinator || session !== sessionFingerprint || !text(feedback))
        throw new Error('No matching coordinator proposal is pending')
      this.record({
        kind: 'coordinator',
        review,
        decisionId,
        coordinator,
        delegationId: grant.id,
        blockGrant:
          grant.scope === 'blocks'
            ? { id: grant.id, target: grant.target, ...(grant.autonomy !== undefined && { autonomy: grant.autonomy }) }
            : undefined,
        session,
        action,
        feedback: feedback.trim(),
      })
    } else {
      if (r.coordinator !== coordinator || r.coordinatorSession !== sessionFingerprint)
        throw new Error('No matching coordinator proposal is pending')
      if (action === 'analyze' && text(feedback)) {
        this.record({
          kind: 'coordinator',
          review,
          decisionId,
          coordinator,
          session: sessionFingerprint,
          action,
          feedback: feedback.trim(),
        })
      } else if (action === 'confirm' && feedback === undefined) {
        this.record({ kind: 'coordinator', review, decisionId, coordinator })
      } else throw new Error('No matching coordinator proposal is pending')
    }
    return this.status()
  }

  // The all-time display witness can mask the current cycle. Compare only the
  // missing obligations; keep the original indices so replay needs no inference.
  private async cycleWitnesses(r: Review, history: Prior[], found: Match[], compare: Compare) {
    const all = [...this.reviews.values()]
    if (!history.length && !all.some((x) => x.stream === r.stream && x.charge)) return []
    const cycle = project(all, r.stream, undefined, { review: r, matches: found })
    const card = (f: Finding): Finding => ({ invariant: f.invariant, surface: '', mechanism: '' })
    const extra: Match[] = []
    const current = (m: Match) => (this.reviews.get(m.review)?.verdictId ?? 0) > cycle.cutoff
    // Compare against a representative of each failed obligation, not the whole
    // history: an exact match to a prior paraphrase would shadow the failed target.
    const targets = new Set<string>()
    const failed: Prior[] = []
    const indices = new Map<number, number>()
    // Unlike display history, the failure index includes the same SHA on a sibling PR.
    // Looking up a receipt does not count another attempt.
    for (const attempt of all) {
      if (attempt.stream !== r.stream || !attempt.charge || !cycle.failed(attempt)) continue
      const target = cycle.root(attempt.charge.target)
      if (targets.has(target)) continue
      const index = attempt.findings.findIndex((f) => cycle.root(normalized(f.invariant)) === target)
      targets.add(target)
      indices.set(attempt.id, index)
      failed.push({ review: attempt.id, pr: attempt.pr, sha: attempt.sha, findings: [card(attempt.findings[index])] })
    }
    if (failed.length) {
      const unresolved = r.findings.flatMap((f, index) =>
        targets.has(cycle.root(normalized(f.invariant))) ? [] : [index],
      )
      if (unresolved.length) {
        const links = await compare(
          unresolved.map((i) => card(r.findings[i])),
          failed,
        )
        for (const m of links) {
          const previous = indices.get(m.review)
          if (m.axis === 'invariant' && previous !== undefined)
            extra.push({ ...m, current: unresolved[m.current], previous })
        }
      }
    }

    // Independently recover ordinary recurrence behind an old or surface-only
    // display witness. A failed checkout plan says nothing about a stock rule.
    const masked = new Set(
      found.filter((m) => !current(m) || (failed.length && m.axis !== 'invariant')).map((m) => m.current),
    )
    if (masked.size) {
      const active = history.filter((p) => (this.reviews.get(p.review)?.verdictId ?? 0) > cycle.cutoff)
      // An inferred identity on the same SHA proves no recurrence. Only skip
      // the ordinary comparison when we already have two distinct commits.
      const linked = extra.length
        ? project(all, r.stream, undefined, { review: r, matches: [...found, ...extra] })
        : cycle
      const missing = [...masked].filter((i) => !linked.recurs(normalized(r.findings[i].invariant)))
      if (active.length && missing.length) {
        const matches = await compare(
          missing.map((i) => card(r.findings[i])),
          active.map((p) => ({ ...p, findings: p.findings.map(card) })),
        )
        for (const m of matches) if (m.axis === 'invariant') extra.push({ ...m, current: missing[m.current] })
      }
    }

    const charge = r.charge
    if (!charge || charge.decisionId <= cycle.cutoff || cycle.failed({ ...r, comparedId: r.id })) return extra
    const source = this.reviews.get(charge.review)
    if (!source) return extra
    const previous = source.findings.findIndex((f) => normalized(f.invariant) === charge.target)
    if (previous < 0 || extra.some((m) => m.review === charge.review && m.previous === previous)) return extra
    const witnesses = await compare(r.findings.map(card), [
      { review: source.id, pr: source.pr, sha: source.sha, findings: [card(source.findings[previous])] },
    ])
    for (const m of witnesses) if (m.axis === 'invariant') extra.push({ ...m, previous })
    return extra
  }

  // The session grant this review is opted in to, if it still holds. Any explicit PR grant,
  // exclusion or revocation overrides it and the review falls back to the operator.
  private live(r: Review) {
    const grant = effectiveGrant(r, this.resolveBlocks)
    return r.autonomy && grant?.scope === 'blocks' && sessionGrant(r, grant) ? grant : undefined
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
            const grant = this.resolveBlocks?.(c.launch, true)
            return grant && validBlockGrant(c.launch, grant) && grant.autonomy === c.autonomy.id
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

  private async advise(
    r: Review,
    d: Decision,
    conv: Convergence | undefined,
    expert: boolean,
    failedPlans: string[],
    arbiter?: Arbiter,
  ) {
    if (!arbiter) return 'No independent advisor is available'
    let advice: Advice
    try {
      advice = await arbiter.assess({
        decision: d,
        findings: r.findings,
        failures: conv?.failures ?? 0,
        ...(failedPlans.length && { failedPlans }),
        ...(conv?.previousPlan !== undefined && { previousPlan: conv.previousPlan }),
        expertRequired: expert,
      })
    } catch {
      return 'The independent advisor failed'
    }
    const reason = typeof advice?.reason === 'string' ? advice.reason.trim().slice(0, 600) : ''
    const model = typeof advice?.model === 'string' ? advice.model.trim().slice(0, 200) : ''
    if ((advice?.verdict !== 'agree' && advice?.verdict !== 'escalate') || !reason || !model)
      return 'The independent advice was inconclusive'
    return { verdict: advice.verdict, reason, model } satisfies Advice
  }

  // Who may authorize this plan. The operator is the answer to anything the engine cannot
  // prove convergent; it is decided before any correction and is never retried automatically.
  private async arbitrate(r: Review, grant: BlockGrant | undefined, d: Decision, arbiter?: Arbiter) {
    const operator = (reason: string, advice?: Advice): Arbitration => ({
      actor: 'operator',
      reason,
      ...(advice && { advice }),
    })
    if (changesMandate(d)) return operator('The proposal changes risk, criteria or scope')
    const all = [...this.reviews.values()]
    const { level, needs } = decideLevel(all, r, d, Number.POSITIVE_INFINITY)
    if (!needs) return { actor: 'local', reason: 'Local correction within the tier limit' } satisfies Arbitration
    // A revoked, obsolete or excluded opt-in neither falls back to legacy nor to a launch coordinator.
    if (!grant) return operator('The opted-in session authority is no longer live')
    const conv = converge({ ...r, decision: d, decisionId: this.version + 1 }, all)
    const forced = forcedOperator(all, r, d, conv)
    if (forced) return operator(forced)
    const standalone = r.autonomy?.standalone === true
    if (!standalone && !grant.target) return operator('No coordinator holds this stream')
    const expert = expertNeeded(conv, level)
    if (!standalone && !expert)
      return { actor: 'coordinator', reason: 'A structural correction awaits its coordinator' } satisfies Arbitration
    const advice = await this.advise(r, d, conv, expert, [...failedPlans(all, r).values()], arbiter)
    if (typeof advice === 'string') return operator(advice)
    if (advice.verdict === 'escalate') return operator(advice.reason, advice)
    return { actor: standalone ? 'independent' : 'coordinator', reason: advice.reason, advice } satisfies Arbitration
  }

  async run(action: Action, compare: Compare, arbiter?: Arbiter) {
    if (action.kind === 'status') return this.status()
    if (action.kind === 'begin') {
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
      validateDecision(action.decision, !!r.matches?.length || r.blocks >= limit[r.tier])
      const change = changesMandate(action.decision)
      if (r.coordinatorAction === 'analyze') validateAnalysisDecision(action.decision)
      const live = this.live(r)
      if (r.autonomy && this.superseded(r)) throw new Error('A newer head of this PR exists; use its review')
      if (!change && r.minimumLevel) {
        const next = action.decision.assessment?.level
        if (!next || next === 'local' || (r.minimumLevel === 'architecture' && next !== 'architecture'))
          throw new Error(`Reassess the technical plan at its original level (${r.minimumLevel}) or higher`)
      }
      if ((r.autonomy || r.excluded) && !action.decision.assessment && (r.matches?.length || r.blocks >= limit[r.tier]))
        throw new Error('An opted-in stream requires an assessment for a recurring or threshold diagnosis')
      if (action.decision.impact.kind === 'integration' && (!r.integrationParent || r.matches?.length !== 0))
        throw new Error('Integration impact requires an approved integration parent and no recurrence matches')
      const currentPhase = phase(r)
      // Before the tier limit a first in-mandate assessed plan may be recorded without
      // replacing any authorization: the phase stays a correction.
      const early =
        currentPhase === 'correction' &&
        !r.decision &&
        !change &&
        action.decision.assessment !== undefined &&
        action.decision.impact.kind === 'technical'
      if (
        currentPhase !== 'diagnosis' &&
        !early &&
        !(currentPhase === 'correction' && (change || action.decision.impact.kind === 'integration'))
      )
        throw new Error('No design decision for this active review')
      // An assessed in-mandate plan targets exactly one blocking obligation, copied verbatim.
      if (
        action.decision.assessment !== undefined &&
        !change &&
        !r.findings.some((f) => normalized(f.invariant) === normalized(action.decision.invariant))
      )
        throw new Error('An assessed plan must name one current blocking invariant verbatim')
      if ((r.operator === 'keep' || r.coordinatorAction === 'revise' || r.withdrawn !== undefined) && change)
        throw new Error('Design a correction within the original mandate')
      if (r.rejectedPlans?.includes(normalized(action.decision.plan)))
        throw new Error('The rejected plan requires a different plan')
      const version = this.version
      const repeated = await repeatsFailedPlan(this.reviews, r, action.decision, compare)
      if (version !== this.version) throw new Error('Review state changed during comparison; check status and retry')
      // An opted-in stream hands an exact repeat to the operator instead of rejecting it.
      if (repeated && !r.autonomy)
        throw new Error(
          'This correction plan already failed for a matched finding; propose a materially different plan',
        )
      const arbitration = !r.autonomy
        ? undefined
        : repeated
          ? ({ actor: 'operator', reason: 'This plan already failed for a matched finding' } satisfies Arbitration)
          : await this.arbitrate(r, live, action.decision, arbiter)
      if (version !== this.version || this.journal.lastId() !== version)
        throw new Error('Review state changed during arbitration; check status and retry')
      const event: ReviewEvent = {
        kind: 'decision',
        review: r.id,
        decision: action.decision,
        ...(arbitration && { arbitration }),
      }
      if (live && arbiter && r.launch && r.autonomy && arbitration?.actor === 'independent') {
        // This decision authorizes edits: the registry re-verifies the dispatcher, the grant and
        // the standalone caller at the append, and the journal still guards the order.
        let recorded = false
        arbiter.guarded(
          r.launch,
          { id: live.id, target: live.target, autonomy: live.autonomy },
          () => {
            if (this.journal.lastId() !== version) throw new Error('Review state changed during arbitration')
            const fresh = effectiveGrant(r, this.resolveBlocks)
            if (fresh?.scope !== 'blocks' || fresh.id !== live.id || !sessionGrant(r, fresh)) return
            this.record(event)
            recorded = true
          },
          r.autonomy.standalone,
        )
        if (!recorded) {
          if (this.journal.lastId() !== version) throw new Error('Review state changed during arbitration')
          this.record({
            ...event,
            arbitration: {
              actor: 'operator',
              reason: 'The autonomy authority changed before the decision was recorded',
            },
          })
        }
      } else if (arbitration?.actor === 'independent') {
        throw new Error('An independent decision requires a verified launch')
      } else this.record(event)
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
    let extra = await additionalWitnesses(r, matches, history, compare)
    const targeted = await this.cycleWitnesses(r, history, extra ? [...matches, ...extra] : matches, compare)
    if (targeted.length) extra = [...(extra ?? []), ...targeted]
    if (version !== this.version) throw new Error('Review state changed during comparison; check status and retry')
    this.record({ kind: 'compared', review: r.id, matches, additionalWitnesses: extra })
    return this.status()
  }
}
