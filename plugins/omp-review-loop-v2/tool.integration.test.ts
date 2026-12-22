import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, expect, it } from 'vitest'

// Loads the plugin with the OMP loader, waits for the end of its input, then runs the actions in turn.
const script = `
  import { loadExtensions } from '@oh-my-pi/pi-coding-agent/extensibility/extensions/loader'
  const { extensions, errors } = await loadExtensions([process.env.TEST_ENTRY], process.env.HOME)
  if (errors.length > 0) throw new Error(JSON.stringify(errors))
  const { definition } = extensions[0].tools.get('review_loop_v2')
  console.log('ready')
  await Bun.stdin.text()
  for (const action of JSON.parse(process.env.TEST_ACTIONS)) {
    const input = { action }
    const tier = definition.approval(input)
    try {
      const { details } = await definition.execute('id', input, undefined, undefined, { cwd: process.env.TEST_CWD })
      console.log(JSON.stringify({ tier, details }))
    } catch (error) {
      console.log(JSON.stringify({ tier, error: error.message }))
    }
  }
`

let home: string
let repo: string
beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'review-loop-v2-tool-')))
  repo = join(home, 'repo')
  mkdirSync(repo)
  git('init', '--quiet')
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--quiet', '--allow-empty', '-m', 'first')
})
afterEach(() => rmSync(home, { recursive: true, force: true }))

const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: 'pipe' }).trim()

type Result = { tier: string; error?: string; details?: Record<string, unknown> }

async function start(actions: object[], cwd = repo) {
  const child = spawn('bun', ['--no-install', '-e', script], {
    cwd: fileURLToPath(new URL('../..', import.meta.url)),
    env: {
      ...process.env,
      HOME: home,
      OMP_REVIEW_LOOP: '0',
      OMP_REVIEW_LOOP_DIR: '',
      TEST_ENTRY: fileURLToPath(new URL('./index.ts', import.meta.url)),
      TEST_ACTIONS: JSON.stringify(actions),
      TEST_CWD: cwd,
    },
    stdio: 'pipe',
  })
  let stdout = ''
  let stderr = ''
  child.stdout.on('data', (data) => {
    stdout += data
  })
  child.stderr.on('data', (data) => {
    stderr += data
  })
  const closed = once(child, 'close')
  await Promise.race([once(child.stdout, 'data'), closed])
  return async (): Promise<Result[]> => {
    child.stdin.end()
    const [code] = await closed
    expect(code, stderr).toBe(0)
    return stdout
      .trim()
      .split('\n')
      .slice(1)
      .map((line) => JSON.parse(line))
  }
}
const run = async (actions: object[], cwd?: string) => (await start(actions, cwd))()

const commit = (n: number) => String(n).padStart(40, '0')
const review = (n: number, pr = 1) => ({
  kind: 'review',
  pr,
  sha: commit(n),
  tier: 'M',
  workstream: 'work',
  answers: [],
  applies: [],
})
const refusal = (n: number, id: number) => ({
  kind: 'verdict',
  review: id,
  sha: commit(n),
  verdict: 'refused',
  reason: 'Because',
})

it('holds a correction across sessions and worktrees until its step back is recorded', async () => {
  const opened = await run([review(1), refusal(1, 1), review(2), refusal(2, 3)])
  expect(opened.map(({ tier, error }) => [tier, error])).toEqual(opened.map(() => ['write', undefined]))
  expect(opened.at(-1)?.details).toMatchObject({ recorded: 4, pending: [], unanswered: [{ id: 3, failureCount: 1 }] })

  const tree = join(home, 'tree')
  git('worktree', 'add', '--quiet', '-b', 'other-name', tree)
  const stepBack = { kind: 'step-back', review: 3, stepBack: 'diagnosis', finding: 'A', decision: 'B', check: 'C' }
  const next = { ...review(3, 2), answers: [3] }
  const [held, recorded, open, state] = await run([next, stepBack, next, { kind: 'state', workstream: 'work' }], tree)
  expect(held.error).toContain('PR 2 cannot be reviewed before these step backs')
  expect(recorded.details).toMatchObject({ unanswered: [{ id: 3, due: [] }] })
  expect(open.details).toMatchObject({ pending: [{ id: 6, statement: 'PR 2 answers refusals 3' }] })
  expect(state).toMatchObject({ tier: 'read', details: { reviews: [{ id: 1 }, { id: 3 }, { id: 6 }] } })
})

it('creates nothing when it reads, or refuses the first action', async () => {
  const blank = { ...refusal(1, 1), reason: '   ' }
  const [state, refused, invalid] = await run([{ kind: 'state' }, refusal(1, 1), blank])
  expect(state.details).toEqual({ pending: [], unanswered: [] })
  expect(refused.error).toBe('Review 1 is not awaiting a verdict')
  expect(invalid.error).toContain('was "   "')
  expect(existsSync(join(home, '.local'))).toBe(false)
  expect(existsSync(join(repo, '.git', 'omp-review-loop-v2'))).toBe(false)
})

it.each([
  ['the first ones of the clone', []],
  ['on a journal in use', [review(9, 9)]],
])('admits one of several simultaneous reviews of a PR, %s', async (_name, before) => {
  if (before.length > 0) await run(before)
  // Every process is loaded and waiting before any of them starts.
  const sessions = await Promise.all([1, 2, 3, 4, 5, 6].map((n) => start([review(n)])))
  const results = (await Promise.all(sessions.map((go) => go()))).flat()
  const errors = results.flatMap(({ error }) => error ?? [])
  expect(errors).toHaveLength(5)
  for (const error of errors) expect(error).toContain('PR 1 already has a pending review')
})

// Records events with the current plugin itself, at the path of the repository.
function recordInCurrentPlugin(events: object[]) {
  const code = `
    const { openJournal } = await import(process.env.TEST_MODULE)
    const journal = openJournal(process.env.TEST_REPO)
    for (const event of JSON.parse(process.env.TEST_EVENTS)) journal.append(journal.lastId(), 'tree', event)
    journal.close()
  `
  execFileSync('bun', ['--no-install', '-e', code], {
    env: {
      ...process.env,
      HOME: home,
      OMP_REVIEW_LOOP_DIR: '',
      TEST_MODULE: fileURLToPath(new URL('../omp-review-loop/journal.ts', import.meta.url)),
      TEST_REPO: join(repo, '.git'),
      TEST_EVENTS: JSON.stringify(events),
    },
    stdio: 'pipe',
  })
}
const currentFiles = () => {
  const directory = join(home, '.local', 'state', 'omp-review-loop')
  return readdirSync(directory).map((file) => [file, readFileSync(join(directory, file), 'base64')])
}
const newCommit = () => {
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--quiet', '--allow-empty', '-m', 'next')
  return git('rev-parse', 'HEAD')
}
const begin = (pr: number, sha: string) => ({ kind: 'begin', stream: 'work', pr, sha, tier: 'M' })
const block = (id: number) => ({ kind: 'verdict', review: id, verdict: 'block', findings: [{ invariant: 'Kept' }] })

it('does not open a review while the current plugin has one pending on the PR, then answers its refusal', async () => {
  recordInCurrentPlugin([begin(1, newCommit())])
  const before = currentFiles()
  const { answers: _, ...next } = review(1)
  const [pending] = await run([next])
  expect(pending.error).toContain('PR 1 has a pending review of commit')
  expect(existsSync(join(repo, '.git', 'omp-review-loop-v2'))).toBe(false)
  expect(currentFiles()).toEqual(before)

  recordInCurrentPlugin([block(1)])
  const judged = currentFiles()
  const [opened] = await run([next])
  expect(opened.details).toMatchObject({ pending: [{ statement: 'PR 1 answers refusals v1-1-1' }], unanswered: [] })
  expect(currentFiles()).toEqual(judged)
})

it('keeps a refusal of the current plugin that a review answers once Git deleted its commit', async () => {
  const base = git('rev-parse', 'HEAD')
  recordInCurrentPlugin([begin(1, newCommit()), block(1), begin(5, git('rev-parse', 'HEAD')), block(3)])
  await run([{ ...review(1, 2), answers: ['v1-1-1'] }])
  git('update-ref', 'HEAD', base)
  git('reflog', 'expire', '--expire=now', '--all')
  git('gc', '--quiet', '--prune=now')
  const [state] = await run([{ kind: 'state', workstream: 'work' }])
  expect(state.details).toMatchObject({ reviews: [{ id: 'v1-1-1' }, { pr: 2 }], unanswered: [] })
})

it('keeps the history of the current plugin once the state showed it, even if the clone moves before any action', async () => {
  recordInCurrentPlugin([begin(1, newCommit()), block(1)])
  const [before] = await run([{ kind: 'state' }])
  const moved = join(home, 'moved')
  renameSync(repo, moved)
  const [after] = await run([{ kind: 'state' }], moved)
  expect(after.details).toMatchObject({ unanswered: [{ id: 'v1-1-1' }] })
  expect(after.details).toEqual(before.details)
})
