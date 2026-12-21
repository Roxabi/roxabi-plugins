import { Database } from 'bun:sqlite'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { basename } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { adoptClone, inspectClone, knownClone, resolveClone } from './clone.ts'
import {
  createIdentity,
  entryOrigin,
  hasIdentity,
  identityInsert,
  journalPaths,
  memberSpan,
  prepareJournal,
  type RepositoryRoute,
  type RouteMember,
  readEntries,
  readLogical,
  repositoryPath,
  repositoryRoute,
  requiresMigration,
  routeFile,
} from './journal.ts'
import { type DerivedReview, deriveReviews, validatePartition } from './loop.ts'
import type { Entry } from './types.ts'
import { bindCheckout, type Location, locate } from './workspace.ts'

// The operator assigns reviews, not PR numbers, paths, or time intervals. A
// transition follows its begin even when the two histories are interleaved.
type CheckoutPlan = string | { tree: string; original: string }
type Group = { repository: string; reviews: number[]; checkouts?: CheckoutPlan[] }
type Plan = { journal: string; groups: Group[] }
type Inspected = Location & { dev: number; ino: number; uuid?: string; original: string }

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

function inspect(group: Group) {
  const { repository, reviews, checkouts = [] } = group
  if (
    !Array.isArray(reviews) ||
    !reviews.length ||
    !Array.isArray(checkouts) ||
    (repository !== 'local' &&
      !(
        typeof repository === 'string' &&
        /^github:[1-9]\d*$/.test(repository) &&
        Number.isSafeInteger(Number(repository.slice(7)))
      ))
  )
    throw new Error('Each group needs a repository (github:ID or local) and review IDs')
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
  if (repository !== 'local' && !repositoryRoute(repository).indexed && existsSync(repositoryPath(repository)))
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

const routeSchema = `CREATE TABLE routing.routes (
  repository TEXT NOT NULL,
  ordinal INTEGER NOT NULL,
  journal TEXT NOT NULL,
  partition TEXT NOT NULL,
  cut INTEGER,
  PRIMARY KEY (repository, ordinal),
  CHECK ((ordinal = 0 AND cut IS NULL) OR (ordinal > 0 AND cut IS NOT NULL))
)`

function ensureRouteSchema(db: Database) {
  const columns = db.query<{ name: string }, []>('PRAGMA routing.table_info(routes)').all()
  if (!columns.length) {
    db.run(routeSchema)
    return
  }
  if (columns.some((column) => column.name === 'ordinal')) return
  db.run(routeSchema.replaceAll('routing.routes', 'routing.routes_next'))
  db.run(
    'INSERT INTO routing.routes_next (repository, ordinal, journal, partition, cut) SELECT repository, 0, journal, partition, NULL FROM routing.routes',
  )
  db.run('DROP TABLE routing.routes')
  db.run('ALTER TABLE routing.routes_next RENAME TO routes')
}

function lockJournal(path: string) {
  const db = new Database(path, { readwrite: true, create: false })
  try {
    db.run('PRAGMA busy_timeout = 5000')
    db.run('BEGIN IMMEDIATE')
    return db
  } catch (error) {
    db.close()
    throw error
  }
}

function commit(
  path: string,
  snapshot: string,
  assign: (db: Database) => void,
  holds: { path: string; snapshot: string }[] = [],
) {
  const locked: Database[] = []
  const db = new Database(path, { readwrite: true, create: false })
  try {
    for (const hold of holds) locked.push(lockJournal(hold.path))
    db.run('PRAGMA busy_timeout = 5000')
    prepareJournal(routeFile())
    db.run('ATTACH DATABASE ? AS routing', [routeFile()])
    db.transaction(() => {
      if (hash(readEntries(path)) !== snapshot) throw new Error('Migration preview is stale; preview again')
      for (const hold of holds)
        if (hash(readEntries(hold.path)) !== hold.snapshot) throw new Error('Migration preview is stale; preview again')
      ensureRouteSchema(db)
      assign(db)
    }).immediate()
  } finally {
    db.close()
    for (const hold of locked) {
      try {
        hold.exec('ROLLBACK')
      } catch {
        // The lock connection is closed even when BEGIN never started a transaction.
      }
      hold.close()
    }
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
  const previousRoute = repositoryRoute(previous.repository)
  const target = repositoryRoute(repository)
  const path = previousRoute.members[0].path
  const partition = previousRoute.members[0].partition
  const resuming = target.members[0].path === path && target.members[0].partition === partition
  if (!resuming && existsSync(target.members[0].path)) throw new Error('Repository already has a separate history')
  const entries = readEntries(path)
  if (!entries || entries.some((entry) => !entry.repository)) throw new Error('Assign legacy reviews before adoption')
  const snapshot = hash(entries)
  const digest = hash({ location, partition, repository, path, snapshot })
  const preview = { tree, repository, reviews: summary(entries.filter((entry) => entry.repository === partition)) }
  if (confirm === undefined) return { digest, preview, applied: false }
  if (confirm !== digest) throw new Error('Migration preview is stale; preview again')
  if (!resuming) {
    commit(path, snapshot, (db) => {
      if (existsSync(target.members[0].path)) throw new Error('Repository already has a separate history')
      db.run('INSERT INTO routing.routes (repository, ordinal, journal, partition, cut) VALUES (?, 0, ?, ?, NULL)', [
        repository,
        basename(path, '.sqlite'),
        partition,
      ])
    })
  }
  adoptClone(location.common, repository)
  return { digest, preview, applied: true }
}

function prsOf(entries: Entry[]) {
  const prs = new Set<number>()
  for (const entry of entries) if (entry.event.kind === 'begin') prs.add(entry.event.pr)
  return prs
}

function assignedEntries(member: RouteMember) {
  return (readEntries(member.path) ?? []).filter((entry) => entry.repository === member.partition)
}

function replayDerived(entries: Entry[]) {
  try {
    return deriveReviews(entries)
  } catch (error) {
    throw new Error(`Consolidation replay failed: ${error instanceof Error ? error.message : String(error)}`)
  }
}

function storedId(members: RouteMember[], id: number, ordinal: number) {
  const origin = entryOrigin(members, id)
  return members.findIndex((member) => member.path === origin.path) === ordinal ? origin.id : id
}

function sameDerivation(left: DerivedReview, right: DerivedReview, members: RouteMember[], ordinal: number) {
  const mapId = (id: number) => storedId(members, id, ordinal)
  return (
    left.pr === right.pr &&
    left.budget === right.budget &&
    isDeepStrictEqual(left.autonomy, right.autonomy) &&
    left.phase === right.phase &&
    left.held === right.held &&
    left.decisionId === (right.decisionId === undefined ? undefined : mapId(right.decisionId)) &&
    isDeepStrictEqual(left.decision, right.decision) &&
    left.verdict === right.verdict &&
    (left.delegation?.id ?? undefined) === (right.delegation ? mapId(right.delegation.id) : undefined) &&
    isDeepStrictEqual(left.delegation?.target, right.delegation?.target)
  )
}

// One owner for combining a second legacy journal into an existing route: same PR, replay divergence, or an id the composite encoding cannot represent.
function consolidationOf(route: RepositoryRoute, candidate: Entry[], candidatePath: string) {
  const oversized = (entries: Entry[]) => {
    for (const entry of entries)
      if (entry.id >= memberSpan) throw new Error(`Review id ${entry.id} is too large to consolidate`)
  }
  oversized(candidate)
  const existing = route.members.map(assignedEntries)
  for (const entries of existing) oversized(entries)
  const candidatePrs = prsOf(candidate)
  for (const entries of existing)
    for (const pr of prsOf(entries))
      if (candidatePrs.has(pr)) throw new Error(`PR #${pr} appears in both journals; cannot consolidate`)
  const cut = existing[0].at(-1)?.id ?? 0
  const members = [
    ...route.members,
    { journal: basename(candidatePath, '.sqlite'), path: candidatePath, partition: route.repository, cut },
  ]
  const next = { repository: route.repository, indexed: true, members }
  let union: Entry[]
  try {
    union = readLogical(next, { path: candidatePath, entries: candidate })
  } catch (error) {
    throw new Error(`Consolidation replay failed: ${error instanceof Error ? error.message : String(error)}`)
  }
  const combined = replayDerived(union)
  for (const [ordinal, entries] of [...existing, candidate].entries()) {
    for (const row of replayDerived(entries)) {
      const other = combined.find((item) => {
        const origin = entryOrigin(members, item.id)
        return members.findIndex((member) => member.path === origin.path) === ordinal && origin.id === row.id
      })
      if (!other || !sameDerivation(row, other, members, ordinal))
        throw new Error(`Consolidation would change review ${row.id} in ${basename(members[ordinal].path)}`)
    }
  }
  return { route, cut, snapshot: hash(readEntries(route.members[0].path)), primary: route.members[0].path }
}

function sharedPreview(entries: Entry[]) {
  const derived = replayDerived(entries)
  const latest = new Map<number, DerivedReview>()
  for (const row of derived) latest.set(row.pr, row)
  return {
    prs: [...latest.keys()].sort((a, b) => a - b),
    held: derived.filter((row) => row.held).map((row) => ({ review: row.id, pr: row.pr })),
    budgets: [...latest.values()].map((row) => ({ pr: row.pr, budget: row.budget ?? 'strict' })),
  }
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
  const fingerprints = groups.map((group) => {
    if (group.repository === 'local') return undefined
    const route = repositoryRoute(group.repository)
    if (!route.indexed) return undefined
    const primary = route.members[0].path
    return { primary, snapshot: hash(readEntries(primary) ?? []), cut: route.members.at(-1)?.cut ?? 0 }
  })
  const digest = hash({ path, snapshot, groups, locations, mappings, consolidation: fingerprints })
  if (confirm !== undefined && confirm !== digest) throw new Error('Migration preview is stale; preview again')
  const consolidating = groups.map((group, index) =>
    fingerprints[index] ? consolidationOf(repositoryRoute(group.repository), parts[index], path) : undefined,
  )
  const preview = parts.map((part, i) => ({
    repository: groups[i].repository,
    checkouts: groups[i].checkouts,
    mappings: mappings[i],
    entries: part.length,
    reviews: summary(part),
    ...(consolidating[i] && { shared: sharedPreview(part) }),
  }))
  if (confirm === undefined) return { digest, preview, applied: false }
  if (confirm !== digest) throw new Error('Migration preview is stale; preview again')

  // One SQLite transaction adds both the routes and the entry assignments.
  // Original payloads, physical IDs, timestamps and decision bindings never move.
  const holds = [
    ...new Map(
      consolidating.flatMap((item) => (item ? [[item.primary, { path: item.primary, snapshot: item.snapshot }]] : [])),
    ).values(),
  ]
  commit(
    path,
    snapshot,
    (db) => {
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
        const adding = consolidating[index]
        if (adding) {
          const ordinal = db
            .query<{ n: number }, [string]>('SELECT COUNT(*) AS n FROM routing.routes WHERE repository = ?')
            .get(repository)?.n
          if (ordinal !== adding.route.members.length) throw new Error('Migration preview is stale; preview again')
          consolidationOf(adding.route, part, path)
          db.run('INSERT INTO routing.routes (repository, ordinal, journal, partition, cut) VALUES (?, ?, ?, ?, ?)', [
            repository,
            ordinal,
            journal,
            repository,
            adding.cut,
          ])
        } else {
          if (existsSync(repositoryPath(repository))) throw new Error('Repository already has a journal')
          db.run(
            'INSERT INTO routing.routes (repository, ordinal, journal, partition, cut) VALUES (?, 0, ?, ?, NULL)',
            [repository, journal, repository],
          )
        }
        for (const entry of part) assign.run(entry.id, repository, checkouts.get(entry.tree) ?? 'unbound')
      }
    },
    holds,
  )
  return { digest, preview, applied: true }
}

if (import.meta.main) {
  const args = process.argv.slice(2)
  const adopt = args[0] === '--adopt'
  const [file, option, digest, ...rest] = args.slice(adopt ? 1 : 0)
  if (rest.length || (adopt && !file) || (option !== undefined && (option !== '--confirm' || !digest)))
    throw new Error('Usage: bun migrate.ts [plan.json | --adopt TREE] [--confirm DIGEST]')
  const result = adopt
    ? adoptLocal(file, digest)
    : file
      ? migrate(JSON.parse(readFileSync(file, 'utf8')), digest)
      : inventory()
  console.log(JSON.stringify(result, null, 2))
}
