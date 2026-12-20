import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, expect, it, vi } from 'vitest'
import { inbox as reviewLoopInbox } from '../omp-review-loop/inbox.ts'
import { registry as reviewLoopRegistry } from '../omp-review-loop/orchestrators.ts'
import {
  countActiveWip,
  detectGitIdentity,
  detectPendingOperatorDecisionIds,
  detectPendingOperatorDecisions,
  detectReviewLoopPr,
  type PaneState,
  processAlive,
  processStart,
  pruneStalePaneStates,
  reviewDispatcherReachable,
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
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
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

it('matches omp-review-loop inbox across live session mandates, EPERM PID reuse, and offline or revoked grants', () => {
  const root = mkdtempSync(join(tmpdir(), 'identity-decisions-'))
  roots.push(root)
  const journalDir = join(root, 'journals')
  mkdirSync(journalDir)
  vi.stubEnv('OMP_REVIEW_LOOP_DIR', journalDir)
  const repoKey = join(root, 'repo-a', '.git')
  const hash = createHash('sha256').update(repoKey).digest('hex')
  const dbPath = join(journalDir, `${hash}.sqlite`)
  const orchDbPath = join(journalDir, 'orchestrators.sqlite')

  const expectParityWithReviewLoop = () => {
    const canonical = reviewLoopInbox(reviewLoopRegistry())
      .filter((item) => item.authority === 'operator')
      .map((item) => `${hash.slice(0, 12)}:${item.review}:${item.decisionId}`)
      .sort()
    const projected = detectPendingOperatorDecisionIds([repoKey], undefined, { OMP_REVIEW_LOOP_DIR: journalDir })
    expect(projected).toEqual(canonical)
    return projected
  }

  const orchDb = new DatabaseSync(orchDbPath)
  orchDb.exec(
    'CREATE TABLE events (id INTEGER PRIMARY KEY, at INTEGER NOT NULL, kind TEXT NOT NULL, owner TEXT NOT NULL, pid INTEGER NOT NULL, session TEXT NOT NULL)',
  )
  orchDb
    .prepare('INSERT INTO events VALUES (?, ?, ?, ?, ?, ?)')
    .run(1, 100, 'autonomy', 'owner-1', process.pid, 'live-sess')
  orchDb.close()

  const db = new DatabaseSync(dbPath)
  db.exec(
    'CREATE TABLE entries (id INTEGER PRIMARY KEY, at INTEGER NOT NULL, tree TEXT NOT NULL, payload TEXT NOT NULL)',
  )
  const insert = db.prepare('INSERT INTO entries VALUES (?, ?, ?, ?)')
  let ts = 1000

  // PR #10: tier S, frozen under the session mandate. The extension is the coordinator's, not the operator's.
  insert.run(
    1,
    ts++,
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
      launch: { pid: process.pid, session: 'live-sess', owner: 'owner-1' },
      autonomy: { id: 1, standalone: false },
    }),
  )
  insert.run(2, ts++, '/wt/pr10', JSON.stringify({ kind: 'verdict', review: 1, verdict: 'block', findings: [{}] }))
  insert.run(3, ts++, '/wt/pr10', JSON.stringify({ kind: 'compared', review: 1, matches: [] }))
  insert.run(
    4,
    ts++,
    '/wt/pr10',
    JSON.stringify({
      kind: 'decision',
      review: 1,
      decision: { impact: { kind: 'technical' }, plan: 'fix r1', invariant: 'stays' },
    }),
  )
  insert.run(5, ts++, '/wt/pr10', JSON.stringify({ kind: 'begin', pr: 10, stream: 's10', tier: 'S', sha: 'b' }))
  insert.run(6, ts++, '/wt/pr10', JSON.stringify({ kind: 'verdict', review: 5, verdict: 'block', findings: [{}] }))
  insert.run(7, ts++, '/wt/pr10', JSON.stringify({ kind: 'compared', review: 5, matches: [] }))
  insert.run(
    8,
    ts++,
    '/wt/pr10',
    JSON.stringify({
      kind: 'decision',
      review: 5,
      decision: { impact: { kind: 'technical' }, plan: 'fix r2', invariant: 'stays' },
      arbitration: { actor: 'coordinator', reason: 'Within the mandate' },
    }),
  )

  // PR #11: scope change -> ALWAYS requires operator decision.
  insert.run(
    9,
    ts++,
    '/wt/pr11',
    JSON.stringify({ kind: 'begin', pr: 11, stream: 's11', tier: 'M', budget: 'bounded', sha: 'c' }),
  )
  insert.run(10, ts++, '/wt/pr11', JSON.stringify({ kind: 'verdict', review: 9, verdict: 'block', findings: [{}] }))
  insert.run(11, ts++, '/wt/pr11', JSON.stringify({ kind: 'compared', review: 9, matches: [] }))
  insert.run(
    12,
    ts++,
    '/wt/pr11',
    JSON.stringify({ kind: 'decision', review: 9, decision: { impact: { kind: 'scope' }, plan: 'drop feature' } }),
  )
  db.close()

  const env = { OMP_REVIEW_LOOP_DIR: journalDir }
  const expectedPr11Id = `${hash.slice(0, 12)}:9:12`
  const expectedPr10Id = `${hash.slice(0, 12)}:5:8`
  const ids = expectParityWithReviewLoop()
  expect(ids).toEqual([expectedPr11Id])
  expect(ids[0]).not.toContain('/')
  expect(detectPendingOperatorDecisions([repoKey], '/wt/pr11', env)).toBe(1)
  expect(detectPendingOperatorDecisions([repoKey], '/wt/pr10', env)).toBe(0)

  // EPERM on PID probe (PID reused by another OS user) makes delegated coordinator unreachable in BOTH
  // omp-review-loop and omp-identity, whereas processAlive() retains its pane-liveness EPERM behavior.
  const eperm = Object.assign(new Error('Operation not permitted'), { code: 'EPERM' })
  const killSpy = vi.spyOn(process, 'kill').mockImplementation(((pid: number) => {
    if (pid === process.pid) throw eperm
    return true
  }) as typeof process.kill)
  expect(processAlive(process.pid)).toBe(true)
  expect(reviewDispatcherReachable({ pid: process.pid, session: 'live-sess' }, new Set())).toBe(false)
  expect(expectParityWithReviewLoop()).toEqual([expectedPr10Id, expectedPr11Id].sort())
  expect(
    detectPendingOperatorDecisionIds([repoKey], '/wt/pr10', env, () => {
      throw eperm
    }),
  ).toEqual([expectedPr10Id])
  killSpy.mockRestore()

  // Marking the coordinator offline makes PR #10 stale -> escalates to operator.
  const orchOffline = new DatabaseSync(orchDbPath)
  orchOffline
    .prepare('INSERT INTO events VALUES (?, ?, ?, ?, ?, ?)')
    .run(2, 101, 'offline', 'owner-1', process.pid, 'live-sess')
  orchOffline.close()
  expect(expectParityWithReviewLoop()).toEqual([expectedPr10Id, expectedPr11Id].sort())

  // Bringing the coordinator back online restores the mandate.
  const orchOnline = new DatabaseSync(orchDbPath)
  orchOnline
    .prepare('INSERT INTO events VALUES (?, ?, ?, ?, ?, ?)')
    .run(3, 102, 'online', 'owner-1', process.pid, 'live-sess')
  orchOnline.close()
  expect(expectParityWithReviewLoop()).toEqual([expectedPr11Id])

  // A later technical block stays with the coordinator: the delegated-confirm cap is gone.
  const db2 = new DatabaseSync(dbPath)
  const ins2 = db2.prepare('INSERT INTO entries VALUES (?, ?, ?, ?)')
  ins2.run(13, ts++, '/wt/pr11', JSON.stringify({ kind: 'operator', review: 9, action: 'confirm' }))
  ins2.run(
    14,
    ts++,
    '/wt/pr10',
    JSON.stringify({
      kind: 'coordinator',
      review: 5,
      decisionId: 8,
      coordinator: process.pid,
      session: 'live-sess',
      delegationId: 1,
      blockGrant: {
        id: 1,
        target: { owner: 'owner-1', pid: process.pid, session: 'live-sess' },
        autonomy: 1,
      },
      action: 'confirm',
      feedback: 'proceed',
    }),
  )
  ins2.run(15, ts++, '/wt/pr10', JSON.stringify({ kind: 'begin', pr: 10, stream: 's10', tier: 'S', sha: 'd' }))
  ins2.run(16, ts++, '/wt/pr10', JSON.stringify({ kind: 'verdict', review: 15, verdict: 'block', findings: [{}] }))
  ins2.run(17, ts++, '/wt/pr10', JSON.stringify({ kind: 'compared', review: 15, matches: [] }))
  ins2.run(
    18,
    ts++,
    '/wt/pr10',
    JSON.stringify({
      kind: 'decision',
      review: 15,
      decision: { impact: { kind: 'technical' }, plan: 'fix r3', invariant: 'stays' },
      arbitration: { actor: 'coordinator', reason: 'Still within the mandate' },
    }),
  )
  db2.close()
  expect(expectParityWithReviewLoop()).toEqual([])

  // Revoking the session mandate sends that proposal to the operator. A legacy block grant still grants nothing.
  const orchRevoke = new DatabaseSync(orchDbPath)
  orchRevoke
    .prepare('INSERT INTO events VALUES (?, ?, ?, ?, ?, ?)')
    .run(4, 103, 'autonomy-revoke', 'owner-1', process.pid, 'live-sess')
  orchRevoke
    .prepare('INSERT INTO events VALUES (?, ?, ?, ?, ?, ?)')
    .run(5, 104, 'delegate-blocks', 'owner-1', process.pid, 'live-sess')
  orchRevoke.close()
  expect(expectParityWithReviewLoop()).toEqual([`${hash.slice(0, 12)}:15:18`])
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
