import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'

const index = fileURLToPath(new URL('./index.ts', import.meta.url))
const state = fileURLToPath(new URL('./state.ts', import.meta.url))
const bus = fileURLToPath(
  new URL('../../node_modules/@oh-my-pi/pi-coding-agent/src/utils/event-bus.ts', import.meta.url),
)

const script = `
import { Database } from 'bun:sqlite'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { EventBus } from ${JSON.stringify(bus)}
import extension from ${JSON.stringify(index)}
import { detectGitIdentity } from ${JSON.stringify(state)}
const root = process.env.TEST_ROOT
execFileSync('git', ['init', '-q', root])
const git = detectGitIdentity(root)
const hash = createHash('sha256').update(git.repoKey).digest('hex')
const journals = process.env.OMP_REVIEW_LOOP_DIR
mkdirSync(journals)
const db = new Database(join(journals, hash + '.sqlite'))
db.run('CREATE TABLE entries (id INTEGER PRIMARY KEY, at INTEGER, tree TEXT, payload TEXT)')
const add = (event) => Number(db.query('INSERT INTO entries (at, tree, payload) VALUES (1, ?, ?)').run(git.tree, JSON.stringify(event)).lastInsertRowid)
// One operator-held proposal and one held by the coordinator, both interrupted before numbering.
const r1 = add({ kind: 'begin', stream: 's', pr: 7, tier: 'S' })
add({ kind: 'verdict', review: r1, verdict: 'block' })
add({ kind: 'compared', review: r1, matches: [] })
const operatorEntry = add({ kind: 'decision', review: r1, decision: { impact: { kind: 'scope' }, brief: { goal: 'A' } } })
const owner = 'owner-reconcile'
const orch = new Database(join(journals, 'orchestrators.sqlite'))
orch.run('CREATE TABLE events (id INTEGER PRIMARY KEY, at INTEGER NOT NULL, kind TEXT NOT NULL, owner TEXT NOT NULL, pid INTEGER NOT NULL, session TEXT NOT NULL)')
orch.run('INSERT INTO events VALUES (1, 1, ?, ?, ?, ?)', ['autonomy', owner, process.pid, 'x'])
orch.close()
const r2 = add({ kind: 'begin', stream: 't', pr: 8, tier: 'S', budget: 'bounded', coordinator: process.pid, coordinatorSession: 'x', launch: { pid: process.pid, session: 'x', owner }, autonomy: { id: 1, standalone: false } })
add({ kind: 'verdict', review: r2, verdict: 'block' })
const r3 = add({ kind: 'begin', stream: 't', pr: 8, tier: 'S' })
add({ kind: 'verdict', review: r3, verdict: 'block' })
add({ kind: 'compared', review: r3, matches: [] })
const delegatedEntry = add({ kind: 'decision', review: r3, decision: { impact: { kind: 'technical' }, brief: { goal: 'B' } }, arbitration: { actor: 'coordinator', reason: 'Within the mandate' } })
db.close()

const dir = process.env.OMP_IDENTITY_DIR
const events = new EventBus()
const handlers = {}
const pi = { events, on: (n, h) => { handlers[n] = h }, registerCommand() {} }
const ctx = {
  cwd: root, hasUI: true, agent: { kind: 'main' },
  sessionManager: { getSessionId: () => 's1' },
  ui: { setStatus() {}, notify() {} },
}
extension(pi)
const pane = () => JSON.parse(readFileSync(join(dir, readdirSync(dir).find((n) => n.endsWith('.json'))), 'utf8'))
const sync = () => handlers.turn_end({}, ctx)
const out = {}
handlers.session_start({}, ctx)
// No registry at all and no listener: counted, not signalled, no cards, counters untouched.
out.before = { missing: pane().unnumberedDecisions, cards: pane().decisions?.length ?? 0, pending: pane().pendingDecisions }
let calls = 0
events.on('omp-review-loop:reconcile', () => { calls++ })
sync()
sync()
out.calls = calls
// The listener repairs the registry; the next tick publishes both cards and clears the flag.
const decisions = new Database(join(journals, 'decisions.sqlite'))
decisions.run('CREATE TABLE decisions (number INTEGER, journal TEXT, entry INTEGER, at INTEGER)')
decisions.query('INSERT INTO decisions VALUES (1, ?, ?, 1)').run(hash, operatorEntry)
decisions.query('INSERT INTO decisions VALUES (2, ?, ?, 1)').run(hash, delegatedEntry)
decisions.close()
sync()
const after = pane()
out.after = { missing: after.unnumberedDecisions, refs: after.decisions.map((c) => c.reference + ':' + c.delegated), pending: after.pendingDecisions }
sync()
out.callsAfter = calls
handlers.session_shutdown({}, ctx)
console.log(JSON.stringify(out))
`

it('detects unnumbered proposals incl. coordinator-held, signals once, and recovers on the next tick', () => {
  const root = mkdtempSync(join(tmpdir(), 'omp-identity-reconcile-'))
  try {
    const child = spawnSync('bun', ['-e', script], {
      env: {
        ...process.env,
        TEST_ROOT: root,
        TERN_PANE: '322',
        OMP_IDENTITY_DIR: join(root, 'panes'),
        OMP_IDENTITY_PANE_OWNER: '',
        OMP_REVIEW_LOOP_DIR: join(root, 'journals'),
        GIT_CONFIG_GLOBAL: '/dev/null',
      },
      encoding: 'utf8',
    })
    expect(child.status, child.stderr).toBe(0)
    expect(JSON.parse(child.stdout.trim().split('\n').pop() ?? '')).toEqual({
      before: { missing: 2, cards: 0, pending: 2 },
      calls: 1,
      after: { refs: ['D001:false', 'D002:false'], pending: 2 },
      callsAfter: 1,
    })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
