import { Database } from 'bun:sqlite'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import {
  entryOrigin,
  indexedRoutes,
  journalDirectory,
  journalPaths,
  memberSpan,
  openReader,
  prepareJournal,
  readEntries,
  readLogical,
  UnreadableJournal,
} from './journal.ts'
import { type Proposal, proposalHistory } from './loop.ts'
import type { Entry } from './types.ts'

// Operator-visible numbers for proposals, shared by every clone of this machine.
// Registry: <journalDirectory>/decisions.sqlite, table `decisions`
//   number  INTEGER PRIMARY KEY AUTOINCREMENT  (positive, never reused)
//   journal TEXT    journal file name without `.sqlite` (64 hex)
//   entry   INTEGER technical decision id: the journal entry of the proposal
//   at      INTEGER journal entry timestamp (ms)
//   UNIQUE (journal, entry, at); look a reference up by all three, never by journal and entry alone.
// A recreated journal that reuses an entry id at another instant gets a new slot; an old row is
// never rebound. It maps references only. Journals are read, never written.
// Table `meta`: `backfilled` marks the first global backfill; `seen:<journal>` holds the last
// reconciled entry (`<id>:<at>`), committed with the numbers it covers, so an interrupted
// allocation is replayed for that journal alone.

// `reference` is a decoration of the journal projection: absent while the proposal is unnumbered
// or the registry is unusable. The technical decision id is never a substitute.
export type DecisionRecord = Proposal & { path: string; reference?: string }
export type DecisionHistory = { records: DecisionRecord[]; unreadable: string[] }

// The numbering is an optional projection of the journals. Every failure raised while touching
// decisions.sqlite (filesystem permissions, SQLite, corruption) crosses `registry()` as one typed
// error. Display reads degrade on it; startup, history and lookup by number surface it. Failures
// of the proposal's own source journal never cross it.
export class RegistryUnavailable extends Error {
  constructor(cause: unknown) {
    super('Decision registry unavailable', { cause })
    this.name = 'RegistryUnavailable'
  }
}

// Raised when some journals could not be read: the listing would look complete and is not.
export class IncompleteHistory extends Error {
  constructor(readonly history: DecisionHistory) {
    super(`Decision history is incomplete: ${history.unreadable.length} unreadable journal(s)`)
    this.name = 'IncompleteHistory'
  }
}

function registry<T>(operation: () => T): T {
  try {
    return operation()
  } catch (error) {
    throw error instanceof RegistryUnavailable ? error : new RegistryUnavailable(error)
  }
}

function optional<T>(operation: () => T, fallback: T): T {
  try {
    return operation()
  } catch (error) {
    if (error instanceof RegistryUnavailable) return fallback
    throw error
  }
}

const registryName = 'decisions.sqlite'
const journalFile = /^([a-f0-9]{64})\.sqlite$/

const format = (number: number) => `D${String(number).padStart(3, '0')}`
const registryPath = () => join(journalDirectory(), registryName)

function journalName(path: string): string | undefined {
  const match = journalFile.exec(basename(path))
  return match && resolve(dirname(path)) === resolve(journalDirectory()) ? match[1] : undefined
}

function openWriter(): Database {
  const path = registryPath()
  prepareJournal(path)
  const db = new Database(path, { readwrite: true, create: false })
  try {
    db.run('PRAGMA busy_timeout = 5000')
    db.run(
      'CREATE TABLE IF NOT EXISTS decisions (number INTEGER PRIMARY KEY AUTOINCREMENT CHECK (number > 0), journal TEXT NOT NULL CHECK (length(journal) = 64), entry INTEGER NOT NULL, at INTEGER NOT NULL, UNIQUE (journal, entry, at))',
    )
    db.run('CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)')
    return db
  } catch (error) {
    db.close()
    throw error
  }
}

type Row = { number: number; journal: string; entry: number; at: number }
type Item = { path: string; decisionId: number; at?: number }

const keyOf = (journal: string, entry: number, at: number) => `${journal}:${entry}:${at}`

const isSqliteError = (error: unknown): error is Error & { code?: string } =>
  error instanceof Error && error.name === 'SQLiteError'

// A read-only handle cannot replay a hot rollback journal left by an interrupted writer. One
// targeted writable open of the registry recovers it; the file is never replaced.
function openRegistryReader(table: 'decisions' | 'meta') {
  try {
    return openReader(registryPath(), table)
  } catch (error) {
    if (!isSqliteError(error) || !error.code?.startsWith('SQLITE_READONLY')) throw error
    const db = new Database(registryPath(), { readwrite: true, create: false })
    try {
      db.run('PRAGMA busy_timeout = 5000')
      db.query('SELECT 1 FROM sqlite_master LIMIT 1').get()
    } finally {
      db.close()
    }
    return openReader(registryPath(), table)
  }
}

// A hit costs one read-only registry probe. The origin journal is opened only for callers that
// do not know the entry time, and only to read it.
function entryTimes(path: string, ids: number[]): Map<number, number> {
  const times = new Map<number, number>()
  if (!existsSync(path)) return times
  const db = openReader(path, 'entries')
  if (!db) return times
  try {
    const query = db.query<{ at: number; kind: string | null }, [number]>(
      "SELECT at, json_extract(payload, '$.kind') AS kind FROM entries WHERE id = ?",
    )
    for (const id of ids) {
      const row = query.get(id)
      if (row?.kind === 'decision') times.set(id, row.at)
    }
  } finally {
    db.close()
  }
  return times
}

// Source journal reads come first, outside the registry boundary.
type Resolved = { journal: string | undefined; at: number | undefined }[]
function resolveTimes(items: Item[]): Resolved {
  const unknown = new Map<string, number[]>()
  for (const item of items)
    if (journalName(item.path) && item.at === undefined)
      unknown.set(item.path, [...(unknown.get(item.path) ?? []), item.decisionId])
  const times = new Map([...unknown].map(([path, ids]) => [path, entryTimes(path, ids)]))
  return items.map((item) => ({
    journal: journalName(item.path),
    at: item.at ?? times.get(item.path)?.get(item.decisionId),
  }))
}

// An absent registry has no reference to offer.
function readNumbers(items: Item[], resolved: Resolved): (string | undefined)[] {
  return registry(() => {
    if (!existsSync(registryPath())) return items.map(() => undefined)
    const db = openRegistryReader('decisions')
    if (!db) return items.map(() => undefined)
    try {
      const query = db.query<{ number: number }, [string, number, number]>(
        'SELECT number FROM decisions WHERE journal = ? AND entry = ? AND at = ?',
      )
      return items.map((item, i) => {
        const { journal, at } = resolved[i]
        const row = journal && at !== undefined ? query.get(journal, item.decisionId, at) : undefined
        return row ? format(row.number) : undefined
      })
    } finally {
      db.close()
    }
  })
}

type Projected = { path: string; journal: string; entries: Entry[]; mark: string | undefined; proposals: Proposal[] }

// A higher id alone cannot prove continuity: an append after rollback can skip or reuse
// the lost entry's id. Check the exact checkpoint in the same snapshot used for replay.
function regressed(seen: string | undefined, { entries, mark }: Projected): boolean {
  if (!seen || seen === mark) return false
  const [id, at] = seen.split(':').map(Number)
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i]
    if (entry.id <= id) return entry.id !== id || entry.at !== at
  }
  return true
}

// Strict: any failure belongs to this journal and reaches the caller. A journal without its
// entries table (zero-byte, truncated, schema never committed) is empty for an own lookup, but
// `complete` callers must not mistake it for a readable history.
function project(path: string, complete = false): Projected | undefined {
  const journal = journalName(path)
  if (!journal) return undefined
  const read = readEntries(path)
  if (!read && complete) throw new Error('Journal has no entries table')
  const entries = read ?? []
  const last = entries.at(-1)
  return { path, journal, entries, mark: last && `${last.id}:${last.at}`, proposals: proposalHistory(entries) }
}

// Best effort over sibling journals: one unreadable journal is reported, never marked as seen,
// and never prevents the healthy ones from being numbered. A later healthy read picks it up.
function projectAll(paths: Iterable<string>) {
  const projected: Projected[] = []
  const unreadable: string[] = []
  for (const path of paths) {
    try {
      const one = project(path, true)
      if (one) projected.push(one)
    } catch {
      unreadable.push(path)
    }
  }
  return { projected, unreadable }
}

// One immediate transaction serialises writers across processes. Missing proposals are
// numbered chronologically; assigned numbers never change and the marker is written once.
function allocate(projected: Projected[]): void {
  registry(() => {
    const db = openWriter()
    try {
      const select = db.query<Row, []>('SELECT number, journal, entry, at FROM decisions')
      const insert = db.query<unknown, [string, number, number]>(
        'INSERT OR IGNORE INTO decisions (journal, entry, at) VALUES (?, ?, ?)',
      )
      const backfilled = db.query<unknown, []>("INSERT OR IGNORE INTO meta (key, value) VALUES ('backfilled', '1')")
      const note = db.query<unknown, [string, string]>('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)')
      const marks = db.query<{ key: string; value: string }, []>("SELECT key, value FROM meta WHERE key LIKE 'seen:%'")
      db.transaction(() => {
        const stored = new Map(marks.all().map((row) => [row.key, row.value]))
        const known = new Set(select.all().map((row) => keyOf(row.journal, row.entry, row.at)))
        const missing = projected
          .flatMap(({ path, journal, proposals }) => proposals.map((proposal) => ({ path, journal, proposal })))
          .filter(({ journal, proposal }) => !known.has(keyOf(journal, proposal.decisionId, proposal.at)))
          .sort(
            (a, b) =>
              a.proposal.at - b.proposal.at ||
              (a.path < b.path ? -1 : a.path > b.path ? 1 : 0) ||
              a.proposal.decisionId - b.proposal.decisionId,
          )
        for (const { journal, proposal } of missing) insert.run(journal, proposal.decisionId, proposal.at)
        for (const snapshot of projected) {
          const key = `seen:${snapshot.journal}`
          if (snapshot.mark && !regressed(stored.get(key), snapshot)) note.run(key, snapshot.mark)
        }
        backfilled.run()
      }).immediate()
    } finally {
      db.close()
    }
  })
}

function readRows(): Row[] {
  return registry(() => {
    if (!existsSync(registryPath())) return []
    const db = openRegistryReader('decisions')
    if (!db) return []
    try {
      return db.query<Row, []>('SELECT number, journal, entry, at FROM decisions').all()
    } finally {
      db.close()
    }
  })
}

export function indexedJournals(): Set<string> {
  return optional(() => new Set(readMeta('seen:').keys()), new Set())
}

// A seen journal that is no longer a file on disk is unreadable. The inbox and the
// registry share this rule; a file still publishing its schema is a different case.
export function vanishedJournals(seen: Iterable<string>): string[] {
  const missing: string[] = []
  for (const journal of seen) {
    if (/^[a-f0-9]{64}$/.test(journal)) missing.push(join(journalDirectory(), `${journal}.sqlite`))
  }
  return missing
}

function readMeta(prefix: string): Map<string, string> {
  return registry(() => {
    if (!existsSync(registryPath())) return new Map()
    const db = openRegistryReader('meta')
    if (!db) return new Map()
    try {
      const rows = db
        .query<{ key: string; value: string }, [string]>('SELECT key, value FROM meta WHERE key LIKE ?')
        .all(`${prefix}%`)
      return new Map(rows.map((row) => [row.key.slice(prefix.length), row.value]))
    } finally {
      db.close()
    }
  })
}

// Selection identity shared by relays, links, pane cards and dispatcher wakes.
// Neither a worktree path nor the local row ID alone survives journal replacement.
// A consolidated review id names its member and raw entry. D-numbers stay on that pair.
function storedRef(path: string, decisionId: number) {
  if (!Number.isSafeInteger(decisionId) || decisionId < memberSpan) return { path, decisionId }
  for (const route of indexedRoutes()) {
    if (!route.members.some((member) => member.path === path)) continue
    const origin = entryOrigin(route.members, decisionId)
    return { path: origin.path, decisionId: origin.id }
  }
  return { path, decisionId }
}

export function decisionBinding(path: string, entry: number, at: number) {
  const stored = storedRef(path, entry)
  return createHash('sha256')
    .update(`${resolve(stored.path)}:${stored.decisionId}:${at}`)
    .digest('hex')
    .slice(0, 32)
}

const initialized = () => readMeta('backfilled').has('')

// A file without a schema is normal during a first begin, but not after
// numbering observed entries. Only files on disk are active. An absent
// historical entry might be an archive; report it without requiring it.
export function* snapshots({
  owner,
  unreadable,
  absent,
}: {
  owner?: string
  unreadable?: string[]
  absent?: string[]
} = {}) {
  const seen = optional(() => readMeta('seen:'), undefined)
  const irregular = (path: string) => {
    seen?.delete(basename(path, '.sqlite'))
    if (!unreadable) throw new UnreadableJournal(path, new Error('Review journal is not a regular file'))
    unreadable.push(path)
  }
  for (const path of journalPaths(irregular)) {
    const indexed = seen?.delete(basename(path, '.sqlite'))
    try {
      const entries = readEntries(path, owner, indexed)
      if (entries) yield { path, entries }
    } catch (error) {
      if (!unreadable) throw new UnreadableJournal(path, error)
      unreadable.push(path)
    }
  }
  if (absent && seen) absent.push(...vanishedJournals(seen.keys()))
}

// A journal whose last entry differs from its reconciled mark may hold a committed decision that
// was never numbered. Probe one row per journal; replay only the journals that moved. An
// unreadable journal is skipped here and reported by projectAll if it is ever replayed.
function moved(): string[] {
  const seen = readMeta('seen:')
  const paths: string[] = []
  for (const path of journalPaths()) {
    const journal = journalName(path)
    if (!journal) continue
    let mark: string | undefined
    try {
      const db = openReader(path, 'entries')
      if (!db) continue
      try {
        const last = db
          .query<{ id: number; at: number }, []>('SELECT id, at FROM entries ORDER BY id DESC LIMIT 1')
          .get()
        mark = last ? `${last.id}:${last.at}` : undefined
      } finally {
        db.close()
      }
    } catch {
      continue
    }
    if (mark && seen.get(journal) !== mark) paths.push(path)
  }
  return paths
}

// First use backfills every readable journal. Afterwards it reconciles only journals that moved
// since their mark, so the common startup costs one probe per journal. A registry failure throws
// RegistryUnavailable; callers decide whether that may interrupt them.
export function ensureDecisionNumbers(): void {
  if (!initialized()) allocate(projectAll(journalPaths()).projected)
  else {
    const { projected } = projectAll(moved())
    if (projected.length) allocate(projected)
  }
}

// Resolve by number first: opening a known dossier needs just its origin journal.
export function findDecision(reference: string): (DecisionRecord & { reference: string }) | undefined {
  const number = Number(reference.slice(1))
  if (!Number.isSafeInteger(number) || number < 1 || format(number) !== reference) return
  const find = () =>
    registry(() => {
      if (!existsSync(registryPath())) return null
      const db = openRegistryReader('decisions')
      if (!db) return null
      try {
        return db.query<Row, [number]>('SELECT number, journal, entry, at FROM decisions WHERE number = ?').get(number)
      } finally {
        db.close()
      }
    })
  // Reconcile only on a miss, never on a hit: opening a numbered dossier stays cheap.
  if (!initialized()) ensureDecisionNumbers()
  let row = find()
  if (!row) {
    ensureDecisionNumbers()
    row = find()
  }
  if (!row) return
  for (const path of journalPaths()) {
    if (journalName(path) !== row.journal) continue
    const proposal = project(path)?.proposals.find((p) => p.decisionId === row.entry && p.at === row.at)
    return proposal && { ...applyUnion(path, proposal), path, reference }
  }
}

// Lists the proposals of every readable journal, newest first. It is built from the journals
// alone: numbers are optional decoration (attempted backfill, else the numbers already stored)
// and an unusable registry leaves records unnumbered. `unreadable` names the journals that could
// not be read, including indexed journals that vanished, so the listing is never taken as complete.
// `allocate: false` keeps the read-only views (monitor bridge, delegated) from writing the registry.
// Numbering stays on the member file. Pending state follows the consolidated replay, so an answer
// written to the primary is not still an open decision of the secondary file.
function applyUnion(path: string, proposal: Proposal) {
  const route = indexedRoutes().find(
    (item) => item.members.length > 1 && item.members.some((member) => member.path === path),
  )
  if (!route) return proposal
  const other = proposalHistory(readLogical(route)).find((item) => {
    const origin = entryOrigin(route.members, item.decisionId)
    return origin.path === path && origin.id === proposal.decisionId && item.at === proposal.at
  })
  if (!other) return proposal
  return {
    ...proposal,
    outcome: other.outcome,
    responder: other.responder,
    feedback: other.feedback,
    answeredAt: other.answeredAt,
    exit: other.exit,
  }
}

export function decisionHistoryReport({ allocate: backfill = true } = {}): DecisionHistory {
  const { projected, unreadable } = projectAll(journalPaths())
  const all = projected.flatMap(({ path, proposals }) =>
    proposals.map((proposal) => ({ path, proposal: applyUnion(path, proposal) })),
  )
  const keys = all.map(({ path, proposal }) => ({ path, decisionId: proposal.decisionId, at: proposal.at }))
  const resolved = keys.map(({ path, at }) => ({ journal: journalName(path), at }))
  let numbers = optional(
    () => readNumbers(keys, resolved),
    keys.map(() => undefined),
  )
  if (backfill && numbers.some((reference) => !reference)) {
    const allocated = optional(() => {
      allocate(projected)
      return readNumbers(keys, resolved)
    }, undefined)
    if (allocated) numbers = allocated
  }
  const records: DecisionRecord[] = all.map(({ path, proposal }, i) => ({
    ...proposal,
    path,
    ...(numbers[i] ? { reference: numbers[i] } : {}),
  }))
  records.sort((a, b) => b.at - a.at || (a.path < b.path ? 1 : a.path > b.path ? -1 : b.decisionId - a.decisionId))
  // Completeness is judged against what the registry recorded, not against file names: every
  // recorded proposal must still exist in the live projection and no journal may have regressed.
  const index = optional(() => ({ seen: readMeta('seen:'), rows: readRows() }), undefined)
  if (index) {
    const byJournal = new Map(projected.map((p) => [p.journal, p]))
    const known = new Set(projected.flatMap((p) => p.proposals.map((x) => keyOf(p.journal, x.decisionId, x.at))))
    const broken = new Set(unreadable.map(journalName))
    const lost = new Set<string>()
    for (const [journal, seen] of index.seen) {
      const live = byJournal.get(journal)
      if (live ? regressed(seen, live) : !broken.has(journal)) lost.add(journal)
    }
    for (const row of index.rows)
      if (!broken.has(row.journal) && !known.has(keyOf(row.journal, row.entry, row.at))) lost.add(row.journal)
    for (const journal of lost)
      unreadable.push(byJournal.get(journal)?.path ?? join(journalDirectory(), `${journal}.sqlite`))
  }
  return { records, unreadable }
}

// The live proposal behind a listed record, read from its original journal: it must still match
// path, decision id, time, tree, PR, review and commit. A replaced or recreated one gives undefined.
// Independent of the registry, which only decorates the result when it can.
export function refreshDecision(item: DecisionRecord): DecisionRecord | undefined {
  if (!existsSync(item.path)) return undefined
  const live = project(item.path)?.proposals.find(
    (p) =>
      p.decisionId === item.decisionId &&
      p.at === item.at &&
      p.tree === item.tree &&
      p.pr === item.pr &&
      p.review === item.review &&
      p.sha === item.sha,
  )
  if (!live) return undefined
  const reference = existingDecisionNumber(item.path, item.decisionId, item.at)
  return { ...live, path: item.path, ...(reference ? { reference } : {}) }
}

// Throws IncompleteHistory (carrying the partial report) when a journal is unreadable.
export function decisionHistory(): DecisionRecord[] {
  const history = decisionHistoryReport()
  if (history.unreadable.length) throw new IncompleteHistory(history)
  return history.records
}

// Allocates when the proposal has no number yet, replaying only its own journal. Display read:
// without usable registry storage it returns undefined; its own journal failures still throw.
// Pass `at` (PendingReview.at) to skip opening that journal on a hit.
export function decisionNumber(path: string, decisionId: number, at?: number): string | undefined {
  const item = { ...storedRef(path, decisionId), at }
  const resolved = resolveTimes([item])
  const [hit] = optional(() => readNumbers([item], resolved), [undefined])
  if (hit) return hit
  if (!existsSync(item.path)) return undefined
  const ready = optional(initialized, undefined)
  if (ready === undefined) return undefined
  const own = project(item.path)
  const target = own?.proposals.find((p) => p.decisionId === item.decisionId && (at === undefined || p.at === at))
  if (!own || !target) return undefined
  // Before the first backfill the siblings are numbered too, so the order stays chronological.
  const siblings = ready ? [] : projectAll([...journalPaths()].filter((other) => other !== path)).projected
  return optional(() => {
    allocate([own, ...siblings])
    return readNumbers([item], [{ journal: own.journal, at: target.at }])[0]
  }, undefined)
}

// Read-only: never allocates and never creates the registry. A broken registry degrades per item.
export function existingDecisionNumbers(items: Item[]): (string | undefined)[] {
  const stored = items.map((item) => ({ ...item, ...storedRef(item.path, item.decisionId) }))
  const resolved = resolveTimes(stored)
  return optional(
    () => readNumbers(stored, resolved),
    items.map(() => undefined),
  )
}

export function existingDecisionNumber(path: string, decisionId: number, at?: number): string | undefined {
  return existingDecisionNumbers([{ path, decisionId, at }])[0]
}
