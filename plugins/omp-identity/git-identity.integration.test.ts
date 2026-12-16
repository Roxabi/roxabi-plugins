import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, expect, it, vi } from 'vitest'
import {
  countActiveWip,
  detectGitIdentity,
  detectPendingOperatorDecisions,
  detectReviewLoopPr,
  type PaneState,
  processStart,
  pruneStalePaneStates,
  writePaneState,
} from './state.ts'

vi.mock('bun:sqlite', async () => {
  // Vitest hoists mock factories, so this runtime-specific adapter loads inside the factory.
  const { DatabaseSync } = await import('node:sqlite')
  return {
    Database: class {
      db: InstanceType<typeof DatabaseSync>
      constructor(path: string) {
        this.db = new DatabaseSync(path, { readOnly: true })
      }
      run(sql: string) {
        this.db.exec(sql)
      }
      query(sql: string) {
        const statement = this.db.prepare(sql)
        return {
          all: (...args: string[]) => statement.all(...args),
          get: (...args: string[]) => statement.get(...args),
        }
      }
      close() {
        this.db.close()
      }
    },
  }
})

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

it('tracks Git worktrees, branches, detached HEAD, and keeps approved PR visible on the approved HEAD', () => {
  const root = mkdtempSync(join(tmpdir(), 'identity-'))
  roots.push(root)
  const repo = join(root, 'example-app')
  mkdirSync(repo)
  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', args, { cwd, stdio: 'pipe', encoding: 'utf8' }).trim()
  git(repo, 'init', '-b', 'main')
  git(repo, 'config', 'user.name', 'Example')
  git(repo, 'config', 'user.email', 'example@example.org')
  git(repo, 'commit', '--allow-empty', '-m', 'Initial')
  git(repo, 'branch', 'feat/unnumbered-branch')
  const tree = join(root, 'other-tree')
  git(repo, 'worktree', 'add', tree, 'feat/unnumbered-branch')

  const identity = detectGitIdentity(tree)
  if (!identity?.headSha) throw new Error('Expected Git identity with headSha')
  expect(identity.repo).toBe('example-app')
  expect(identity.branch).toBe('feat/unnumbered-branch')

  const otherRepo = join(root, 'other-repo')
  mkdirSync(otherRepo)
  git(otherRepo, 'init', '-b', 'main')
  const run = join(root, 'run')
  mkdirSync(join(run, 'state'), { recursive: true })
  writeFileSync(
    join(run, 'blocks.tsv'),
    [
      `ACTIVE\t1\t${process.pid}\t${tree}\t/brief`,
      `DONE\t2\t${process.pid}\t${repo}\t/brief`,
      `OTHER\t3\t${process.pid}\t${otherRepo}\t/brief`,
      `DEAD\t4\t2147483647\t${repo}\t/brief`,
    ].join('\n'),
  )
  writeFileSync(join(run, 'state', 'DONE'), 'done\tmerged\n')
  expect(countActiveWip(run, identity.repoKey, () => ({ panes: [{ pane: 1 }, { pane: 2 }, { pane: 3 }] }))).toBe(2)

  const journal = join(root, 'journals')
  mkdirSync(journal)
  const path = join(journal, `${createHash('sha256').update(identity.repoKey).digest('hex')}.sqlite`)
  const db = new DatabaseSync(path)
  db.exec('CREATE TABLE entries (id INTEGER PRIMARY KEY, tree TEXT, payload TEXT)')
  db.prepare('INSERT INTO entries VALUES (?, ?, ?)').run(
    1,
    identity.tree,
    JSON.stringify({ kind: 'begin', pr: 88, sha: identity.headSha }),
  )
  expect(detectReviewLoopPr(identity.repoKey, identity.tree, identity.headSha, { OMP_REVIEW_LOOP_DIR: journal })).toBe(
    88,
  )

  // Approved verdict (matching omp-review-loop's stored event shape where sha lives on `begin`)
  // keeps the PR number visible while HEAD stays on the approved commit awaiting CI/merge.
  db.prepare('INSERT INTO entries VALUES (?, ?, ?)').run(
    2,
    identity.tree,
    JSON.stringify({ kind: 'verdict', review: 1, verdict: 'approve', findings: [] }),
  )
  expect(detectReviewLoopPr(identity.repoKey, identity.tree, identity.headSha, { OMP_REVIEW_LOOP_DIR: journal })).toBe(
    88,
  )

  // Once HEAD moves to a new commit, the old approved PR number no longer sticks.
  git(tree, 'commit', '--allow-empty', '-m', 'Next')
  const moved = detectGitIdentity(tree)
  if (!moved?.headSha) throw new Error('Expected moved HEAD')
  expect(
    detectReviewLoopPr(identity.repoKey, identity.tree, moved.headSha, { OMP_REVIEW_LOOP_DIR: journal }),
  ).toBeUndefined()

  // Explicit stop cancels the PR association even on the same HEAD.
  db.prepare('INSERT INTO entries VALUES (?, ?, ?)').run(
    3,
    identity.tree,
    JSON.stringify({ kind: 'begin', pr: 89, sha: moved.headSha }),
  )
  db.prepare('INSERT INTO entries VALUES (?, ?, ?)').run(
    4,
    identity.tree,
    JSON.stringify({ kind: 'operator', review: 3, action: 'stop' }),
  )
  db.close()
  expect(
    detectReviewLoopPr(identity.repoKey, identity.tree, moved.headSha, { OMP_REVIEW_LOOP_DIR: journal }),
  ).toBeUndefined()

  git(tree, 'checkout', '--detach')
  expect(detectGitIdentity(tree)?.branch).toBe(git(tree, 'rev-parse', '--short', 'HEAD'))
  git(tree, 'checkout', '-b', 'fix/43')
  expect(detectGitIdentity(tree)?.branch).toBe('fix/43')
})

it('detects pending operator decisions in review-loop journals and ignores live coordinator-delegated technical ones', () => {
  const root = mkdtempSync(join(tmpdir(), 'identity-decisions-'))
  roots.push(root)
  const journalDir = join(root, 'journals')
  mkdirSync(journalDir)
  const repoKey = join(root, 'repo-a', '.git')
  const dbPath = join(journalDir, `${createHash('sha256').update(repoKey).digest('hex')}.sqlite`)
  const db = new DatabaseSync(dbPath)
  db.exec('CREATE TABLE entries (id INTEGER PRIMARY KEY, tree TEXT, payload TEXT)')
  const insert = db.prepare('INSERT INTO entries VALUES (?, ?, ?)')

  // PR #10: technical decision delegated to live coordinator -> NOT an operator decision.
  insert.run(
    1,
    '/wt/pr10',
    JSON.stringify({
      kind: 'begin',
      pr: 10,
      stream: 's10',
      tier: 'S',
      budget: 'bounded',
      sha: 'a',
      coordinator: process.pid,
      coordinatorSession: 'live-sess',
    }),
  )
  insert.run(2, '/wt/pr10', JSON.stringify({ kind: 'verdict', review: 1, verdict: 'block', findings: [{}] }))
  insert.run(3, '/wt/pr10', JSON.stringify({ kind: 'compared', review: 1, matches: [] }))
  insert.run(
    4,
    '/wt/pr10',
    JSON.stringify({
      kind: 'begin',
      pr: 10,
      stream: 's10',
      tier: 'S',
      budget: 'bounded',
      sha: 'b',
    }),
  )
  insert.run(5, '/wt/pr10', JSON.stringify({ kind: 'verdict', review: 4, verdict: 'block', findings: [{}] }))
  insert.run(6, '/wt/pr10', JSON.stringify({ kind: 'compared', review: 4, matches: [] }))
  insert.run(
    7,
    '/wt/pr10',
    JSON.stringify({
      kind: 'decision',
      review: 4,
      decision: { impact: { kind: 'technical' }, plan: 'fix cleanly' },
    }),
  )

  // PR #11: scope change -> ALWAYS requires operator decision.
  insert.run(
    8,
    '/wt/pr11',
    JSON.stringify({ kind: 'begin', pr: 11, stream: 's11', tier: 'M', budget: 'bounded', sha: 'c' }),
  )
  insert.run(9, '/wt/pr11', JSON.stringify({ kind: 'verdict', review: 8, verdict: 'block', findings: [{}] }))
  insert.run(10, '/wt/pr11', JSON.stringify({ kind: 'compared', review: 8, matches: [] }))
  insert.run(
    11,
    '/wt/pr11',
    JSON.stringify({
      kind: 'decision',
      review: 8,
      decision: { impact: { kind: 'scope' }, plan: 'drop feature' },
    }),
  )
  db.close()

  const env = { OMP_REVIEW_LOOP_DIR: journalDir }
  expect(detectPendingOperatorDecisions([repoKey], undefined, env)).toBe(1)
  expect(detectPendingOperatorDecisions([repoKey], '/wt/pr11', env)).toBe(1)
  expect(detectPendingOperatorDecisions([repoKey], '/wt/pr10', env)).toBe(0)

  // Once the operator confirms PR #11, pending operator decisions drop to 0.
  const db2 = new DatabaseSync(dbPath)
  db2
    .prepare('INSERT INTO entries VALUES (?, ?, ?)')
    .run(12, '/wt/pr11', JSON.stringify({ kind: 'operator', review: 8, action: 'confirm' }))
  db2.close()
  expect(detectPendingOperatorDecisions([repoKey], undefined, env)).toBe(0)
})

it('refuses symlinks, preserves unchanged timestamps and prunes dead owners', () => {
  const root = mkdtempSync(join(tmpdir(), 'identity-'))
  roots.push(root)
  const dir = join(root, 'panes')
  mkdirSync(dir, { mode: 0o700 })
  const record: PaneState = {
    schema: 1,
    pane: '123',
    pid: process.pid,
    procStart: processStart(process.pid),
    role: 'solo',
    updatedAt: 1,
  }
  const name = `123-${record.pid}-${record.procStart}.json`
  const link = `125-${record.pid}-${record.procStart}.json`
  writePaneState(dir, record)
  writePaneState(dir, { ...record, updatedAt: 2 })
  expect(JSON.parse(readFileSync(join(dir, name), 'utf8')).updatedAt).toBe(1)
  writeFileSync(join(dir, '124-2147483647-1.json'), '{invalid')
  symlinkSync(join(dir, name), join(dir, link))
  expect(() => writePaneState(dir, { ...record, pane: '125' })).toThrow()
  pruneStalePaneStates(dir)
  expect(() => readFileSync(join(dir, '124-2147483647-1.json'))).toThrow()
  expect(readFileSync(join(dir, link), 'utf8')).toContain('"pane":"123"')
})
