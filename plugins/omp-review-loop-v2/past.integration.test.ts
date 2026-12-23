import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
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
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, expect, it } from 'vitest'

const label = join('.git', 'omp-review-loop-v2')
const currentLabel = join('.git', 'omp-review-loop-journal')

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
        const ui = { confirm: () => true, notify() {} }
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

const nameOf = (cwd: string) => createHash('sha256').update(join(cwd, '.git')).digest('hex')

/**
 * Records events with the current plugin itself, in the journal named by the path of `cwd`, and returns its path.
 * The label only makes every version of that plugin use this name: the clone is left without one.
 */
function record(cwd: string, events: object[], extra?: NodeJS.ProcessEnv): string {
  writeFileSync(join(cwd, currentLabel), `${nameOf(cwd)}\n`)
  const journal = bun(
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
  rmSync(join(cwd, currentLabel))
  return journal
}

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

it('follows the label of a clone that moved, and still counts only its own reviews', () => {
  const name = nameOf(repo)
  record(repo, [begin(1, head(repo)), verdict(1, 'block'), begin(2, head(repo))])
  const moved = join(root, 'moved')
  renameSync(repo, moved)
  renameSync(init('second'), repo)
  record(repo, [begin(3, head(repo))])
  // The label wins over the journal of the present path.
  record(moved, [begin(4, head(moved))])
  expect(prs(moved)).toEqual([4])
  // Written by hand, it may lack its final newline.
  for (const content of [name, `${name}\n`]) {
    writeFileSync(join(moved, currentLabel), content)
    expect(prs(moved)).toEqual([1, 2])
  }
  expect(prs(repo)).toEqual([3])
  expect(play([{ ...review(1, head(moved)), cwd: moved }])[0].error).toContain('its last verdict is a refusal')
  expect(readFileSync(join(moved, currentLabel), 'utf8')).toBe(`${name}\n`)
  expect(existsSync(join(repo, currentLabel))).toBe(false)
})

it.each([
  ['an empty label', '', 'Invalid review label'],
  ['a label in another format', `${'A'.repeat(64)}\n`, 'Invalid review label'],
  ['an unreadable label', undefined, 'Cannot read the review label'],
])('opens no review with %s, and keeps the rest of the state', (_name, content, message) => {
  record(repo, [begin(1, head(repo))])
  const path = join(repo, currentLabel)
  if (content === undefined) mkdirSync(path)
  else writeFileSync(path, content)
  const [recorded, held, read] = play([decision, review(2, head(repo)), state])
  expect(recorded.error).toBeUndefined()
  expect(held.error).toContain(`${message} ${path}`)
  expect(read.details).toMatchObject({ pending: [], unfinishedInCurrentPlugin: { error: held.error } })
})

it('shows only its own reviews to the clone in place, and none to an unlabelled one that moved', () => {
  const journal = record(repo, [begin(1, head(repo)), verdict(1, 'block'), begin(2, head(repo))])
  expect(play([decision])[0].error).toBeUndefined()
  const moved = join(root, 'moved')
  renameSync(repo, moved)
  const second = init('second')
  renameSync(second, repo)
  // The same number in both repositories, with opposite verdicts.
  record(repo, [begin(1, head(repo)), verdict(4, 'approve'), begin(3, head(repo))])
  expect(prs(repo)).toEqual([3])
  expect(prs(moved)).toEqual([])
  const [opened, forgotten] = play([review(1, head(repo)), { ...review(1, head(moved)), cwd: moved }])
  expect([opened.error, forgotten.error]).toEqual([undefined, undefined])

  // Nothing about the current plugin was written here.
  const files = join(root, '.local', 'state', 'omp-review-loop-v2')
  expect(readdirSync(files).length).toBeGreaterThan(1)
  for (const file of readdirSync(files)) expect(readFileSync(join(files, file), 'latin1')).not.toContain(journal)

  // Back at its former path, the clone finds its reviews again, and only them.
  renameSync(repo, second)
  renameSync(moved, repo)
  expect(prs(repo)).toEqual([1, 2])
  expect(play([review(2, head(repo))])[0].error).toContain('it has a pending review')
})

it.each([
  ['a link to the clone', true, true],
  ['the clone', false, true],
  ['the clone, before its first review here', false, false],
])('records nothing when another repository replaces %s while the review opens', (_name, linked, started) => {
  const second = init('second')
  const sha = head(repo)
  record(repo, [begin(9, sha)])
  record(second, [begin(1, head(second)), verdict(1, 'block')])
  expect(play([{ ...decision, cwd: second }])[0].error).toBeUndefined()
  if (started) expect(play([decision])[0].error).toBeUndefined()
  let [path, other] = [repo, second]
  if (linked) {
    ;[path, other] = [join(root, 'link'), join(root, 'other')]
    symlinkSync(repo, path)
    symlinkSync(second, other)
  }
  // Swaps them as soon as Git has looked up the commits reviewed with the current plugin, after the one to review.
  const bin = join(root, 'bin')
  mkdirSync(bin)
  const script = `#!/bin/sh
PATH=$TEST_PATH
git "$@"
status=$?
case "$*" in *cat-file*)
  if [ -e "$0.used" ]; then mv "$TEST_TAKEN" "$TEST_TAKEN.away" && mv "$TEST_OTHER" "$TEST_TAKEN"; fi
  touch "$0.used" ;;
esac
exit $status
`
  writeFileSync(join(bin, 'git'), script, { mode: 0o755 })
  const files = () => contents(join(root, '.local', 'state', 'omp-review-loop-v2'))
  const before = files()
  const [opened] = play([{ ...review(1, sha), cwd: path }], {
    PATH: `${bin}:${process.env.PATH}`,
    TEST_PATH: process.env.PATH,
    TEST_TAKEN: path,
    TEST_OTHER: other,
  })
  expect(existsSync(`${path}.away`)).toBe(true)
  expect(files()).toEqual(before)
  expect(opened.error).toContain(`Another repository took ${path}`)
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

it('detaches a copied Git directory without changing the original', () => {
  record(repo, [begin(1, head(repo)), verdict(1, 'block')])
  expect(play([{ command: 'detach' }, review(2, head(repo))]).map(({ error }) => error)).toEqual([
    expect.stringContaining('No review is recorded'),
    undefined,
  ])
  const copy = join(root, 'copy')
  cpSync(repo, copy, { recursive: true })
  const files = contents(join(root, '.local', 'state', 'omp-review-loop-v2'))
  const [shared, removed, detached, read] = play([
    { ...state, cwd: copy },
    { command: 'attach .', cwd: copy },
    { command: 'detach', cwd: copy },
    { ...state, cwd: copy },
  ])
  // The copy shares the reviews recorded here, never those of the current plugin at the path of the original.
  expect(shared.details).toMatchObject({ pending: [{ pr: 2 }], unfinishedInCurrentPlugin: [] })
  expect(removed.error).toContain('Use /review-loop-v2 alone')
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
