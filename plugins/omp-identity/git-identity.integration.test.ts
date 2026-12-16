import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, expect, it, vi } from 'vitest'
import { detectGitIdentity, detectReviewLoopPr, type PaneState, pruneStalePaneStates, writePaneState } from './state.ts'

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
        return { all: (value: string) => statement.all(value) }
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
it('tracks Git worktrees, branches, detached HEAD and review journal state', () => {
  const root = mkdtempSync(join(tmpdir(), 'identity-'))
  roots.push(root)
  const repo = join(root, 'example-app')
  mkdirSync(repo)
  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', args, { cwd, stdio: 'pipe', encoding: 'utf8' }).trim()
  git(repo, 'init', '-b', 'main')
  git(repo, 'config', 'user.name', 'Example')
  git(repo, 'config', 'user.email', 'example@example.com')
  git(repo, 'commit', '--allow-empty', '-m', 'Initial')
  git(repo, 'branch', 'feat/42-auth')
  const tree = join(root, 'other-tree')
  git(repo, 'worktree', 'add', tree, 'feat/42-auth')
  const identity = detectGitIdentity(tree)
  if (!identity) throw new Error('Expected Git identity')
  expect(identity.repo).toBe('example-app')
  expect(identity.branch).toBe('feat/42-auth')
  const journal = join(root, 'journals')
  mkdirSync(journal)
  const path = join(journal, `${createHash('sha256').update(identity.repoKey).digest('hex')}.sqlite`)
  const db = new DatabaseSync(path)
  db.exec('CREATE TABLE entries (id INTEGER PRIMARY KEY, tree TEXT, payload TEXT)')
  db.prepare('INSERT INTO entries VALUES (?, ?, ?)').run(1, identity.tree, JSON.stringify({ kind: 'begin', pr: 88 }))
  expect(detectReviewLoopPr(identity.repoKey, identity.tree, { OMP_REVIEW_LOOP_DIR: journal })).toBe(88)
  db.prepare('INSERT INTO entries VALUES (?, ?, ?)').run(
    2,
    identity.tree,
    JSON.stringify({ kind: 'verdict', review: 1, verdict: 'approve' }),
  )
  db.close()
  expect(detectReviewLoopPr(identity.repoKey, identity.tree, { OMP_REVIEW_LOOP_DIR: journal })).toBeUndefined()
  git(tree, 'checkout', '--detach')
  expect(detectGitIdentity(tree)?.branch).toBe(git(tree, 'rev-parse', '--short', 'HEAD'))
  git(tree, 'checkout', '-b', 'fix/43')
  expect(detectGitIdentity(tree)?.branch).toBe('fix/43')
})
it('refuses symlinks, preserves unchanged timestamps and prunes dead owners', () => {
  const root = mkdtempSync(join(tmpdir(), 'identity-'))
  roots.push(root)
  const dir = join(root, 'panes')
  mkdirSync(dir)
  const record: PaneState = { schema: 1, pane: '123', pid: process.pid, role: 'solo', updatedAt: 1 }
  writePaneState(dir, record)
  writePaneState(dir, { ...record, updatedAt: 2 })
  expect(JSON.parse(readFileSync(join(dir, '123.json'), 'utf8')).updatedAt).toBe(1)
  writeFileSync(join(dir, '124.json'), JSON.stringify({ ...record, pane: '124', pid: 2147483647 }))
  symlinkSync(join(dir, '123.json'), join(dir, '125.json'))
  expect(() => writePaneState(dir, { ...record, pane: '125' })).toThrow()
  pruneStalePaneStates(dir)
  expect(() => readFileSync(join(dir, '124.json'))).toThrow()
  expect(readFileSync(join(dir, '125.json'), 'utf8')).toContain('"pane":"123"')
})
