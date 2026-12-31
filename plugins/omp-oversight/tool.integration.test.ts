import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { addCommit, addCommits, commit } from './commits-test-fixture.ts'

// Loads the plugin with the OMP loader, waits for the end of its input, then runs the actions in turn.
// An action can name the checkout it is about.
const script = `
  import { loadExtensions } from '@oh-my-pi/pi-coding-agent/extensibility/extensions/loader'
  const { extensions, errors } = await loadExtensions([process.env.TEST_ENTRY], process.env.HOME)
  if (errors.length > 0) throw new Error(JSON.stringify(errors))
  const { definition } = extensions[0].tools.get('oversight')
  console.log('ready')
  await Bun.stdin.text()
  const ctx = {
    cwd: process.env.TEST_CWD,
    agent: { id: process.env.TEST_AGENT },
    sessionManager: { getSessionId: () => process.env.TEST_SESSION },
  }
  for (const { checkout, ...action } of JSON.parse(process.env.TEST_ACTIONS)) {
    const input = { action, checkout }
    const tier = definition.approval(input)
    try {
      const { details } = await definition.execute('id', input, undefined, undefined, ctx)
      console.log(JSON.stringify({ tier, details }))
    } catch (error) {
      console.log(JSON.stringify({ tier, error: error.message }))
    }
  }
`

let home: string
let repo: string
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'oversight-tool-'))
  repo = join(home, 'repo')
  mkdirSync(repo)
  git('init', '--quiet')
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--quiet', '--allow-empty', '-m', 'first')
  addCommits(repo)
})
afterEach(() => rmSync(home, { recursive: true, force: true }))

const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, stdio: 'pipe' })

type Result = { tier: string; error?: string; details?: Record<string, unknown> }

type Session = { cwd?: string; session?: string; agent?: string; orchestrator?: string }

async function start(
  actions: object[],
  { cwd = repo, session = 'author', agent = 'Main', orchestrator = '' }: Session = {},
) {
  const child = spawn('bun', ['--no-install', '-e', script], {
    cwd: fileURLToPath(new URL('../..', import.meta.url)),
    env: {
      ...process.env,
      HOME: home,
      OMP_REVIEW_LOOP: '0',
      OMP_REVIEW_LOOP_DIR: '',
      OMP_REVIEW_COORDINATOR_SESSION: orchestrator,
      TEST_ENTRY: fileURLToPath(new URL('./index.ts', import.meta.url)),
      TEST_ACTIONS: JSON.stringify(actions),
      TEST_CWD: cwd,
      TEST_SESSION: session,
      TEST_AGENT: agent,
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
const run = async (actions: object[], session?: Session) => (await start(actions, session))()

const review = (n: number, pr = 1) => ({
  kind: 'review',
  pr,
  sha: commit(n),
  workstream: 'work',
  goal: 'Goal',
  answers: [],
  applies: [],
})
const refusal = (n: number, id: number) => ({
  kind: 'verdict',
  review: id,
  sha: commit(n),
  verdict: 'refused',
  reason: 'Because',
  reviewers: ['Critic'],
  findings: [],
})

it('holds a correction across sessions and worktrees until its step back is recorded', async () => {
  const opened = await run([review(1), refusal(1, 1), review(2), refusal(2, 3)])
  expect(opened.map(({ tier, error }) => [tier, error])).toEqual(opened.map(() => ['write', undefined]))
  expect(opened.at(-1)?.details).toMatchObject({ recorded: 4, review: { id: 3, failureCount: 1 } })

  const tree = join(home, 'tree')
  git('worktree', 'add', '--quiet', '-b', 'other-name', tree)
  const stepBack = {
    kind: 'step-back',
    review: 3,
    stepBack: 'diagnosis',
    finding: 'A',
    decision: 'B',
    nature: 'technical',
    check: 'C',
  }
  const next = { ...review(3, 2), answers: [3] }
  const [held, recorded, open, state] = await run([next, stepBack, next, { kind: 'state', workstream: 'work' }], {
    cwd: tree,
  })
  expect(held.error).toContain('PR 2 cannot be reviewed before these step backs')
  expect(recorded.details).toMatchObject({ review: { id: 3, due: [] } })
  expect(open.details).toMatchObject({ review: { id: 6, statement: 'PR 2 answers refusals 3' } })
  expect(state).toMatchObject({ tier: 'read', details: { reviews: [{ id: 1 }, { id: 3 }, { id: 6 }] } })
})

it('records the launcher of a worker, which directs it from another directory', async () => {
  const [opened] = await run([review(1)], { session: 'worker', orchestrator: 'lead' })
  expect(opened.details).toMatchObject({ session: 'worker', review: { author: 'worker', orchestrator: 'lead' } })
  // The same session, restored without its launcher, keeps its place and its orchestrator.
  const diagnosis = { kind: 'step-back', finding: 'A', decision: 'B', nature: 'technical', check: 'C' }
  const later = (n: number) => ({ ...review(n), answers: undefined })
  const recorded = await run(
    [
      ...[refusal(1, 1), later(2), refusal(2, 3), { ...diagnosis, review: 3, stepBack: 'diagnosis' }],
      ...[later(3), refusal(3, 6)],
    ],
    { session: 'worker' },
  )
  expect(recorded.map(({ error }) => error)).toEqual(recorded.map(() => undefined))
  expect(recorded.at(-1)?.details).toMatchObject({
    review: { due: ['a strategic assessment, owed by the orchestrator, session lead'] },
  })
  const assessment = { ...diagnosis, review: 6, stepBack: 'assessment', checkout: repo }
  const [assessed, read] = await run([assessment, { kind: 'state', checkout: 'repo' }], { cwd: home, session: 'lead' })
  expect(assessed.details).toMatchObject({ session: 'lead', review: { id: 6, due: [] } })
  expect(read).toMatchObject({ tier: 'read', details: { unanswered: ['6 (PR 1, work)'] } })
})

it('gives the case to an independent agent, which files its opinion under its own identity', async () => {
  await run([review(1), refusal(1, 1)])
  const opinion = { kind: 'opinion', review: 1, finding: 'A', recommendation: 'B', objections: 'C' }
  const [reviewer] = await run([opinion], { session: 'sub 1', agent: 'Critic' })
  expect(reviewer.error).toContain('Agent Critic reviewed the commit')
  const [read, filed] = await run([{ kind: 'case', review: 1 }, opinion], { session: 'sub 2', agent: 'Outsider' })
  expect(read).toMatchObject({ tier: 'read', details: { refusal: 1, goals: [{ goal: 'Goal' }] } })
  expect(filed).toMatchObject({
    tier: 'write',
    details: { review: { id: 1, opinions: [{ id: 3, agent: 'Outsider', session: 'sub 2' }] } },
  })
  const answer = { kind: 'answer', opinion: 3, answer: 'D', decision: 'E', nature: 'technical', check: 'F' }
  const next = { ...review(2), answers: undefined }
  const [held, answered, opened] = await run([next, answer, next])
  expect(held.error).toContain('an answer to opinion 3, owed by the author, session author')
  expect(answered.error).toBeUndefined()
  expect(opened.error).toBeUndefined()
})

it('refuses a commit that the clone does not hold, and records nothing', async () => {
  const other = join(home, 'other')
  mkdirSync(other)
  execFileSync('git', ['init', '--quiet'], { cwd: other, stdio: 'pipe' })
  addCommit(other, 10)
  const [unknown, foreign] = await run([review(11), review(10)])
  expect(unknown.error).toContain(`Commit ${commit(11)} is not in the clone of ${repo}`)
  expect(foreign.error).toContain(
    `Commit ${commit(10)} is not in the clone of ${repo}. Fetch it there, or name in checkout`,
  )
  expect(existsSync(join(home, '.local'))).toBe(false)
  expect(existsSync(join(repo, '.git', 'omp-oversight'))).toBe(false)

  const [opened] = await run([{ ...review(10), checkout: other }])
  expect(opened.details).toMatchObject({ review: { id: 1, sha: commit(10) } })
})

it('creates nothing when it reads, or refuses the first action', async () => {
  const blank = { ...refusal(1, 1), reason: '   ' }
  const [state, refused, invalid] = await run([{ kind: 'state' }, refusal(1, 1), blank])
  expect(state.details).toEqual({
    session: 'author',
    agent: 'Main',
    pending: [],
    unanswered: [],
    waiting: [],
    unfinishedInCurrentPlugin: [],
  })
  expect(refused.error).toBe('Review 1 is not awaiting a verdict')
  expect(invalid.error).toContain('was "   "')
  expect(existsSync(join(home, '.local'))).toBe(false)
  expect(existsSync(join(repo, '.git', 'omp-oversight'))).toBe(false)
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
