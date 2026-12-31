import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'

const src = (name: string) => JSON.stringify(fileURLToPath(new URL(name, import.meta.url)))

// Real review-loop replay behind the real event contract: journals are built with the loop's own
// store, the pane projection answers on a bus that runs listeners synchronously like OMP's.
const script = `
import { Database } from 'bun:sqlite'
import { realpathSync } from 'node:fs'
import { openJournal, journalPath, journalDirectory } from ${src('../omp-review-loop/journal.ts')}
import { decisionBinding, ensureDecisionNumbers } from ${src('../omp-review-loop/decisions.ts')}
import { registerPaneProjection } from ${src('../omp-review-loop/pane.ts')}
import { projectDecisionCards } from ${src('./state.ts')}

const repo = realpathSync(process.env.TEST_ROOT)
const dir = journalDirectory()
const tree = '/tree'
const dead = 2147483647
const j = openJournal(repo, dir)
const add = (event) => j.append(j.lastId(), tree, event).id
const brief = (goal) => ({ goal, cause: 'confirmed', basis: 'b', evidence: 'e', level: 'l', check: 'c', risk: 'r', likelihood: 'low' })
const plan = (kind, goal) => ({ invariant: 'i' + goal, assumption: 'a', choice: 'redesign', plan: 'p' + goal, brief: brief(goal), impact: { kind, criterion: 'c', before: 'b', after: 'a', why: 'w' } })
const finding = [{ invariant: 'i', surface: 's', mechanism: 'm' }]
const sha = (d) => String(d).repeat(40)
const head = (pr, digit, extra = {}) => {
  const review = add({ kind: 'begin', stream: 's' + pr, pr, sha: sha(digit), tier: 'S', ...extra })
  add({ kind: 'verdict', review, verdict: 'block', findings: finding })
  add({ kind: 'compared', review, matches: [] })
  return review
}
const stamp = new Map()
const decide = (review, decision, at, extra = {}) => {
  const id = add({ kind: 'decision', review, decision, ...extra })
  stamp.set(id, at)
  return id
}
// A tier-limit overrun on a second head holds a technical plan.
const held = (pr, goal, target, at) => {
  head(pr, 1)
  const review = head(pr, 2)
  const id = decide(review, plan('technical', goal), at)
  add({ kind: 'delegation', review, pr, target })
  return { review, id }
}
const alive = { pid: process.pid, session: 'coord', owner: 'o'.repeat(64) }
const gone = { pid: dead, session: 'gone', owner: 'p'.repeat(64) }

const operatorId = decide(head(1, 1), plan('scope', 'Operator'), 1000)
held(2, 'Held', alive, 2000)
held(3, 'Stale', gone, 3000)
// Legacy bounded coordinator, confirmed without a delegation id.
head(4, 1, { budget: 'bounded', coordinator: process.pid, coordinatorSession: 'legacy' })
const legacy = head(4, 2, { budget: 'bounded', coordinator: process.pid, coordinatorSession: 'legacy' })
const legacyId = decide(legacy, plan('technical', 'Legacy'), 4000)
const confirmedAt = add({ kind: 'coordinator', review: legacy, decisionId: legacyId, coordinator: process.pid, session: 'legacy' })
stamp.set(confirmedAt, 8000)
// Standalone autonomous session: an independent arbitrator agrees with a structural plan.
const auto = add({ kind: 'begin', stream: 'auto', pr: 5, sha: sha(1), tier: 'L', budget: 'bounded', launch: { pid: 7, session: 'launch' }, autonomy: { id: 5, standalone: true } })
add({ kind: 'verdict', review: auto, verdict: 'block', findings: finding })
add({ kind: 'compared', review: auto, matches: [] })
decide(auto, { ...plan('technical', 'Independent'), assessment: { level: 'structural', simplification: 's', alternative: 'a', progress: 'p' } }, 9000, {
  arbitration: { actor: 'independent', reason: 'Agreed', advice: { verdict: 'agree', reason: 'Agreed', model: 'judge' } },
})
// A dead bounded launcher has no grant to reactivate. The operator owns the decision.
const lost = { budget: 'bounded', coordinator: dead, coordinatorSession: 'lost' }
head(7, 1, lost)
decide(head(7, 2, lost), plan('technical', 'Lost launch'), 5000)
// A human answer is not autonomous.
const humanReview = head(6, 1)
decide(humanReview, plan('scope', 'Human'), 500)
add({ kind: 'operator', review: humanReview, action: 'confirm' })
j.close()
const raw = new Database(journalPath(repo, dir))
for (const [id, at] of stamp) raw.run('UPDATE entries SET at = ? WHERE id = ?', [at, id])
raw.close()

const handlers = new Map()
const events = {
  on: (c, h) => { (handlers.get(c) ?? handlers.set(c, new Set()).get(c)).add(h); return () => handlers.get(c).delete(h) },
  emit: (c, d) => { for (const h of handlers.get(c) ?? []) h(d) },
  hasListeners: (c) => (handlers.get(c)?.size ?? 0) > 0,
}
const ask = (tree) => projectDecisionCards(events, 'omp-review-loop', [repo], tree, 'pane-session')
const out = { unanswered: ask() }
const off = registerPaneProjection({ events })
const unnumbered = ask()
ensureDecisionNumbers()
const full = ask()
out.unnumbered = { missing: unnumbered.missing, cards: unnumbered.cards.length, ids: unnumbered.ids.length }
out.ids = full.ids
out.missing = full.missing
out.cards = full.cards.map((c) => [c.goal, c.delegated, c.responder ?? null, c.pr])
out.bindingOk = full.cards.every((c) => c.binding.length === 32 && /^D\\d{3}$/.test(c.reference))
out.operatorBinding = full.cards[0].binding === decisionBinding(journalPath(repo, dir), operatorId, 1000)
out.otherTree = ask('/elsewhere')
off()
out.afterOff = ask()
console.log(JSON.stringify(out))
`

it('projects live review-loop authority into bounded cards without trusting stale grants', () => {
  const root = mkdtempSync(join(tmpdir(), 'omp-identity-projection-'))
  try {
    const child = spawnSync('bun', ['-e', script], {
      env: { ...process.env, TEST_ROOT: root, OMP_REVIEW_LOOP_DIR: join(root, 'journals') },
      encoding: 'utf8',
    })
    expect(child.status, child.stderr + child.stdout).toBe(0)
    const out = JSON.parse(child.stdout.trim().split('\n').pop() ?? '')
    expect(out.unanswered).toBeUndefined()
    // A recorded per-PR grant no longer delegates. Stale grants and a lost bounded launch stay with the operator.
    expect(out.unnumbered).toEqual({ missing: 4, cards: 0, ids: 4 })
    expect(out.ids).toHaveLength(4)
    expect(out.missing).toBe(0)
    expect(out.cards).toEqual([
      ['Operator', false, null, 1],
      ['Held', false, null, 2],
      ['Stale', false, null, 3],
      ['Lost launch', false, null, 7],
      ['Independent', true, 'independent', 5],
      ['Legacy', true, 'coordinator', 4],
    ])
    expect(out.bindingOk).toBe(true)
    expect(out.operatorBinding).toBe(true)
    expect(out.otherTree).toEqual({ ids: [], cards: [], missing: 0 })
    expect(out.afterOff).toBeUndefined()
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
