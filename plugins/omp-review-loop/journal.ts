import { Database } from 'bun:sqlite'
import { createHash } from 'node:crypto'
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import type { Entry, Journal, ReviewEvent } from './types.ts'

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
export function routeFile() {
  return join(journalDirectory(), 'repositories.sqlite')
}

export function repositoryPath(repository: string) {
  return repositoryRoute(repository).path
}

function routeDatabase() {
  const file = routeFile()
  if (!existsSync(file)) return
  return openRoutes(file)
}

export function adoptedRoute(repository: string) {
  const db = routeDatabase()
  if (!db) return
  try {
    const row = db
      .query<{ journal: string; partition: string }, [string]>(
        'SELECT journal, partition FROM routes WHERE repository = ?',
      )
      .get(repository)
    if (!row) return
    const path = join(journalDirectory(), `${row.journal}.sqlite`)
    if (!/^[a-f0-9]{64}$/.test(row.journal) || !existsSync(path)) throw new Error('Missing adopted review journal')
    return { journal: row.journal, partition: row.partition, path }
  } finally {
    db.close()
  }
}

// A deferred journal stays a legacy file. The route index is the only record
// that it belongs to a repository which already has a history.
export function isDeferred(path: string) {
  const journal = basename(path, '.sqlite')
  if (!/^[a-f0-9]{64}$/.test(journal)) return false
  const db = routeDatabase()
  if (!db) return false
  try {
    if (!db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='deferred'").get()) return false
    return !!db.query('SELECT 1 FROM deferred WHERE journal = ?').get(journal)
  } finally {
    db.close()
  }
}

class PausedBegin extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'PausedBegin'
  }
}

// The route row owns the pause. A lookup by the plan's GitHub id misses an
// adopted partition, so the caller passes the partition and the route row
// must still carry it.
function deferredJournals(db: Database, partition: string, attached: boolean) {
  const names = db
    .query<{ name: string }, []>(
      attached
        ? "SELECT name FROM routing.sqlite_master WHERE type = 'table'"
        : "SELECT name FROM sqlite_master WHERE type = 'table'",
    )
    .all()
  if (!names.some((table) => table.name === 'deferred') || !names.some((table) => table.name === 'routes')) return
  return db
    .query<{ journal: string }, [string]>(
      attached
        ? `SELECT deferred.journal AS journal FROM routing.deferred
           JOIN routing.routes ON routes.partition = deferred.partition
           WHERE routes.partition = ?`
        : `SELECT deferred.journal AS journal FROM deferred
           JOIN routes ON routes.partition = deferred.partition
           WHERE routes.partition = ?`,
    )
    .all(partition)
}

function refusePaused(event: Extract<ReviewEvent, { kind: 'begin' }>, rows?: { journal: string }[]) {
  if (!rows) return
  const prs = new Set<number>()
  const streams = new Set<string>()
  for (const row of rows) {
    if (!/^[a-f0-9]{64}$/.test(row.journal)) continue
    for (const entry of readEntries(join(journalDirectory(), `${row.journal}.sqlite`)) ?? []) {
      if (entry.event.kind !== 'begin') continue
      prs.add(entry.event.pr)
      streams.add(entry.event.stream)
    }
  }
  if (prs.has(event.pr)) throw new PausedBegin(`PR ${event.pr} is deferred; consolidate that journal before reusing it`)
  if (streams.has(event.stream))
    throw new PausedBegin(`Workstream ${event.stream} is deferred; consolidate that journal before reusing it`)
  if (event.from !== undefined && prs.has(event.from))
    throw new PausedBegin(`Predecessor PR ${event.from} is deferred; consolidate that journal before reusing it`)
}

function pausedBegin(db: Database, partition: string, event: Extract<ReviewEvent, { kind: 'begin' }>) {
  refusePaused(event, deferredJournals(db, partition, true))
}

// A begin re-reads this before candidate checks. The append transaction reads
// it again; that check is the one that refuses a deferral confirmed in between.
export function refuseDeferredBegin(partition: string, event: Extract<ReviewEvent, { kind: 'begin' }>) {
  const db = routeDatabase()
  if (!db) return
  try {
    refusePaused(event, deferredJournals(db, partition, false))
  } finally {
    db.close()
  }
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

export function repositoryRoute(repository: string) {
  const adopted = adoptedRoute(repository)
  if (adopted) return { path: adopted.path, partition: adopted.partition }
  return { path: journalPath(repository), partition: repository }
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
    let routing = false
    function ensureRouting() {
      if (routing) return
      prepareJournal(routeFile())
      db.run('ATTACH DATABASE ? AS routing', [routeFile()])
      routing = true
    }
    const append = db.transaction((expectedLastId: number, tree: string, event: ReviewEvent): Entry => {
      if (scope && routing) {
        db.run(
          'CREATE TABLE IF NOT EXISTS routing.routes (repository TEXT PRIMARY KEY, journal TEXT NOT NULL, partition TEXT NOT NULL)',
        )
        if (event.kind === 'begin') pausedBegin(db, scope.repository, event)
      }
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
        if (isDeferred(path)) throw new Error('Deferred review history is read-only until consolidation')
        if (scope) ensureRouting()
        scope?.verify()
        try {
          return append.immediate(expectedLastId, tree, event)
        } catch (error) {
          if (error instanceof StaleJournal || error instanceof PausedBegin) throw error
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
  if (!existsSync(path) || isDeferred(path)) return false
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

export function repositoryJournal(path: string, scope: Scope, create: boolean) {
  if (existsSync(path)) return connect(path, false, scope)
  if (!create) return
  // A fresh clone has no path evidence about an earlier clone. Never mint
  // a replacement budget while its history could still be unassigned.
  const github = scope.repository.startsWith('github:')
  if (github || existsSync(routeFile())) {
    for (const other of journalPaths()) {
      if (other !== path && requiresMigration(other, scope.repository) && github)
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
