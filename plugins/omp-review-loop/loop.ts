import type { Candidate, Compare, Decision, Entry, Finding, Journal, Match, Prior, ReviewEvent } from './types.ts'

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
  decision?: Decision
  decisionId?: number
  operator?: Extract<ReviewEvent, { kind: 'operator' }>['action']
  guarded: boolean
  blocks: number
}

const limit = { S: 1, M: 2, L: 3 }

type Phase = 'reviewing' | 'approved' | 'comparing' | 'diagnosis' | 'operator' | 'stopped' | 'correction'
function phase(r: Review): Phase {
  if (r.operator === 'stop') return 'stopped'
  if (!r.verdict) return 'reviewing'
  if (r.verdict === 'approve') return 'approved'
  if (!r.matches) return 'comparing'
  if (r.operator === 'confirm') return 'correction'
  // At the limit one design-led correction remains. Only its failure exhausts the extension.
  if (!r.decision && (r.matches.length || r.blocks >= limit[r.tier] || r.operator === 'keep')) return 'diagnosis'
  if (!r.operator && (r.blocks > limit[r.tier] || r.decision?.changesScope)) return 'operator'
  return 'correction'
}

function held(r: Review) {
  return ['reviewing', 'comparing', 'diagnosis', 'operator'].includes(phase(r))
}

function apply(reviews: Map<number, Review>, { id, tree, event }: Entry) {
  if (event.kind === 'begin') {
    const { kind: _, ...candidate } = event
    reviews.set(id, { ...candidate, id, tree, findings: [], guarded: false, blocks: 0 })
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
      break
    case 'decision':
      r.decision = event.decision
      r.decisionId = id
      r.operator = undefined
      break
    case 'operator':
      r.operator = event.action
      if (event.action === 'keep') {
        r.decision = undefined
        r.decisionId = undefined
      }
      break
    case 'guard':
      r.guarded = true
      break
  }
}

const text = (value: string) => value.trim().length > 0 && value.length <= 600

function validateDecision(d: Decision) {
  if (
    ![d.invariant, d.assumption, d.plan].every(text) ||
    new Set([d.invariant, d.assumption, d.plan].map((s) => s.trim())).size !== 3
  )
    throw new Error('Give the violated invariant, invalidated design assumption and concrete plan separately')
  if (!['redesign', 'remove', 'split'].includes(d.choice) || typeof d.changesScope !== 'boolean')
    throw new Error('Choose redesign, remove or split and declare whether the mandate changes')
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
  const previous = all.filter((x) => x.pr === c.pr)
  if (previous.some((x) => held(x))) throw new Error('This PR already has a pending review in another worktree')
  if (previous.some((x) => x.stream !== c.stream || x.tier !== c.tier))
    throw new Error('Cannot change a PR’s workstream or budget')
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

function stats(all: Review[]) {
  const blocks = all.filter((x) => x.verdict === 'block')
  const recurrent = blocks.filter((x) => x.matches?.length)
  return {
    verdicts: all.filter((x) => x.verdict).length,
    blocks: blocks.length,
    recurrences: recurrent.length,
    crossPR: recurrent.filter((x) => x.matches?.some((m) => all.some((y) => y.id === m.review && y.pr !== x.pr)))
      .length,
    diagnoses: all.filter((x) => x.decision).length,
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

  gate(tool?: string) {
    const r = this.current()
    if (!r || !held(r)) return undefined
    if (tool && !r.guarded) this.record({ kind: 'guard', review: r.id, tool })
    return { review: r.id, phase: phase(r), pr: r.pr, sha: r.sha } as const
  }

  status() {
    const r = this.current()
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
      review: r.id,
      pr: r.pr,
      stream: r.stream,
      from: r.from,
      sha: r.sha,
      tier: r.tier,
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
      operator: r.operator,
      priorDecision: previous?.decision,
    } as const
  }

  operator(review: number, action: NonNullable<Review['operator']>, decisionId: number | undefined) {
    const r = this.pending(review)
    if (r.decisionId !== decisionId) throw new Error('The active proposal has changed')
    if (action !== 'stop' && phase(r) !== 'operator') throw new Error('No operator decision is pending')
    if (action === 'keep' && !r.decision?.changesScope) throw new Error('No change of mandate is proposed')
    this.record({ kind: 'operator', review, action })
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
      const change = action.decision.changesScope
      const currentPhase = phase(r)
      if (currentPhase !== 'diagnosis' && !(currentPhase === 'correction' && change))
        throw new Error('No design decision for this active review')
      if (r.operator === 'keep' && change) throw new Error('Design a correction within the original mandate')
      validateDecision(action.decision)
      this.record(action)
      return this.status()
    }
    const r = this.pending(action.review)
    if (action.kind === 'verdict') {
      if (phase(r) !== 'reviewing' || action.sha !== r.sha)
        throw new Error('Verdict must match the pending review and pinned SHA')
      const { verdict, findings } = action
      if (
        !['approve', 'block'].includes(verdict) ||
        (verdict === 'block') !== findings.length > 0 ||
        findings.some((f) => ![f.invariant, f.mechanism, f.surface].every(text))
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
