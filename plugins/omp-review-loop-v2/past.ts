import { Database } from 'bun:sqlite'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { attachedJournals, type CycleEvent, type HistoryEvent, namedReviews, type ReviewRef } from './events.ts'
import { appendEvent, type Entry, labelPath, readJournal, replaceJournal } from './journal.ts'
import type { Fact } from './progress.ts'

/** What the current plugin recorded and stays in force. */
export interface Past {
  /** The attached journals it was read from. */
  journals: string[]
  /** Oldest first. The order of each journal wins over its clock. */
  events: PastEvent[]
}

export type PastEvent = { at: number } & (
  | {
      type: 'review'
      review: string
      pr: number
      sha: string
      tier: 'S' | 'M' | 'L'
      stream: string
      /** The PR that this one continues. */
      from?: number
      prerequisite?: true
    }
  | (Extract<Fact, { type: 'verdict' }> & { findings: Record<string, string>[] })
  /** In the form the current plugin used at the time; there are several. */
  | { type: 'decision'; review: string; decision: Record<string, unknown> }
  | {
      type: 'operator'
      review: string
      action: 'confirm' | 'keep' | 'revise' | 'stop'
      feedback?: string
      exit?: 'ship' | 'simplify' | 'stop'
    }
)

/** The fields read from the journals of the current plugin. Its other kinds of event are ignored. */
type RecordedEvent =
  | {
      kind: 'begin'
      pr: number
      sha: string
      tier: 'S' | 'M' | 'L'
      stream: string
      from?: number
      prerequisite?: true
    }
  | { kind: 'verdict'; review: number; verdict: 'approve' | 'block'; findings: Record<string, string>[] }
  | { kind: 'decision'; review: number; decision: Record<string, unknown> }
  | {
      kind: 'operator'
      review: number
      action: 'confirm' | 'keep' | 'revise' | 'stop'
      feedback?: string
      exit?: 'ship' | 'simplify' | 'stop'
      revisionRequested?: true
    }
type Recorded = { id: number; at: number; event: RecordedEvent }

const READ = ['begin', 'verdict', 'decision', 'operator']

/**
 * Returns what the current plugin recorded for the clone that holds `cwd`.
 * First attaches the journal at the path of the clone, if it holds reviews of this clone, so that a move keeps it.
 * Reads everything again at each call: that plugin may still be recording.
 */
export function loadPast(cwd: string): Past {
  const found = sources(cwd)
  if (found.own && !found.detached && !found.journals.includes(found.own)) {
    if (ownEntries(found.git, [found.own])[0].length) {
      appendEvent(cwd, (entries): HistoryEvent => {
        if (isDetached(entries)) throw new Error('This clone has just been detached. Read the state, then retry')
        return { kind: 'attach', journal: found.own as string }
      })
    }
  }
  const { git, journals, named } = sources(cwd)
  return { journals, events: translate(ownEntries(git, journals, named)) }
}

/**
 * Attaches a journal of the current plugin, named by its file or by the former path of the clone.
 * Returns the path of the journal.
 */
export function attachPast(cwd: string, source: string): string {
  const path = resolve(cwd, source.replace(/^~(?=\/|$)/, homedir()))
  const journal = existing(path.endsWith('.sqlite') ? path : recordedPath(join(path, '.git')))
  if (!journal) throw new Error(`The current review loop has no journal for ${path}`)
  if (!ownEntries(sources(cwd).git, [journal])[0].length) {
    throw new Error(`No review in ${journal} names a commit of this clone`)
  }
  loadPast(cwd)
  appendEvent(cwd, () => ({ kind: 'attach', journal }) satisfies HistoryEvent)
  return journal
}

/**
 * Gives the clone that holds `cwd` a new journal without any history. The former one is not modified.
 * Returns the identifier of the former journal.
 */
export function detachClone(cwd: string): string | undefined {
  // Without this note, the journal at the path of the clone would be found again.
  return replaceJournal(cwd, { kind: 'detach' } satisfies HistoryEvent)
}

/**
 * Returns the review of this PR that still awaits its verdict in the current plugin.
 * Detaching drops history, not a review in progress at this path.
 */
export function pendingInCurrentPlugin(
  cwd: string,
  pr: number,
): { pr: number; sha: string; journal: string } | undefined {
  const { git, own, ...attached } = sources(cwd)
  const journals = [...new Set([...attached.journals, ...(own ? [own] : [])])]
  for (const [index, entries] of ownEntries(git, journals).entries()) {
    const closed = new Set(
      entries.flatMap(({ event }) =>
        event.kind === 'verdict' || (event.kind === 'operator' && event.action === 'stop') ? [event.review] : [],
      ),
    )
    for (const { id, event } of entries) {
      if (event.kind === 'begin' && event.pr === pr && !closed.has(id)) {
        return { pr, sha: event.sha, journal: journals[index] }
      }
    }
  }
}

const isDetached = (entries: readonly Entry[]) => entries.some(({ event }) => event.kind === 'detach')

function sources(cwd: string) {
  const git = realpathSync(dirname(labelPath(cwd)))
  const entries = readJournal(cwd) ?? []
  return {
    git,
    journals: attachedJournals(entries),
    detached: isDetached(entries),
    /** The journal at the path of the clone. */
    own: existing(recordedPath(git)),
    named: new Set(entries.flatMap(({ event }) => namedReviews(event as CycleEvent))),
  }
}

/** Where the current plugin keeps the journal of a common Git directory. */
function recordedPath(git: string): string {
  const directory = process.env.OMP_REVIEW_LOOP_DIR || join(homedir(), '.local', 'state', 'omp-review-loop')
  return resolve(directory, `${createHash('sha256').update(git).digest('hex')}.sqlite`)
}

const existing = (path: string) =>
  statSync(path, { throwIfNoEntry: false })?.isFile() ? realpathSync(path) : undefined

/**
 * Reads each journal and keeps the reviews whose commit exists in the clone: a journal belongs to a path,
 * which several repositories may have used in turn. The commits only filter; they never select a journal.
 * A review already named in the journal of the clone stays, even once Git has deleted its commit.
 */
function ownEntries(git: string, journals: readonly string[], named?: ReadonlySet<ReviewRef>): Recorded[][] {
  const read = journals.map(readRecorded)
  const commits = existingCommits(
    git,
    read.flat().flatMap(({ event }) => (event.kind === 'begin' ? [event.sha] : [])),
  )
  return read.map((entries, index) => {
    const kept = new Set(
      entries.flatMap(({ id, event }) =>
        event.kind === 'begin' && (commits.has(event.sha) || named?.has(reviewName(index, id))) ? [id] : [],
      ),
    )
    return entries.filter(({ id, event }) => kept.has(event.kind === 'begin' ? id : event.review))
  })
}

function readRecorded(path: string): Recorded[] {
  let db: Database | undefined
  try {
    // Never open for writing, even to roll back an interrupted write: only the current plugin changes its files.
    db = new Database(path, { readonly: true })
    db.run('PRAGMA busy_timeout = 5000')
    // The current plugin creates the file before its table.
    if (!db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'entries'").get()) return []
    return db
      .query<{ id: number; at: number; payload: string }, []>('SELECT id, at, payload FROM entries ORDER BY id')
      .all()
      .map(({ id, at, payload }) => ({ id, at, event: JSON.parse(payload) }))
      .filter(({ event }) => READ.includes(event.kind))
  } catch (error) {
    throw new Error(`Cannot read the journal of the current review loop ${path}: ${(error as Error).message}`, {
      cause: error,
    })
  } finally {
    db?.close()
  }
}

function existingCommits(git: string, shas: string[]): Set<string> {
  if (!shas.length) return new Set()
  const result = spawnSync('git', ['--git-dir', git, 'cat-file', '--batch-check=%(objectname) %(objecttype)'], {
    input: `${[...new Set(shas)].join('\n')}\n`,
    encoding: 'utf8',
    maxBuffer: Number.POSITIVE_INFINITY,
    // A partial clone would otherwise ask its remote for every commit it lacks.
    env: { ...process.env, GIT_COMMON_DIR: undefined, GIT_NO_LAZY_FETCH: '1' },
  })
  if (result.status !== 0) {
    throw new Error(`Cannot look up reviewed commits in ${git}: ${result.error?.message ?? result.stderr.trim()}`)
  }
  return new Set(
    result.stdout.split('\n').flatMap((line) => (line.endsWith(' commit') ? [line.slice(0, -' commit'.length)] : [])),
  )
}

/** The position of an attached journal is stable. Never a number, unlike the reviews of this plugin. */
const reviewName = (index: number, id: number) => `v1-${index + 1}-${id}`

function translate(journals: Recorded[][]): PastEvent[] {
  return journals
    .flatMap((entries, index) => {
      let latest = 0
      return entries.map((entry): PastEvent => {
        // The clock may have been set back during a journal, never its order.
        latest = Math.max(latest, entry.at)
        return { at: latest, ...translateEvent(entry, (id) => reviewName(index, id)) }
      })
    })
    .sort((a, b) => a.at - b.at)
}

function translateEvent({ id, event }: Recorded, name: (id: number) => string) {
  if (event.kind === 'begin') {
    const { pr, sha, tier, stream, from, prerequisite } = event
    return { type: 'review' as const, review: name(id), pr, sha, tier, stream, from, prerequisite }
  }
  const review = name(event.review)
  if (event.kind === 'verdict') {
    const verdict = event.verdict === 'block' ? ('refused' as const) : ('approved' as const)
    return { type: 'verdict' as const, review, verdict, findings: event.findings }
  }
  if (event.kind === 'decision') return { type: 'decision' as const, review, decision: event.decision }
  const { feedback, exit, revisionRequested } = event
  // The current plugin stores a requested revision as a marked `keep`.
  const action = revisionRequested ? ('revise' as const) : event.action
  return { type: 'operator' as const, review, action, feedback, exit }
}
