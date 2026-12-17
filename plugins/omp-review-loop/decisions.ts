import { Database } from 'bun:sqlite'
import { existsSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { journalDirectory, journalPaths, openReader, prepareJournal, readEntries, snapshots } from './journal.ts'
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

export type DecisionRecord = Proposal & { path: string; reference: string }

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

// Registry storage failures are SQLite errors raised while touching decisions.sqlite.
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

// Journal reads come first so that only registry storage failures can be degraded by callers.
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

// An absent registry has no reference to offer. A damaged one throws: fail closed.
function readNumbers(items: Item[], resolved: Resolved): (string | undefined)[] {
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
}

const lookup = (items: Item[]) => readNumbers(items, resolveTimes(items))

// Display reads: a broken registry yields no reference per item; journal failures still throw.
function lookupOrNone(items: Item[]): (string | undefined)[] {
  const resolved = resolveTimes(items)
  try {
    return readNumbers(items, resolved)
  } catch (error) {
    if (isSqliteError(error)) return items.map(() => undefined)
    throw error
  }
}

type Collected = { path: string; journal: string; proposal: Proposal }
type Scanned = { path: string; entries: Entry[] }
type Seen = Map<string, string>

const lastMark = (entries: Entry[]) => {
  const last = entries.at(-1)
  return last && `${last.id}:${last.at}`
}

function collect(scanned: Iterable<Scanned>) {
  const items: Collected[] = []
  const seen: Seen = new Map()
  for (const { path, entries } of scanned) {
    const journal = journalName(path)
    const mark = lastMark(entries)
    if (!journal || !mark) continue
    seen.set(journal, mark)
    for (const proposal of proposalHistory(entries)) items.push({ path, journal, proposal })
  }
  return { items, seen }
}

// One immediate transaction serialises writers across processes. Missing proposals are
// numbered chronologically; assigned numbers never change and the marker is written once.
function allocate({ items: all, seen }: { items: Collected[]; seen: Seen }): void {
  const db = openWriter()
  try {
    const select = db.query<Row, []>('SELECT number, journal, entry, at FROM decisions')
    const insert = db.query<unknown, [string, number, number]>(
      'INSERT OR IGNORE INTO decisions (journal, entry, at) VALUES (?, ?, ?)',
    )
    const mark = db.query<unknown, []>("INSERT OR IGNORE INTO meta (key, value) VALUES ('backfilled', '1')")
    const note = db.query<unknown, [string, string]>('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)')
    db.transaction(() => {
      for (const [journal, value] of seen) note.run(`seen:${journal}`, value)
      const known = new Set(select.all().map((row) => keyOf(row.journal, row.entry, row.at)))
      const missing = all
        .filter(({ journal, proposal }) => !known.has(keyOf(journal, proposal.decisionId, proposal.at)))
        .sort(
          (a, b) =>
            a.proposal.at - b.proposal.at ||
            (a.path < b.path ? -1 : a.path > b.path ? 1 : 0) ||
            a.proposal.decisionId - b.proposal.decisionId,
        )
      for (const { journal, proposal } of missing) insert.run(journal, proposal.decisionId, proposal.at)
      mark.run()
    }).immediate()
  } finally {
    db.close()
  }
}

function readMeta(prefix: string): Seen | undefined {
  if (!existsSync(registryPath())) return undefined
  const db = openRegistryReader('meta')
  if (!db) return undefined
  try {
    const rows = db
      .query<{ key: string; value: string }, [string]>('SELECT key, value FROM meta WHERE key LIKE ?')
      .all(`${prefix}%`)
    return new Map(rows.map((row) => [row.key.slice(prefix.length), row.value]))
  } finally {
    db.close()
  }
}

const initialized = () => !!readMeta('backfilled')?.has('')

// A journal whose last entry differs from its reconciled mark may hold a committed decision that
// was never numbered. Probe one row per journal; replay only the journals that moved.
function stale(): Scanned[] {
  const seen = readMeta('seen:') ?? new Map()
  const moved: Scanned[] = []
  for (const path of journalPaths()) {
    const journal = journalName(path)
    const db = journal ? openReader(path, 'entries') : undefined
    if (!journal || !db) continue
    let mark: string | undefined
    try {
      const last = db.query<{ id: number; at: number }, []>('SELECT id, at FROM entries ORDER BY id DESC LIMIT 1').get()
      mark = last ? `${last.id}:${last.at}` : undefined
    } finally {
      db.close()
    }
    if (!mark || seen.get(journal) === mark) continue
    const entries = readEntries(path)
    if (entries) moved.push({ path, entries })
  }
  return moved
}

// First use backfills every journal. Afterwards it reconciles only journals that moved since
// their mark, so the common startup costs one probe per journal. A damaged registry throws;
// callers decide whether that may interrupt them.
export function ensureDecisionNumbers(): void {
  if (!initialized()) allocate(collect(snapshots()))
  else {
    const moved = stale()
    if (moved.length) allocate(collect(moved))
  }
}

// Resolve by number first: opening a known dossier needs just its origin journal.
export function findDecision(reference: string): DecisionRecord | undefined {
  const number = Number(reference.slice(1))
  if (!Number.isSafeInteger(number) || number < 1 || format(number) !== reference) return
  const find = () => {
    if (!existsSync(registryPath())) return null
    const db = openRegistryReader('decisions')
    if (!db) return null
    try {
      return db.query<Row, [number]>('SELECT number, journal, entry, at FROM decisions WHERE number = ?').get(number)
    } finally {
      db.close()
    }
  }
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
    const proposal = proposalHistory(readEntries(path) ?? []).find((p) => p.decisionId === row.entry && p.at === row.at)
    return proposal && { ...proposal, path, reference }
  }
}

// Reads without a writer lock when every proposal is already numbered.
export function decisionHistory(): DecisionRecord[] {
  const scan = collect(snapshots())
  const all = scan.items
  const keys = all.map(({ path, proposal }) => ({ path, decisionId: proposal.decisionId, at: proposal.at }))
  let lookups = lookup(keys)
  if (lookups.some((reference) => !reference)) {
    allocate(scan)
    lookups = lookup(keys)
  }
  const records: DecisionRecord[] = []
  all.forEach(({ path, proposal }, i) => {
    const reference = lookups[i]
    if (reference) records.push({ ...proposal, path, reference })
  })
  return records.sort(
    (a, b) => b.at - a.at || b.reference.length - a.reference.length || (a.reference < b.reference ? 1 : -1),
  )
}

// Allocates when the proposal has no number yet, replaying only its own journal.
// Pass `at` (PendingReview.at) to skip opening that journal on a hit.
export function decisionNumber(path: string, decisionId: number, at?: number): string | undefined {
  const item = { path, decisionId, at }
  const [hit] = lookupOrNone([item])
  if (hit) return hit
  if (!existsSync(path)) return undefined
  let ready = false
  try {
    ready = initialized()
  } catch (error) {
    if (!isSqliteError(error)) throw error
    return undefined
  }
  // Journal reads stay outside the guard below: only registry failures degrade to no reference.
  const scan = collect(ready ? [{ path, entries: readEntries(path) ?? [] }] : snapshots())
  const target = scan.items.find(
    (found) =>
      found.path === path && found.proposal.decisionId === decisionId && (at === undefined || found.proposal.at === at),
  )
  if (!target) return undefined
  try {
    allocate(scan)
    return readNumbers([item], [{ journal: target.journal, at: target.proposal.at }])[0]
  } catch (error) {
    if (isSqliteError(error)) return undefined
    throw error
  }
}

// Read-only: never allocates and never creates the registry. A broken registry degrades per item.
export function existingDecisionNumbers(items: Item[]): (string | undefined)[] {
  return lookupOrNone(items)
}

export function existingDecisionNumber(path: string, decisionId: number, at?: number): string | undefined {
  return lookupOrNone([{ path, decisionId, at }])[0]
}
