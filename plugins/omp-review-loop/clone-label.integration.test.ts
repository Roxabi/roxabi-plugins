import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'

const src = (file: string) => JSON.stringify(fileURLToPath(new URL(file, import.meta.url)))

const prelude = `
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { decisionNumber, findDecision } from ${src('./decisions.ts')}
import { existingJournal, journalPath, openJournal } from ${src('./journal.ts')}
import { projectPaneDecisions } from ${src('./pane.ts')}
import { reviewWorkspace } from ${src('./workspace.ts')}
const root = realpathSync(process.env.TEST_ROOT)
const state = process.env.OMP_REVIEW_LOOP_DIR
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
const commit = (dir, message) =>
  git(dir, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', message)
function clone(name, message = name) {
  const dir = join(root, name)
  git(root, 'init', '-q', dir)
  commit(dir, message)
  return dir
}
const head = (dir) => git(dir, 'rev-parse', 'HEAD')
const common = (dir) => join(dir, '.git')
const labelFile = (dir) => join(common(dir), 'omp-review-loop-journal')
const label = (dir) => (existsSync(labelFile(dir)) ? readFileSync(labelFile(dir), 'utf8') : undefined)
const hash = (repo) => createHash('sha256').update(repo).digest('hex')
const file = (name) => join(state, name + '.sqlite')
const journals = () => (existsSync(state) ? readdirSync(state).filter((f) => f.endsWith('.sqlite')).sort() : [])
function record(dir, pr, sha = head(dir)) {
  const journal = openJournal(common(dir))
  journal.append(journal.lastId(), dir, { kind: 'begin', stream: 's' + pr, pr, sha, tier: 'S' })
  journal.close()
}
function read(dir) {
  const journal = existingJournal(common(dir))
  try {
    return journal?.read() ?? []
  } finally {
    journal?.close()
  }
}
// What a version without labels leaves behind: a journal named by the path, and no label.
const unlabel = (dir) => {
  const name = label(dir).trim()
  if (name !== hash(common(dir))) renameSync(file(name), file(hash(common(dir))))
  rmSync(labelFile(dir))
}
`

function run(source: string) {
  const root = mkdtempSync(join(tmpdir(), 'review-label-'))
  try {
    const child = spawnSync('bun', ['-e', prelude + source], {
      env: { ...process.env, TEST_ROOT: root, OMP_REVIEW_LOOP_DIR: join(root, 'state') },
      encoding: 'utf8',
      timeout: 30_000,
    })
    expect(child.status, `${child.error ?? ''}\n${child.stderr}\n${child.stdout}`).toBe(0)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

it('gives a different repository created at the same path none of the old reviews', () => {
  run(`
  for (const labelled of [true, false]) {
    const name = labelled ? 'labelled' : 'legacy'
    const dir = clone(name, name + ' old')
    record(dir, 7)
    if (!labelled) unlabel(dir)
    rmSync(dir, { recursive: true })
    clone(name, name + ' new')
    assert.deepEqual(read(dir), [])
    record(dir, 7)
    assert.deepEqual(read(dir).map((entry) => entry.event.sha), [head(dir)])
  }
  `)
})

it('shares one journal between the worktrees of a new clone', () => {
  run(`
  const dir = clone('repo')
  const tree = join(root, 'tree')
  git(dir, 'worktree', 'add', '-q', tree)
  record(dir, 1)
  const name = label(dir).trim()
  assert.match(name, /^[0-9a-f]{64}$/)
  assert.notEqual(name, hash(common(dir)))
  const workspace = reviewWorkspace()
  assert.equal(workspace.journalPath(tree), file(name))
  assert.equal(workspace.journalPath(dir), file(name))
  workspace.close()
  assert.deepEqual(journals(), [name + '.sqlite'])
  `)
})

it('keeps the history of a moved clone and leaves it behind at the old path', () => {
  run(`
  const dir = clone('repo')
  record(dir, 1)
  const moved = join(root, 'moved')
  renameSync(dir, moved)
  assert.deepEqual(read(moved).map((entry) => entry.event.pr), [1])
  record(moved, 2)
  assert.deepEqual(read(moved).map((entry) => entry.event.pr), [1, 2])
  assert.equal(journals().length, 1)
  clone('repo', 'successor')
  record(dir, 1)
  assert.deepEqual(read(dir).map((entry) => entry.event.sha), [head(dir)])
  assert.deepEqual(read(moved).map((entry) => entry.event.pr), [1, 2])
  `)
})

it('adopts an existing journal whose commits are all present, labelling it at the first write opening', () => {
  run(`
  const dir = clone('repo')
  record(dir, 1)
  commit(dir, 'second')
  record(dir, 2)
  const before = read(dir)
  unlabel(dir)
  const workspace = reviewWorkspace()
  assert.ok(workspace.get(dir))
  assert.equal(label(dir), undefined)
  // The journal is already open for reading when the review begins.
  assert.ok(workspace.get(dir, true))
  workspace.close()
  assert.equal(label(dir), hash(common(dir)) + '\\n')
  assert.deepEqual(read(dir), before)
  assert.deepEqual(journals(), [hash(common(dir)) + '.sqlite'])

  // A journal at the path without any review is no history: it is left behind.
  const empty = clone('empty')
  openJournal(common(empty)).close()
  unlabel(empty)
  openJournal(common(empty)).close()
  assert.match(label(empty), /^[0-9a-f]{64}\\n$/)
  assert.notEqual(label(empty), hash(common(empty)) + '\\n')
  `)
})

it('keeps the decision number of an adopted journal resolvable', () => {
  run(`
  const dir = clone('repo')
  const journal = openJournal(common(dir))
  const review = journal.append(0, dir, { kind: 'begin', stream: 's', pr: 1, sha: head(dir), tier: 'S' }).id
  const finding = { invariant: 'i', surface: 's', mechanism: 'm' }
  journal.append(journal.lastId(), dir, { kind: 'verdict', review, verdict: 'block', findings: [finding] })
  journal.append(journal.lastId(), dir, { kind: 'compared', review, matches: [] })
  const entry = journal.append(journal.lastId(), dir, { kind: 'decision', review, decision: { action: 'Fix' } })
  journal.close()
  unlabel(dir)
  const path = file(hash(common(dir)))
  const reference = decisionNumber(path, entry.id, entry.at)
  assert.equal(reference, 'D001')

  openJournal(common(dir)).close()
  assert.equal(label(dir), hash(common(dir)) + '\\n')
  assert.equal(journalPath(common(dir)), path)
  const found = findDecision(reference)
  assert.deepEqual([found.path, found.decisionId, found.at], [path, entry.id, entry.at])
  assert.equal(decisionNumber(path, entry.id, entry.at), reference)
  `)
})

it('refuses a journal with both present and missing commits until the operator writes a label', () => {
  run(`
  const dir = clone('repo')
  record(dir, 1)
  record(dir, 2, 'f'.repeat(40))
  unlabel(dir)
  const name = hash(common(dir))
  const refusal = {
    message:
      'Review journal ownership is ambiguous: only 1 of 2 reviewed commits in ' + file(name) +
      ' exist in this clone. The operator must choose, by writing one line into ' + labelFile(dir) +
      '. Write ' + name + ' to keep every review of that journal, including those of another repository, whose equal PR numbers then still collide.' +
      ' Write a new name of 64 lowercase hexadecimal characters to start an empty history: that journal stays intact, but the reviews of this clone recorded there are hidden.',
  }
  assert.throws(() => openJournal(common(dir)), refusal)
  assert.throws(() => existingJournal(common(dir)), refusal)
  assert.throws(() => reviewWorkspace().get(dir), refusal)
  assert.equal(label(dir), undefined)
  assert.deepEqual(journals(), [name + '.sqlite'])

  writeFileSync(labelFile(dir), name + '\\n')
  assert.deepEqual(read(dir).map((entry) => entry.event.pr), [1, 2])
  writeFileSync(labelFile(dir), 'a'.repeat(64) + '\\n')
  assert.deepEqual(read(dir), [])
  record(dir, 3)
  assert.deepEqual(read(dir).map((entry) => entry.event.pr), [3])
  `)
})

it('refuses a malformed label and leaves the other repositories on the pane', () => {
  run(`
  const bad = clone('bad')
  for (const content of ['', 'not-a-name\\n', 'A'.repeat(64) + '\\n', 'a'.repeat(63) + '\\n']) {
    writeFileSync(labelFile(bad), content)
    for (const open of [openJournal, existingJournal, journalPath]) {
      assert.throws(() => open(common(bad)), {
        message: 'Invalid review journal label ' + labelFile(bad) + ': expected 64 lowercase hexadecimal characters',
      })
    }
    assert.equal(label(bad), content)
    assert.deepEqual(journals(), [])
  }
  const good = clone('good')
  const journal = openJournal(common(good))
  const review = journal.append(0, good, { kind: 'begin', stream: 's', pr: 1, sha: head(good), tier: 'S' }).id
  const finding = { invariant: 'i', surface: 's', mechanism: 'm' }
  journal.append(journal.lastId(), good, { kind: 'verdict', review, verdict: 'block', findings: [finding] })
  journal.append(journal.lastId(), good, { kind: 'compared', review, matches: [] })
  journal.append(journal.lastId(), good, { kind: 'decision', review, decision: { action: 'Fix' } })
  journal.close()
  const scope = { repos: [{ repo: common(bad), project: 'bad' }, { repo: common(good), project: 'good' }] }
  assert.equal(projectPaneDecisions(scope, { resolve: () => undefined, reachable: () => false }).missing, 1)
  `)
})

it('ends concurrent first openings with one label and one journal', () => {
  run(`
  const dir = clone('repo', 'old')
  record(dir, 1)
  unlabel(dir)
  rmSync(dir, { recursive: true })
  // A foreign journal at the path makes every opener draw its own random name.
  clone('repo', 'new')
  // Each worker reports that it is loaded, then waits for its input to close: all start opening together.
  const worker =
    'import { readFileSync } from "node:fs"\\n' +
    'import { journalPath, openJournal } from ' + JSON.stringify(${src('./journal.ts')}) + '\\n' +
    'console.log("ready")\\n' +
    'readFileSync(0)\\n' +
    'openJournal(process.env.REPO).close()\\n' +
    'console.log(journalPath(process.env.REPO))'
  const children = [0, 1, 2, 3, 4, 5].map(() =>
    Bun.spawn(['bun', '-e', worker], {
      env: { ...process.env, REPO: common(dir) },
      stdin: 'pipe',
      stdout: 'pipe',
      stderr: 'inherit',
    }),
  )
  const outputs = children.map((child) => child.stdout.getReader())
  await Promise.all(outputs.map((output) => output.read()))
  for (const child of children) child.stdin.end()
  const opened = await Promise.all(
    outputs.map(async (output) => new TextDecoder().decode((await output.read()).value).trim()),
  )
  assert.deepEqual(await Promise.all(children.map((child) => child.exited)), [0, 0, 0, 0, 0, 0])
  const name = label(dir).trim()
  assert.notEqual(name, hash(common(dir)))
  assert.deepEqual(new Set(opened), new Set([file(name)]))
  assert.deepEqual(journals(), [hash(common(dir)) + '.sqlite', name + '.sqlite'].sort())
  assert.deepEqual(readdirSync(common(dir)).filter((f) => f.startsWith('omp-review-loop')), ['omp-review-loop-journal'])
  `)
})

it('creates neither label nor journal on read-only access', () => {
  run(`
  const peek = (dir) => {
    const workspace = reviewWorkspace()
    const loop = workspace.get(dir)
    workspace.journalPath(dir)
    workspace.close()
    assert.equal(label(dir), undefined)
    read(dir)
    projectPaneDecisions(
      { repos: [{ repo: common(dir), project: 'p' }] },
      { resolve: () => undefined, reachable: () => false },
    )
    assert.equal(label(dir), undefined)
    return !!loop
  }
  const fresh = clone('fresh')
  assert.equal(peek(fresh), false)
  assert.deepEqual(journals(), [])

  const adopted = clone('adopted')
  record(adopted, 1)
  unlabel(adopted)
  const before = journals()
  assert.equal(peek(adopted), true)
  assert.deepEqual(journals(), before)

  rmSync(adopted, { recursive: true })
  clone('adopted', 'successor')
  assert.equal(peek(adopted), false)
  assert.deepEqual(journals(), before)
  `)
})

// A session that already opened a review, driven as the extension drives its workspace.
const session = `
const workspace = reviewWorkspace()
const begin = (cwd, pr) =>
  workspace
    .get(cwd, true)
    .run({ kind: 'begin', stream: 's' + pr, pr, sha: head(cwd), tier: 'S', budget: 'strict' }, () => assert.fail())
`

it('drops the review of a clone replaced at the same path in a warm session', () => {
  run(`${session}
  const dir = clone('repo', 'old')
  await begin(dir, 1)
  assert.equal(workspace.get(dir).gate().pr, 1)
  const old = label(dir).trim()
  renameSync(dir, join(root, 'away'))
  clone('repo', 'new')
  const bytes = readFileSync(file(old))
  assert.equal(workspace.get(dir)?.status(), undefined)
  assert.equal(workspace.get(dir)?.gate(), undefined)
  await begin(dir, 2)
  assert.equal(workspace.get(dir).gate().pr, 2)
  assert.notEqual(label(dir).trim(), old)
  assert.equal(workspace.journalPath(dir), file(label(dir).trim()))
  assert.deepEqual(read(dir).map((entry) => entry.event.pr), [2])
  assert.deepEqual(readFileSync(file(old)), bytes)
  workspace.close()
  `)
})

it('drops the review of a worktree replaced by the checkout of another repository in a warm session', () => {
  run(`${session}
  const main = clone('repo')
  const tree = join(root, 'tree')
  git(main, 'worktree', 'add', '-q', tree)
  await begin(tree, 1)
  assert.equal(workspace.get(tree).gate().pr, 1)
  const old = label(main).trim()
  const other = clone('other')
  git(other, 'worktree', 'add', '-q', join(root, 'foreign'))
  renameSync(tree, join(root, 'away'))
  renameSync(join(root, 'foreign'), tree)
  const bytes = readFileSync(file(old))
  assert.equal(workspace.get(tree)?.status(), undefined)
  assert.equal(workspace.get(tree)?.gate(), undefined)
  await begin(tree, 2)
  assert.equal(workspace.get(tree).gate().pr, 2)
  assert.equal(workspace.journalPath(tree), file(label(other).trim()))
  assert.deepEqual(read(other).map((entry) => entry.event.pr), [2])
  assert.deepEqual(readFileSync(file(old)), bytes)
  workspace.close()
  `)
})

it('keeps the pending review and hold of a warm session across the first labelling', () => {
  run(`${session}
  const dir = clone('repo')
  await begin(dir, 1)
  workspace.close()
  unlabel(dir)
  const status = workspace.get(dir).status()
  const gate = workspace.get(dir).gate()
  assert.equal(gate.pr, 1)
  assert.equal(label(dir), undefined)
  workspace.get(dir, true)
  assert.equal(label(dir), hash(common(dir)) + '\\n')
  assert.deepEqual(workspace.get(dir).status(), status)
  assert.deepEqual(workspace.get(dir).gate(), gate)
  workspace.close()
  `)
})
