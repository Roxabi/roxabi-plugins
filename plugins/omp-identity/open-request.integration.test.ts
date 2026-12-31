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
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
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
const review = add({ kind: 'begin', stream: 's', pr: 7, tier: 'S' })
add({ kind: 'verdict', review, verdict: 'block' })
add({ kind: 'compared', review, matches: [] })
const entry = add({ kind: 'decision', review, decision: { impact: { kind: 'scope' }, brief: { goal: 'Choisir' } } })
db.close()
const decisions = new Database(join(journals, 'decisions.sqlite'))
decisions.run('CREATE TABLE decisions (number INTEGER, journal TEXT, entry INTEGER, at INTEGER)')
decisions.query('INSERT INTO decisions VALUES (12, ?, ?, 1)').run(hash, entry)
decisions.close()

const dir = process.env.OMP_IDENTITY_DIR
const events = new EventBus()
const handlers = {}
const notes = []
let sessionId = 's1'
const pi = { events, on: (n, h) => { handlers[n] = h }, registerCommand() {} }
const ctx = {
  cwd: root, hasUI: true, agent: { kind: 'main' },
  sessionManager: { getSessionId: () => sessionId },
  ui: { setStatus() {}, notify: (m) => notes.push(m) },
}
extension(pi)
handlers.session_start({}, ctx)
const file = () => readdirSync(dir).find((n) => n.endsWith('.json'))
const owner = file().slice(0, -5)
const pane = () => JSON.parse(readFileSync(join(dir, file()), 'utf8'))
const request = (suffix) => writeFileSync(join(dir, owner + '.open-' + suffix), '', { mode: 0o600 })
const sync = () => handlers.turn_end({}, ctx)
const got = []
const out = {}

// Without a listener no token is published and a forged click is dropped with a warning.
out.noTokenWithoutListener = pane().openToken === undefined
request('f'.repeat(32) + '-history')
sync()
out.warned = notes.length

// Listener present: token and cards (with binding) are published.
const off = events.on('omp-review-loop:open', ({ ctx: _, ...data }) => got.push(data))
sync()
const first = pane()
const card = first.decisions[0]
out.card = { reference: card.reference, delegated: card.delegated, pending: first.pendingDecisions, bound: /^[0-9a-f]{32}$/.test(card.binding) }
request(first.openToken + '-D012-' + card.binding)
request(first.openToken + '-history')
request(first.openToken + '-D012-' + 'e'.repeat(32))
sync()

// Session switch: the earlier pane file's token is dead, the new one works.
sessionId = 's2'
handlers.session_switch({}, ctx)
const second = pane()
out.tokenChanged = second.openToken !== first.openToken
request(first.openToken + '-history')
request(first.openToken + '-D012-' + card.binding)
sync()
request(second.openToken + '-history')
sync()

// Disabled listener: token withdrawn, clicks no longer dispatched.
off()
sync()
out.tokenWithdrawn = pane().openToken === undefined
request(second.openToken + '-history')
sync()
handlers.session_shutdown({}, ctx)
console.log(JSON.stringify({ ...out, got, notes: notes.length, left: readdirSync(dir) }))
`

it('round-trips the private open token with a real event bus across session switches', () => {
  const root = mkdtempSync(join(tmpdir(), 'omp-identity-open-'))
  try {
    const child = spawnSync('bun', ['-e', script], {
      env: {
        ...process.env,
        TEST_ROOT: root,
        TERN_PANE: '321',
        OMP_IDENTITY_DIR: join(root, 'panes'),
        OMP_IDENTITY_PANE_OWNER: '',
        OMP_REVIEW_LOOP_DIR: join(root, 'journals'),
        GIT_CONFIG_GLOBAL: '/dev/null',
      },
      encoding: 'utf8',
    })
    expect(child.status, child.stderr).toBe(0)
    const result = JSON.parse(child.stdout.trim().split('\n').pop() ?? '')
    expect(result).toMatchObject({
      noTokenWithoutListener: true,
      warned: 1,
      card: { reference: 'D012', delegated: false, pending: 1, bound: true },
      tokenChanged: true,
      tokenWithdrawn: true,
      notes: 2,
      left: [],
    })
    expect(result.got).toEqual([
      { reference: 'D012', binding: expect.stringMatching(/^[0-9a-f]{32}$/) },
      { reference: 'history' },
      { reference: 'history' },
    ])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
