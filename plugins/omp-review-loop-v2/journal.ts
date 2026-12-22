import { Database } from 'bun:sqlite'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { linkSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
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
  return withJournal(id, false, select)
}

/**
 * Adds the event that `admit` returns to the journal of the clone that holds `cwd`, and returns the whole journal.
 * The first event creates the journal. Nothing is recorded when `admit` throws.
 * No other write can happen between the entries `admit` receives and its event. It may run twice, so it must be pure.
 */
export function appendEvent(cwd: string, admit: (entries: readonly Entry[]) => JournalEvent): Entry[] {
  const label = labelPath(cwd)
  const directory = directoryIdentity(label)
  const id = readLabel(label)
  return id ? extendJournal(id, admit) : createJournal(label, directory, admit)
}

function extendJournal(id: string, admit: (entries: readonly Entry[]) => JournalEvent): Entry[] {
  return withJournal(id, false, (db) =>
    db
      .transaction(() => {
        const entries = select(db)
        return [...entries, insert(db, admit(entries))]
      })
      // Takes the write lock before reading.
      .immediate(),
  )
}

// The label sits in the Git directory shared by all worktrees: it follows the repository
// when it moves, and is absent from a new clone.
export function labelPath(cwd: string): string {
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

function directoryIdentity(label: string): string {
  const { dev, ino } = statSync(dirname(label))
  return `${dev}:${ino}`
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
// When a simultaneous first review got there first, the event joins the other journal instead.
function createJournal(label: string, directory: string, admit: (entries: readonly Entry[]) => JournalEvent): Entry[] {
  const event = admit([])
  const entries: Entry[] = []
  const id = randomUUID()
  const draft = `${label}.${id}`
  try {
    entries.push(prepareJournal(id, label, directory, event))
    // Unlike a rename, a link never replaces an existing label.
    linkSync(draft, label)
  } catch (error) {
    const holder = readLabel(label)
    // A network filesystem can report a failure after creating the link.
    if (holder !== id) {
      if (!holder || (error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      rmSync(journalPath(id), { force: true })
      return extendJournal(holder, admit)
    }
  } finally {
    rmSync(draft, { force: true })
  }
  return entries
}

// Writes the complete journal, and the draft of its label.
function prepareJournal(id: string, label: string, directory: string, event: JournalEvent): Entry {
  // Another repository may take this path at any time. The draft must be in the directory where
  // the label was read; after this check, a swap leaves no draft to publish.
  writeFileSync(`${label}.${id}`, `${id}\n`)
  if (directoryIdentity(label) !== directory) {
    throw new Error(`Another repository replaced ${dirname(label)} during its first review`)
  }
  mkdirSync(stateDirectory(), { recursive: true, mode: 0o700 })
  return withJournal(id, true, (db) =>
    db.transaction(() => {
      db.run('CREATE TABLE events (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, event TEXT NOT NULL)')
      return insert(db, event)
    })(),
  )
}

/**
 * Gives the clone that holds `cwd` a new journal that starts with `event`, and returns the identifier of the former one,
 * which is not modified. The label changes in one step: a failure leaves the clone with its former journal.
 */
export function replaceJournal(cwd: string, event: JournalEvent): string | undefined {
  const label = labelPath(cwd)
  const directory = directoryIdentity(label)
  const former = readLabel(label)
  const id = randomUUID()
  const draft = `${label}.${id}`
  try {
    prepareJournal(id, label, directory, event)
    renameSync(draft, label)
  } finally {
    rmSync(draft, { force: true })
  }
  return former
}

const journalPath = (id: string) => join(stateDirectory(), `${id}.sqlite`)

function select(db: Database): Entry[] {
  return db
    .query<Row, []>('SELECT id, at, event FROM events ORDER BY id')
    .all()
    .map((row) => ({ ...row, event: JSON.parse(row.event) }))
}

function insert(db: Database, event: JournalEvent): Entry {
  const at = Date.now()
  const { lastInsertRowid } = db.run('INSERT INTO events (at, event) VALUES (?, ?)', [at, JSON.stringify(event)])
  return { id: Number(lastInsertRowid), at, event }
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
    // A refusal by `admit` is not a failure of the journal.
    if ((error as Error).name !== 'SQLiteError') throw error
    throw new Error(`Cannot use the review journal ${path}: ${(error as Error).message}`, { cause: error })
  } finally {
    db?.close()
  }
}
