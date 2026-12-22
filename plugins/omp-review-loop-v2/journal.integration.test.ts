import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'

const module = new URL('./journal.ts', import.meta.url).pathname
const label = join('.git', 'omp-review-loop-v2')

let root: string
let state: string
let repo: string

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'review-loop-v2-journal-'))
  state = join(root, '.local', 'state', 'omp-review-loop-v2')
  repo = init('repo')
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

function git(cwd: string, ...args: string[]) {
  execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { cwd, stdio: 'pipe' })
}

function init(name: string) {
  const path = join(root, name)
  mkdirSync(path)
  git(path, 'init', '--quiet')
  git(path, 'commit', '--quiet', '--allow-empty', '-m', 'first')
  return path
}

// bun:sqlite exists only in Bun, so every access runs in a Bun process, with a temporary home for its state.
// `setup` runs before the module loads. A script holds only constant code: its values come from its environment.
const command = (code: string, setup = '') => [
  '--no-install',
  '-e',
  `${setup}
  const { REPO, OTHER, MOVED, NAME, LABEL } = process.env
  const { appendEvent, readJournal } = await import(process.env.JOURNAL_MODULE)
  const append = (cwd, name) => appendEvent(cwd, () => ({ kind: 'test', name }))
  const names = (cwd) => readJournal(cwd)?.map(({ event }) => event.name) ?? null
  ${code}`,
]
type Values = Partial<Record<'REPO' | 'OTHER' | 'MOVED' | 'NAME' | 'LABEL' | 'COMMAND', string>>
const options = (values: Values) => ({
  cwd: root,
  env: { ...process.env, HOME: root, JOURNAL_MODULE: module, REPO: repo, ...values },
})
const bun = (code: string, setup?: string, values: Values = {}) =>
  spawnSync('bun', command(code, setup), { ...options(values), encoding: 'utf8' })

function run(code: string, values?: Values) {
  const child = bun(code, '', values)
  expect(child.status, child.stderr).toBe(0)
  return child.stdout
}

const review = (cwd: string, name: string) => run('append(REPO, NAME)', { REPO: cwd, NAME: name })
const names = (cwd: string): string[] | null =>
  JSON.parse(run('console.log(JSON.stringify(names(REPO)))', { REPO: cwd }))
const failure = (cwd: string) => {
  const child = bun(
    `for (const access of [() => readJournal(REPO), () => append(REPO, 'refused')])
      try { access(); console.log('accepted') } catch (error) { console.log(error.message) }`,
    '',
    { REPO: cwd },
  )
  expect(child.status, child.stderr).toBe(0)
  return child.stdout.trimEnd().split('\n')
}
const journals = () => (existsSync(state) ? readdirSync(state) : [])

it('creates nothing when read, then one label and one journal at the first review', () => {
  const before = readdirSync(join(repo, '.git'))
  expect(names(repo)).toBeNull()
  expect(readdirSync(join(repo, '.git'))).toEqual(before)
  expect(existsSync(state)).toBe(false)

  review(repo, 'one')
  review(repo, 'two')
  expect(names(repo)).toEqual(['one', 'two'])
  expect(readdirSync(join(repo, '.git')).sort()).toEqual([...before, 'omp-review-loop-v2'].sort())
  expect(journals()).toEqual([`${readFileSync(join(repo, label), 'utf8').trim()}.sqlite`])
})

it('shares the journal between worktrees, including after a worktree move', () => {
  git(repo, 'worktree', 'add', '--quiet', join(root, 'tree'))
  review(join(root, 'tree'), 'from the worktree')
  git(repo, 'worktree', 'move', join(root, 'tree'), join(root, 'moved'))
  review(join(root, 'moved'), 'after the move')
  expect(names(repo)).toEqual(['from the worktree', 'after the move'])
  expect(journals()).toHaveLength(1)
})

it('does not share the journal with a second clone', () => {
  review(repo, 'original')
  git(root, 'clone', '--quiet', repo, 'second')
  const second = join(root, 'second')
  expect(names(second)).toBeNull()
  review(second, 'second')
  expect(names(repo)).toEqual(['original'])
})

it('follows the repository, not the path, within one open session', () => {
  const output = run(
    `
    import { spawnSync } from 'node:child_process'
    import { renameSync } from 'node:fs'
    const seen = []
    append(REPO, 'old')
    seen.push(names(REPO))
    renameSync(REPO, MOVED)
    spawnSync('git', ['init', '--quiet', REPO])
    seen.push(names(REPO), names(MOVED))
    append(REPO, 'new')
    seen.push(names(REPO), names(MOVED))
    console.log(JSON.stringify(seen))
  `,
    { MOVED: join(root, 'moved') },
  )
  expect(JSON.parse(output)).toEqual([['old'], null, ['old'], ['new'], ['old']])
})

// Replaces one function of a built-in module before the journal module loads it.
const replace = (name: string, body: string) => `
  import { mock } from 'bun:test'
  import * as fs from 'node:fs'
  const real = fs.${name}
  const die = () => process.kill(process.pid, 'SIGKILL')
  mock.module('node:fs', () => ({ ...fs, ${name}: (...args) => { ${body} } }))
`
const dieOnInsert = `
  import { mock } from 'bun:test'
  import { Database } from 'bun:sqlite'
  class Dying extends Database {
    run(sql, ...args) {
      if (sql.startsWith('INSERT')) process.kill(process.pid, 'SIGKILL')
      return super.run(sql, ...args)
    }
  }
  mock.module('bun:sqlite', () => ({ Database: Dying }))
`

it.each([
  ['while the journal is being written', dieOnInsert, null],
  ['before the label is written', replace('writeFileSync', 'die()'), null],
  ['before the label appears', replace('linkSync', 'die()'), null],
  ['after the label appears', replace('linkSync', 'real(...args); die()'), ['interrupted']],
])('leaves a complete journal or none when interrupted %s', (_moment, setup, expected) => {
  expect(bun(`append(REPO, 'interrupted')`, setup).signal).toBe('SIGKILL')
  expect(names(repo)).toEqual(expected)
  review(repo, 'next')
  expect(names(repo)).toEqual([...(expected ?? []), 'next'])
})

// Another process completes its first review just before the label of this one appears.
const overtaken = replace(
  'linkSync',
  `const child = Bun.spawnSync(['bun', ...JSON.parse(process.env.COMMAND)])
   if (!child.success) throw new Error(String(child.stderr))
   real(...args)`,
)
const first = { COMMAND: JSON.stringify(command(`append(REPO, 'first')`)) }

it('keeps both events and one journal when another first review finishes in between', () => {
  const child = bun(`append(REPO, 'second')`, overtaken, first)
  expect(child.status, child.stderr).toBe(0)
  expect(names(repo)).toEqual(['first', 'second'])
  expect(journals()).toHaveLength(1)
  expect(readdirSync(join(repo, '.git')).filter((name) => name.startsWith('omp-review-loop-v2'))).toHaveLength(1)
})

it('uses the repository that holds the directory, whatever Git variables the session inherited', () => {
  const other = init('other')
  review(repo, 'mine')
  for (const name of ['GIT_DIR', 'GIT_COMMON_DIR']) {
    const child = bun(
      'append(OTHER, NAME); console.log(names(OTHER).at(-1))',
      "process.env[process.env.NAME] = process.env.REPO + '/.git'",
      { OTHER: other, NAME: name },
    )
    expect(child.status, child.stderr).toBe(0)
    expect(child.stdout).toBe(`${name}\n`)
  }
  expect(names(other)).toEqual(['GIT_DIR', 'GIT_COMMON_DIR'])
  expect(names(repo)).toEqual(['mine'])
})

it.each([
  ['before the draft', 'writeFileSync', 'Another repository replaced', false],
  ['before the draft', 'writeFileSync', 'Another repository replaced', true],
  ['after the draft', 'mkdirSync', 'ENOENT', false],
  ['after the draft', 'mkdirSync', 'ENOENT', true],
])(
  'records nothing in a repository that takes the path %s of a first review (%s, %s, already reviewed: %s)',
  (_moment, step, message, reviewed) => {
    const moved = join(root, 'moved')
    const newcomer = init('newcomer')
    if (reviewed) review(newcomer, 'its own')
    const swap = 'fs.renameSync(REPO, MOVED); fs.renameSync(OTHER, REPO); real(...args)'
    const child = bun(`append(REPO, 'for the moved one')`, replace(step, swap), { MOVED: moved, OTHER: newcomer })
    expect(child.status).not.toBe(0)
    expect(child.stderr).toContain(message)
    expect(names(repo)).toEqual(reviewed ? ['its own'] : null)
    expect(names(moved)).toBeNull()
  },
)

it('shows the event of a simultaneous first review to the check of the other one', () => {
  const child = bun(
    `appendEvent(REPO, (entries) => {
      if (entries.length > 0) throw new Error('refused after ' + entries[0].event.name)
      return { kind: 'test', name: 'second' }
    })`,
    overtaken,
    first,
  )
  expect(child.status).not.toBe(0)
  expect(child.stderr).toContain('error: refused after first')
  expect(names(repo)).toEqual(['first'])
  expect(journals()).toHaveLength(1)
})

it('lets no other write in between the check and its event', () => {
  review(repo, 'one')
  // The other process gives up only after its whole wait for the lock.
  const output = run(
    `
    let intruder
    appendEvent(REPO, () => {
      intruder = Bun.spawnSync(['bun', ...JSON.parse(process.env.COMMAND)])
      return { kind: 'test', name: 'two' }
    })
    console.log(intruder.success, String(intruder.stderr))
  `,
    { COMMAND: JSON.stringify(command(`append(REPO, 'intruder')`)) },
  )
  expect(output).toMatch(/^false .*database is locked/s)
  expect(names(repo)).toEqual(['one', 'two'])
})

it('creates nothing when the first event is refused', () => {
  const child = bun(`appendEvent(REPO, () => { throw new Error('refused') })`)
  expect(child.stderr).toContain('error: refused')
  expect(existsSync(join(repo, label))).toBe(false)
  expect(existsSync(state)).toBe(false)
})

it('keeps the journal when the link is created but reported as failed', () => {
  const child = bun(`append(REPO, 'one')`, replace('linkSync', `real(...args); throw new Error('server lost')`))
  expect(child.status, child.stderr).toBe(0)
  expect(names(repo)).toEqual(['one'])
})

it('reads the label again when it changes in place during a session', () => {
  const other = init('other')
  review(other, 'other')
  const output = run(
    `
    import { copyFileSync } from 'node:fs'
    append(REPO, 'mine')
    names(REPO)
    copyFileSync(OTHER + '/' + LABEL, REPO + '/' + LABEL)
    append(REPO, 'after the change')
    console.log(JSON.stringify(names(REPO)))
  `,
    { OTHER: other, LABEL: label },
  )
  expect(JSON.parse(output)).toEqual(['other', 'after the change'])
})

it('produces one label and one journal for simultaneous first reviews', async () => {
  // Every process is loaded and waiting before any of them starts.
  const wait = `console.log('ready'); await Bun.stdin.text()`
  const reviews = ['a', 'b', 'c', 'd', 'e', 'f']
  const children = reviews.map((name) =>
    spawn('bun', command(`${wait}\nappend(REPO, NAME)`), {
      ...options({ NAME: name }),
      stdio: ['pipe', 'pipe', 'ignore'],
    }),
  )
  const closed = children.map((child) => once(child, 'close'))
  await Promise.all(children.map((child) => once(child.stdout, 'data')))
  for (const child of children) child.stdin.end()
  expect((await Promise.all(closed)).map(([code]) => code)).toEqual(reviews.map(() => 0))
  expect(names(repo)?.sort()).toEqual(reviews)
  expect(journals()).toHaveLength(1)
})

it.each(['', '../other', 'not an identifier\n'])('names an invalid label (%j) and blocks only its clone', (content) => {
  const other = init('other')
  review(other, 'other')
  writeFileSync(join(repo, label), content)
  const message = `Invalid review label ${join(repo, label)}: expected one journal identifier`
  expect(failure(repo)).toEqual([message, message])
  expect(readFileSync(join(repo, label), 'utf8')).toBe(content)
  expect(names(other)).toEqual(['other'])
  expect(journals()).toHaveLength(1)
})

it('names a missing journal instead of starting a new one', () => {
  review(repo, 'one')
  const [file] = journals()
  renameSync(join(state, file), join(root, 'lost'))
  const message = `Cannot use the review journal ${join(state, file)}: unable to open database file`
  expect(failure(repo)).toEqual([message, message])
  expect(journals()).toEqual([])
})
