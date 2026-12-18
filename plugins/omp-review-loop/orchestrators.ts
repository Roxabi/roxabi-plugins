import { Database } from 'bun:sqlite'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { journalDirectory, openReader, prepareJournal } from './journal.ts'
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

// 'autonomy' opens a session epoch; its event id is the stable autonomy id. 'autonomy-resume' rebinds the
// same epoch to a new instance after a confirmed reactivation. 'autonomy-revoke' ends it for good:
// a later opt-in opens a new epoch, so reviews frozen under the old id are never revived.
export type RegistryEvent =
  | 'delegate-blocks'
  | 'revoke-blocks'
  | 'autonomy'
  | 'autonomy-resume'
  | 'autonomy-revoke'
  | 'online'
  | 'offline'
type Event = Required<Dispatcher> & { id: number; kind: RegistryEvent }

// `id` is the original opt-in; `event` the latest binding. Without `target` the epoch is over.
export type Autonomy = { id: number; event: number; target?: Dispatcher }

export type Registry = {
  version: number
  blocks: Map<string, BlockGrant>
  autonomy: Map<string, Autonomy>
  offline: Set<string>
  resolve: ResolveBlocks
  reachable: (target: Dispatcher) => boolean
}

function project(db?: Database): Registry {
  const blocks = new Map<string, BlockGrant>()
  const autonomy = new Map<string, Autonomy>()
  const byInstance = new Map<string, string>()
  const offline = new Set<string>()
  let version = 0
  if (db) {
    for (const { id, kind, owner, pid, session } of db.query<Event, []>('SELECT * FROM events ORDER BY id').all()) {
      version = id
      if (kind === 'offline') offline.add(session)
      else if (kind === 'online') offline.delete(session)
      else if (kind === 'autonomy') {
        byInstance.set(session, owner)
        autonomy.set(owner, { id, event: id, target: { owner, pid, session } })
      } else if (kind === 'autonomy-resume') {
        // Only a live epoch can be rebound; a revoked or unknown one stays closed.
        const previous = autonomy.get(owner)
        if (previous?.target) {
          byInstance.set(session, owner)
          autonomy.set(owner, { id: previous.id, event: id, target: { owner, pid, session } })
        }
      } else if (kind === 'autonomy-revoke') {
        const previous = autonomy.get(owner)
        if (previous) autonomy.set(owner, { id: previous.id, event: id })
      } else {
        if (kind === 'delegate-blocks') byInstance.set(session, owner)
        blocks.set(owner, { id, target: kind === 'delegate-blocks' ? { owner, pid, session } : undefined })
      }
    }
  }
  // A manual block grant keeps its legacy meaning. An autonomy grant carries its original id so that
  // the loop only honors it for reviews frozen under that id. They are never active together.
  const resolve: ResolveBlocks = (launch, session) => {
    const owner = launch.owner ?? byInstance.get(launch.session)
    if (!owner) return undefined
    const manual = blocks.get(owner)
    // A session opt-in must never replace a legacy review's revocation.
    if (session === false) return manual
    const own = autonomy.get(owner)
    if (session && !own) return undefined
    if (manual?.target && !session) return manual
    if (own?.target) return { id: own.event, target: own.target, autonomy: own.id }
    if (own && (session || !manual || own.event > manual.id)) return { id: own.event, autonomy: own.id }
    return manual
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
  return { version, blocks, autonomy, offline, resolve, reachable }
}

const filename = 'orchestrators.sqlite'

export function registry(previous?: Registry) {
  const file = join(journalDirectory(), filename)
  if (!existsSync(file)) return project()
  const db = openReader(file, 'events')
  if (!db) return project()
  try {
    if (previous && db.query<{ id: number }, []>('SELECT max(id) AS id FROM events').get()?.id === previous.version)
      return previous
    return project(db)
  } finally {
    db.close()
  }
}

// Serialize grant changes with the final authority check and decision append in the clone.
// Never retain a SQLite lock while waiting for the operator.
export function withRegistry<T>(
  run: (view: Registry, record: (kind: RegistryEvent, who: Required<Dispatcher>) => void) => T,
) {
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
