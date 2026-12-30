import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { defaultGit, type GitRunner, prepareFeatureCheckout } from './workflow-checkout.ts'

const BRANCH = 'feat/11-first-child'
const LOCK_MS = 1000
let root: string
let path: string

function git(cwd: string, ...args: string[]): string {
  const identity = ['-c', 'user.email=checkout@example.invalid', '-c', 'user.name=Checkout']
  return execFileSync('git', [...identity, '-c', 'core.hooksPath=/dev/null', ...args], { cwd, encoding: 'utf8' }).trim()
}

function principal(): string {
  const origin = join(root, 'origin.git')
  const repo = join(root, 'principal')
  git(root, 'init', '-q', '-b', 'main', repo)
  git(repo, 'commit', '-q', '--allow-empty', '-m', 'chore: init')
  git(root, 'init', '--bare', '-q', origin)
  git(repo, 'remote', 'add', 'origin', origin)
  git(repo, 'push', '-q', 'origin', 'main', `main:${BRANCH}`)
  return repo
}

/**
 * Hold the ref lock from the start of `worktree add`, longer than Git waits for it by default.
 * The delay is real: the Git process waits on the platform clock.
 */
function lockedDuringAdd(lock: string): GitRunner {
  const run = defaultGit()
  return async (cwd, args) => {
    if (!args.includes('worktree') || !args.includes('add')) return run(cwd, args)
    mkdirSync(dirname(lock), { recursive: true })
    writeFileSync(lock, '', { flag: 'wx' })
    const release = setTimeout(() => rmSync(lock), LOCK_MS)
    try {
      return await run(cwd, args)
    } finally {
      clearTimeout(release)
      rmSync(lock, { force: true })
    }
  }
}

function prepare(repo: string, runner: GitRunner, attachExisting: boolean) {
  return prepareFeatureCheckout({
    git: runner,
    sessionCwd: repo,
    target: { kind: 'branch', branch: BRANCH, ...(attachExisting ? { attachExisting } : {}) },
    base: 'main',
    repository: 'Acme/app',
  })
}

describe('adding a checkout worktree', () => {
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'omp-workflow-checkout-'))
    path = join(root, 'checkouts', 'app', 'feat-11-first-child')
    vi.stubEnv('OMP_WORKTREE_DIR', join(root, 'checkouts'))
  })
  afterEach(() => {
    vi.unstubAllEnvs()
    rmSync(root, { recursive: true, force: true })
  })

  it.each([
    { format: 'files', attachExisting: false },
    { format: 'files', attachExisting: true },
    { format: 'reftable', attachExisting: false },
    { format: 'reftable', attachExisting: true },
  ])(
    'waits for a held $format ref lock (existing remote branch: $attachExisting)',
    async ({ format, attachExisting }) => {
      vi.stubEnv('GIT_DEFAULT_REF_FORMAT', format)
      const repo = principal()
      const lock = format === 'files' ? `refs/heads/${BRANCH}.lock` : 'reftable/tables.list.lock'
      const prepared = await prepare(repo, lockedDuringAdd(join(repo, '.git', lock)), attachExisting)
      expect(prepared).toEqual({ status: 'move', path, instruction: `/move ${path}` })
      expect(git(path, 'symbolic-ref', '--short', 'HEAD')).toBe(BRANCH)
    },
  )

  // A second add could write the path a sibling is registering, or run for a command that was replaced meanwhile.
  it('refuses with worktree-add-failed after a single add when the checkout path is occupied', async () => {
    const repo = principal()
    mkdirSync(path, { recursive: true })
    writeFileSync(join(path, 'occupied'), '')
    const run = defaultGit()
    let adds = 0
    const runner: GitRunner = (cwd, args) => {
      if (args.includes('worktree') && args.includes('add')) adds += 1
      return run(cwd, args)
    }
    expect(await prepare(repo, runner, false)).toEqual({ status: 'blocked', reason: 'worktree-add-failed' })
    expect(adds).toBe(1)
  })
})
