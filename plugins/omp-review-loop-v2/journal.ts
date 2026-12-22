import { Database } from 'bun:sqlite'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { linkSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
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
  const id = findJournal(cwd)
  return id ? openJournal(id) : undefined
}

/** The identifier of the journal of the clone that holds `cwd`, or undefined before its first review. */
export const findJournal = (cwd: string): string | undefined => readLabel(labelPath(cwd))

/** Returns the events of a journal named by its identifier. With `view`, it writes nothing, not even a recovery. */
export const openJournal = (id: string, mode: 'view' | 'open' = 'open'): Entry[] => withJournal(id, mode, select)

/** Turns the known entries, and the identifier of their journal, into the event to add. */
type Admit = (entries: readonly Entry[], journal: string) => JournalEvent

/**
 * Adds the event that `admit` returns to the journal of the clone that holds `cwd`, and returns the whole journal.
 * The first event creates the journal. Nothing is recorded when `admit` throws.
 * No other write can happen between the entries `admit` receives and its event. It may run twice, and only the last
 * event counts.
 */
export function appendEvent(cwd: string, admit: Admit): Entry[] {
  const label = labelPath(cwd)
  const directory = directoryIdentity(label)
  const id = readLabel(label)
  return id ? extendJournal(id, admit) : createJournal(label, directory, admit)
}

/** Like `appendEvent`, on an existing journal named by its identifier. */
export function extendJournal(id: string, admit: Admit): Entry[] {
  return withJournal(id, 'open', (db) =>
    db
      .transaction(() => {
        const entries = select(db)
        return [...entries, insert(db, admit(entries, id))]
      })
      // Takes the write lock before reading.
      .immediate(),
  )
}

/**
 * Remembers which clone holds `cwd`. The returned check throws once another one has taken its place. Get it before the
 * first fact read from the path, and call it in `admit`: the facts and the event then belong to the same clone.
 */
export function pinClone(cwd: string): () => void {
  const pinned = directoryIdentity(labelPath(cwd))
  return () => {
    if (directoryIdentity(labelPath(cwd)) !== pinned) {
      throw new Error(`Another repository took ${cwd} during this action. Nothing was recorded`)
    }
  }
}

/** Separates the clone that holds `cwd` from the journal `id`, which is not modified. Its next action starts another. */
export function detachJournal(cwd: string, id: string) {
  const label = labelPath(cwd)
  if (readLabel(label) !== id) throw new Error(`${label} no longer names journal ${id}. Nothing was detached`)
  rmSync(label)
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

const IDENTIFIER = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/

export function readLabel(label: string, format = IDENTIFIER): string | undefined {
  let content: string
  try {
    content = readFileSync(label, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw new Error(`Cannot read the review label ${label}: ${(error as Error).message}`, { cause: error })
  }
  const id = content.replace(/\n$/, '')
  if (!format.test(id)) {
    throw new Error(`Invalid review label ${label}: expected one journal identifier`)
  }
  return id
}

// The journal is complete, first event included, before its label appears. So an interruption
// leaves no label, and a label without its journal means a loss, never a first review.
// When a simultaneous first review got there first, the event joins the other journal instead.
function createJournal(label: string, directory: string, admit: Admit): Entry[] {
  const id = randomUUID()
  const event = admit([], id)
  const entries: Entry[] = []
  const draft = `${label}.${id}`
  try {
    // Another repository may take this path at any time. The draft must be in the directory where
    // the label was missing; after this check, a swap leaves no draft to link.
    writeFileSync(draft, `${id}\n`)
    if (directoryIdentity(label) !== directory) {
      throw new Error(`Another repository replaced ${dirname(label)} during its first review`)
    }
    mkdirSync(stateDirectory(), { recursive: true, mode: 0o700 })
    withJournal(id, 'create', (db) =>
      db.transaction(() => {
        db.run('CREATE TABLE events (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, event TEXT NOT NULL)')
        entries.push(insert(db, event))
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
      return extendJournal(holder, admit)
    }
  } finally {
    rmSync(draft, { force: true })
  }
  return entries
}

export const journalPath = (id: string) => join(stateDirectory(), `${id}.sqlite`)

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

const withJournal = <T>(id: string, mode: Mode, use: (db: Database) => T): T =>
  withDatabase('review journal', journalPath(id), mode, use)

/** After an interrupted append, SQLite must roll it back in the file: `open` does it, `view` fails instead. */
type Mode = 'view' | 'open' | 'create'

export function withDatabase<T>(name: string, path: string, mode: Mode, use: (db: Database) => T): T {
  let db: Database | undefined
  try {
    db = new Database(path, mode === 'view' ? { readonly: true } : { readwrite: true, create: mode === 'create' })
    db.run('PRAGMA busy_timeout = 5000')
    db.run('PRAGMA synchronous = EXTRA')
    return use(db)
  } catch (error) {
    // A refusal by `admit` is not a failure of the journal.
    if ((error as Error).name !== 'SQLiteError') throw error
    throw new Error(`Cannot use the ${name} ${path}: ${(error as Error).message}`, { cause: error })
  } finally {
    db?.close()
  }
}
