import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'

const state = fileURLToPath(new URL('./state.ts', import.meta.url))

const script = `
import { Database } from 'bun:sqlite'
import { createHash } from 'node:crypto'
import { mkdirSync, realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { detectPendingOperatorDecisionCards, detectPendingOperatorDecisionIds } from ${JSON.stringify(state)}
const root = process.env.TEST_ROOT
const repo = realpathSync(root)
const dir = join(root, 'journals')
mkdirSync(dir)
const hash = createHash('sha256').update(repo).digest('hex')
const db = new Database(join(dir, hash + '.sqlite'))
db.run('CREATE TABLE entries (id INTEGER PRIMARY KEY, at INTEGER, tree TEXT, payload TEXT)')
const add = (event) => Number(db.query('INSERT INTO entries (at, tree, payload) VALUES (1, ?, ?)').run('/t', JSON.stringify(event)).lastInsertRowid)
const r1 = add({ kind: 'begin', stream: 's', pr: 7, tier: 'S' })
add({ kind: 'verdict', review: r1, verdict: 'block' })
add({ kind: 'compared', review: r1, matches: [] })
const operatorEntry = add({ kind: 'decision', review: r1, decision: { impact: { kind: 'scope' }, brief: { goal: 'Choisir\\n  la voie ' + 'é'.repeat(300) }, note: '/secret/path' } })
// A bounded review whose second block is held by its coordinator.
const owner = 'owner-cards'
const orch = new Database(join(dir, 'orchestrators.sqlite'))
orch.run('CREATE TABLE events (id INTEGER PRIMARY KEY, at INTEGER NOT NULL, kind TEXT NOT NULL, owner TEXT NOT NULL, pid INTEGER NOT NULL, session TEXT NOT NULL)')
orch.run('INSERT INTO events VALUES (1, 1, ?, ?, ?, ?)', ['autonomy', owner, process.pid, 'x'])
orch.close()
const r2 = add({ kind: 'begin', stream: 't', pr: 8, tier: 'S', budget: 'bounded', coordinator: process.pid, coordinatorSession: 'x', launch: { pid: process.pid, session: 'x', owner }, autonomy: { id: 1, standalone: false } })
add({ kind: 'verdict', review: r2, verdict: 'block' })
const r3 = add({ kind: 'begin', stream: 't', pr: 8, tier: 'S' })
add({ kind: 'verdict', review: r3, verdict: 'block' })
add({ kind: 'compared', review: r3, matches: [] })
const delegatedEntry = add({ kind: 'decision', review: r3, decision: { impact: { kind: 'technical' }, brief: { goal: 'Déléguée' } }, arbitration: { actor: 'coordinator', reason: 'Within the mandate' } })
const r4 = add({ kind: 'begin', stream: 'u', pr: 9, tier: 'S' })
add({ kind: 'verdict', review: r4, verdict: 'block' })
add({ kind: 'compared', review: r4, matches: [] })
const action = 'Move the draft ' + 'é'.repeat(90)
const currentEntry = add({ kind: 'decision', review: r4, decision: { kind: 'technical', problem: 'Reload drops the draft', action, cost: 'Local until cleared', check: 'Reload twice' } })
db.close()
const decisions = new Database(join(dir, 'decisions.sqlite'))
decisions.run('CREATE TABLE decisions (number INTEGER, journal TEXT, entry INTEGER, at INTEGER)')
const row = (n, entry, at) => decisions.query('INSERT INTO decisions VALUES (?, ?, ?, ?)').run(n, hash, entry, at)
row(12, operatorEntry, 1)
row(11, operatorEntry, 2)
row(14, delegatedEntry, 1)
row(15, currentEntry, 1)
row(13, 99, 1)
decisions.close()
const env = { OMP_REVIEW_LOOP_DIR: dir }
const binding = (entry) => createHash('sha256').update(resolve(dir, hash + '.sqlite') + ':' + entry + ':1').digest('hex').slice(0, 32)
console.log(JSON.stringify({
  ids: detectPendingOperatorDecisionIds([repo], undefined, env),
  ...detectPendingOperatorDecisionCards([repo], undefined, env),
  bindings: [binding(operatorEntry), binding(delegatedEntry)],
  project: repo.split('/').pop(),
}))
`

it('projects every pending proposal as an operator card and marks none delegated', () => {
  const root = mkdtempSync(join(tmpdir(), 'omp-identity-cards-'))
  try {
    const child = spawnSync('bun', ['-e', script], {
      env: { ...process.env, TEST_ROOT: root },
      encoding: 'utf8',
    })
    expect(child.status, child.stderr).toBe(0)
    const result = JSON.parse(child.stdout)
    expect(result.ids).toHaveLength(3)
    expect(result.cards).toHaveLength(3)
    const [card, held, current] = result.cards
    expect(card).toMatchObject({
      reference: 'D012',
      pr: 7,
      at: 1,
      binding: result.bindings[0],
      project: result.project,
      delegated: false,
    })
    expect(held).toMatchObject({
      reference: 'D014',
      pr: 8,
      goal: 'Déléguée',
      binding: result.bindings[1],
      delegated: false,
    })
    expect(card.goal.startsWith('Choisir la voie é')).toBe(true)
    expect(Buffer.byteLength(card.goal)).toBeLessThanOrEqual(240)
    expect(current).toMatchObject({ reference: 'D015', pr: 9, delegated: false })
    expect(current.goal).toHaveLength(80)
    expect(current.goal.startsWith('Move the draft é')).toBe(true)
    expect(current.goal).not.toContain('Reload drops')
    expect(JSON.stringify(result.cards)).not.toContain('secret')
    expect(JSON.stringify(result.cards)).not.toContain(root)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
