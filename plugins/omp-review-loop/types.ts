export type Axis = 'invariant' | 'surface' | 'mechanism'
export type Finding = Record<Axis, string>
export type Prior = { review: number; pr: number; sha: string; findings: Finding[] }
export type Match = { current: number; review: number; previous: number; axis: Axis; reason: string }
export type Compare = (current: Finding[], history: Prior[]) => Promise<Match[]>

export type Dispatcher = { pid: number; session: string; owner?: string }
export type BlockGrant = { id: number; target?: Dispatcher }
export type ResolveBlocks = (launch: Dispatcher) => BlockGrant | undefined

export type Candidate = {
  stream: string
  pr: number
  sha: string
  tier: 'S' | 'M' | 'L'
  from?: number
  appliedDecision?: number
  budget?: 'strict' | 'bounded'
  coordinator?: number
  coordinatorSession?: string
  launch?: Dispatcher
  integrationParent?: string
}
export const decisionLimits = {
  goal: 80,
  risk: 100,
  level: 50,
  recommendation: 140,
  tradeoff: 110,
  before: 120,
} as const

export type Decision = {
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
export type StoredDecision =
  | (Omit<Decision, 'brief'> & {
      brief: Omit<Decision['brief'], 'severity' | 'recommendation' | 'tradeoff'> &
        Partial<Pick<Decision['brief'], 'severity' | 'recommendation' | 'tradeoff'>>
    })
  | {
      invariant: string
      assumption: string
      choice: 'redesign' | 'remove' | 'split'
      plan: string
      changesScope: boolean
    }
export function changesMandate(d: StoredDecision): boolean {
  return 'impact' in d ? !['technical', 'integration'].includes(d.impact.kind) : d.changesScope
}
export type ReviewEvent =
  | ({ kind: 'begin' } & Candidate)
  | { kind: 'verdict'; review: number; verdict: 'approve' | 'block'; findings: Finding[] }
  | { kind: 'compared'; review: number; matches: Match[]; additionalWitnesses?: Match[] }
  | { kind: 'decision'; review: number; decision: StoredDecision }
  | { kind: 'withdraw'; review: number; decisionId: number }
  | { kind: 'operator'; review: number; action: 'confirm' | 'keep' | 'stop'; feedback?: string }
  | {
      kind: 'delegation'
      review: number
      pr: number
      expectedDelegationId?: number
      target?: Dispatcher
      blockGrant?: BlockGrant
    }
  | {
      kind: 'coordinator'
      review: number
      decisionId: number
      coordinator: number
      delegationId?: number
      session?: string
      blockGrant?: BlockGrant
      action?: 'confirm' | 'revise' | 'stop' | 'analyze'
      feedback?: string
    }
  | { kind: 'guard'; review: number; tool: string }

export type Entry = { id: number; at: number; tree: string; event: ReviewEvent }
export type Journal = {
  lastId(): number
  read(): Entry[]
  append(expectedLastId: number, tree: string, event: ReviewEvent): Entry
  close(): void
}
