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

// An implemented, assessed correction frozen when its head is opened. `review` holds the decision.
export type Charge = { review: number; decisionId: number; level: Level; target: string; plan: string }

export type Traced = {
  id: number
  stream: string
  sha: string
  verdict?: 'approve' | 'block'
  verdictId?: number
  stopId?: number
  comparedId?: number
  findings: Finding[]
  witnesses?: Match[]
  decision?: StoredDecision
  decisionId?: number
  attempt?: { review: number; decisionId: number; decision: StoredDecision }
  charge?: Charge
}

const rank: Record<Level, number> = { local: 0, structural: 1, architecture: 2, tradeoff: 3 }
const EXPERT_FAILURES = 2
const OPERATOR_FAILURES = 3

export const normalized = (value: string) => value.trim().replace(/\s+/g, ' ').toLowerCase()

// A local claim never overrides a recurrence already demonstrated for its own invariant.
export function decisionLevel(d: StoredDecision, recurrence: boolean): Level {
  let level: Level = changesMandate(d) ? 'tradeoff' : (('impact' in d ? d.assessment?.level : undefined) ?? 'local')
  if (recurrence && rank[level] < rank.structural) level = 'structural'
  return level
}

// Only a real failed structural or architecture correction consumes an attempt.
export const chargeable = (level: Level) => level === 'structural' || level === 'architecture'

// The one projection of a stream's invariants in its active cycle. Journal events up to `upTo`
// count; an approval or stop ends the cycle. Invariants are the same when worded alike or
// witnessed on the invariant axis, whether by the main comparison or a targeted one.
export function project(all: Traced[], stream: string, upTo = Number.POSITIVE_INFINITY, pending?: Pending) {
  const reviews = all.filter((x) => x.stream === stream)
  let cutoff = 0
  for (const x of reviews) {
    if (x.verdict === 'approve' && (x.verdictId ?? 0) <= upTo) cutoff = Math.max(cutoff, x.verdictId ?? 0)
    if ((x.stopId ?? 0) <= upTo) cutoff = Math.max(cutoff, x.stopId ?? 0)
  }
  const byId = new Map(reviews.map((x) => [x.id, x]))
  const parent = new Map<string, string>()
  const root = (key: string): string => {
    const up = parent.get(key)
    if (up === undefined) return key
    const top = root(up)
    parent.set(key, top)
    return top
  }
  const link = (x: Traced, matches: Match[]) => {
    let changed = false
    for (const m of matches) {
      const current = x.findings[m.current]
      const anchor = byId.get(m.review)
      const previous = anchor?.findings[m.previous]
      if (m.axis !== 'invariant' || !current || !anchor || !previous) continue
      // A decision made after the reset can still target an older outstanding finding.
      // Only its own obligation crosses the boundary, never the source's other findings.
      if (
        (anchor.verdictId ?? 0) <= cutoff &&
        !(
          x.charge &&
          x.charge.decisionId > cutoff &&
          x.charge.review === anchor.id &&
          x.charge.target === normalized(previous.invariant)
        )
      )
        continue
      const [a, b] = [root(normalized(current.invariant)), root(normalized(previous.invariant))]
      if (a !== b) {
        parent.set(a, b)
        changed = true
      }
    }
    return changed
  }
  const same = (a: string, b: string) => root(a) === root(b)
  const failed = (y: Traced) =>
    !!y.charge &&
    y.verdict === 'block' &&
    y.comparedId !== undefined &&
    y.charge.decisionId > cutoff &&
    y.findings.some((f) => same(normalized(f.invariant), y.charge?.target ?? ''))

  // Compare in journal order, not review-open order. Each new link may prove
  // a previously unresolved attempt, but cannot move a consumed receipt.
  const firstFailure = new Map<number, Traced>()
  const unresolved = new Set<Traced>()
  const observe = (attempt: Traced) => {
    const receipt = attempt.charge?.decisionId
    if (receipt === undefined || receipt <= cutoff || firstFailure.has(receipt)) return true
    if (!failed(attempt)) return false
    firstFailure.set(receipt, attempt)
    return true
  }
  const compared = reviews.filter((x) => x.comparedId !== undefined && x.comparedId > cutoff && x.comparedId <= upTo)
  compared.sort((a, b) => (a.comparedId ?? 0) - (b.comparedId ?? 0))
  for (const x of compared) {
    if (link(x, x.witnesses ?? [])) {
      for (const attempt of unresolved) if (observe(attempt)) unresolved.delete(attempt)
    }
    if (x.charge && !observe(x)) unresolved.add(x)
  }
  if (pending) link(pending.review, pending.matches)
  const blockers = reviews.filter(
    (x) => x.verdict === 'block' && (x.verdictId ?? 0) > cutoff && (x.verdictId ?? 0) <= upTo,
  )
  return {
    cutoff,
    firstFailure,
    root,
    same,
    failed,
    // The invariant has blocked two different commits in this cycle.
    recurs: (invariant: string) =>
      new Set(
        blockers.filter((x) => x.findings.some((f) => same(normalized(f.invariant), invariant))).map((x) => x.sha),
      ).size >= 2,
  }
}

export type Pending = { review: Traced; matches: Match[] }

export function converge(r: Traced, all: Traced[]): Convergence | undefined {
  const assessed = !!r.decision && 'impact' in r.decision && r.decision.assessment !== undefined
  // Legacy inbox entries without assessments or implemented structural plans
  // have no convergence evidence. Their display does not require finding cards.
  if (!assessed && !all.some((x) => x.stream === r.stream && x.charge)) return undefined
  const now = project(all, r.stream)
  // A receipt's first failed comparison consumes it. Several receipts can share
  // one commit. Keep every failure in the projection for plan rejection.
  const obligations = new Set(r.findings.map((f) => now.root(normalized(f.invariant))))
  const chains = new Map<string, { commits: Set<string>; latest: Traced }>()
  for (const attempt of now.firstFailure.values()) {
    if (!attempt.charge) continue
    const key = now.root(attempt.charge.target)
    if (!obligations.has(key)) continue
    const chain = chains.get(key)
    if (!chain) chains.set(key, { commits: new Set([attempt.sha]), latest: attempt })
    else {
      chain.commits.add(attempt.sha)
      if ((attempt.comparedId ?? 0) > (chain.latest.comparedId ?? 0)) chain.latest = attempt
    }
  }
  let failures = 0
  let latest: Traced | undefined
  for (const chain of chains.values()) {
    if (
      chain.commits.size > failures ||
      (chain.commits.size === failures && (chain.latest.comparedId ?? 0) > (latest?.comparedId ?? 0))
    ) {
      failures = chain.commits.size
      latest = chain.latest
    }
  }

  let level: Level | undefined
  if (r.decision) {
    // The target's own recurrence, on the evidence available when the plan was proposed.
    const then = project(all, r.stream, r.decisionId)
    level = decisionLevel(r.decision, then.recurs(normalized(r.decision.invariant)))
  } else if (failures || r.findings.some((f) => now.recurs(normalized(f.invariant)))) level = 'structural'
  if (!level || (!failures && !assessed)) return undefined
  return {
    level,
    failures,
    expertRequired: level === 'architecture' || failures >= EXPERT_FAILURES,
    operatorRequired:
      level === 'tradeoff' || (!!r.decision && changesMandate(r.decision)) || failures >= OPERATOR_FAILURES,
    ...(latest?.charge && { previousPlan: latest.charge.plan }),
  }
}
