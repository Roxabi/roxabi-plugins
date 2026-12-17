import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'

const index = fileURLToPath(new URL('./index.ts', import.meta.url))
const bus = fileURLToPath(
  new URL('../../node_modules/@oh-my-pi/pi-coding-agent/src/utils/event-bus.ts', import.meta.url),
)

const script = `
import { existsSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { EventBus } from ${JSON.stringify(bus)}
import extension from ${JSON.stringify(index)}
const dir = process.env.OMP_IDENTITY_DIR
const events = new EventBus()
const handlers = {}
const notes = []
const pi = { events, on: (n, h) => { handlers[n] = h }, registerCommand() {} }
const ctx = {
  cwd: process.env.TEST_ROOT, hasUI: true, agent: { kind: 'main' },
  sessionManager: { getSessionId: () => 's' },
  ui: { setStatus() {}, notify: (m) => notes.push(m) },
}
extension(pi)
handlers.session_start({}, ctx)
const owner = readdirSync(dir).find((n) => n.endsWith('.json')).slice(0, -5)
const request = (suffix) => writeFileSync(join(dir, owner + '.open-' + suffix), '', { mode: 0o600 })
const got = []
// No listener: the fresh request waits.
request('D001')
handlers.turn_end({}, ctx)
const waited = existsSync(join(dir, owner + '.open-D001'))
events.on('omp-review-loop:open', (data) => got.push(data.reference))
handlers.turn_end({}, ctx)
handlers.turn_end({}, ctx)
// A click from the previous session is dropped by a session switch.
request('history')
handlers.session_switch({}, ctx)
handlers.turn_end({}, ctx)
request('D002;touch-x')
request('history')
handlers.turn_end({}, ctx)
handlers.session_shutdown({}, ctx)
console.log(JSON.stringify({ waited, got, left: readdirSync(dir).map((n) => n.replace(owner, 'O')) }))
`

it('delivers a Tern open request once through a real event bus and drops it on session switch', () => {
  const root = mkdtempSync(join(tmpdir(), 'omp-identity-open-'))
  try {
    const panes = join(root, 'panes')
    const child = spawnSync('bun', ['-e', script], {
      env: {
        ...process.env,
        TEST_ROOT: root,
        TERN_PANE: '321',
        OMP_IDENTITY_DIR: panes,
        OMP_IDENTITY_PANE_OWNER: '',
        OMP_REVIEW_LOOP_DIR: join(root, 'journals'),
      },
      encoding: 'utf8',
    })
    expect(child.status, child.stderr).toBe(0)
    expect(JSON.parse(child.stdout.trim().split('\n').pop() ?? '')).toEqual({
      waited: true,
      got: ['D001', 'history'],
      left: ['O.open-D002;touch-x'],
    })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
