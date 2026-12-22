import { execFileSync, spawnSync } from 'node:child_process'
import { realpathSync, statSync } from 'node:fs'
import { claimJournal, existingJournal, journalPath, openJournal } from './journal.ts'
import { ReviewLoop } from './loop.ts'
import { type Registry, registry } from './orchestrators.ts'
import type { Journal } from './types.ts'

// A stale checkout is local to one recovery candidate. Its failure is fatal
// for operations targeting that checkout, not for discovering the others.
function probe(cwd: string) {
  const git = spawnSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir', '--show-toplevel'], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, LC_ALL: 'C' },
  })
  if (git.error) return git.error
  if (git.status !== 0) {
    // Only this message means no repository at all. A broken pointer (moved main checkout) or a bad
    // GIT_DIR must not release a hold.
    if (git.stderr.includes('not a git repository (or any ')) return undefined
    return new Error('Cannot resolve the review checkout')
  }
  const [common, root] = git.stdout.trimEnd().split('\n')
  try {
    return { repo: realpathSync(common), tree: realpathSync(root) }
  } catch (error) {
    if (error instanceof Error && 'code' in error) return error
    throw error
  }
}

// Bind a recovery offer and its later write to the same checkout and clone.
export function reviewedRepo(tree: string, path: string) {
  const location = probe(tree)
  if (location instanceof Error) return location
  if (location?.tree === tree && journalPath(location.repo) === path) return location.repo
}

export function inReviewedTree<T>(tree: string, path: string, run: (loop: ReviewLoop) => T, view?: Registry): T {
  const repo = reviewedRepo(tree, path)
  if (repo instanceof Error) throw repo
  if (!repo) throw new Error('Review checkout no longer matches the original journal')
  const journal = existingJournal(repo)
  if (!journal) throw new Error('Missing review journal')
  try {
    return run(new ReviewLoop(journal, tree, view?.resolve, view?.reachable))
  } finally {
    journal.close()
  }
}

export function reviewWorkspace() {
  let opened: { path: string; tree: string; journal: Journal; loop: ReviewLoop } | undefined
  function close() {
    opened?.journal.close()
    opened = undefined
  }
  // Never remembered: another repository can take the place of this one between two calls.
  function local(cwd: string) {
    const result = probe(cwd)
    if (!(result instanceof Error)) return result
    // A session may remove its own worktree once merged. Anything else wrong still fails closed.
    if (statSync(cwd, { throwIfNoEntry: false })) throw result
    return undefined
  }
  return {
    close,
    isGit(cwd: string) {
      return !!local(cwd)
    },
    journalPath(cwd: string) {
      const location = local(cwd)
      if (!location) throw new Error('No review journal outside a Git checkout')
      return journalPath(location.repo)
    },
    get(cwd: string, create = false) {
      const location = local(cwd)
      if (!location) {
        if (create) throw new Error('Open the reviewed Git checkout before starting a review')
        return undefined
      }
      const path = create ? claimJournal(location.repo) : journalPath(location.repo)
      if (opened && (opened.path !== path || opened.tree !== location.tree)) close()
      if (!opened) {
        const journal = create ? openJournal(location.repo) : existingJournal(location.repo)
        if (journal) {
          const loop = new ReviewLoop(
            journal,
            location.tree,
            (launch) => registry().resolve(launch),
            (target) => registry().reachable(target),
          )
          opened = { path, tree: location.tree, journal, loop }
        }
      }
      return opened?.loop
    },
    requireCommit(cwd: string, sha: string) {
      const commit = execFileSync('git', ['--no-replace-objects', 'rev-list', '--parents', '-1', sha, '--'], {
        cwd,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, GIT_NO_LAZY_FETCH: '1' },
      }).trim()
      const [hash, first, second] = commit.split(' ')
      if (hash !== sha) throw new Error('The full reviewed SHA must name an existing local commit')
      return second ? first : undefined
    },
  }
}
