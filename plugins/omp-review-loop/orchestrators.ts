import { Database } from 'bun:sqlite'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { journalDirectory, openReader, prepareJournal } from './journal.ts'
import type { Dispatcher, ResolveMandate } from './types.ts'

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

// The session mandate is the only delegated authority. 'autonomy' opens an epoch; its event id is the
// stable mandate id. 'autonomy-resume' rebinds the same epoch to a new instance after a confirmed
// reactivation. 'autonomy-revoke' ends it for good: a later opt-in opens a new epoch, so reviews frozen
// under the old id are never revived. Registries written before 0.19.0 may also hold 'delegate-blocks'
// and 'revoke-blocks'; they are read and grant nothing.
export type RegistryEvent = 'autonomy' | 'autonomy-resume' | 'autonomy-revoke' | 'online' | 'offline'
type Event = Required<Dispatcher> & { id: number; at: number; kind: string }

// `id` is the original opt-in; `event` the latest binding. Without `target` the epoch is over.
export type Mandate = { id: number; event: number; target?: Dispatcher }
// Each binding names the instance that held the epoch from `at` on.
type Epoch = { id: number; revokedAt?: number; bindings: { at: number; pid: number; session: string }[] }

export type Registry = {
  version: number
  mandates: Map<string, Mandate>
  offline: Set<string>
  resolve: ResolveMandate
  // The epoch this exact launch instance held, online, at a dispatch instant: never one granted, or
  // bound to it, at or after that instant.
  activeAt: (launch: Required<Dispatcher>, at: number) => number | undefined
  reachable: (target: Dispatcher) => boolean
}

function project(db?: Database): Registry {
  const mandates = new Map<string, Mandate>()
  const epochs = new Map<string, Epoch[]>()
  const offline = new Set<string>()
  // Shutdowns and returns per instance, so a dispatch can be checked against the holder's presence.
  const presence = new Map<string, { at: number; online: boolean }[]>()
  let version = 0
  if (db) {
    for (const { id, at, kind, owner, pid, session } of db.query<Event, []>('SELECT * FROM events ORDER BY id').all()) {
      version = id
      if (kind === 'offline' || kind === 'online') {
        if (kind === 'offline') offline.add(session)
        else offline.delete(session)
        presence.set(session, [...(presence.get(session) ?? []), { at, online: kind === 'online' }])
      } else if (kind === 'autonomy') {
        // An opt-in over a live epoch cannot be written; a replayed one closes the previous epoch.
        const open = epochs.get(owner)?.at(-1)
        if (open && open.revokedAt === undefined) open.revokedAt = at
        mandates.set(owner, { id, event: id, target: { owner, pid, session } })
        epochs.set(owner, [...(epochs.get(owner) ?? []), { id, bindings: [{ at, pid, session }] }])
      } else if (kind === 'autonomy-resume') {
        // Only a live epoch can be rebound; a revoked or unknown one stays closed.
        const previous = mandates.get(owner)
        if (previous?.target) {
          mandates.set(owner, { id: previous.id, event: id, target: { owner, pid, session } })
          epochs.get(owner)?.at(-1)?.bindings.push({ at, pid, session })
        }
      } else if (kind === 'autonomy-revoke') {
        const previous = mandates.get(owner)
        if (previous) mandates.set(owner, { id: previous.id, event: id })
        const open = epochs.get(owner)?.at(-1)
        if (open && open.revokedAt === undefined) open.revokedAt = at
      }
    }
  }
  // The loop only honors the grant for reviews frozen under its original id.
  const resolve: ResolveMandate = (launch) => {
    const own = launch.owner === undefined ? undefined : mandates.get(launch.owner)
    if (!own) return undefined
    return own.target ? { id: own.event, target: own.target, autonomy: own.id } : { id: own.event, autonomy: own.id }
  }
  // Same-millisecond events count as later than the launch: an ambiguous order never grants.
  function activeAt(launch: Required<Dispatcher>, at: number) {
    const epoch = epochs.get(launch.owner)?.findLast((e) => e.bindings[0].at < at)
    if (!epoch || (epoch.revokedAt !== undefined && epoch.revokedAt <= at)) return undefined
    const index = epoch.bindings.findLastIndex((b) => b.at < at)
    const holder = epoch.bindings[index]
    if (holder?.pid !== launch.pid || holder.session !== launch.session) return undefined
    // A holder that had shut down cannot have dispatched; a stale shell launching in its name gets nothing.
    const seen = presence.get(holder.session) ?? []
    if (seen.some((p) => p.at === at && !p.online) || seen.findLast((p) => p.at < at)?.online === false)
      return undefined
    // A holder replaced by a reactivation counts only if it shut down cleanly after the dispatch: a crash
    // leaves no row, so nothing proves it was still running when the worker was dispatched.
    if (index < epoch.bindings.length - 1 && !seen.some((p) => p.at > at && !p.online)) return undefined
    return epoch.id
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
  return { version, mandates, offline, resolve, activeAt, reachable }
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
