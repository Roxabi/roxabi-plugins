import type {
  Candidate,
  Compare,
  Decision,
  Entry,
  Finding,
  Journal,
  Match,
  Prior,
  ReviewEvent,
  StoredDecision,
} from './types.ts'
import { changesMandate, decisionLimits } from './types.ts'

export type Action =
  | ({ kind: 'begin' } & Candidate)
  | { kind: 'verdict'; review: number; sha: string; verdict: 'approve' | 'block'; findings: Finding[] }
  | { kind: 'retry'; review: number }
  | { kind: 'decision'; review: number; decision: Decision }
  | { kind: 'status' }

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
  coordinatorConfirmed?: boolean
  coordinatorAction?: 'confirm' | 'revise' | 'stop'
  coordinatorFeedback?: string
  binding: { delegation?: { id: number; target?: { pid: number; session: string } } }
  rejectedPlans?: string[]
  rejected?: { id: number; decision: StoredDecision }
  guarded: boolean
  blocks: number
  attempt?: { review: number; plan: string }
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
      r.operator === 'keep' ||
      r.coordinatorAction === 'revise' ||
      r.withdrawn !== undefined)
  )
    return 'diagnosis'
  if (r.decision && changesMandate(r.decision)) return 'operator'
  if (r.decision && r.blocks > limit[r.tier]) {
    const extra = r.budget === 'bounded' && r.blocks === limit[r.tier] + 1 && !r.rejected
    if (!extra || r.coordinator !== undefined) return 'operator'
  }
  return 'correction'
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

function rejectPlan(r: Review) {
  if (r.decision && r.decisionId !== undefined) {
    r.rejected = { id: r.decisionId, decision: r.decision }
    r.rejectedPlans ??= []
    r.rejectedPlans.push(normalized(r.decision.plan))
  }
  r.decision = undefined
  r.decisionId = undefined
  r.decisionAt = undefined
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
    // Freeze the plan under review before parallel checkouts can authorize or replace it.
    const source = latest ?? predecessor
    reviews.set(id, {
      ...candidate,
      budget: latest?.budget ?? candidate.budget ?? 'strict',
      coordinator: latest ? latest.coordinator : candidate.coordinator,
      coordinatorSession: latest ? latest.coordinatorSession : candidate.coordinatorSession,
      binding: latest?.binding ?? {},
      id,
      tree,
      findings: [],
      guarded: false,
      blocks: 0,
      attempt:
        source?.decision && source.sha !== candidate.sha && phase(source) === 'correction'
          ? { review: source.id, plan: normalized(source.decision.plan) }
          : undefined,
    })
    return
  }
  const r = reviews.get(event.review)
  if (!r || r.tree !== tree) throw new Error('Review journal contains an unbound transition')
  switch (event.kind) {
    case 'verdict':
      r.verdict = event.verdict
      r.verdictId = id
      r.findings = event.findings
      if (r.verdict === 'block')
        r.blocks = [...reviews.values()].filter((x) => x.pr === r.pr && x.verdict === 'block').length
      break
    case 'compared':
      r.matches = event.matches
      markFailures(r, event.matches)
      if (event.additionalWitnesses) markFailures(r, event.additionalWitnesses)
      break
    case 'decision':
      r.decision = event.decision
      r.decisionId = id
      r.decisionAt = at
      r.withdrawn = undefined
      r.operator = undefined
      r.operatorFeedback = undefined
      r.coordinatorConfirmed = false
      r.coordinatorAction = undefined
      r.coordinatorFeedback = undefined
      break
    case 'withdraw':
      if (phase(r) !== 'operator' || r.decisionId !== event.decisionId || !r.decision || !changesMandate(r.decision))
        throw new Error('Review journal contains an invalid withdrawal')
      r.withdrawn = event.decisionId
      r.decision = undefined
      r.decisionId = undefined
      r.decisionAt = undefined
      break
    case 'operator':
      r.operator = event.action
      r.operatorFeedback = event.feedback
      if (event.action === 'keep') rejectPlan(r)
      break
    case 'delegation': {
      const latest = [...reviews.values()].findLast((item) => item.pr === event.pr)
      if (
        latest !== r ||
        event.pr !== r.pr ||
        event.expectedDelegationId !== r.binding.delegation?.id ||
        (event.target !== undefined &&
          (!Number.isSafeInteger(event.target.pid) || event.target.pid < 1 || !text(event.target.session))) ||
        (event.target === undefined && !r.binding.delegation?.target) ||
        (event.target !== undefined &&
          r.binding.delegation?.target?.pid === event.target.pid &&
          r.binding.delegation.target.session === event.target.session)
      )
        throw new Error('Review journal contains an invalid delegation')
      r.binding.delegation = { id, target: event.target }
      break
    }
    case 'coordinator': {
      if (event.delegationId !== undefined) {
        if (
          phase(r) !== 'operator' ||
          !canCoordinate(r, event.action) ||
          r.decisionId !== event.decisionId ||
          r.binding.delegation?.id !== event.delegationId ||
          r.binding.delegation.target?.pid !== event.coordinator ||
          r.binding.delegation.target.session !== event.session ||
          !text(event.feedback)
        )
          throw new Error('Review journal contains an invalid coordinator decision')
        r.coordinatorAction = event.action
        r.coordinatorFeedback = event.feedback
        if (event.action === 'revise') rejectPlan(r)
        r.coordinatorConfirmed = event.action === 'confirm'
      } else {
        if (r.binding.delegation !== undefined)
          throw new Error('Review journal contains an unbound coordinator decision')
        r.coordinatorConfirmed = true
      }
      break
    }
    case 'guard':
      r.guarded = true
      break
  }
}

const text = (value: unknown, max = 600): value is string =>
  typeof value === 'string' && value.trim().length > 0 && value.length <= max
const normalized = (value: string) => value.trim().replace(/\s+/g, ' ').toLowerCase()

// Similarity is not transitive. Compare the proposal only to the actual findings
// that survived this plan, never to neighbours of their display witnesses.
async function repeatsFailedPlan(reviews: Map<number, Review>, review: Review, plan: string, compare: Compare) {
  if (!review.matches?.length) return false
  const proposed = normalized(plan)
  const failures: Prior[] = []
  for (const prior of reviews.values()) {
    if (prior.stream !== review.stream || !prior.failedFindings || prior.attempt?.plan !== proposed) continue
    const failed = prior.failedFindings
    if (prior === review || review.matches.some((m) => m.review === prior.id && failed.includes(m.previous)))
      return true
    failures.push({
      review: prior.id,
      pr: prior.pr,
      sha: prior.sha,
      findings: failed.map((index) => prior.findings[index]),
    })
  }
  if (!failures.length) return false
  const current = review.matches.map((m) => review.findings[m.current])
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

function authority(r: Review): 'operator' | 'coordinator' {
  if (r.binding.delegation !== undefined)
    return r.binding.delegation.target && r.decision && !changesMandate(r.decision) ? 'coordinator' : 'operator'
  return r.budget === 'bounded' &&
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
function reviewRiskOnly(r: Review) {
  return !!r.binding.delegation?.target && !!r.decision && 'impact' in r.decision && r.decision.impact.kind === 'risk'
}

function canCoordinate(r: Review, action: string | undefined) {
  if (reviewRiskOnly(r)) return action === 'revise'
  return authority(r) === 'coordinator' && (action === 'confirm' || action === 'revise' || action === 'stop')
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
  coordinator?: number
  coordinatorSession?: string
  delegationId?: number
}

export type ProposalKey = Pick<PendingReview, 'tree' | 'review' | 'sha' | 'decisionId'>

export function pendingReviews(entries: Entry[]): PendingReview[] {
  const reviews = new Map<number, Review>()
  for (const entry of entries) apply(reviews, entry)
  return [...reviews.values()].flatMap((r) =>
    phase(r) === 'operator' && r.decision !== undefined && r.decisionId !== undefined && r.decisionAt !== undefined
      ? [
          {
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
            authority: authority(r),
            reviewRiskOnly: reviewRiskOnly(r),
            decision: r.decision,
            coordinator: r.binding.delegation ? r.binding.delegation.target?.pid : r.coordinator,
            coordinatorSession: r.binding.delegation ? r.binding.delegation.target?.session : r.coordinatorSession,
            delegationId: r.binding.delegation?.target ? r.binding.delegation.id : undefined,
          },
        ]
      : [],
  )
}

export function delegationTargets(entries: Entry[]) {
  const reviews = new Map<number, Review>()
  for (const entry of entries) apply(reviews, entry)
  const latest = new Map<number, Review>()
  for (const review of reviews.values()) latest.set(review.pr, review)
  return [...latest.values()].map((r) => ({
    pr: r.pr,
    tree: r.tree,
    sha: r.sha,
    review: r.id,
    delegationId: r.binding.delegation?.id,
    delegate: r.binding.delegation?.target?.pid,
  }))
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

  private pending(id: number) {
    const r = this.current()
    if (!r || r.id !== id || !held(r)) throw new Error('Not the active review. Check review_loop status.')
    return r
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

  private snapshot(r: Review | undefined) {
    const all = [...this.reviews.values()]
    const bindings = new Map(all.map((x) => [x.pr, { pr: x.pr, stream: x.stream, tier: x.tier }]))
    const base = { stats: stats(all), bindings: [...bindings.values()] }
    if (!r) return { ...base, phase: 'idle' as const }
    const previous = all.findLast(
      (x) => x.stream === r.stream && x.id !== r.id && x.decision && phase(x) === 'correction',
    )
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
      coordinator: r.binding.delegation ? r.binding.delegation.target?.pid : r.coordinator,
      delegationId: r.binding.delegation?.target ? r.binding.delegation.id : undefined,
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
      authority: authority(r),
      reviewRiskOnly: phase(r) === 'operator' && reviewRiskOnly(r),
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
      withdrawn: r.withdrawn,
      rejectedDecisionId: r.rejected?.id,
      operator: r.operator,
      operatorFeedback: r.operatorFeedback,
      priorDecision: previous?.decision,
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

  operator(review: number, action: NonNullable<Review['operator']>, decisionId: number | undefined, feedback?: string) {
    const r = this.pending(review)
    if (r.decisionId !== decisionId) throw new Error('The active proposal has changed')
    if (action !== 'stop' && phase(r) !== 'operator') throw new Error('No operator decision is pending')
    if (feedback !== undefined) {
      if (typeof feedback !== 'string' || !text(feedback.trim())) throw new Error('Invalid operator feedback')
      feedback = feedback.trim()
    }
    if (action === 'keep' && (!r.decision || (!changesMandate(r.decision) && feedback === undefined)))
      throw new Error('No change of mandate is proposed')
    this.record(
      feedback === undefined ? { kind: 'operator', review, action } : { kind: 'operator', review, action, feedback },
    )
    return this.status()
  }

  setDelegation(
    pr: number,
    review: number,
    expectedDelegationId: number | undefined,
    target?: { pid: number; session: string },
  ) {
    this.current()
    const r = [...this.reviews.values()].findLast((item) => item.pr === pr)
    if (!r || r.id !== review || r.tree !== this.tree || r.binding.delegation?.id !== expectedDelegationId)
      throw new Error('Delegation target changed; check the latest PR review')
    if (
      (target !== undefined && (!Number.isSafeInteger(target.pid) || target.pid < 1 || !text(target.session))) ||
      (target === undefined && !r.binding.delegation?.target) ||
      (target !== undefined &&
        r.binding.delegation?.target?.pid === target.pid &&
        r.binding.delegation.target.session === target.session)
    )
      throw new Error('Invalid or already applied delegation')
    this.record({ kind: 'delegation', review, pr, expectedDelegationId, target })
  }

  coordinate(
    review: number,
    decisionId: number,
    coordinator: number,
    sessionFingerprint?: string,
    action: 'confirm' | 'revise' | 'stop' = 'confirm',
    feedback?: string,
  ) {
    const r = this.pending(review)
    if (phase(r) !== 'operator' || !canCoordinate(r, action) || r.decisionId !== decisionId)
      throw new Error('No matching coordinator proposal is pending')
    if (r.binding.delegation?.target) {
      const { pid, session } = r.binding.delegation.target
      if (pid !== coordinator || session !== sessionFingerprint || !text(feedback))
        throw new Error('No matching coordinator proposal is pending')
      this.record({
        kind: 'coordinator',
        review,
        decisionId,
        coordinator,
        delegationId: r.binding.delegation.id,
        session,
        action,
        feedback: feedback.trim(),
      })
    } else {
      if (
        r.coordinator !== coordinator ||
        r.coordinatorSession !== sessionFingerprint ||
        action !== 'confirm' ||
        feedback !== undefined
      )
        throw new Error('No matching coordinator proposal is pending')
      this.record({ kind: 'coordinator', review, decisionId, coordinator })
    }
    return this.status()
  }

  async run(action: Action, compare: Compare) {
    if (action.kind === 'status') return this.status()
    if (action.kind === 'begin') {
      if (this.gate()) throw new Error('Finish the pending review before opening another')
      validateCandidate(action, [...this.reviews.values()])
      this.record(action)
      return this.status()
    }
    if (action.kind === 'decision') {
      const r = this.current()
      if (!r || r.id !== action.review) throw new Error('Not the active review. Check review_loop status.')
      // A new mandate requires arbitration even on an otherwise routine first correction.
      validateDecision(action.decision, !!r.matches?.length || r.blocks >= limit[r.tier])
      const change = changesMandate(action.decision)
      if (action.decision.impact.kind === 'integration' && (!r.integrationParent || r.matches?.length !== 0))
        throw new Error('Integration impact requires an approved integration parent and no recurrence matches')
      const currentPhase = phase(r)
      if (
        currentPhase !== 'diagnosis' &&
        !(currentPhase === 'correction' && (change || action.decision.impact.kind === 'integration'))
      )
        throw new Error('No design decision for this active review')
      if ((r.operator === 'keep' || r.coordinatorAction === 'revise' || r.withdrawn !== undefined) && change)
        throw new Error('Design a correction within the original mandate')
      if (r.rejectedPlans?.includes(normalized(action.decision.plan)))
        throw new Error('The rejected plan requires a different plan')
      const version = this.version
      const repeated = await repeatsFailedPlan(this.reviews, r, action.decision.plan, compare)
      if (version !== this.version) throw new Error('Review state changed during comparison; check status and retry')
      if (repeated)
        throw new Error(
          'This correction plan already failed for a matched finding; propose a materially different plan',
        )
      this.record(action)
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
        findings.some((f) => ![f.invariant, f.mechanism, f.surface].every((value) => text(value)))
      )
        throw new Error('Supply complete blocking findings only. Approvals carry none.')
      this.record({ kind: 'verdict', review: r.id, verdict, findings })
      if (verdict === 'approve') return this.status()
    } else if (action.kind !== 'retry' || phase(r) !== 'comparing') throw new Error('No comparison to retry')

    // Persist the blocker first. A provider error or a stale write leaves the gate held.
    const history = previousBlockers(r, [...this.reviews.values()])
    const version = this.version
    const matches = history.length ? await compare(r.findings, history) : []
    const extra = await additionalWitnesses(r, matches, history, compare)
    if (version !== this.version) throw new Error('Review state changed during comparison; check status and retry')
    this.record({ kind: 'compared', review: r.id, matches, additionalWitnesses: extra })
    return this.status()
  }
}
