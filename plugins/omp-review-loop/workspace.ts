import { execFileSync, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, linkSync, lstatSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { type Clone, knownClone, resolveClone } from './clone.ts'
import {
  journalPath,
  refuseDeferredBegin,
  repositoryJournal,
  repositoryPath,
  repositoryRoute,
  requiresMigration,
} from './journal.ts'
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
type Active = {
  journal: Journal
  loop: ReviewLoop
  path: string
  clone: Clone
  location: Location
  checkout?: string
}
type Held = { repository: string; checkout: string }

// Distinct from the clone marker: the main worktree's git dir is the common dir.
const checkoutMarker = 'omp-review-loop.checkout'
const checkoutUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

function readCheckout(gitDir: string) {
  const file = lstatSync(join(gitDir, checkoutMarker), { throwIfNoEntry: false })
  if (!file) return
  if (!file.isFile() || file.size > 1024) throw new Error('Invalid review checkout')
  const id = readFileSync(join(gitDir, checkoutMarker), 'utf8').trim()
  if (!checkoutUuid.test(id)) throw new Error('Invalid review checkout')
  return id
}

// Read-only. Absent until a review begins or a migration confirms this checkout.
export function checkoutKey({ gitDir }: Location, uuid: string) {
  const id = readCheckout(gitDir)
  return id ? `${uuid}:${id}` : undefined
}

function publishCheckout(path: string, value: string) {
  const tmp = `${path}.${randomUUID()}`
  writeFileSync(tmp, `${value}\n`, { flag: 'wx', mode: 0o600, flush: true })
  try {
    linkSync(tmp, path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
  } finally {
    unlinkSync(tmp)
  }
}

// Creates the per-worktree marker if missing. The loser of a race keeps the winner's token.
export function bindCheckout(location: Location, uuid: string) {
  const existing = checkoutKey(location, uuid)
  if (existing) return existing
  publishCheckout(join(location.gitDir, checkoutMarker), randomUUID())
  const key = checkoutKey(location, uuid)
  if (!key) throw new Error('Missing review checkout')
  return key
}

function open(location: Location, clone: Clone, create: boolean, view?: Registry) {
  const { tree } = location
  const { repository, uuid } = clone
  const { path, partition } = repositoryRoute(repository)
  const checkout = checkoutKey(location, uuid)
  if (create && !checkout) throw new Error('Missing review checkout')
  function verify() {
    // A dialog can outlive a checkout. Recheck before the append, not just
    // when the proposal was selected.
    const current = locate(tree)
    const actual = current && resolveClone(current.common, false)
    const live = current && actual ? checkoutKey(current, actual.uuid) : undefined
    if (
      !current ||
      current.tree !== tree ||
      !actual ||
      actual.repository !== repository ||
      !checkout ||
      live !== checkout ||
      repositoryPath(repository) !== path
    )
      throw new Error('Review checkout changed; check status before continuing')
  }
  const journal = repositoryJournal(path, { repository: partition, checkout: checkout ?? 'missing', verify }, create)
  if (!journal) return
  const loop = new ReviewLoop(
    journal,
    tree,
    view ? view.resolve : (launch) => registry().resolve(launch),
    view ? view.reachable : (target) => registry().reachable(target),
    checkout,
    (action) => refuseDeferredBegin(partition, action),
  )
  return { journal, loop, path, clone, location, checkout }
}

function markerCheckout(active: Active) {
  const id = readCheckout(active.location.gitDir)
  return id ? `${active.clone.uuid}:${id}` : undefined
}

function reopenHeld<T>(tree: string, path: string, held: Held, run: (loop: ReviewLoop) => T, view?: Registry): T {
  const route = repositoryRoute(held.repository)
  if (route.path !== path) throw new Error('Review checkout no longer matches the original journal')
  const { partition } = route
  function verify() {
    const current = repositoryRoute(held.repository)
    if (current.path !== path || current.partition !== partition)
      throw new Error('Review checkout changed; check status before continuing')
  }
  const journal = repositoryJournal(path, { repository: partition, checkout: held.checkout, verify }, false)
  if (!journal) throw new Error('Missing review journal')
  const loop = new ReviewLoop(
    journal,
    tree,
    view ? view.resolve : (launch) => registry().resolve(launch),
    view ? view.reachable : (target) => registry().reachable(target),
    held.checkout,
    (action) => refuseDeferredBegin(partition, action),
  )
  try {
    return run(loop)
  } finally {
    journal.close()
  }
}

export function inReviewedTree<T>(
  tree: string,
  path: string,
  run: (loop: ReviewLoop) => T,
  view?: Registry,
  held?: Held,
): T {
  const location = existsSync(tree) ? locate(tree) : undefined
  const clone = location?.tree === tree ? resolveClone(location.common, false) : undefined
  const live = location && clone ? checkoutKey(location, clone.uuid) : undefined
  const sameCheckout =
    !!location &&
    !!clone &&
    location.tree === tree &&
    repositoryPath(clone.repository) === path &&
    !!live &&
    (!held || (held.checkout === live && held.repository === clone.repository))
  if (sameCheckout && location && clone) {
    const active = open(location, clone, false, view)
    if (!active) throw new Error('Missing review journal')
    try {
      return run(active.loop)
    } finally {
      active.journal.close()
    }
  }
  // The recorded path is gone, or another checkout sits there. Never write through it.
  if (!held) throw new Error('Review checkout no longer matches the original journal')
  return reopenHeld(tree, path, held, run, view)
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
        if (
          known?.uuid === active.clone.uuid &&
          known.repository === active.clone.repository &&
          markerCheckout(active) === active.checkout
        )
          return active.loop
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
      // Begin is the only path that mints a checkout token. A cached read-only
      // loop has none, so a later begin must open again.
      if (create) bindCheckout(location, clone.uuid)
      if (
        !create &&
        active &&
        directory === cwd &&
        active.location.gitDir === location.gitDir &&
        active.clone.uuid === clone.uuid &&
        active.clone.repository === clone.repository &&
        markerCheckout(active) === active.checkout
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
