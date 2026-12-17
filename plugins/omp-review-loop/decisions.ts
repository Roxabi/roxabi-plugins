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

// An absent registry or journal has no reference to offer. A damaged one throws: fail closed.
function lookup(items: Item[]): (string | undefined)[] {
  const none = items.map(() => undefined)
  const journals = items.map((item) => journalName(item.path))
  const unknown = new Map<string, number[]>()
  items.forEach((item, i) => {
    if (journals[i] && item.at === undefined)
      unknown.set(item.path, [...(unknown.get(item.path) ?? []), item.decisionId])
  })
  const times = new Map([...unknown].map(([path, ids]) => [path, entryTimes(path, ids)]))
  if (!existsSync(registryPath())) return none
  const db = openReader(registryPath(), 'decisions')
  if (!db) return none
  try {
    const query = db.query<{ number: number }, [string, number, number]>(
      'SELECT number FROM decisions WHERE journal = ? AND entry = ? AND at = ?',
    )
    return items.map((item, i) => {
      const journal = journals[i]
      const at = item.at ?? times.get(item.path)?.get(item.decisionId)
      const row = journal && at !== undefined ? query.get(journal, item.decisionId, at) : undefined
      return row ? format(row.number) : undefined
    })
  } finally {
    db.close()
  }
}

type Collected = { path: string; journal: string; proposal: Proposal }

function collectOne(path: string, entries: Entry[]): Collected[] {
  const journal = journalName(path)
  return journal ? proposalHistory(entries).map((proposal) => ({ path, journal, proposal })) : []
}

function collectAll(): Collected[] {
  const items: Collected[] = []
  for (const { path, entries } of snapshots()) {
    for (const item of collectOne(path, entries)) items.push(item)
  }
  return items
}

// One immediate transaction serialises writers across processes. Missing proposals are
// numbered chronologically; assigned numbers never change and the marker is written once.
function allocate(all: Collected[]): void {
  const db = openWriter()
  try {
    const select = db.query<Row, []>('SELECT number, journal, entry, at FROM decisions')
    const insert = db.query<unknown, [string, number, number]>(
      'INSERT OR IGNORE INTO decisions (journal, entry, at) VALUES (?, ?, ?)',
    )
    const mark = db.query<unknown, []>("INSERT OR IGNORE INTO meta (key, value) VALUES ('backfilled', '1')")
    db.transaction(() => {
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

function initialized(): boolean {
  if (!existsSync(registryPath())) return false
  const db = openReader(registryPath(), 'meta')
  if (!db) return false
  try {
    return !!db.query("SELECT 1 FROM meta WHERE key = 'backfilled'").get()
  } finally {
    db.close()
  }
}

// Cheap once initialised: one read-only probe, no replay, no lock. A damaged registry throws;
// callers decide whether that may interrupt them.
export function ensureDecisionNumbers(): void {
  if (!initialized()) allocate(collectAll())
}

// Resolve by number first: opening a known dossier needs just its origin journal.
export function findDecision(reference: string): DecisionRecord | undefined {
  const number = Number(reference.slice(1))
  if (!Number.isSafeInteger(number) || number < 1 || format(number) !== reference) return
  ensureDecisionNumbers()
  const db = openReader(registryPath(), 'decisions')
  if (!db) return
  let row: Row | null
  try {
    row = db.query<Row, [number]>('SELECT number, journal, entry, at FROM decisions WHERE number = ?').get(number)
  } finally {
    db.close()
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
  const all = collectAll()
  const keys = all.map(({ path, proposal }) => ({ path, decisionId: proposal.decisionId, at: proposal.at }))
  let lookups = lookup(keys)
  if (lookups.some((reference) => !reference)) {
    allocate(all)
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
  const [hit] = lookup([{ path, decisionId, at }])
  if (hit) return hit
  if (!existsSync(path)) return undefined
  const own = initialized() ? collectOne(path, readEntries(path) ?? []) : collectAll()
  const target = own.find(
    (item) =>
      item.path === path && item.proposal.decisionId === decisionId && (at === undefined || item.proposal.at === at),
  )
  if (!target) return undefined
  allocate(own)
  return lookup([{ path, decisionId, at: target.proposal.at }])[0]
}

// Read-only: never allocates and never creates the registry.
export function existingDecisionNumbers(items: Item[]): (string | undefined)[] {
  return lookup(items)
}

export function existingDecisionNumber(path: string, decisionId: number, at?: number): string | undefined {
  return lookup([{ path, decisionId, at }])[0]
}
