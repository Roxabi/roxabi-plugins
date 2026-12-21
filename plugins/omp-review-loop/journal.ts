import { Database } from 'bun:sqlite'
import { createHash } from 'node:crypto'
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import type { Entry, Journal, ReviewEvent } from './types.ts'

// Secondary member k (k >= 1) is k * memberSpan + rawId in memory. Primary ids stay raw.
export const memberSpan = 2 ** 40

export type RouteMember = {
  journal: string
  path: string
  partition: string
  cut?: number
}

export type RepositoryRoute = {
  repository: string
  members: RouteMember[]
  indexed: boolean
}

export class StaleJournal extends Error {
  constructor() {
    super('Journal has changed')
    this.name = 'StaleJournal'
  }
}

type Row = { id: number; at: number; tree: string; payload: string; repository?: string; checkout?: string }
type Scope = { repository: string; checkout: string; verify: () => void }

export function journalDirectory() {
  return process.env.OMP_REVIEW_LOOP_DIR || join(homedir(), '.local', 'state', 'omp-review-loop')
}

export function journalPath(repo: string, directory = journalDirectory()): string {
  const name = createHash('sha256').update(repo).digest('hex')
  return join(directory, `${name}.sqlite`)
}

// Only an explicit adoption can route a repository to an older physical file.
// Its filename is part of every existing decision number and clickable binding.
export function routeFile(dir = journalDirectory()) {
  return join(dir, 'repositories.sqlite')
}

export function repositoryPath(repository: string, dir = journalDirectory()) {
  return repositoryRoute(repository, dir).members[0].path
}

// prepareJournal publishes the index before CREATE TABLE. A crash there leaves a
// zero-byte file or an empty schema, which is not a route. Any other schema that
// lacks routes stays unavailable so a damaged index is not read as unassigned.
function openRoutes(file: string) {
  if (statSync(file).size === 0) return
  const db = new Database(file, { readonly: true })
  let keep = false
  try {
    db.run('PRAGMA busy_timeout = 5000')
    const names = db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table'").all()
    if (!names.length) return
    if (names.some((table) => table.name === 'routes')) {
      keep = true
      return db
    }
    throw new Error('Review repository index is unavailable')
  } finally {
    if (!keep) db.close()
  }
}

type RouteRow = { ordinal: number; journal: string; partition: string; cut: number | null }

function routeRows(db: Database, repository: string): RouteRow[] {
  const columns = new Set(
    db
      .query<{ name: string }, []>('PRAGMA table_info(routes)')
      .all()
      .map((column) => column.name),
  )
  if (!columns.has('journal') || !columns.has('partition')) throw new Error('Review repository index is unavailable')
  if (!columns.has('ordinal')) {
    return db
      .query<{ journal: string; partition: string }, [string]>(
        'SELECT journal, partition FROM routes WHERE repository = ?',
      )
      .all(repository)
      .map((row) => ({ ...row, ordinal: 0, cut: null }))
  }
  return db
    .query<RouteRow, [string]>(
      'SELECT ordinal, journal, partition, cut FROM routes WHERE repository = ? ORDER BY ordinal',
    )
    .all(repository)
}

function memberFrom(row: RouteRow, index: number, dir: string): RouteMember {
  if (row.ordinal !== index || !/^[a-f0-9]{64}$/.test(row.journal))
    throw new Error('Review repository index is unavailable')
  const path = join(dir, `${row.journal}.sqlite`)
  if (!existsSync(path)) throw new Error('Missing adopted review journal')
  if (index === 0) {
    if (row.cut !== null) throw new Error('Review repository index is unavailable')
    return { journal: row.journal, path, partition: row.partition }
  }
  if (row.cut === null || !Number.isSafeInteger(row.cut) || row.cut < 0)
    throw new Error('Review repository index is unavailable')
  return { journal: row.journal, path, partition: row.partition, cut: row.cut }
}

function syntheticRoute(repository: string, dir: string): RepositoryRoute {
  const path = journalPath(repository, dir)
  return {
    repository,
    indexed: false,
    members: [{ journal: basename(path, '.sqlite'), path, partition: repository }],
  }
}

function routesIn(db: Database, dir: string): RepositoryRoute[] {
  const columns = new Set(
    db
      .query<{ name: string }, []>('PRAGMA table_info(routes)')
      .all()
      .map((column) => column.name),
  )
  const names = columns.has('ordinal')
    ? db.query<{ repository: string }, []>('SELECT DISTINCT repository FROM routes ORDER BY repository').all()
    : db.query<{ repository: string }, []>('SELECT repository FROM routes ORDER BY repository').all()
  return names.map(({ repository }) => ({
    repository,
    indexed: true,
    members: routeRows(db, repository).map((row, index) => memberFrom(row, index, dir)),
  }))
}

export function indexedRoutes(dir = journalDirectory()): RepositoryRoute[] {
  const file = routeFile(dir)
  if (!existsSync(file)) return []
  const db = openRoutes(file)
  if (!db) return []
  try {
    return routesIn(db, dir)
  } finally {
    db.close()
  }
}

export function repositoryRoute(repository: string, dir = journalDirectory()): RepositoryRoute {
  const file = routeFile(dir)
  if (existsSync(file)) {
    const db = openRoutes(file)
    if (db) {
      try {
        const rows = routeRows(db, repository)
        if (rows.length)
          return { repository, indexed: true, members: rows.map((row, index) => memberFrom(row, index, dir)) }
      } finally {
        db.close()
      }
    }
  }
  return syntheticRoute(repository, dir)
}

export function hasIdentity(db: Database) {
  return !!db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='review_identity'").get()
}

export function createIdentity(db: Database) {
  db.run('CREATE TABLE review_identity (entry INTEGER PRIMARY KEY, repository TEXT NOT NULL, checkout TEXT NOT NULL)')
  db.run('CREATE INDEX by_repository ON review_identity(repository, entry)')
}

export function identityInsert(db: Database) {
  return db.query<unknown, [number, string, string]>('INSERT INTO review_identity VALUES (?, ?, ?)')
}

const selectEntries = 'SELECT id, at, tree, payload FROM entries ORDER BY id'
const identified =
  'SELECT id, at, tree, payload, repository, checkout FROM entries LEFT JOIN review_identity ON entry = id'

function selectAll(db: Database) {
  return hasIdentity(db) ? `${identified} ORDER BY id` : selectEntries
}

// A relay still running 0.20.0 invalidates an open proposal only on `keep`.
// Store that rejection plus an explicit marker; old keeps with notes stay keeps.
function encode(event: ReviewEvent) {
  return JSON.stringify(
    event.kind === 'operator' && event.action === 'revise'
      ? { ...event, action: 'keep', revisionRequested: true }
      : event,
  )
}

function decode({ id, at, tree, payload, repository, checkout }: Row): Entry {
  if (repository === null || checkout === null) throw new Error('Unassigned review entry; check the migration')
  let event = JSON.parse(payload) as ReviewEvent & { revisionRequested?: true }
  if (event.kind === 'operator' && event.action === 'keep' && event.revisionRequested === true) {
    event = { kind: 'operator', review: event.review, action: 'revise', feedback: event.feedback }
  }
  return repository ? { id, at, tree, event, repository, checkout } : { id, at, tree, event }
}

// Inbox readers must not bootstrap a checkout, migrate a store or keep a lock during a dialog.
export function* journalPaths(onIrregular?: (path: string) => void) {
  const root = journalDirectory()
  if (!existsSync(root)) return
  for (const file of readdirSync(root, { withFileTypes: true })) {
    if (!/^[a-f0-9]{64}\.sqlite$/.test(file.name)) continue
    const path = join(root, file.name)
    if (file.isFile()) yield path
    else onIrregular?.(path)
  }
}

// prepareJournal makes a private file visible before the writer commits its schema.
// Readers skip that window without creating tables or masking database errors.
export function openReader(path: string, table: 'entries' | 'events' | 'decisions' | 'meta' | 'routes') {
  const db = new Database(path, { readonly: true })
  let ready = false
  try {
    db.run('PRAGMA busy_timeout = 5000')
    ready = !!db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table)
    return ready ? db : undefined
  } finally {
    if (!ready) db.close()
  }
}

export function readEntries(path: string, delegatedOwner?: string, indexed = false) {
  const db = openReader(path, 'entries')
  if (!db) {
    if (indexed) throw new Error('Indexed review journal lost its entries table')
    return
  }
  try {
    // A hash hit is only a prefilter: the latest per-PR binding determines recovery.
    if (delegatedOwner && !db.query('SELECT 1 FROM entries WHERE instr(payload, ?) LIMIT 1').get(delegatedOwner)) {
      if (!indexed || db.query('SELECT 1 FROM entries LIMIT 1').get()) return
      throw new Error('Indexed review journal has been emptied')
    }
    const rows = db.query<Row, []>(selectAll(db)).all()
    if (indexed && !rows.length) throw new Error('Indexed review journal has been emptied')
    return rows.map(decode)
  } finally {
    db.close()
  }
}

// Selection across clones and grant recovery require a complete inventory.
// Discovery can opt into a partial result with the paths that could not be read.
export class UnreadableJournal extends Error {
  constructor(
    readonly path: string,
    cause: unknown,
  ) {
    super(cause instanceof Error ? cause.message : String(cause), { cause })
    this.name = 'UnreadableJournal'
  }
}

// Dispatchers and grant holders watch for exact assignments. Check the append
// cursor before replaying, without acquiring a write handle or running Git.
export type JournalObserver = {
  changes: () => Entry[] | undefined
  close: () => void
}

function openCursor(path: string) {
  const file = statSync(path)
  const db = openReader(path, 'entries')
  if (!db) return
  try {
    return {
      file,
      db,
      last: db.query<{ id: number; at: number }, []>('SELECT id, at FROM entries ORDER BY id DESC LIMIT 1'),
      rows: db.query<Row, []>(selectAll(db)),
    }
  } catch (error) {
    db.close()
    throw error
  }
}

export function observeJournal(path: string): JournalObserver {
  let reader: ReturnType<typeof openCursor>
  let cursor: Pick<Row, 'id' | 'at'> | undefined
  return {
    changes() {
      // A clone can be recreated at the same path. A handle to the unlinked
      // inode would keep returning the old journal and miss the new proposals.
      if (reader) {
        const file = statSync(path)
        if (reader.file.dev !== file.dev || reader.file.ino !== file.ino) {
          reader.db.close()
          reader = undefined
          cursor = undefined
        }
      }
      reader ??= openCursor(path)
      if (!reader) return
      const last = reader.last.get()
      if (!last || (last.id === cursor?.id && last.at === cursor.at)) return
      const entries = reader.rows.all().map(decode)
      cursor = last
      return entries
    },
    close: () => reader?.db.close(),
  }
}

function connect(path: string, initialize: boolean, scope?: Scope): Journal {
  const db = new Database(path, { readwrite: true, create: false })
  try {
    db.run('PRAGMA busy_timeout = 5000')
    db.run('PRAGMA synchronous = EXTRA')
    if (initialize) {
      db.run(
        'CREATE TABLE IF NOT EXISTS entries (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, tree TEXT NOT NULL, payload TEXT NOT NULL)',
      )
    } else if (!db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='entries'").get()) {
      throw new Error('Missing entries table')
    }
    if (initialize && scope && !hasIdentity(db)) {
      db.transaction(() => {
        if (hasIdentity(db)) return
        if (db.query('SELECT 1 FROM entries LIMIT 1').get()) throw new Error('Legacy journal requires migration')
        createIdentity(db)
      }).immediate()
    }
    const scoped = hasIdentity(db)
    if (scope && !scoped) throw new Error('Missing review identity')
    const bind = scope && identityInsert(db)
    // Each partition advances independently, even when two repositories used
    // the same old path. IDs remain the physical, monotonically increasing IDs.
    const last = db.query<{ id: number | null; unassigned?: number }, string[]>(
      scope
        ? `SELECT MAX(entry) AS id,
            (SELECT MAX(id) FROM entries) IS NOT (SELECT MAX(entry) FROM review_identity) AS unassigned
           FROM review_identity WHERE repository = ?`
        : 'SELECT MAX(id) AS id FROM entries',
    )
    const args = scope ? [scope.repository] : []
    function lastId() {
      const row = last.get(...args)
      if (row?.unassigned) throw new Error('Unassigned review entry')
      return row?.id ?? 0
    }
    const insert = db.query<unknown, [number, string, string]>(
      'INSERT INTO entries (at, tree, payload) VALUES (?, ?, ?)',
    )
    const rows = db.query<Row, string[]>(scope ? `${identified} WHERE repository = ? ORDER BY id` : selectAll(db))
    const append = db.transaction((expectedLastId: number, tree: string, event: ReviewEvent): Entry => {
      if (!scope && hasIdentity(db)) throw new Error('Repository identity required')
      if (lastId() !== expectedLastId) throw new StaleJournal()
      const at = Date.now()
      const payload = encode(event)
      const id = Number(insert.run(at, tree, payload).lastInsertRowid)
      if (scope) bind?.run(id, scope.repository, scope.checkout)
      return decode({ id, at, tree, payload, repository: scope?.repository, checkout: scope?.checkout })
    })
    return {
      lastId() {
        try {
          return lastId()
        } catch {
          throw new Error('Unable to read journal')
        }
      },
      read() {
        try {
          return rows.all(...args).map(decode)
        } catch {
          throw new Error('Unable to read journal')
        }
      },
      append(expectedLastId, tree, event) {
        scope?.verify()
        try {
          return append.immediate(expectedLastId, tree, event)
        } catch (error) {
          if (error instanceof StaleJournal) throw error
          throw new Error('Unable to append journal')
        }
      },
      close() {
        try {
          db.close()
        } catch {
          throw new Error('Unable to close journal')
        }
      },
    }
  } catch {
    db.close()
    throw new Error('Unable to open journal')
  }
}

export function prepareJournal(path: string) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const fd = openSync(path, 'a', 0o600)
  closeSync(fd)
  chmodSync(path, 0o600)
}

export function requiresMigration(path: string, repository?: string) {
  if (!existsSync(path)) return false
  const db = openReader(path, 'entries')
  if (!db) throw new Error('Missing review journal schema')
  try {
    if (!hasIdentity(db)) return !!db.query('SELECT 1 FROM entries LIMIT 1').get()
    if (repository && db.query('SELECT 1 FROM review_identity WHERE repository = ? LIMIT 1').get(repository))
      throw new Error('Review history exists without its route; restore the repository index')
    return false
  } finally {
    db.close()
  }
}

function assertRaw(id: number) {
  if (!Number.isSafeInteger(id) || id < 0 || id >= memberSpan) throw new Error('Review id is too large to consolidate')
}

export function entryOrigin(members: readonly RouteMember[], id: number) {
  if (!Number.isSafeInteger(id) || id < 0) throw new Error('Invalid review id')
  if (members.length < 2 || id < memberSpan) return { path: members[0].path, id }
  const ordinal = Math.floor(id / memberSpan)
  const raw = id - ordinal * memberSpan
  const member = members[ordinal]
  if (!member || raw >= memberSpan) throw new Error('Invalid consolidated review id')
  return { path: member.path, id: raw }
}

export function toLoopId(path: string, id: number) {
  if (!Number.isSafeInteger(id) || id < 0) throw new Error('Invalid review id')
  if (id >= memberSpan) return id
  const route = indexedRoutes().find(
    (item) => item.members.length > 1 && item.members.some((member) => member.path === path),
  )
  if (!route || route.members[0].path === path) return id
  return loopId(route.members, path, id)
}

export function loopId(members: readonly RouteMember[], path: string, raw: number) {
  const ordinal = members.findIndex((member) => member.path === path)
  if (ordinal < 0) throw new Error('Journal is not a member of this repository')
  if (!Number.isSafeInteger(raw) || raw < 0 || (ordinal > 0 && raw >= memberSpan)) throw new Error('Invalid review id')
  return ordinal === 0 ? raw : ordinal * memberSpan + raw
}

function partitionEntries(member: RouteMember) {
  return (readEntries(member.path) ?? []).filter((entry) => entry.repository === member.partition)
}

function liftSecondary(ordinal: number, entries: Entry[]): Entry[] {
  const delegated = new Map<number, Set<number>>()
  for (const entry of entries) {
    assertRaw(entry.id)
    if (entry.event.kind !== 'delegation') continue
    const ids = delegated.get(entry.event.review) ?? new Set<number>()
    ids.add(entry.id)
    delegated.set(entry.event.review, ids)
  }
  const lift = (id: number) => {
    assertRaw(id)
    return ordinal * memberSpan + id
  }
  const delegationId = (review: number, id: number | undefined) =>
    id !== undefined && delegated.get(review)?.has(id) ? lift(id) : id
  return entries.map((entry) => {
    const event = entry.event
    if (event.kind === 'begin') {
      return {
        ...entry,
        id: lift(entry.id),
        event: event.appliedDecision === undefined ? event : { ...event, appliedDecision: lift(event.appliedDecision) },
      }
    }
    const review = lift(event.review)
    if (event.kind === 'compared') {
      return {
        ...entry,
        id: lift(entry.id),
        event: { ...event, review, matches: event.matches.map((match) => ({ ...match, review: lift(match.review) })) },
      }
    }
    if (event.kind === 'withdraw') {
      return { ...entry, id: lift(entry.id), event: { ...event, review, decisionId: lift(event.decisionId) } }
    }
    if (event.kind === 'coordinator') {
      return {
        ...entry,
        id: lift(entry.id),
        event: {
          ...event,
          review,
          decisionId: lift(event.decisionId),
          ...(event.delegationId !== undefined && { delegationId: delegationId(event.review, event.delegationId) }),
        },
      }
    }
    if (event.kind === 'delegation') {
      return {
        ...entry,
        id: lift(entry.id),
        event: {
          ...event,
          review,
          ...(event.expectedDelegationId !== undefined && {
            expectedDelegationId: delegationId(event.review, event.expectedDelegationId),
          }),
        },
      }
    }
    return { ...entry, id: lift(entry.id), event: { ...event, review } }
  })
}

// Logical order: primary entries up to each secondary's cut, that secondary, then later primary entries.
export function readLogical(route: RepositoryRoute, pending?: { path: string; entries: Entry[] }): Entry[] {
  const entriesOf = (member: RouteMember) =>
    pending?.path === member.path ? pending.entries : partitionEntries(member)
  const [primary, ...rest] = route.members
  const head = entriesOf(primary)
  for (const entry of head) assertRaw(entry.id)
  if (!rest.length) return head
  const secondaries = rest
    .map((member, index) => ({
      cut: member.cut ?? 0,
      ordinal: index + 1,
      entries: liftSecondary(index + 1, entriesOf(member)),
    }))
    .sort((left, right) => left.cut - right.cut || left.ordinal - right.ordinal)
  const entries: Entry[] = []
  let cursor = 0
  for (const secondary of secondaries) {
    while (cursor < head.length && head[cursor].id <= secondary.cut) entries.push(head[cursor++])
    entries.push(...secondary.entries)
  }
  while (cursor < head.length) entries.push(head[cursor++])
  return entries
}

export type ReviewView = { path: string; entries: Entry[]; route?: RepositoryRoute }

// One pass per consolidated repository, from its primary. A secondary file is not a separate history.
// A secondary file is frozen. New assignments land in the primary, so watchers read the route once from there.
export function watchedEntries(path: string, raw: Entry[] | undefined): Entry[] | undefined {
  const routes = indexedRoutes().filter((route) => route.members.some((member) => member.path === path))
  const primary = routes.find((route) => route.members.length > 1 && route.members[0].path === path)
  if (primary) return readLogical(primary)
  if (!raw) return
  const covered = new Set(
    routes.flatMap((route) =>
      route.members.length > 1 ? route.members.map((member) => `${member.path}\0${member.partition}`) : [],
    ),
  )
  const rest = raw.filter((entry) => !covered.has(`${path}\0${entry.repository ?? ''}`))
  if (raw.length && !rest.length) return
  return rest
}

export function* reviewViews(
  onIrregular?: (path: string) => void,
  indexed?: ReadonlySet<string>,
): Generator<ReviewView> {
  const covered = new Set<string>()
  const irregular =
    onIrregular ??
    ((path: string) => {
      throw new Error(`Review journal is not a regular file: ${path}`)
    })
  for (const route of indexedRoutes()) {
    if (route.members.length < 2) continue
    yield { path: route.members[0].path, entries: readLogical(route), route }
    for (const member of route.members) covered.add(`${member.path}\0${member.partition}`)
  }
  for (const path of journalPaths(irregular)) {
    let entries: Entry[] | undefined
    try {
      entries = readEntries(path, undefined, indexed?.has(basename(path, '.sqlite')) ?? false)
    } catch (error) {
      if (!onIrregular) throw error
      onIrregular(path)
      continue
    }
    if (!entries) continue
    const rest = entries.filter((entry) => !covered.has(`${path}\0${entry.repository ?? ''}`))
    if (entries.length && !rest.length) continue
    yield { path, entries: rest }
  }
}

function consolidatedRoute(path: string, partition: string) {
  return indexedRoutes().find(
    (route) =>
      route.members.length > 1 &&
      route.members[0].partition === partition &&
      route.members.some((member) => member.path === path),
  )
}

// New entries go to the primary file. Secondary files stay frozen; their ids are translated only in memory.
function openAdapter(route: RepositoryRoute, scope: Scope): Journal {
  const primary = route.members[0]
  const db = new Database(primary.path, { readwrite: true, create: false })
  try {
    db.run('PRAGMA busy_timeout = 5000')
    db.run('PRAGMA synchronous = EXTRA')
    if (!hasIdentity(db)) throw new Error('Missing review identity')
    const bind = identityInsert(db)
    const insert = db.query<unknown, [number, string, string]>(
      'INSERT INTO entries (at, tree, payload) VALUES (?, ?, ?)',
    )
    const append = db.transaction((expectedLastId: number, tree: string, event: ReviewEvent): Entry => {
      const last = readLogical(route).at(-1)?.id ?? 0
      if (last !== expectedLastId) throw new StaleJournal()
      const at = Date.now()
      const payload = encode(event)
      const id = Number(insert.run(at, tree, payload).lastInsertRowid)
      bind.run(id, scope.repository, scope.checkout)
      return decode({ id, at, tree, payload, repository: scope.repository, checkout: scope.checkout })
    })
    return {
      lastId() {
        try {
          return readLogical(route).at(-1)?.id ?? 0
        } catch {
          throw new Error('Unable to read journal')
        }
      },
      read() {
        try {
          return readLogical(route)
        } catch {
          throw new Error('Unable to read journal')
        }
      },
      append(expectedLastId, tree, event) {
        scope.verify()
        try {
          return append.immediate(expectedLastId, tree, event)
        } catch (error) {
          if (error instanceof StaleJournal) throw error
          throw new Error('Unable to append journal')
        }
      },
      close() {
        try {
          db.close()
        } catch {
          throw new Error('Unable to close journal')
        }
      },
    }
  } catch (error) {
    db.close()
    if (error instanceof Error && error.message === 'Missing review identity') throw new Error('Unable to open journal')
    throw new Error('Unable to open journal')
  }
}

export function repositoryJournal(path: string, scope: Scope, create: boolean) {
  const route = consolidatedRoute(path, scope.repository)
  if (route) return openAdapter(route, scope)
  if (existsSync(path)) return connect(path, false, scope)
  if (!create) return
  // A fresh clone has no path evidence about an earlier clone. Never mint
  // a replacement budget while its history could still be unassigned.
  // A file already listed on a route is assigned, even when it is not this path.
  const github = scope.repository.startsWith('github:')
  const routed = new Set(indexedRoutes().flatMap((item) => item.members.map((member) => member.path)))
  if (github || existsSync(routeFile())) {
    for (const other of journalPaths()) {
      if (other !== path && !routed.has(other) && requiresMigration(other, scope.repository) && github)
        throw new Error('Unassigned review history; run migrate.ts before starting a new repository')
    }
  }
  prepareJournal(path)
  return connect(path, true, scope)
}

export function openJournal(repo: string, directory?: string): Journal {
  try {
    const path = journalPath(repo, directory)
    prepareJournal(path)
    return connect(path, true)
  } catch {
    throw new Error('Unable to open journal')
  }
}

export function existingJournal(repo: string, directory?: string): Journal | undefined {
  try {
    const path = journalPath(repo, directory)
    if (!existsSync(path)) return undefined
    return connect(path, false)
  } catch {
    throw new Error('Unable to open journal')
  }
}
