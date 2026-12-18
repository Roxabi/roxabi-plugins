import { Database } from 'bun:sqlite'
import { createHash } from 'node:crypto'
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readdirSync } from 'node:fs'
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

function decode({ id, at, tree, payload }: Row): Entry {
  return { id, at, tree, event: JSON.parse(payload) as ReviewEvent }
}

// Inbox readers must not bootstrap a checkout, migrate a store or keep a lock during a dialog.
export function* journalPaths() {
  const root = journalDirectory()
  if (!existsSync(root)) return
  for (const file of readdirSync(root, { withFileTypes: true })) {
    if (file.isFile() && /^[a-f0-9]{64}\.sqlite$/.test(file.name)) yield join(root, file.name)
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

export function readEntries(path: string, delegatedOwner?: string) {
  const db = openReader(path, 'entries')
  if (!db) return
  try {
    // A hash hit is only a prefilter: the latest per-PR binding determines recovery.
    if (delegatedOwner && !db.query('SELECT 1 FROM entries WHERE instr(payload, ?) LIMIT 1').get(delegatedOwner)) return
    return db.query<Row, []>(selectEntries).all().map(decode)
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

export function* snapshots(delegatedOwner?: string, unreadable?: string[]) {
  for (const path of journalPaths()) {
    let entries: Entry[] | undefined
    try {
      entries = readEntries(path, delegatedOwner)
    } catch (error) {
      if (!unreadable) throw new UnreadableJournal(path, error)
      unreadable.push(path)
      continue
    }
    if (entries) yield { path, entries }
  }
}

// Dispatchers and grant holders watch for exact assignments. Check the append
// cursor before replaying, without acquiring a write handle or running Git.
export type JournalObserver = {
  changes: () => Entry[] | undefined
  close: () => void
}

export function observeJournal(path: string) {
  const db = openReader(path, 'entries')
  if (!db) return
  const last = db.query<{ id: number | null }, []>('SELECT MAX(id) AS id FROM entries')
  const rows = db.query<Row, []>(selectEntries)
  let cursor = 0
  return {
    changes() {
      if (last.get()?.id === cursor) return
      const entries = rows.all().map(decode)
      cursor = entries.at(-1)?.id ?? 0
      return entries
    },
    close: () => db.close(),
  }
}

function connect(path: string): Journal {
  const db = new Database(path, { readwrite: true, create: false })
  try {
    db.run('PRAGMA busy_timeout = 5000')
    db.run('PRAGMA synchronous = EXTRA')
    db.run(
      'CREATE TABLE IF NOT EXISTS entries (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, tree TEXT NOT NULL, payload TEXT NOT NULL)',
    )
    const last = db.query<{ id: number | null }, []>('SELECT MAX(id) AS id FROM entries')
    const insert = db.query<unknown, [number, string, string]>(
      'INSERT INTO entries (at, tree, payload) VALUES (?, ?, ?)',
    )
    const rows = db.query<Row, []>(selectEntries)
    const append = db.transaction((expectedLastId: number, tree: string, event: ReviewEvent): Entry => {
      if ((last.get()?.id ?? 0) !== expectedLastId) throw new StaleJournal()
      const at = Date.now()
      const payload = JSON.stringify(event)
      const result = insert.run(at, tree, payload)
      return { id: Number(result.lastInsertRowid), at, tree, event: JSON.parse(payload) as ReviewEvent }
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
    return connect(path)
  } catch {
    throw new Error('Unable to open journal')
  }
}

export function existingJournal(repo: string, directory?: string): Journal | undefined {
  try {
    const path = journalPath(repo, directory)
    if (!existsSync(path)) return undefined
    return connect(path)
  } catch {
    throw new Error('Unable to open journal')
  }
}
