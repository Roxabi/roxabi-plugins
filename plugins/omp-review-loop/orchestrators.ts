import { Database } from 'bun:sqlite'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { journalDirectory, prepareJournal } from './journal.ts'
import type { BlockGrant, Dispatcher, ResolveBlocks } from './types.ts'

// The stable hash finds a previous grant. Only the fresh instance fingerprint can exercise it.
export const dispatcherInstance = randomUUID()

function dispatcherFingerprint(session?: string, instance?: string) {
  if (!session || !instance) return undefined
  return createHash('sha256')
    .update(JSON.stringify([session, instance]))
    .digest('hex')
}

export function dispatcher(sessionId: string, instance: string = dispatcherInstance, pid = process.pid) {
  const session = dispatcherFingerprint(sessionId, instance)
  if (!session) throw new Error('Missing orchestrator session')
  return { pid, session, owner: createHash('sha256').update(sessionId).digest('hex') }
}

export function sameInstance(a: Dispatcher | undefined, b: Dispatcher) {
  return a?.pid === b.pid && a.session === b.session
}

type Kind = 'delegate-blocks' | 'revoke-blocks' | 'online' | 'offline'
type Event = Required<Dispatcher> & { id: number; kind: Kind }

export type Registry = {
  version: number
  blocks: Map<string, BlockGrant>
  offline: Set<string>
  resolve: ResolveBlocks
  reachable: (target: Dispatcher) => boolean
}

function project(db?: Database): Registry {
  const blocks = new Map<string, BlockGrant>()
  const byInstance = new Map<string, string>()
  const offline = new Set<string>()
  let version = 0
  if (db) {
    for (const { id, kind, owner, pid, session } of db.query<Event, []>('SELECT * FROM events ORDER BY id').all()) {
      version = id
      if (kind === 'offline') offline.add(session)
      else if (kind === 'online') offline.delete(session)
      else {
        if (kind === 'delegate-blocks') byInstance.set(session, owner)
        blocks.set(owner, { id, target: kind === 'delegate-blocks' ? { owner, pid, session } : undefined })
      }
    }
  }
  const resolve: ResolveBlocks = (launch) => {
    const owner = launch.owner ?? byInstance.get(launch.session)
    return owner ? blocks.get(owner) : undefined
  }
  function reachable(target: Dispatcher) {
    if (offline.has(target.session)) return false
    // Liveness is only a display hint. Neither a live PID nor a matching owner grants access.
    try {
      process.kill(target.pid, 0)
      return true
    } catch {
      return false
    }
  }
  return { version, blocks, offline, resolve, reachable }
}

const filename = 'orchestrators.sqlite'

export function registry(previous?: Registry) {
  const file = join(journalDirectory(), filename)
  if (!existsSync(file)) return project()
  const db = new Database(file, { readonly: true })
  try {
    db.run('PRAGMA busy_timeout = 5000')
    // A crash between private file creation and the first schema commit leaves no grants.
    if (!db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='events'").get()) return project()
    if (previous && db.query<{ id: number }, []>('SELECT max(id) AS id FROM events').get()?.id === previous.version)
      return previous
    return project(db)
  } finally {
    db.close()
  }
}

// Serialize grant changes with the final authority check and decision append in the clone.
// Never retain a SQLite lock while waiting for the operator.
export function withRegistry<T>(run: (view: Registry, record: (kind: Kind, who: Required<Dispatcher>) => void) => T) {
  const file = join(journalDirectory(), filename)
  prepareJournal(file)
  const db = new Database(file, { readwrite: true, create: false })
  try {
    db.run('PRAGMA busy_timeout = 5000')
    db.run('PRAGMA synchronous = EXTRA')
    db.run(`CREATE TABLE IF NOT EXISTS events (
      id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, kind TEXT NOT NULL,
      owner TEXT NOT NULL, pid INTEGER NOT NULL, session TEXT NOT NULL)`)
    return db
      .transaction(() =>
        run(project(db), (kind, who) => {
          db.run('INSERT INTO events (at,kind,owner,pid,session) VALUES (?,?,?,?,?)', [
            Date.now(),
            kind,
            who.owner,
            who.pid,
            who.session,
          ])
        }),
      )
      .immediate()
  } finally {
    db.close()
  }
}
