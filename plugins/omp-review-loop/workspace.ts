import { execFileSync, spawnSync } from 'node:child_process'
import { realpathSync } from 'node:fs'
import { relative } from 'node:path'
import { type Clone, knownClone, resolveClone } from './clone.ts'
import { journalPath, repositoryJournal, repositoryPath, repositoryRoute, requiresMigration } from './journal.ts'
import { ReviewLoop } from './loop.ts'
import { type Registry, registry } from './orchestrators.ts'
import type { Journal } from './types.ts'

// A stale checkout is local to one recovery candidate. Its failure is fatal
// for operations targeting that checkout, not for discovering the others.
function probe(cwd: string) {
  const git = spawnSync(
    'git',
    ['rev-parse', '--path-format=absolute', '--git-common-dir', '--show-toplevel', '--absolute-git-dir'],
    {
      cwd,
      encoding: 'utf8',
      env: { ...process.env, LC_ALL: 'C' },
    },
  )
  if (git.error) return git.error
  if (git.status !== 0) {
    if (git.stderr.includes('not a git repository')) return undefined
    return new Error('Cannot resolve the review checkout')
  }
  const [common, root, gitDir] = git.stdout.trimEnd().split('\n')
  try {
    return { common: realpathSync(common), tree: realpathSync(root), gitDir: realpathSync(gitDir) }
  } catch (error) {
    if (error instanceof Error && 'code' in error) return error
    throw error
  }
}

export function locate(cwd: string) {
  const result = probe(cwd)
  if (result instanceof Error) throw result
  return result
}

export type Location = { common: string; tree: string; gitDir: string }
type Active = { journal: Journal; loop: ReviewLoop; path: string; clone: Clone; location: Location }

export function checkoutKey({ common, gitDir }: Location, uuid: string) {
  return `${uuid}:${relative(common, gitDir)}`
}

function open(location: Location, clone: Clone, create: boolean, view?: Registry) {
  const { tree } = location
  const { repository, uuid } = clone
  const { path, partition } = repositoryRoute(repository)
  const checkout = checkoutKey(location, uuid)
  function verify() {
    // A dialog can outlive a checkout. Recheck before the append, not just
    // when the proposal was selected.
    const current = locate(tree)
    const actual = current && resolveClone(current.common, false)
    if (
      !current ||
      current.tree !== tree ||
      !actual ||
      actual.repository !== repository ||
      checkoutKey(current, actual.uuid) !== checkout ||
      repositoryPath(repository) !== path
    )
      throw new Error('Review checkout changed; check status before continuing')
  }
  const journal = repositoryJournal(path, { repository: partition, checkout, verify }, create)
  if (!journal) return
  const loop = new ReviewLoop(
    journal,
    tree,
    view ? view.resolve : (launch) => registry().resolve(launch),
    view ? view.reachable : (target) => registry().reachable(target),
    checkout,
  )
  return { journal, loop, path, clone, location }
}

export function inReviewedTree<T>(tree: string, path: string, run: (loop: ReviewLoop) => T, view?: Registry): T {
  const location = locate(tree)
  const clone = location && resolveClone(location.common, false)
  if (!location || location.tree !== tree || !clone || repositoryPath(clone.repository) !== path)
    throw new Error('Review checkout no longer matches the original journal')
  const active = open(location, clone, false, view)
  if (!active) throw new Error('Missing review journal')
  try {
    return run(active.loop)
  } finally {
    active.journal.close()
  }
}

export function reviewWorkspace() {
  let active: Active | undefined
  let directory: string | undefined
  function close() {
    active?.journal.close()
    active = undefined
    directory = undefined
  }
  return {
    close,
    isGit(cwd: string) {
      return !!locate(cwd)
    },
    journalPath(cwd: string) {
      if (!active || directory !== cwd) throw new Error('No review journal in this checkout')
      return active.path
    },
    get(cwd: string, create = false) {
      if (active && cwd === directory && !create) {
        const known = knownClone(active.location.common)
        if (known?.uuid === active.clone.uuid && known.repository === active.clone.repository) return active.loop
      }
      const location = locate(cwd)
      if (!location) {
        close()
        if (create) throw new Error('Open the reviewed Git checkout before starting a review')
        return
      }
      if (requiresMigration(journalPath(location.common)))
        throw new Error('Existing review history needs explicit assignment; run migrate.ts before continuing')
      const clone = resolveClone(location.common, create)
      if (!clone) {
        close()
        return
      }
      if (
        active &&
        directory === cwd &&
        active.location.gitDir === location.gitDir &&
        active.clone.uuid === clone.uuid &&
        active.clone.repository === clone.repository
      )
        return active.loop
      close()
      active = open(location, clone, create)
      directory = cwd
      return active?.loop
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
