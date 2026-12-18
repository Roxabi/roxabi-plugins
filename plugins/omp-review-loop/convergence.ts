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

// The assessed correction frozen when a head is opened on top of it.
export type Charge = { decisionId: number; level: Level; target: string; plan: string }

// One assessed correction whose target invariant still blocks. Strings are normalized,
// except the plan. `id` is the journal event of the failing comparison.
export type Failure = { id: number; decisionId: number; plan: string; current: string; previous: string }

export type Traced = {
  id: number
  stream: string
  sha?: string
  verdict?: 'approve' | 'block'
  verdictId?: number
  stopId?: number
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

// A local claim never overrides a demonstrated recurrence of the invariant.
export function decisionLevel(d: StoredDecision, recurrence: boolean): Level {
  let level: Level = changesMandate(d) ? 'tradeoff' : (('impact' in d ? d.assessment?.level : undefined) ?? 'local')
  if (recurrence && rank[level] < rank.structural) level = 'structural'
  return level
}

// Only a real failed structural or architecture correction consumes an attempt.
export const chargeable = (level: Level) => level === 'structural' || level === 'architecture'

// A symptom shared on the same operation is not a recurrence of the invariant.
export function invariantRecurrence(r: Traced, all: Traced[]) {
  const byId = new Map(all.map((x) => [x.id, x]))
  if (
    r.matches?.some((m) => {
      const previous = byId.get(m.review)?.findings[m.previous]
      return !!previous && !!r.findings[m.current] && sameInvariant(r.findings[m.current], previous, m.axis)
    })
  )
    return true
  const seen = new Set(
    all
      .filter(
        (x) =>
          x.stream === r.stream &&
          x.id !== r.id &&
          x.verdict === 'block' &&
          x.verdictId !== undefined &&
          r.verdictId !== undefined &&
          x.verdictId < r.verdictId,
      )
      .flatMap((x) => x.findings.map((f) => normalized(f.invariant))),
  )
  return r.findings.some((f) => seen.has(normalized(f.invariant)))
}

export function converge(r: Traced, all: Traced[]): Convergence | undefined {
  // Approval and stop are journal events: they end every attempt decided before them.
  let boundary = 0
  for (const x of all) {
    if (x.stream !== r.stream) continue
    if (x.verdict === 'approve') boundary = Math.max(boundary, x.verdictId ?? 0)
    boundary = Math.max(boundary, x.stopId ?? 0)
  }
  const pool = all
    .filter((x) => x.stream === r.stream)
    .flatMap((x) => x.failures ?? [])
    .filter((f) => f.decisionId > boundary)

  // Failures on one invariant chain through shared wording. Each chain counts apart.
  const parent = new Map<string, string>()
  const root = (key: string): string => {
    const up = parent.get(key)
    if (up === undefined) return key
    const top = root(up)
    parent.set(key, top)
    return top
  }
  for (const f of pool) {
    const [a, b] = [root(f.current), root(f.previous)]
    if (a !== b) parent.set(a, b)
  }
  const attempts = new Map<string, Map<number, Failure>>()
  for (const f of pool) {
    const key = root(f.previous)
    const chain = attempts.get(key) ?? new Map<number, Failure>()
    chain.set(f.decisionId, f)
    attempts.set(key, chain)
  }

  const assessed = !!r.decision && 'impact' in r.decision && r.decision.assessment !== undefined
  const seeds = new Set<string>()
  if (assessed && r.decision) seeds.add(normalized(r.decision.invariant))
  else {
    for (const f of r.failures ?? []) seeds.add(f.previous)
    const byId = new Map(all.map((x) => [x.id, x]))
    for (const m of r.matches ?? []) {
      const previous = byId.get(m.review)?.findings[m.previous]
      const current = r.findings[m.current]
      if (previous && current && sameInvariant(current, previous, m.axis)) seeds.add(normalized(previous.invariant))
    }
  }
  let failures = 0
  let latest: Failure | undefined
  for (const seed of seeds) {
    const chain = attempts.get(root(seed))
    if (!chain) continue
    failures = Math.max(failures, chain.size)
    for (const f of chain.values()) if (!latest || f.id > latest.id) latest = f
  }

  const recurrence = failures > 0 || invariantRecurrence(r, all)
  const level = r.decision ? decisionLevel(r.decision, recurrence) : recurrence ? 'structural' : undefined
  if (!level || (!failures && !assessed)) return undefined
  const expertRequired = level === 'architecture' || failures >= EXPERT_FAILURES
  const operatorRequired =
    level === 'tradeoff' || (!!r.decision && changesMandate(r.decision)) || failures >= OPERATOR_FAILURES
  return {
    level,
    failures,
    expertRequired,
    operatorRequired,
    ...(latest === undefined ? {} : { previousPlan: latest.plan }),
  }
}
