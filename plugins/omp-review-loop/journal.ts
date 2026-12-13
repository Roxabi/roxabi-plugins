import { Database } from 'bun:sqlite'
import { createHash } from 'node:crypto'
import { chmodSync, closeSync, existsSync, mkdirSync, openSync } from 'node:fs'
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

export function journalPath(repo: string, directory?: string): string {
  const root = directory ?? (process.env.OMP_REVIEW_LOOP_DIR || join(homedir(), '.local', 'state', 'omp-review-loop'))
  const name = createHash('sha256').update(repo).digest('hex')
  return join(root, `${name}.sqlite`)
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
    const rows = db.query<Row, []>('SELECT id, at, tree, payload FROM entries ORDER BY id')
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
          return rows
            .all()
            .map(({ id, at, tree, payload }) => ({ id, at, tree, event: JSON.parse(payload) as ReviewEvent }))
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

export function openJournal(repo: string, directory?: string): Journal {
  try {
    const path = journalPath(repo, directory)
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    const fd = openSync(path, 'a', 0o600)
    closeSync(fd)
    chmodSync(path, 0o600)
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
