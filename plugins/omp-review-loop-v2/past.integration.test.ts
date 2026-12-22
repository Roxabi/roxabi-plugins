import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, expect, it } from 'vitest'

const label = join('.git', 'omp-review-loop-v2')

let root: string
let current: string
let repo: string

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'review-loop-v2-past-')))
  current = join(root, '.local', 'state', 'omp-review-loop')
  repo = init('repo')
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], {
    cwd,
    encoding: 'utf8',
    stdio: 'pipe',
  }).trim()
const head = (cwd: string) => git(cwd, 'rev-parse', 'HEAD')

function init(name: string) {
  const cwd = join(root, name)
  mkdirSync(cwd)
  git(cwd, 'init', '--quiet')
  // The message makes the commit differ from those of the other repositories.
  git(cwd, 'commit', '--quiet', '--allow-empty', '-m', `first of ${name}`)
  return cwd
}

// bun:sqlite exists only in Bun, so every call runs in a Bun process, with a temporary home for its state.
function bun(code: string, call: object, extra: NodeJS.ProcessEnv = {}) {
  const result = spawnSync('bun', ['--no-install', '-e', code], {
    cwd: fileURLToPath(new URL('../..', import.meta.url)),
    encoding: 'utf8',
    env: {
      ...process.env,
      HOME: root,
      OMP_REVIEW_LOOP: '0',
      OMP_REVIEW_LOOP_DIR: '',
      OMP_REVIEW_COORDINATOR_SESSION: '',
      TEST_CALL: JSON.stringify(call),
      ...extra,
    },
  })
  expect(result.status, result.stderr).toBe(0)
  return JSON.parse(result.stdout)
}

const contents = (directory: string) =>
  existsSync(directory)
    ? readdirSync(directory).map((file) => {
        const path = join(directory, file)
        return [file, readFileSync(path, 'base64'), statSync(path).mtimeMs]
      })
    : []

type Step = { action?: object; command?: string; cwd?: string }
type Unfinished = { pr: number; sha: string; reason: string }[]
type Result = { details?: { unfinishedInCurrentPlugin: Unfinished } & Record<string, unknown>; error?: string }

/** Plays actions of the tool and commands of the operator. The files of the current plugin must not change. */
function play(steps: Step[], extra: NodeJS.ProcessEnv = {}): Result[] {
  const directory = extra.OMP_REVIEW_LOOP_DIR ?? current
  const before = contents(directory)
  const results = bun(
    `
      import { loadExtensions } from '@oh-my-pi/pi-coding-agent/extensibility/extensions/loader'
      const { entry, steps } = JSON.parse(process.env.TEST_CALL)
      const { extensions: [{ tools, commands }], errors } = await loadExtensions([entry], process.env.HOME)
      if (errors.length > 0) throw new Error(JSON.stringify(errors))
      const results = []
      for (const { cwd, action, command } of steps) {
        const ui = { confirm: () => true, select: () => 'Accept', editor: () => 'Because', notify() {} }
        const sessionManager = { getSessionId: () => command ? 'operator' : 'author' }
        const ctx = { cwd, hasUI: true, ui, agent: { id: 'Main', kind: 'main' }, sessionManager }
        try {
          if (command) results.push({ done: await commands.get('review-loop-v2').handler(command, ctx) })
          else results.push({ details: (await tools.get('review_loop_v2').definition.execute('id', { action }, undefined, undefined, ctx)).details })
        } catch (error) {
          results.push({ error: error.message })
        }
      }
      console.log(JSON.stringify(results))
    `,
    {
      entry: fileURLToPath(new URL('./index.ts', import.meta.url)),
      steps: steps.map((step) => ({ cwd: repo, ...step })),
    },
    extra,
  )
  expect(contents(directory)).toEqual(before)
  return results
}

const state = { action: { kind: 'state' } }
const decision = { action: { kind: 'decision', workstream: 'work', decision: 'Any', nature: 'technical' } }
const review = (pr: number, sha: string, answers: number[] | undefined = []) => ({
  action: { kind: 'review', pr, sha, tier: 'M', workstream: 'work', goal: 'Goal', answers, applies: [] },
})
const unfinished = (cwd: string, extra?: NodeJS.ProcessEnv) =>
  play([{ ...state, cwd }], extra)[0].details?.unfinishedInCurrentPlugin
const prs = (cwd: string) => unfinished(cwd)?.map(({ pr }) => pr)

/** Records events with the current plugin itself, at the path of `cwd`. Returns the path of its journal. */
const record = (cwd: string, events: object[], extra?: NodeJS.ProcessEnv): string =>
  bun(
    `
      const { module, repo, events } = JSON.parse(process.env.TEST_CALL)
      const { journalPath, openJournal } = await import(module)
      const journal = openJournal(repo)
      for (const event of events) journal.append(journal.lastId(), 'tree', event)
      journal.close()
      console.log(JSON.stringify(journalPath(repo)))
    `,
    {
      module: fileURLToPath(new URL('../omp-review-loop/journal.ts', import.meta.url)),
      repo: join(cwd, '.git'),
      events,
    },
    extra,
  )

const begin = (pr: number, sha: string) => ({ kind: 'begin', stream: 'work', pr, sha, tier: 'M' })
const verdict = (id: number, value: 'approve' | 'block') => ({
  kind: 'verdict',
  review: id,
  verdict: value,
  findings: [],
})
const stop = (id: number, kind = 'operator') => ({ kind, review: id, action: 'stop' })

it('keeps pending and refused PRs in the current plugin, and starts a new chain for the others', () => {
  const sha = head(repo)
  record(repo, [
    ...[begin(1, sha), begin(2, sha), begin(3, sha), begin(4, sha), begin(5, sha), begin(6, sha)],
    ...[verdict(2, 'block'), verdict(3, 'block'), verdict(4, 'block'), verdict(5, 'approve')],
    // PR 3: refused then stopped. PR 4: refused, corrected, approved. PR 6: stopped without any verdict.
    ...[stop(3, 'coordinator'), begin(4, sha), verdict(12, 'approve'), stop(6)],
    // PR 7: refused, then the review of its correction was stopped.
    ...[begin(7, sha), verdict(15, 'block'), begin(7, sha), stop(17)],
    // Neither closes a review.
    { kind: 'operator', review: 1, action: 'revise', feedback: 'smaller' },
    { kind: 'coordinator', review: 1, decisionId: 4, coordinator: 7, action: 'analyze' },
  ])
  const listed = [
    { pr: 1, sha, reason: 'pending review' },
    { pr: 2, sha, reason: 'refused' },
    { pr: 3, sha, reason: 'refused' },
    { pr: 7, sha, reason: 'refused' },
  ]
  expect(unfinished(repo)).toEqual(listed)
  expect(existsSync(join(repo, label))).toBe(false)
  expect(readdirSync(join(root, '.local', 'state'))).toEqual(['omp-review-loop'])

  const [pending, refused, unnamed, ...open] = play([
    review(1, sha),
    review(2, sha),
    { action: { ...review(8, sha).action, answers: undefined } },
    ...[4, 5, 6, 8].map((pr) => review(pr, sha)),
    state,
  ])
  expect(pending.error).toContain(`it has a pending review, of commit ${sha}. Continue in the current plugin`)
  expect(refused.error).toContain(`its last verdict is a refusal, of commit ${sha}. Continue in the current plugin`)
  expect(unnamed.error).toContain(
    'PRs not finished in the current plugin: 1 (pending review), 2 (refused), 3 (refused), 7 (refused). If PR 8 corrects one of them, continue in the current plugin',
  )
  expect(open.map(({ error }) => error)).toEqual([undefined, undefined, undefined, undefined, undefined])
  expect(open.at(-1)?.details).toMatchObject({
    pending: [4, 5, 6, 8].map((pr) => ({ pr, statement: `PR ${pr} answers no refusal`, failureCount: 0 })),
    unanswered: [],
    unfinishedInCurrentPlugin: listed,
  })
  // Nothing of the current plugin enters the history, not even the path of its journal.
  expect(JSON.stringify(play([{ action: { kind: 'state', workstream: 'work' } }]))).not.toContain('currentJournals')
})

it('does not give a product the reviews of the template it was cloned from', () => {
  record(repo, [begin(1, head(repo)), verdict(1, 'block')])
  git(root, 'clone', '--quiet', repo, 'product')
  const product = join(root, 'product')
  expect(git(product, 'cat-file', '-t', head(repo))).toBe('commit')
  expect(prs(product)).toEqual([])
  expect(play([{ ...review(1, head(product)), cwd: product }])[0].error).toBeUndefined()
  expect(prs(repo)).toEqual([1])
})

it('separates two repositories that used the same path in turn, and follows the one that moved', () => {
  record(repo, [begin(1, head(repo)), verdict(1, 'block'), begin(2, head(repo))])
  expect(play([decision])[0].error).toBeUndefined()
  const moved = join(root, 'moved')
  renameSync(repo, moved)
  renameSync(init('second'), repo)
  // The same number in both repositories, with opposite verdicts.
  record(repo, [begin(1, head(repo)), verdict(4, 'approve'), begin(3, head(repo))])
  expect(prs(repo)).toEqual([3])
  expect(prs(moved)).toEqual([1, 2])
  const [opened, held] = play([review(1, head(repo)), { ...review(1, head(moved)), cwd: moved }])
  expect(opened.error).toBeUndefined()
  expect(held.error).toContain(`its last verdict is a refusal, of commit ${head(moved)}`)

  // A stopped review at the new path, in another journal, does not hide the refusal at the former one.
  record(moved, [begin(1, head(moved)), stop(1), begin(4, head(moved))])
  expect(prs(moved)).toEqual([1, 2, 4])
  // No order tells whether an approval came later: the operator does.
  record(moved, [begin(1, head(moved)), verdict(4, 'approve')])
  const inMoved = [{ ...review(1, head(moved)), cwd: moved }]
  expect(play(inMoved)[0].error).toContain('its last verdict is a refusal')
  const [attached, open] = play([{ command: 'attach .', cwd: moved }, ...inMoved])
  expect([attached.error, open.error]).toEqual([undefined, undefined])
  expect(prs(moved)).toEqual([4])
})

it.each([
  ['an intervention', 'hold 9'],
  ['an answer to a decision', 'R001'],
])('remembers the journal at a new path with %s', (_name, command) => {
  const scope = { action: { ...decision.action, nature: 'scope' } }
  expect(play([review(9, head(repo)), scope]).map(({ error }) => error)).toEqual([undefined, undefined])
  const moved = join(root, 'moved')
  renameSync(repo, moved)
  record(moved, [begin(1, head(moved)), verdict(1, 'block')])
  expect(play([{ command, cwd: moved }])[0].error).toBeUndefined()
  const again = join(root, 'again')
  renameSync(moved, again)
  expect(prs(again)).toEqual([1])
  // Back at a former path, the journal there is still read once and remembered.
  renameSync(again, repo)
  record(repo, [begin(2, head(repo))])
  expect(play([{ command: 'hold 9' }])[0].error).toBeUndefined()
  renameSync(repo, again)
  expect(prs(again)).toEqual([1, 2])
})

it('sees a journal attached while the review was opening', async () => {
  const journal = record(repo, [begin(1, head(repo)), verdict(1, 'block')])
  const moved = join(root, 'moved')
  renameSync(repo, moved)
  expect(play([{ ...decision, cwd: moved }])[0].error).toBeUndefined()
  // Holds the write lock while the review starts, as a slow attachment would. The delay is real: nothing outside
  // SQLite tells when another process waits for its lock. If it is too short, the test passes without the race.
  const holder = spawn(
    'bun',
    [
      '-e',
      `
        import { Database } from 'bun:sqlite'
        const db = new Database(process.env.TEST_JOURNAL)
        db.run('BEGIN IMMEDIATE')
        console.log('locked')
        await Bun.sleep(3000)
        const event = { kind: 'attach', currentJournals: [process.env.TEST_ATTACHED], session: 'operator' }
        db.run('INSERT INTO events (at, event) VALUES (1, ?)', [JSON.stringify(event)])
        db.run('COMMIT')
      `,
    ],
    {
      cwd: root,
      env: {
        ...process.env,
        TEST_JOURNAL: join(
          root,
          '.local/state/omp-review-loop-v2',
          `${readFileSync(join(moved, label), 'utf8').trim()}.sqlite`,
        ),
        TEST_ATTACHED: journal,
      },
      stdio: 'pipe',
    },
  )
  const closed = once(holder, 'close')
  await once(holder.stdout, 'data')
  expect(play([{ ...review(1, head(moved)), cwd: moved }])[0].error).toContain('its last verdict is a refusal')
  expect((await closed)[0]).toBe(0)
})

it('shares the reviews of a template with a product at its former path, an accepted limit', () => {
  record(repo, [begin(1, head(repo)), verdict(1, 'block')])
  const template = join(root, 'template')
  renameSync(repo, template)
  git(root, 'clone', '--quiet', template, 'repo')
  expect(play([review(1, head(repo))])[0].error).toContain('its last verdict is a refusal')
  record(repo, [begin(1, head(repo)), verdict(3, 'approve')])
  expect(play([review(1, head(repo))])[0].error).toBeUndefined()
})

it('attaches nothing by itself without a journal at the path, then the chosen one', () => {
  const journal = record(repo, [begin(1, head(repo)), verdict(1, 'block')])
  const moved = join(root, 'moved')
  renameSync(repo, moved)
  const stranger = init('stranger')
  const [none, foreign, unknown] = play([
    { ...state, cwd: moved },
    { command: `attach ${journal}`, cwd: stranger },
    { command: 'attach elsewhere', cwd: moved },
  ])
  expect(none.details?.unfinishedInCurrentPlugin).toEqual([])
  expect(foreign.error).toContain('has no review of a commit of this clone')
  expect(unknown.error).toContain('has no review of a commit of this clone')
  expect(existsSync(join(stranger, label)) || existsSync(join(moved, label))).toBe(false)
  expect(play([{ ...review(1, head(stranger)), cwd: stranger }])[0].error).toBeUndefined()

  // By the former path of the clone, or by the file. The journal at the path is remembered with it.
  const own = record(moved, [begin(2, head(moved))])
  const [attached, read, history] = play([
    { command: 'attach ~/repo', cwd: moved },
    { ...state, cwd: moved },
    { ...review(3, head(moved)), cwd: moved },
  ])
  expect([attached.error, history.error]).toEqual([undefined, undefined])
  expect(read.details?.unfinishedInCurrentPlugin.map(({ pr }) => pr)).toEqual([1, 2])
  const again = join(root, 'again')
  renameSync(moved, again)
  expect(existsSync(own)).toBe(true)
  expect(prs(again)).toEqual([1, 2])
  git(root, 'clone', '--quiet', again, 'fresh')
  const fresh = join(root, 'fresh')
  expect(play([{ command: `attach ${journal}`, cwd: fresh }])[0].error).toBeUndefined()
  expect(prs(fresh)).toEqual([1])
})

it('detaches a copied Git directory without changing the original', () => {
  record(repo, [begin(1, head(repo)), verdict(1, 'block')])
  expect(play([{ command: 'detach' }, review(2, head(repo))]).map(({ error }) => error)).toEqual([
    expect.stringContaining('No review is recorded'),
    undefined,
  ])
  const copy = join(root, 'copy')
  cpSync(repo, copy, { recursive: true })
  expect(prs(copy)).toEqual([1])
  const files = contents(join(root, '.local', 'state', 'omp-review-loop-v2'))
  const [detached, read] = play([
    { command: 'detach', cwd: copy },
    { ...state, cwd: copy },
  ])
  expect(detached.error).toBeUndefined()
  expect(read.details).toMatchObject({ pending: [], unfinishedInCurrentPlugin: [] })
  expect(contents(join(root, '.local', 'state', 'omp-review-loop-v2'))).toEqual(files)
  expect(play([state])[0].details).toMatchObject({ pending: [{ pr: 2 }], unfinishedInCurrentPlugin: [{ pr: 1 }] })
})

it('reads the directory chosen for the current plugin, from a worktree', () => {
  const extra = { OMP_REVIEW_LOOP_DIR: join(root, 'redirected') }
  record(repo, [begin(1, head(repo))], extra)
  expect(unfinished(repo)).toEqual([])
  git(repo, 'worktree', 'add', '--quiet', join(root, 'tree'))
  expect(unfinished(join(root, 'tree'), extra)).toHaveLength(1)
})

it('reports an interrupted write instead of repairing it, and blocks the reviews of that clone only', () => {
  const journal = record(repo, [begin(1, head(repo))])
  const other = init('other')
  // Copies the files of a large write before it ends, as a crash would leave them.
  const crashed = join(root, 'crashed')
  bun(
    `
      import { Database } from 'bun:sqlite'
      import { copyFileSync } from 'node:fs'
      const { journal, crashed } = JSON.parse(process.env.TEST_CALL)
      const db = new Database(journal, { readwrite: true })
      db.run('PRAGMA cache_size = 1')
      db.run('BEGIN IMMEDIATE')
      for (let i = 0; i < 200; i++) db.run("INSERT INTO entries (at, tree, payload) VALUES (1, 'tree', ?)", ['x'.repeat(3000)])
      copyFileSync(journal, crashed)
      copyFileSync(journal + '-journal', crashed + '-journal')
      db.run('ROLLBACK')
      console.log('null')
    `,
    { journal, crashed },
  )
  copyFileSync(crashed, journal)
  copyFileSync(`${crashed}-journal`, `${journal}-journal`)

  const [held, recorded, read, elsewhere] = play([
    review(2, head(repo)),
    { action: { ...decision.action, nature: 'scope' } },
    state,
    { ...review(2, head(other)), cwd: other },
  ])
  const message = `Cannot use the journal of the current plugin ${journal}`
  expect(held.error).toMatch(/^No review can open in this clone/)
  expect(held.error).toContain(message)
  // The rest of the state stays readable, and gives the reason of the refusal.
  expect(read.details).toMatchObject({
    waiting: [{ decision: 'Any', nature: 'scope' }],
    unfinishedInCurrentPlugin: { error: held.error },
  })
  expect([recorded.error, elsewhere.error]).toEqual([undefined, undefined])
})
