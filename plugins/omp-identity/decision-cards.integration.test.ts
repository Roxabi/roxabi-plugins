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
import { join } from 'node:path'
import { detectPendingOperatorDecisionCards, detectPendingOperatorDecisionIds } from ${JSON.stringify(state)}
const root = process.env.TEST_ROOT
const repo = realpathSync(root)
const dir = join(root, 'journals')
mkdirSync(dir)
const hash = createHash('sha256').update(repo).digest('hex')
const db = new Database(join(dir, hash + '.sqlite'))
db.run('CREATE TABLE entries (id INTEGER PRIMARY KEY, at INTEGER, tree TEXT, payload TEXT)')
const add = (event) => db.query('INSERT INTO entries (at, tree, payload) VALUES (1, ?, ?)').run('/t', JSON.stringify(event))
add({ kind: 'begin', stream: 's', pr: 7, tier: 'S' })
add({ kind: 'verdict', review: 1, verdict: 'block' })
add({ kind: 'compared', review: 1, matches: [] })
add({ kind: 'decision', review: 1, decision: { impact: { kind: 'scope' }, brief: { goal: 'Choisir\\n  la voie ' + 'é'.repeat(300) }, note: '/secret/path' } })
db.close()
const decisions = new Database(join(dir, 'decisions.sqlite'))
decisions.run('CREATE TABLE decisions (number INTEGER, journal TEXT, entry INTEGER, at INTEGER)')
decisions.query('INSERT INTO decisions VALUES (?, ?, ?, ?)').run(12, hash, 4, 1)
decisions.query('INSERT INTO decisions VALUES (?, ?, ?, ?)').run(11, hash, 4, 2)
decisions.query('INSERT INTO decisions VALUES (?, ?, ?, ?)').run(13, hash, 99, 1)
decisions.close()
const env = { OMP_REVIEW_LOOP_DIR: dir }
console.log(JSON.stringify({
  ids: detectPendingOperatorDecisionIds([repo], undefined, env),
  ...detectPendingOperatorDecisionCards([repo], undefined, env),
}))
`

it('projects pending operator decisions as bounded cards keyed by their global number', () => {
  const root = mkdtempSync(join(tmpdir(), 'omp-identity-cards-'))
  try {
    const child = spawnSync('bun', ['-e', script], {
      env: { ...process.env, TEST_ROOT: root },
      encoding: 'utf8',
    })
    expect(child.status, child.stderr).toBe(0)
    const result = JSON.parse(child.stdout)
    expect(result.ids).toHaveLength(1)
    expect(result.cards).toHaveLength(1)
    const [card] = result.cards
    expect(card).toMatchObject({ reference: 'D012', pr: 7, at: 1 })
    expect(card.goal.startsWith('Choisir la voie é')).toBe(true)
    expect(Buffer.byteLength(card.goal)).toBeLessThanOrEqual(240)
    expect(JSON.stringify(card)).not.toContain('secret')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
