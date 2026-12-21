import { Database } from 'bun:sqlite'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { closeSync, fsyncSync, linkSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { stateDirectory } from './state.ts'

export type JournalEvent = { kind: string; [field: string]: unknown }
export type Entry = { id: number; at: number; event: JournalEvent }

type Row = { id: number; at: number; event: string }

/**
 * Returns the events of the clone that holds `cwd`, or undefined before its first review.
 * Creates nothing. Nothing is kept between calls: the path may hold another repository next time.
 */
export function readJournal(cwd: string): Entry[] | undefined {
  const id = readLabel(labelPath(cwd))
  if (!id) return
  return withJournal(id, false, (db) =>
    db
      .query<Row, []>('SELECT id, at, event FROM events ORDER BY id')
      .all()
      .map((row) => ({ ...row, event: JSON.parse(row.event) })),
  )
}

/** Adds an event to the journal of the clone that holds `cwd`. The first one creates the journal. */
export function appendEvent(cwd: string, event: JournalEvent): void {
  const label = labelPath(cwd)
  const id = readLabel(label) ?? createJournal(label, event)
  if (id) withJournal(id, false, (db) => insert(db, event))
}

// The label sits in the Git directory shared by all worktrees: it follows the repository
// when it moves, and is absent from a new clone.
function labelPath(cwd: string): string {
  const git = spawnSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
    cwd,
    encoding: 'utf8',
    // Inherited from a Git hook, for example, these would name another repository than the one holding `cwd`.
    env: { ...process.env, GIT_DIR: undefined, GIT_COMMON_DIR: undefined },
  })
  if (git.status !== 0) {
    throw new Error(`Cannot find the Git directory of ${cwd}: ${git.error?.message ?? git.stderr.trim()}`)
  }
  return join(git.stdout.replace(/\n$/, ''), 'omp-review-loop-v2')
}

function readLabel(label: string): string | undefined {
  let content: string
  try {
    content = readFileSync(label, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw new Error(`Cannot read the review label ${label}: ${(error as Error).message}`, { cause: error })
  }
  const id = content.replace(/\n$/, '')
  if (!/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id)) {
    throw new Error(`Invalid review label ${label}: expected one journal identifier`)
  }
  return id
}

// The journal is complete, first event included, before its label appears. So an interruption
// leaves no label, and a label without its journal means a loss, never a first review.
// Returns the identifier of the other journal when a simultaneous first review got there first.
function createJournal(label: string, event: JournalEvent): string | undefined {
  const id = randomUUID()
  const draft = `${label}.${id}`
  try {
    // Written first: if another repository takes this path meanwhile, the draft is not there to link.
    writeFileSync(draft, `${id}\n`, { flush: true })
    createStateDirectory()
    withJournal(id, true, (db) =>
      db.transaction(() => {
        db.run('CREATE TABLE events (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, event TEXT NOT NULL)')
        insert(db, event)
      })(),
    )
    // Unlike a rename, a link never replaces an existing label.
    linkSync(draft, label)
  } catch (error) {
    const holder = readLabel(label)
    // A network filesystem can report a failure after creating the link.
    if (holder !== id) {
      if (!holder || (error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      rmSync(journalPath(id), { force: true })
      return holder
    }
  } finally {
    rmSync(draft, { force: true })
  }
  syncDirectory(dirname(label))
}

function createStateDirectory() {
  let path = stateDirectory()
  const first = mkdirSync(path, { recursive: true, mode: 0o700 })
  if (!first) return
  // The label must not outlive the directories that lead to its journal.
  while (path !== dirname(first)) {
    path = dirname(path)
    syncDirectory(path)
  }
}

// Makes the names in a directory survive a power loss.
function syncDirectory(path: string) {
  const directory = openSync(path, 'r')
  try {
    fsyncSync(directory)
  } finally {
    closeSync(directory)
  }
}

const journalPath = (id: string) => join(stateDirectory(), `${id}.sqlite`)

function insert(db: Database, event: JournalEvent) {
  db.run('INSERT INTO events (at, event) VALUES (?, ?)', [Date.now(), JSON.stringify(event)])
}

function withJournal<T>(id: string, create: boolean, use: (db: Database) => T): T {
  const path = journalPath(id)
  let db: Database | undefined
  try {
    // Reads also open for writing: SQLite may have to roll back an interrupted append.
    db = new Database(path, { readwrite: true, create })
    db.run('PRAGMA busy_timeout = 5000')
    db.run('PRAGMA synchronous = EXTRA')
    return use(db)
  } catch (error) {
    throw new Error(`Cannot use the review journal ${path}: ${(error as Error).message}`, { cause: error })
  } finally {
    db?.close()
  }
}
