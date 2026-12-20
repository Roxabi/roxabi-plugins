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
  detectPendingOperatorDecisionCards,
  detectPendingOperatorDecisionIds,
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

it('counts every pending proposal for the operator, including ones a coordinator would hold', () => {
  const root = mkdtempSync(join(tmpdir(), 'identity-decisions-'))
  roots.push(root)
  const journalDir = join(root, 'journals')
  mkdirSync(journalDir)
  vi.stubEnv('OMP_REVIEW_LOOP_DIR', journalDir)
  const repoKey = join(root, 'repo-a', '.git')
  const hash = createHash('sha256').update(repoKey).digest('hex')
  const dbPath = join(journalDir, `${hash}.sqlite`)
  const prefix = hash.slice(0, 12)
  const idOf = (review: number, decisionId: number) => `${prefix}:${review}:${decisionId}`
  const launch = { pid: process.pid, session: 'live-sess', owner: 'owner-1' }
  const finding = { invariant: 'one charge', surface: 'checkout', mechanism: 'duplicate insert' }

  const orchDb = new DatabaseSync(join(journalDir, 'orchestrators.sqlite'))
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
  const atOf = new Map<number, number>()
  const add = (tree: string, event: unknown) => {
    const at = ts++
    const id = Number(insert.run(null, at, tree, JSON.stringify(event)).lastInsertRowid)
    atOf.set(id, at)
    return id
  }

  // Reachable mandate holder. Review-loop keeps this with the coordinator; the fallback still lists it.
  add('/wt/pr10', {
    kind: 'begin',
    pr: 10,
    stream: 's10',
    tier: 'S',
    budget: 'bounded',
    sha: 'a',
    coordinator: process.pid,
    coordinatorSession: 'live-sess',
    launch,
    autonomy: { id: 1, standalone: false },
  })
  add('/wt/pr10', { kind: 'verdict', review: 1, verdict: 'block', findings: [finding] })
  add('/wt/pr10', { kind: 'compared', review: 1, matches: [] })
  add('/wt/pr10', {
    kind: 'decision',
    review: 1,
    decision: { impact: { kind: 'technical' }, plan: 'fix r1', invariant: 'stays' },
  })
  const heldReview = add('/wt/pr10', { kind: 'begin', pr: 10, stream: 's10', tier: 'S', sha: 'b' })
  add('/wt/pr10', { kind: 'verdict', review: heldReview, verdict: 'block', findings: [finding] })
  add('/wt/pr10', { kind: 'compared', review: heldReview, matches: [] })
  const heldDecision = add('/wt/pr10', {
    kind: 'decision',
    review: heldReview,
    decision: { impact: { kind: 'technical' }, plan: 'fix r2', invariant: 'stays' },
    arbitration: { actor: 'coordinator', reason: 'Within the mandate' },
  })

  const scopeReview = add('/wt/pr11', { kind: 'begin', pr: 11, stream: 's11', tier: 'M', budget: 'bounded', sha: 'c' })
  add('/wt/pr11', { kind: 'verdict', review: scopeReview, verdict: 'block', findings: [{}] })
  add('/wt/pr11', { kind: 'compared', review: scopeReview, matches: [] })
  const scopeDecision = add('/wt/pr11', {
    kind: 'decision',
    review: scopeReview,
    decision: { impact: { kind: 'scope' }, plan: 'drop feature' },
  })

  // Excluded linked successor. A recurring local plan keeps a recorded coordinator arbitration,
  // which review-loop replays as an operator hold.
  const excludedReview = add('/wt/pr12', {
    kind: 'begin',
    pr: 12,
    stream: 's12',
    tier: 'L',
    budget: 'bounded',
    sha: 'd',
    launch,
    autonomy: { id: 1, standalone: false },
  })
  add('/wt/pr12', { kind: 'verdict', review: excludedReview, verdict: 'block', findings: [finding] })
  add('/wt/pr12', {
    kind: 'delegation',
    review: excludedReview,
    pr: 12,
    expectedDelegationId: 1,
    blockGrant: { id: 1, target: launch, autonomy: 1 },
  })
  const successor = add('/wt/pr12', {
    kind: 'begin',
    pr: 13,
    from: 12,
    stream: 's13',
    tier: 'L',
    budget: 'bounded',
    sha: 'e',
    prerequisite: true,
  })
  add('/wt/pr12', { kind: 'verdict', review: successor, verdict: 'block', findings: [finding] })
  add('/wt/pr12', {
    kind: 'compared',
    review: successor,
    matches: [{ current: 0, review: excludedReview, previous: 0, axis: 'invariant', reason: 'same charge' }],
  })
  const recurring = add('/wt/pr12', {
    kind: 'decision',
    review: successor,
    decision: {
      impact: { kind: 'technical' },
      plan: 'charge once',
      invariant: 'one charge',
      assessment: { level: 'local' },
    },
    arbitration: { actor: 'coordinator', reason: 'Within the mandate' },
  })

  const closedReview = add('/wt/pr14', { kind: 'begin', pr: 14, stream: 's14', tier: 'M', sha: 'f' })
  add('/wt/pr14', { kind: 'verdict', review: closedReview, verdict: 'block', findings: [{}] })
  add('/wt/pr14', { kind: 'compared', review: closedReview, matches: [] })
  const closedDecision = add('/wt/pr14', {
    kind: 'decision',
    review: closedReview,
    decision: { impact: { kind: 'scope' }, plan: 'already answered' },
  })
  add('/wt/pr14', { kind: 'operator', review: closedReview, action: 'confirm' })
  db.close()

  const env = { OMP_REVIEW_LOOP_DIR: journalDir }
  const heldId = idOf(heldReview, heldDecision)
  const scopeId = idOf(scopeReview, scopeDecision)
  const recurringId = idOf(successor, recurring)
  const closedId = idOf(closedReview, closedDecision)
  const covers = () => {
    const items = reviewLoopInbox(reviewLoopRegistry())
    const operator = items
      .filter((item) => item.authority === 'operator')
      .map((item) => idOf(item.review, item.decisionId))
    const coordinator = items
      .filter((item) => item.authority === 'coordinator')
      .map((item) => idOf(item.review, item.decisionId))
    const projected = detectPendingOperatorDecisionIds([repoKey], undefined, env)
    for (const id of [...operator, ...coordinator]) expect(projected).toContain(id)
    return { projected, operator, coordinator }
  }

  const first = covers()
  expect(first.coordinator).toContain(heldId)
  expect(first.operator).toEqual(expect.arrayContaining([scopeId, recurringId]))
  expect(first.projected).not.toContain(closedId)
  expect(detectPendingOperatorDecisions([repoKey], '/wt/pr10', env)).toBe(1)
  expect(detectPendingOperatorDecisions([repoKey], '/wt/pr14', env)).toBe(0)

  const decisions = new DatabaseSync(join(journalDir, 'decisions.sqlite'))
  decisions.exec('CREATE TABLE decisions (number INTEGER, journal TEXT, entry INTEGER, at INTEGER)')
  const heldAt = atOf.get(heldDecision)
  const recurringAt = atOf.get(recurring)
  if (heldAt === undefined || recurringAt === undefined) throw new Error('missing decision timestamp')
  decisions.prepare('INSERT INTO decisions VALUES (?, ?, ?, ?)').run(1, hash, heldDecision, heldAt)
  decisions.prepare('INSERT INTO decisions VALUES (?, ?, ?, ?)').run(2, hash, recurring, recurringAt)
  decisions.close()
  const cards = detectPendingOperatorDecisionCards([repoKey], undefined, env).cards
  expect(cards.filter((card) => card.pr === 10 || card.pr === 13).every((card) => card.delegated === false)).toBe(true)
  expect(cards.some((card) => card.delegated)).toBe(false)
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
