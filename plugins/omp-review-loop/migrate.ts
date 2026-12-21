import { Database } from 'bun:sqlite'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { basename } from 'node:path'
import { adoptClone, inspectClone, knownClone, resolveClone } from './clone.ts'
import {
  adoptedRoute,
  createIdentity,
  hasIdentity,
  identityInsert,
  journalPaths,
  prepareJournal,
  readEntries,
  repositoryPath,
  repositoryRoute,
  requiresMigration,
  routeFile,
} from './journal.ts'
import { pausePreview, validatePartition } from './loop.ts'
import type { Entry } from './types.ts'
import { bindCheckout, type Location, locate } from './workspace.ts'

// The operator assigns reviews, not PR numbers, paths, or time intervals. A
// transition follows its begin even when the two histories are interleaved.
type CheckoutPlan = string | { tree: string; original: string }
type Group = { repository: string; reviews: number[]; checkouts?: CheckoutPlan[] }
type Plan = { journal: string; groups: Group[] }
type Inspected = Location & { dev: number; ino: number; uuid?: string; original: string }

function isBegin(entry: Entry): entry is Entry & { event: Extract<Entry['event'], { kind: 'begin' }> } {
  return entry.event.kind === 'begin'
}

function summary(entries: Entry[]) {
  return entries.flatMap(({ id, tree, event }) =>
    event.kind === 'begin'
      ? [
          {
            review: id,
            tree,
            pr: event.pr,
            sha: event.sha,
            stream: event.stream,
            from: event.from,
            appliedDecision: event.appliedDecision,
          },
        ]
      : [],
  )
}

export function inventory() {
  const journals = []
  for (const path of journalPaths()) {
    if (!requiresMigration(path)) continue
    journals.push({ journal: basename(path, '.sqlite'), reviews: summary(readEntries(path) ?? []) })
  }
  return journals
}

function hash(value: unknown) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

function checkoutPlan(item: CheckoutPlan): { tree: string; original: string } {
  if (typeof item === 'string') return { tree: item, original: item }
  if (
    !item ||
    typeof item !== 'object' ||
    Array.isArray(item) ||
    typeof item.tree !== 'string' ||
    typeof item.original !== 'string' ||
    Object.keys(item).length !== 2
  )
    throw new Error('Name the current canonical worktree and the recorded original tree')
  return { tree: item.tree, original: item.original }
}

function repositoryId(repository: string) {
  return (
    repository === 'local' ||
    (typeof repository === 'string' &&
      /^github:[1-9]\d*$/.test(repository) &&
      Number.isSafeInteger(Number(repository.slice(7))))
  )
}

function checkoutLocations(repository: string, checkouts: CheckoutPlan[]) {
  const plans = checkouts.map(checkoutPlan)
  if (new Set(plans.map((item) => item.original)).size !== plans.length)
    throw new Error('Map each original checkout once')
  const locations = plans.map(({ tree, original }) => {
    const location = locate(tree)
    if (!location || location.tree !== tree) throw new Error('Choose an existing canonical worktree root')
    const clone = inspectClone(location.common)
    if (repository === 'local' ? clone.repository?.startsWith('github:') : clone.repository !== repository)
      throw new Error('Checkout does not match the proposed repository')
    const { dev, ino } = statSync(location.gitDir)
    return { ...location, dev, ino, uuid: clone.uuid, original }
  })
  if (repository === 'local' && new Set(locations.map((location) => location.common)).size !== 1)
    throw new Error('A local group needs the worktrees of one clone')
  return locations
}

function inspect(group: Group) {
  const { repository, reviews, checkouts = [] } = group
  if (!Array.isArray(reviews) || !reviews.length || !Array.isArray(checkouts) || !repositoryId(repository))
    throw new Error('Each group needs a repository (github:ID or local) and review IDs')
  const locations = checkoutLocations(repository, checkouts)
  if (repository !== 'local' && existsSync(repositoryPath(repository)))
    throw new Error('Repository already has a journal; cannot combine separate histories automatically')
  return locations
}

function partition(entries: Entry[], groups: Group[], locations: Inspected[][]) {
  const owners = new Map<number, number>()
  for (const [index, group] of groups.entries()) {
    for (const id of group.reviews) {
      if (owners.has(id) || !Number.isSafeInteger(id)) throw new Error('Assign each review exactly once')
      owners.set(id, index)
    }
  }
  const parts: Entry[][] = groups.map(() => [])
  let count = 0
  for (const entry of entries) {
    const review = entry.event.kind === 'begin' ? entry.id : entry.event.review
    const index = owners.get(review)
    if (index === undefined) throw new Error(`Missing assignment for review ${review}`)
    if (entry.event.kind === 'begin') count++
    const bound = locations[index].some((location) => location.original === entry.tree)
    parts[index].push({ ...entry, checkout: bound ? entry.tree : 'unbound' })
  }
  if (count !== owners.size) throw new Error('Unknown review ID')
  for (const [index, part] of parts.entries()) {
    if (locations[index].some((location) => !part.some((entry) => entry.tree === location.original)))
      throw new Error('Checkout is not an original tree of the assigned reviews')
    validatePartition(
      part,
      groups.flatMap((group, groupIndex) => (groupIndex === index ? [] : group.reviews)),
    )
  }
  return parts
}

function commit(path: string, snapshot: string, assign: (db: Database) => void) {
  const db = new Database(path, { readwrite: true, create: false })
  try {
    db.run('PRAGMA busy_timeout = 5000')
    prepareJournal(routeFile())
    db.run('ATTACH DATABASE ? AS routing', [routeFile()])
    db.run(
      'CREATE TABLE IF NOT EXISTS routing.routes (repository TEXT PRIMARY KEY, journal TEXT NOT NULL, partition TEXT NOT NULL)',
    )
    db.transaction(() => {
      if (hash(readEntries(path)) !== snapshot) throw new Error('Migration preview is stale; preview again')
      assign(db)
    }).immediate()
  } finally {
    db.close()
  }
}

// Publishing a local-only repository reuses its existing partition. A crash
// after routing but before updating the offline cache is safe to resume.
export function adoptLocal(tree: string, confirm?: string) {
  const location = locate(tree)
  const previous = location && knownClone(location.common)
  if (!location || !previous?.repository.startsWith('local:')) throw new Error('Expected a local review checkout')
  const { repository } = inspectClone(location.common)
  if (!repository?.startsWith('github:')) throw new Error('Verify a GitHub origin before adopting local history')
  const { path, partition } = repositoryRoute(previous.repository)
  const target = repositoryRoute(repository)
  const resuming = target.path === path && target.partition === partition
  if (!resuming && existsSync(target.path)) throw new Error('Repository already has a separate history')
  const entries = readEntries(path)
  if (!entries || entries.some((entry) => !entry.repository)) throw new Error('Assign legacy reviews before adoption')
  const snapshot = hash(entries)
  const digest = hash({ location, partition, repository, path, snapshot })
  const preview = { tree, repository, reviews: summary(entries.filter((entry) => entry.repository === partition)) }
  if (confirm === undefined) return { digest, preview, applied: false }
  if (confirm !== digest) throw new Error('Migration preview is stale; preview again')
  if (!resuming) {
    commit(path, snapshot, (db) => {
      if (existsSync(target.path)) throw new Error('Repository already has a separate history')
      db.run('INSERT INTO routing.routes VALUES (?, ?, ?)', [repository, basename(path, '.sqlite'), partition])
    })
  }
  adoptClone(location.common, repository)
  return { digest, preview, applied: true }
}

export function migrate(plan: Plan, confirm?: string) {
  const { journal, groups } = plan
  const path = [...journalPaths()].find((item) => basename(item, '.sqlite') === journal)
  if (!path || !requiresMigration(path)) throw new Error('Unknown or already assigned journal')
  const entries = readEntries(path)
  if (!entries?.length || !Array.isArray(groups) || !groups.length) throw new Error('Missing history or assignments')
  const locations = groups.map(inspect)
  const keys = groups.map(({ repository }, i) => (repository === 'local' ? locations[i][0].common : repository))
  if (new Set(keys).size !== keys.length) throw new Error('Combine assignments for one repository in one group')
  const parts = partition(entries, groups, locations)
  const snapshot = hash(entries)
  const mappings = locations.map((group) => group.map(({ tree, original }) => ({ tree, original })))
  const digest = hash({ path, snapshot, groups, locations, mappings })
  const preview = parts.map((part, i) => ({
    repository: groups[i].repository,
    checkouts: groups[i].checkouts,
    mappings: mappings[i],
    entries: part.length,
    reviews: summary(part),
  }))
  if (confirm === undefined) return { digest, preview, applied: false }
  if (confirm !== digest) throw new Error('Migration preview is stale; preview again')

  // One SQLite transaction adds both the routes and the entry assignments.
  // Original payloads, physical IDs, timestamps and decision bindings never move.
  commit(path, snapshot, (db) => {
    if (hasIdentity(db)) throw new Error('Journal already assigned')
    createIdentity(db)
    const assign = identityInsert(db)
    for (const [index, part] of parts.entries()) {
      const checkouts = new Map<string, string>()
      let repository = groups[index].repository
      for (const location of locations[index]) {
        const clone = resolveClone(location.common, true)
        if (
          !clone ||
          (location.uuid && clone.uuid !== location.uuid) ||
          (repository === 'local' ? !clone.repository.startsWith('local:') : clone.repository !== repository)
        )
          throw new Error('Checkout identity changed; preview again')
        repository = clone.repository
        checkouts.set(location.original, bindCheckout(location, clone.uuid))
      }
      if (existsSync(repositoryPath(repository))) throw new Error('Repository already has a journal')
      db.run('INSERT INTO routing.routes VALUES (?, ?, ?)', [repository, journal, repository])
      for (const entry of part) assign.run(entry.id, repository, checkouts.get(entry.tree) ?? 'unbound')
    }
  })
  return { digest, preview, applied: true }
}

type DeferPlan = { journal: string; repository: string; reviews: number[]; checkouts?: CheckoutPlan[] }

function proveDefer(repository: string, checkouts: CheckoutPlan[], entries: Entry[]) {
  if (!repositoryId(repository)) throw new Error('Each group needs a repository (github:ID or local) and review IDs')
  if (!Array.isArray(checkouts) || !checkouts.length)
    throw new Error('Name the original checkout before deferring its journal')
  const locations = checkoutLocations(repository, checkouts)
  const trees = new Set(entries.map((entry) => entry.tree))
  if ([...trees].some((tree) => !locations.some((location) => location.original === tree)))
    throw new Error(
      'A mixed journal cannot be deferred; every recorded tree must be proven by a checkout of the routed repository',
    )
  if (locations.some((location) => !trees.has(location.original)))
    throw new Error('Checkout is not an original tree of the assigned reviews')
  return locations.map(({ tree, original }) => ({ tree, original }))
}

export function defer(plan: DeferPlan, confirm?: string) {
  const { journal, repository, reviews, checkouts = [] } = plan
  const path = [...journalPaths()].find((item) => basename(item, '.sqlite') === journal)
  if (!path || !requiresMigration(path)) throw new Error('Unknown or already assigned journal')
  const entries = readEntries(path)
  if (!entries?.length || !Array.isArray(reviews) || !reviews.length) throw new Error('Missing history or assignments')
  const begins = entries.filter(isBegin)
  const cited = entries.map((entry) => (entry.event.kind === 'begin' ? entry.id : entry.event.review))
  const ids = begins.map((entry) => entry.id)
  if (
    new Set(reviews).size !== reviews.length ||
    ids.length !== reviews.length ||
    ids.some((id) => !reviews.includes(id)) ||
    cited.some((id) => !reviews.includes(id))
  )
    throw new Error('A mixed journal cannot be deferred; every review must belong to the already-routed repository')
  const mappings = proveDefer(repository, checkouts, entries)
  const route = adoptedRoute(repository)
  if (!route) throw new Error('Defer only a journal whose repository already has a route')
  const snapshot = hash(entries)
  const primary = hash(readEntries(route.path) ?? [])
  const digest = hash({
    path,
    snapshot,
    primary,
    repository,
    journal: route.journal,
    partition: route.partition,
    mappings,
  })
  const paused = pausePreview(entries)
  const preview = {
    repository,
    journal,
    paused: {
      prs: [...new Set(begins.map((entry) => entry.event.pr))],
      streams: [...new Set(begins.map((entry) => entry.event.stream))],
      held: paused.held,
      budgets: paused.budgets,
    },
  }
  if (confirm === undefined) return { digest, preview, applied: false }
  if (confirm !== digest) throw new Error('Migration preview is stale; preview again')
  const db = new Database(routeFile(), { readwrite: true, create: false })
  try {
    db.run('PRAGMA busy_timeout = 5000')
    db.transaction(() => {
      if (hash(readEntries(path)) !== snapshot || hash(readEntries(route.path) ?? []) !== primary)
        throw new Error('Migration preview is stale; preview again')
      const current = db
        .query<{ journal: string; partition: string }, [string]>(
          'SELECT journal, partition FROM routes WHERE repository = ?',
        )
        .get(repository)
      if (!current || current.journal !== route.journal || current.partition !== route.partition)
        throw new Error('Migration preview is stale; preview again')
      if (hash(proveDefer(repository, checkouts, readEntries(path) ?? [])) !== hash(mappings))
        throw new Error('Migration preview is stale; preview again')
      db.run('CREATE TABLE IF NOT EXISTS deferred (journal TEXT PRIMARY KEY, partition TEXT NOT NULL)')
      db.run('INSERT INTO deferred VALUES (?, ?)', [journal, current.partition])
    }).immediate()
  } finally {
    db.close()
  }
  return { digest, preview, applied: true }
}

if (import.meta.main) {
  const args = process.argv.slice(2)
  const adopt = args[0] === '--adopt'
  const deferring = args[0] === '--defer'
  const [file, option, digest, ...rest] = args.slice(adopt || deferring ? 1 : 0)
  if (rest.length || ((adopt || deferring) && !file) || (option !== undefined && (option !== '--confirm' || !digest)))
    throw new Error('Usage: bun migrate.ts [plan.json | --adopt TREE | --defer plan.json] [--confirm DIGEST]')
  const result = adopt
    ? adoptLocal(file, digest)
    : deferring
      ? defer(JSON.parse(readFileSync(file, 'utf8')), digest)
      : file
        ? migrate(JSON.parse(readFileSync(file, 'utf8')), digest)
        : inventory()
  console.log(JSON.stringify(result, null, 2))
}
