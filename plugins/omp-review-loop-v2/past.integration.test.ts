import { execFileSync, spawnSync } from 'node:child_process'
import {
  chmodSync,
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
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, expect, it } from 'vitest'
import type { Past } from './past.ts'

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

function commit(cwd: string, message: string) {
  git(cwd, 'commit', '--quiet', '--allow-empty', '-m', message)
  return git(cwd, 'rev-parse', 'HEAD')
}

function init(name: string) {
  const path = join(root, name)
  mkdirSync(path)
  git(path, 'init', '--quiet')
  commit(path, `first of ${name}`)
  return path
}

// bun:sqlite exists only in Bun, so every call runs in a Bun process, with a temporary home for its state.
const script = `
  const { module, name, args } = JSON.parse(process.env.CALL)
  console.log(JSON.stringify((await import(module))[name](...args)) ?? 'null')
`
function bun(code: string, call: object, extra: NodeJS.ProcessEnv = {}) {
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: root, CALL: JSON.stringify(call), ...extra }
  if (!('OMP_REVIEW_LOOP_DIR' in extra)) delete env.OMP_REVIEW_LOOP_DIR
  return spawnSync('bun', ['--no-install', '-e', code], { cwd: root, env, encoding: 'utf8' })
}

const path = (file: string) => fileURLToPath(new URL(file, import.meta.url))
const contents = (directory: string) =>
  existsSync(directory)
    ? readdirSync(directory).map((file) => {
        const full = join(directory, file)
        return [file, readFileSync(full, 'base64'), statSync(full).mtimeMs]
      })
    : []

/** Calls the module under test. Every call, failed or not, leaves the files of the current plugin as they were. */
function attempt(name: string, args: unknown[], extra?: NodeJS.ProcessEnv) {
  const directory = extra?.OMP_REVIEW_LOOP_DIR ?? current
  const before = contents(directory)
  const child = bun(script, { module: path('./past.ts'), name, args }, extra)
  expect(contents(directory)).toEqual(before)
  return child
}
function call(name: string, args: unknown[], extra?: NodeJS.ProcessEnv) {
  const child = attempt(name, args, extra)
  expect(child.status, child.stderr).toBe(0)
  return JSON.parse(child.stdout)
}
const past = (cwd: string, extra?: NodeJS.ProcessEnv) =>
  (call('loadPast', [cwd], extra) as Past).journals.flatMap(({ events }) => events)
const reviews = (cwd: string) => past(cwd).flatMap((event) => (event.type === 'review' ? [event.pr] : []))
const pending = (cwd: string, pr: number) =>
  (call('loadPast', [cwd]) as Past).pending.find((review) => review.pr === pr)

/** Records any event of this plugin after reading the past, as the tool does. */
function use(cwd: string) {
  const code = `
    const { modules: [past, events, journal], cwd } = JSON.parse(process.env.CALL)
    const { journals } = (await import(past)).loadPast(cwd)
    const read = (await import(events)).positions(journals)
    const event = { kind: 'decision', workstream: 'work', decision: 'Any', read }
    ;(await import(journal)).appendEvent(cwd, () => event)
  `
  const modules = [path('./past.ts'), path('./events.ts'), path('./journal.ts')]
  const child = bun(code, { modules, cwd })
  expect(child.status, child.stderr).toBe(0)
}

/** Records events with the current plugin itself, at the path of `cwd`. Returns the path of its journal. */
function record(cwd: string, events: object[], extra?: NodeJS.ProcessEnv): string {
  const child = bun(
    `
      const { args: [module, repo, events] } = JSON.parse(process.env.CALL)
      const { journalPath, openJournal } = await import(module)
      const journal = openJournal(repo)
      for (const event of events) journal.append(journal.lastId(), 'tree', event)
      journal.close()
      console.log(journalPath(repo))
    `,
    { args: [path('../omp-review-loop/journal.ts'), join(cwd, '.git'), events] },
    extra,
  )
  expect(child.status, child.stderr).toBe(0)
  return child.stdout.trim()
}

const begin = (pr: number, sha: string, more: object = {}) => ({
  kind: 'begin',
  stream: 'work',
  pr,
  sha,
  tier: 'M',
  ...more,
})
const verdict = (review: number, value: 'approve' | 'block') => ({
  kind: 'verdict',
  review,
  verdict: value,
  findings: value === 'block' ? [{ invariant: 'i', surface: 's', mechanism: 'm', category: 'A' }] : [],
})
const head = (cwd: string) => git(cwd, 'rev-parse', 'HEAD')

it('reads reviews, verdicts, decisions and operator answers, and nothing else', () => {
  const sha = head(repo)
  const decision = { kind: 'scope', problem: 'p', action: 'a', cost: 'c', check: 'k' }
  record(repo, [
    begin(1, sha, { budget: 'bounded', coordinator: 7, autonomy: { id: 1, standalone: true } }),
    verdict(1, 'block'),
    { kind: 'compared', review: 1, matches: [] },
    { kind: 'decision', review: 1, decision, arbitration: { actor: 'operator', reason: 'r' } },
    { kind: 'operator', review: 1, action: 'revise', feedback: 'smaller' },
    { kind: 'delegation', review: 1, pr: 1 },
    { kind: 'coordinator', review: 1, decisionId: 4, coordinator: 7 },
    { kind: 'guard', review: 1, tool: 'edit' },
    { kind: 'operator', review: 1, action: 'confirm', exit: 'ship' },
  ])
  const at = expect.any(Number)
  expect(past(repo)).toEqual([
    { type: 'review', review: 'v1-1-1', pr: 1, sha, tier: 'M', stream: 'work', at, entry: 1 },
    {
      type: 'verdict',
      review: 'v1-1-1',
      verdict: 'refused',
      findings: [{ invariant: 'i', surface: 's', mechanism: 'm', category: 'A' }],
      at,
      entry: 2,
    },
    { type: 'decision', review: 'v1-1-1', decision, at, entry: 4 },
    { type: 'operator', review: 'v1-1-1', action: 'revise', feedback: 'smaller', at, entry: 5 },
    { type: 'operator', review: 'v1-1-1', action: 'confirm', exit: 'ship', at, entry: 9 },
  ])
})

it('does not give a product the reviews of the template it was cloned from', () => {
  record(repo, [begin(1, head(repo)), verdict(1, 'block')])
  git(root, 'clone', '--quiet', repo, 'product')
  const product = join(root, 'product')
  expect(git(product, 'cat-file', '-t', head(repo))).toBe('commit')
  expect(past(product)).toEqual([])
  expect(pending(product, 1)).toBeUndefined()
  expect(existsSync(join(product, label))).toBe(false)
  expect(reviews(repo)).toEqual([1])
})

it('separates two repositories that used the same path in turn, and follows the one that moved', () => {
  record(repo, [begin(1, head(repo)), verdict(1, 'block')])
  use(repo)
  const moved = join(root, 'moved')
  renameSync(repo, moved)
  // Its first commit must differ from that of the repository that moved.
  renameSync(init('second'), repo)
  const second = repo
  record(second, [begin(2, head(second))])
  expect(reviews(second)).toEqual([2])
  expect(reviews(moved)).toEqual([1])
  expect(pending(second, 2)).toBeDefined()
  expect(pending(moved, 2)).toBeUndefined()

  // The current plugin starts another journal at the new path, then the clone returns to its first path.
  record(moved, [begin(3, head(moved))])
  expect(reviews(moved)).toEqual([1, 3])
  use(moved)
  renameSync(second, join(root, 'away'))
  renameSync(moved, repo)
  record(repo, [begin(4, head(repo))])
  expect(past(repo).flatMap((event) => (event.type === 'review' ? [[event.review, event.pr]] : []))).toEqual([
    ['v1-1-1', 1],
    ['v1-1-4', 4],
    ['v1-2-1', 3],
  ])
})

it('attaches nothing by itself without a journal at the path, then the chosen one', () => {
  const journal = record(repo, [begin(1, head(repo)), verdict(1, 'block')])
  const moved = join(root, 'moved')
  renameSync(repo, moved)
  expect(past(moved)).toEqual([])
  expect(existsSync(join(moved, label))).toBe(false)

  const stranger = init('stranger')
  expect(attempt('attachPast', [stranger, journal]).stderr).toContain('names a commit of this clone')
  expect(attempt('attachPast', [moved, 'elsewhere']).stderr).toContain('has no journal for')
  expect(existsSync(join(stranger, label)) || existsSync(join(moved, label))).toBe(false)

  expect(call('attachPast', [moved, '~/repo'])).toBe(journal)
  expect(reviews(moved)).toEqual([1])
  git(root, 'clone', '--quiet', moved, 'second')
  expect(call('attachPast', [join(root, 'second'), journal])).toBe(journal)
  expect(reviews(join(root, 'second'))).toEqual([1])
})

it('detaches a copied Git directory without changing the original', () => {
  record(repo, [begin(1, head(repo)), verdict(1, 'block')])
  use(repo)
  const copy = join(root, 'copy')
  cpSync(repo, copy, { recursive: true })
  expect(reviews(copy)).toEqual([1])
  const former = readFileSync(join(repo, label), 'utf8').trim()
  expect(call('detachClone', [copy])).toBe(former)
  expect(past(copy)).toEqual([])
  expect(reviews(repo)).toEqual([1])
  expect(readFileSync(join(repo, label), 'utf8').trim()).toBe(former)
})

it('stays attached when detaching fails', () => {
  record(repo, [begin(1, head(repo)), verdict(1, 'block')])
  use(repo)
  const former = readFileSync(join(repo, label), 'utf8')
  const files = readdirSync(join(repo, '.git'))
  const state = join(root, '.local', 'state', 'omp-review-loop-v2')
  chmodSync(state, 0o500)
  expect(attempt('detachClone', [repo]).status).not.toBe(0)
  chmodSync(state, 0o700)
  expect(readFileSync(join(repo, label), 'utf8')).toBe(former)
  expect(readdirSync(join(repo, '.git'))).toEqual(files)
  expect(reviews(repo)).toEqual([1])
})

it('stays detached at a path that has a journal, but still sees a review in progress there', () => {
  record(repo, [begin(1, head(repo)), verdict(1, 'block'), begin(2, head(repo))])
  expect(call('detachClone', [repo])).toBeNull()
  expect(past(repo)).toEqual([])
  expect(pending(repo, 1)).toBeUndefined()
  expect(pending(repo, 2)).toMatchObject({ sha: head(repo) })
})

it('reports a review as pending until its verdict or its stop', () => {
  const sha = head(repo)
  record(repo, [begin(1, sha), begin(2, sha)])
  expect(pending(repo, 1)).toMatchObject({ sha })
  record(repo, [verdict(1, 'block'), { kind: 'operator', review: 2, action: 'stop' }])
  expect([pending(repo, 1), pending(repo, 2)]).toEqual([undefined, undefined])
})

it('reads the directory chosen for the current plugin, from a worktree and with inherited Git variables', () => {
  const other = init('other')
  const extra = { OMP_REVIEW_LOOP_DIR: join(root, 'redirected') }
  record(repo, [begin(1, head(repo))], extra)
  expect(past(repo)).toEqual([])
  git(repo, 'worktree', 'add', '--quiet', join(root, 'tree'))
  const inherited = { ...extra, GIT_DIR: join(other, '.git'), GIT_COMMON_DIR: join(other, '.git') }
  expect(past(join(root, 'tree'), inherited)).toHaveLength(1)
})

it('reports an interrupted write instead of repairing it, and blocks only that clone', () => {
  const journal = record(repo, [begin(1, head(repo))])
  const other = init('other')
  record(other, [begin(2, head(other))])
  // Copies the files of a large write before it ends, as a crash would leave them.
  const child = bun(
    `
      import { Database } from 'bun:sqlite'
      import { copyFileSync } from 'node:fs'
      const { args: [journal, copy] } = JSON.parse(process.env.CALL)
      const db = new Database(journal, { readwrite: true })
      db.run('PRAGMA cache_size = 1')
      db.run('BEGIN IMMEDIATE')
      for (let i = 0; i < 200; i++) db.run("INSERT INTO entries (at, tree, payload) VALUES (1, 'tree', ?)", ['x'.repeat(3000)])
      copyFileSync(journal, copy)
      copyFileSync(journal + '-journal', copy + '-journal')
      db.run('ROLLBACK')
    `,
    { args: [journal, join(root, 'crashed')] },
  )
  expect(child.status, child.stderr).toBe(0)
  copyFileSync(join(root, 'crashed'), journal)
  copyFileSync(join(root, 'crashed-journal'), `${journal}-journal`)

  for (const [name, ...args] of [['loadPast'], ['attachPast', journal]]) {
    const failed = attempt(String(name), [repo, ...args])
    expect(failed.status).not.toBe(0)
    expect(failed.stderr).toContain(`Cannot read the journal of the current review loop ${journal}`)
  }
  expect(reviews(other)).toEqual([2])
})

it('finds nothing in a journal the current plugin has only started to create', () => {
  const journal = record(repo, [])
  writeFileSync(journal, '')
  expect(past(repo)).toEqual([])
})

it('writes nothing when it reads, and keeps the same names after the first recorded action', () => {
  record(repo, [begin(1, head(repo)), verdict(1, 'block')])
  const files = readdirSync(join(repo, '.git'))
  const before = past(repo)
  expect(before).toHaveLength(2)
  expect(readdirSync(join(repo, '.git'))).toEqual(files)
  expect(existsSync(join(root, '.local', 'state', 'omp-review-loop-v2'))).toBe(false)
  use(repo)
  expect(past(repo)).toEqual(before)

  // Attaching another journal does not rename them either.
  const other = init('other')
  git(other, 'fetch', '--quiet', repo)
  const journal = record(other, [begin(2, head(repo))])
  call('attachPast', [repo, journal])
  expect(past(repo).slice(0, 2)).toEqual(before)
  expect(reviews(repo)).toEqual([1, 2])
})

it('reports a journal that no longer holds what was read, and blocks only the clones that read it', () => {
  const journal = record(repo, [begin(1, head(repo)), verdict(1, 'block')])
  const other = init('other')
  record(other, [begin(2, head(other))])
  use(repo)
  rmSync(journal)
  record(repo, [begin(1, head(repo))])
  const failed = attempt('loadPast', [repo])
  expect(failed.status).not.toBe(0)
  expect(failed.stderr).toContain(`${journal} no longer holds entry 2, already read here. Restore the journal, or run`)
  expect(reviews(other)).toEqual([2])
  call('detachClone', [repo])
  expect(past(repo)).toEqual([])
})
