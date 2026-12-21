import { Database } from 'bun:sqlite'
import { createHash } from 'node:crypto'
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import type { Entry, Journal, ReviewEvent } from './types.ts'

export class StaleJournal extends Error {
  constructor() {
    super('Journal has changed')
    this.name = 'StaleJournal'
  }
}

type Row = { id: number; at: number; tree: string; payload: string }

export function journalDirectory() {
  return process.env.OMP_REVIEW_LOOP_DIR || join(homedir(), '.local', 'state', 'omp-review-loop')
}

export function journalPath(repo: string, directory = journalDirectory()): string {
  const name = createHash('sha256').update(repo).digest('hex')
  return join(directory, `${name}.sqlite`)
}

const selectEntries = 'SELECT id, at, tree, payload FROM entries ORDER BY id'

// A relay still running 0.20.0 invalidates an open proposal only on `keep`.
// Store that rejection plus an explicit marker; old keeps with notes stay keeps.
function encode(event: ReviewEvent) {
  return JSON.stringify(
    event.kind === 'operator' && event.action === 'revise'
      ? { ...event, action: 'keep', revisionRequested: true }
      : event,
  )
}

function decode({ id, at, tree, payload }: Row): Entry {
  let event = JSON.parse(payload) as ReviewEvent & { revisionRequested?: true }
  if (event.kind === 'operator' && event.action === 'keep' && event.revisionRequested === true) {
    event = { kind: 'operator', review: event.review, action: 'revise', feedback: event.feedback }
  }
  return { id, at, tree, event }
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
export function openReader(path: string, table: 'entries' | 'events' | 'decisions' | 'meta') {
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
    const rows = db.query<Row, []>(selectEntries).all()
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
      rows: db.query<Row, []>(selectEntries),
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

function connect(path: string, initialize: boolean): Journal {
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
    const last = db.query<{ id: number | null }, []>('SELECT MAX(id) AS id FROM entries')
    const insert = db.query<unknown, [number, string, string]>(
      'INSERT INTO entries (at, tree, payload) VALUES (?, ?, ?)',
    )
    const rows = db.query<Row, []>(selectEntries)
    const append = db.transaction((expectedLastId: number, tree: string, event: ReviewEvent): Entry => {
      if ((last.get()?.id ?? 0) !== expectedLastId) throw new StaleJournal()
      const at = Date.now()
      const payload = encode(event)
      const result = insert.run(at, tree, payload)
      return decode({ id: Number(result.lastInsertRowid), at, tree, payload })
    })
    return {
      lastId() {
        try {
          return last.get()?.id ?? 0
        } catch {
          throw new Error('Unable to read journal')
        }
      },
      read() {
        try {
          return rows.all().map(decode)
        } catch {
          throw new Error('Unable to read journal')
        }
      },
      append(expectedLastId, tree, event) {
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
