export type Axis = 'invariant' | 'surface' | 'mechanism'
// The reviewer classifies each blocking finding under the blocking floor: A always blocks, B is a round-1 criterion gap.
export type Finding = Record<Axis, string> & { category?: 'A' | 'B' }
export type Prior = { review: number; pr: number; sha: string; findings: Finding[] }
export type Match = { current: number; review: number; previous: number; axis: Axis; reason: string }
export type Compare = (current: Finding[], history: Prior[]) => Promise<Match[]>

export type Dispatcher = { pid: number; session: string; owner?: string }
// The session mandate as a review sees it: `id` changes on reactivation, `autonomy` identifies the
// original consent. Journals before 0.19.0 may carry a manual block grant without `autonomy`;
// replay reads it, nothing writes it.
export type SessionGrant = { id: number; target?: Dispatcher; autonomy?: number }
export type ResolveMandate = (launch: Dispatcher) => SessionGrant | undefined

export type Candidate = {
  stream: string
  pr: number
  sha: string
  tier: 'S' | 'M' | 'L'
  from?: number
  appliedDecision?: number
  prerequisite?: true
  budget?: 'strict' | 'bounded'
  coordinator?: number
  coordinatorSession?: string
  launch?: Dispatcher
  autonomy?: { id: number; standalone: boolean }
  integrationParent?: string
}
// A new decision: five plain fields. Only `technical` keeps the original mandate.
export type Decision = {
  kind: 'technical' | 'scope' | 'criteria' | 'risk'
  problem: string
  action: string
  cost: string
  check: string
}
// The 22-field form written before 0.20.0. Replay and history read it; nothing writes it.
export type DetailedDecision = {
  invariant: string
  assumption: string
  choice: 'redesign' | 'remove' | 'split'
  plan: string
  assessment?: {
    level: 'local' | 'structural' | 'architecture' | 'tradeoff'
    simplification: string
    alternative: string
    progress: string
  }
  designReview?: {
    likelihood: 'low' | 'medium' | 'high' | 'unknown'
    basis: string
    failedApproach: string
    codeSmell?: string
    callers?: string
  }
  brief: {
    goal: string
    risk: string
    severity: 'low' | 'medium' | 'high' | 'unknown'
    recommendation: string
    tradeoff: string
    likelihood: 'low' | 'medium' | 'high' | 'unknown'
    basis: string
    cause: 'confirmed' | 'suspected' | 'unknown'
    evidence: string
    level: string
    check: string
  }
  impact: {
    kind: 'technical' | 'integration' | 'scope' | 'criteria' | 'risk'
    criterion: string
    before: string
    after: string
    why: string
  }
  unblocks?: string
}
export type ExitChoice = 'ship' | 'simplify' | 'stop'
// `independent` is read only from journals written before 0.18.0, when a tool-less judge could agree.
export type Arbitration = {
  actor: 'independent' | 'coordinator' | 'operator' | 'local'
  reason: string
}
// The retired judge's advice, as recorded before 0.18.0. Replay reads it; nothing writes it.
type LegacyAdvice = { verdict: 'agree' | 'escalate'; reason: string; model: string }
// The 0.2 form with a single scope flag.
export type ScopeDecision = {
  invariant: string
  assumption: string
  choice: 'redesign' | 'remove' | 'split'
  plan: string
  changesScope: boolean
}
export type StoredDecision =
  | Decision
  | (Omit<DetailedDecision, 'brief'> & {
      brief: Omit<DetailedDecision['brief'], 'severity' | 'recommendation' | 'tradeoff'> &
        Partial<Pick<DetailedDecision['brief'], 'severity' | 'recommendation' | 'tradeoff'>>
    })
  | ScopeDecision
export type StoredDetailedDecision = Extract<StoredDecision, { impact: unknown }>

export function isCurrent(d: StoredDecision): d is Decision {
  return 'action' in d
}
export function changesMandate(d: StoredDecision): boolean {
  if (isCurrent(d)) return d.kind !== 'technical'
  return 'impact' in d ? !['technical', 'integration'].includes(d.impact.kind) : d.changesScope
}
// The mandate kind a decision declares; the 0.2 form only says whether scope changes.
export function mandateKind(d: StoredDecision): DetailedDecision['impact']['kind'] | undefined {
  if (isCurrent(d)) return d.kind
  return 'impact' in d ? d.impact.kind : undefined
}
// The chosen change, compared across heads to detect a repeated plan.
export function planOf(d: StoredDecision): string {
  return isCurrent(d) ? d.action : d.plan
}
// The card and history title: the action for a new decision, the recorded goal or plan before.
export function decisionTitle(d: StoredDecision): string {
  if (isCurrent(d)) return d.action
  return 'brief' in d ? d.brief.goal : d.plan
}
// Ship needs every open finding classified Cat B; a Cat A or an unclassified finding stays blocking.
export function shippable(findings: Finding[]): boolean {
  return findings.every((f) => f.category === 'B')
}

// Past the budget, only a plan that removes or splits the churning branch may be applied as `simplify`.
// A new decision declares no cut: a simplification is proposed as a `scope` change for the operator.
export function cutsBranch(d: StoredDecision): boolean {
  return !isCurrent(d) && d.choice !== 'redesign'
}
export type ReviewEvent =
  | ({ kind: 'begin' } & Candidate)
  | { kind: 'verdict'; review: number; verdict: 'approve' | 'block'; findings: Finding[] }
  // `additionalWitnesses` exists only in journals written before 0.18.0; replay ignores it.
  | { kind: 'compared'; review: number; matches: Match[]; additionalWitnesses?: Match[] }
  | {
      kind: 'decision'
      review: number
      decision: StoredDecision
      arbitration?: Arbitration & { advice?: LegacyAdvice }
    }
  | { kind: 'withdraw'; review: number; decisionId: number }
  | {
      kind: 'operator'
      review: number
      action: 'confirm' | 'keep' | 'revise' | 'stop'
      feedback?: string
      exit?: ExitChoice
    }
  | {
      kind: 'delegation'
      review: number
      pr: number
      expectedDelegationId?: number
      target?: Dispatcher
      blockGrant?: SessionGrant
    }
  | {
      kind: 'coordinator'
      review: number
      decisionId: number
      coordinator: number
      delegationId?: number
      session?: string
      blockGrant?: SessionGrant
      action?: 'confirm' | 'revise' | 'stop' | 'analyze'
      feedback?: string
    }
  | { kind: 'guard'; review: number; tool: string }

// `checkout` is a stable clone UUID and worktree token (`uuid:relative-git-dir`), not a path.
// `repository` is set on every entry of a mixed physical journal; a scoped journal omits it.
export type Entry = {
  id: number
  at: number
  tree: string
  event: ReviewEvent
  checkout?: string
  repository?: string
}
export type Journal = {
  lastId(): number
  read(): Entry[]
  append(expectedLastId: number, tree: string, event: ReviewEvent): Entry
  close(): void
}
