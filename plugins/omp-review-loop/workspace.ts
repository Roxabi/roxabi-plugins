import { execFileSync, spawnSync } from 'node:child_process'
import { realpathSync, statSync } from 'node:fs'
import { existingJournal, journalPath, openJournal } from './journal.ts'
import { ReviewLoop, StaleProposal } from './loop.ts'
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
  if (git.error) {
    // ENOENT can mean either a moved checkout or a missing Git executable.
    if ('code' in git.error && git.error.code === 'ENOENT' && !statSync(cwd, { throwIfNoEntry: false }))
      return undefined
    return git.error
  }
  if (git.status !== 0) {
    if (git.stderr.includes('not a git repository')) return undefined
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
  if (!repo) throw new StaleProposal('Review checkout no longer matches the original journal')
  const journal = existingJournal(repo)
  if (!journal) throw new Error('Missing review journal')
  try {
    return run(new ReviewLoop(journal, tree, view?.resolve, view?.reachable))
  } finally {
    journal.close()
  }
}

export function reviewWorkspace() {
  let directory: string | undefined
  let checkout: { repo: string; tree: string } | undefined
  let journal: Journal | undefined
  let loop: ReviewLoop | undefined
  function close() {
    journal?.close()
    directory = undefined
    journal = undefined
    loop = undefined
    checkout = undefined
  }
  function local(cwd: string) {
    if (cwd !== directory) {
      close()
      const result = probe(cwd)
      if (result instanceof Error) throw result
      checkout = result
      directory = cwd
    }
    return checkout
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
      if (!loop) {
        journal = create ? openJournal(location.repo) : existingJournal(location.repo)
        if (journal)
          loop = new ReviewLoop(
            journal,
            location.tree,
            (launch, session) => registry().resolve(launch, session),
            (target) => registry().reachable(target),
          )
      }
      return loop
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
