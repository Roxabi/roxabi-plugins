import type { Finding, Match, StoredDecision } from './types.ts'
import { changesMandate } from './types.ts'

export type Level = 'local' | 'structural' | 'architecture' | 'tradeoff'

// Advisory evidence only. It never grants authority or lifts a gate.
export type Convergence = {
  level: Level
  failures: number
  expertRequired: boolean
  operatorRequired: boolean
  previousPlan?: string
}

// One correction that directly failed on its own invariant. Strings are normalized.
export type Failure = { source: number; plan: string; current: string; previous: string }

export type Traced = {
  id: number
  stream: string
  verdict?: 'approve' | 'block'
  verdictId?: number
  operator?: string
  coordinatorAction?: string
  findings: Finding[]
  matches?: Match[]
  decision?: StoredDecision
  failures?: Failure[]
}

const rank: Record<Level, number> = { local: 0, structural: 1, architecture: 2, tradeoff: 3 }
const EXPERT_FAILURES = 2
const OPERATOR_FAILURES = 3

export const normalized = (value: string) => value.trim().replace(/\s+/g, ' ').toLowerCase()

export const sameInvariant = (a: Finding, b: Finding, axis?: Match['axis']) =>
  axis === 'invariant' || normalized(a.invariant) === normalized(b.invariant)

// A local claim never overrides a recurrence already demonstrated for the invariant.
export function decisionLevel(d: StoredDecision, recurrence: boolean): Level {
  let level: Level = changesMandate(d) ? 'tradeoff' : (('impact' in d ? d.assessment?.level : undefined) ?? 'local')
  if (recurrence && rank[level] < rank.structural) level = 'structural'
  return level
}

// Only a real failed structural or architecture correction consumes an attempt.
export const chargeable = (level: Level) => level === 'structural' || level === 'architecture'

// Attempts reach back to the last approval or stop in the same stream.
function epochStart(r: Traced, all: Traced[]) {
  let start = 0
  for (const x of all) {
    if (x.stream !== r.stream || x.id >= r.id) continue
    if (x.verdict === 'approve') start = Math.max(start, x.verdictId ?? x.id)
    else if (x.operator === 'stop' || x.coordinatorAction === 'stop') start = Math.max(start, x.id)
  }
  return start
}

export function converge(r: Traced, all: Traced[]): Convergence | undefined {
  const start = epochStart(r, all)
  const byId = new Map(all.map((x) => [x.id, x]))
  const seeds = new Set<string>()
  for (const f of r.failures ?? []) {
    seeds.add(f.current)
    seeds.add(f.previous)
  }
  for (const m of r.matches ?? []) {
    const current = r.findings[m.current]
    const previous = byId.get(m.review)?.findings[m.previous]
    if (!current || !previous || !sameInvariant(current, previous, m.axis)) continue
    seeds.add(normalized(current.invariant))
    seeds.add(normalized(previous.invariant))
  }
  const pool = all.filter((x) => x.stream === r.stream && x.id > start && x.id <= r.id).flatMap((x) => x.failures ?? [])
  // Failures on one invariant chain through shared wording, whatever the wording of later blockers.
  const taken = new Set<Failure>()
  for (let grown = true; grown; ) {
    grown = false
    for (const f of pool) {
      if (taken.has(f) || !(seeds.has(f.current) || seeds.has(f.previous))) continue
      taken.add(f)
      seeds.add(f.current)
      seeds.add(f.previous)
      grown = true
    }
  }
  const attempts = new Map<number, Failure>()
  for (const f of taken) attempts.set(f.source, f)
  const failures = attempts.size
  const recurrence = !!r.matches?.length || failures > 0
  const level = r.decision ? decisionLevel(r.decision, recurrence) : recurrence ? 'structural' : undefined
  if (!level) return undefined
  const assessed = !!r.decision && 'impact' in r.decision && r.decision.assessment !== undefined
  if (!failures && !assessed) return undefined
  const expertRequired = level === 'architecture' || failures >= EXPERT_FAILURES
  const operatorRequired =
    level === 'tradeoff' || (!!r.decision && changesMandate(r.decision)) || failures >= OPERATOR_FAILURES
  const previousPlan = [...attempts.values()].sort((a, b) => b.source - a.source)[0]?.plan
  return { level, failures, expertRequired, operatorRequired, ...(previousPlan === undefined ? {} : { previousPlan }) }
}
