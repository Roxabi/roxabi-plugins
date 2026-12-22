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

const module = JSON.stringify(new URL('./journal.ts', import.meta.url).pathname)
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
// `setup` runs before the module loads.
const command = (code: string, setup = '') => [
  '--no-install',
  '-e',
  `${setup}\nconst { appendEvent, readJournal } = await import(${module})\n${code}`,
]
const options = () => ({ cwd: root, env: { ...process.env, HOME: root } })
const bun = (code: string, setup?: string) => spawnSync('bun', command(code, setup), { ...options(), encoding: 'utf8' })

function run(code: string) {
  const child = bun(code)
  expect(child.status, child.stderr).toBe(0)
  return child.stdout
}

const append = (cwd: string, name: string) =>
  `appendEvent(${JSON.stringify(cwd)}, () => ({ kind: 'test', name: ${JSON.stringify(name)} }))`
const review = (cwd: string, name: string) => run(append(cwd, name))
const names = (cwd: string): string[] | null =>
  JSON.parse(
    run(`console.log(JSON.stringify(readJournal(${JSON.stringify(cwd)})?.map(({ event }) => event.name) ?? null))`),
  )
const failure = (cwd: string) => {
  const child = bun(
    `for (const access of [() => readJournal(${JSON.stringify(cwd)}), () => ${append(cwd, 'refused')}])
      try { access(); console.log('accepted') } catch (error) { console.log(error.message) }`,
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
  const moved = join(root, 'moved')
  const output = run(`
    import { spawnSync } from 'node:child_process'
    import { renameSync } from 'node:fs'
    const [repo, moved] = ${JSON.stringify([repo, moved])}
    const read = (cwd) => readJournal(cwd)?.map(({ event }) => event.name) ?? null
    const seen = []
    ${append(repo, 'old')}
    seen.push(read(repo))
    renameSync(repo, moved)
    spawnSync('git', ['init', '--quiet', repo])
    seen.push(read(repo), read(moved))
    ${append(repo, 'new')}
    seen.push(read(repo), read(moved))
    console.log(JSON.stringify(seen))
  `)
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
  expect(bun(append(repo, 'interrupted'), setup).signal).toBe('SIGKILL')
  expect(names(repo)).toEqual(expected)
  review(repo, 'next')
  expect(names(repo)).toEqual([...(expected ?? []), 'next'])
})

it('keeps both events and one journal when another first review finishes in between', () => {
  const other = JSON.stringify(command(append(repo, 'first')))
  const setup = replace(
    'linkSync',
    `const child = Bun.spawnSync(['bun', ...${other}]); if (!child.success) throw new Error(String(child.stderr)); real(...args)`,
  )
  const child = bun(append(repo, 'second'), setup)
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
      `${append(other, name)}; console.log(readJournal(${JSON.stringify(other)}).at(-1).event.name)`,
      `process.env.${name} = ${JSON.stringify(join(repo, '.git'))}`,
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
    const swap = `fs.renameSync(${JSON.stringify(repo)}, ${JSON.stringify(moved)}); fs.renameSync(${JSON.stringify(newcomer)}, ${JSON.stringify(repo)}); real(...args)`
    const child = bun(append(repo, 'for the moved one'), replace(step, swap))
    expect(child.status).not.toBe(0)
    expect(child.stderr).toContain(message)
    expect(names(repo)).toEqual(reviewed ? ['its own'] : null)
    expect(names(moved)).toBeNull()
  },
)

it('shows the event of a simultaneous first review to the check of the other one', () => {
  const other = JSON.stringify(command(append(repo, 'first')))
  const setup = replace(
    'linkSync',
    `const child = Bun.spawnSync(['bun', ...${other}]); if (!child.success) throw new Error(String(child.stderr)); real(...args)`,
  )
  const child = bun(
    `appendEvent(${JSON.stringify(repo)}, (entries) => {
      if (entries.length > 0) throw new Error('refused after ' + entries[0].event.name)
      return { kind: 'test', name: 'second' }
    })`,
    setup,
  )
  expect(child.status).not.toBe(0)
  expect(child.stderr).toContain('error: refused after first')
  expect(names(repo)).toEqual(['first'])
  expect(journals()).toHaveLength(1)
})

it('lets no other write in between the check and its event', () => {
  review(repo, 'one')
  const other = JSON.stringify(command(append(repo, 'intruder')))
  // The other process gives up only after its whole wait for the lock.
  const output = run(`
    let intruder
    appendEvent(${JSON.stringify(repo)}, () => {
      intruder = Bun.spawnSync(['bun', ...${other}])
      return { kind: 'test', name: 'two' }
    })
    console.log(intruder.success, String(intruder.stderr))
  `)
  expect(output).toMatch(/^false .*database is locked/s)
  expect(names(repo)).toEqual(['one', 'two'])
})

it('creates nothing when the first event is refused', () => {
  const child = bun(`appendEvent(${JSON.stringify(repo)}, () => { throw new Error('refused') })`)
  expect(child.stderr).toContain('error: refused')
  expect(existsSync(join(repo, label))).toBe(false)
  expect(existsSync(state)).toBe(false)
})

it('keeps the journal when the link is created but reported as failed', () => {
  const child = bun(append(repo, 'one'), replace('linkSync', `real(...args); throw new Error('server lost')`))
  expect(child.status, child.stderr).toBe(0)
  expect(names(repo)).toEqual(['one'])
})

it('reads the label again when it changes in place during a session', () => {
  const other = init('other')
  review(other, 'other')
  const output = run(`
    import { copyFileSync } from 'node:fs'
    ${append(repo, 'mine')}
    readJournal(${JSON.stringify(repo)})
    copyFileSync(${JSON.stringify(join(other, label))}, ${JSON.stringify(join(repo, label))})
    ${append(repo, 'after the change')}
    console.log(JSON.stringify(readJournal(${JSON.stringify(repo)}).map(({ event }) => event.name)))
  `)
  expect(JSON.parse(output)).toEqual(['other', 'after the change'])
})

it('produces one label and one journal for simultaneous first reviews', async () => {
  // Every process is loaded and waiting before any of them starts.
  const wait = `console.log('ready'); await Bun.stdin.text()`
  const reviews = ['a', 'b', 'c', 'd', 'e', 'f']
  const children = reviews.map((name) =>
    spawn('bun', command(`${wait}\n${append(repo, name)}`), { ...options(), stdio: ['pipe', 'pipe', 'ignore'] }),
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
