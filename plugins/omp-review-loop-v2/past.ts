import { Database } from 'bun:sqlite'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import {
  type Attaching,
  type Attachments,
  attachments,
  type CycleEvent,
  type HistoryEvent,
  namedReviews,
  type ReviewRef,
  requireSameAttachments,
} from './events.ts'
import { appendEvent, labelPath, readJournal, replaceJournal } from './journal.ts'
import type { Fact } from './progress.ts'

/** What the current plugin recorded and stays in force for a clone. */
export interface Past extends Attachments {
  /** The attached journals, and the one at the path of the clone even if no event attaches it yet. */
  journals: { journal: string; events: PastEvent[] }[]
  /** Its reviews that still await a verdict, even once the clone is detached. */
  pending: { pr: number; sha: string; journal: string }[]
}

/** Oldest first in each journal. `at` is shown, never compared: the clock may have been set back. */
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
 * Returns what the current plugin recorded for the clone that holds `cwd`. Writes nothing.
 * Reads everything again at each call: that plugin may still be recording.
 */
export function loadPast(cwd: string): Past {
  const { git, attached, detached, journals, named } = sources(cwd)
  const read = readOwn(git, journals, named)
  return {
    attached,
    detached,
    journals: read
      .filter(({ journal, entries }) => attached.includes(journal) || (!detached && entries.length > 0))
      .map(({ journal, entries }) => ({
        journal,
        events: entries.map((recorded) => translate(recorded, (id) => reviewName(journal, id))),
      })),
    pending: read.flatMap(({ journal, entries }) => pendingReviews(entries).map((review) => ({ ...review, journal }))),
  }
}

/**
 * Attaches a journal of the current plugin, named by its file or by the former path of the clone.
 * Returns the path of the journal.
 */
export function attachPast(cwd: string, source: string): string {
  const path = resolve(cwd, source.replace(/^~(?=\/|$)/, homedir()))
  const journal = existing(path.endsWith('.sqlite') ? path : recordedPath(join(path, '.git')))
  if (!journal) throw new Error(`The current review loop has no journal for ${path}`)
  if (readOwn(sources(cwd).git, [journal])[0].entries.length === 0) {
    throw new Error(`No review in ${journal} names a commit of this clone`)
  }
  const past = loadPast(cwd)
  const journals = [...past.journals.map((found) => found.journal), journal]
  appendEvent(cwd, (entries): HistoryEvent & Attaching => {
    requireSameAttachments(entries, past)
    return { kind: 'attach', journals }
  })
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

/** Lists the journals to read for a clone. Nothing else decides which ones belong to it. */
function sources(cwd: string) {
  const git = realpathSync(dirname(labelPath(cwd)))
  const entries = readJournal(cwd) ?? []
  const { attached, detached } = attachments(entries)
  const own = existing(recordedPath(git))
  return {
    git,
    attached,
    detached,
    journals: [...new Set([...attached, ...(own ? [own] : [])])],
    named: new Set(entries.flatMap(({ event }) => namedReviews(event as CycleEvent))),
  }
}

function pendingReviews(entries: Recorded[]) {
  const closed = new Set(
    entries.flatMap(({ event }) =>
      event.kind === 'verdict' || (event.kind === 'operator' && event.action === 'stop') ? [event.review] : [],
    ),
  )
  return entries.flatMap(({ id, event }) =>
    event.kind === 'begin' && !closed.has(id) ? [{ pr: event.pr, sha: event.sha }] : [],
  )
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
function readOwn(
  git: string,
  journals: readonly string[],
  named?: ReadonlySet<ReviewRef>,
): { journal: string; entries: Recorded[] }[] {
  const read = journals.map((journal) => ({ journal, entries: readRecorded(journal) }))
  const commits = existingCommits(
    git,
    read.flatMap(({ entries }) => entries.flatMap(({ event }) => (event.kind === 'begin' ? [event.sha] : []))),
  )
  return read.map(({ journal, entries }) => {
    const kept = new Set(
      entries.flatMap(({ id, event }) =>
        event.kind === 'begin' && (commits.has(event.sha) || named?.has(reviewName(journal, id))) ? [id] : [],
      ),
    )
    return { journal, entries: entries.filter(({ id, event }) => kept.has(event.kind === 'begin' ? id : event.review)) }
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

/** Depends only on the journal, so it never changes. Never a number, unlike the reviews of this plugin. */
const reviewName = (journal: string, id: number) =>
  `v1-${createHash('sha256').update(journal).digest('hex').slice(0, 8)}-${id}`

function translate({ id, at, event }: Recorded, name: (id: number) => string): PastEvent {
  if (event.kind === 'begin') {
    const { pr, sha, tier, stream, from, prerequisite } = event
    return { type: 'review', review: name(id), pr, sha, tier, stream, from, prerequisite, at }
  }
  const review = name(event.review)
  if (event.kind === 'verdict') {
    const verdict = event.verdict === 'block' ? 'refused' : 'approved'
    return { type: 'verdict', review, verdict, findings: event.findings, at }
  }
  if (event.kind === 'decision') return { type: 'decision', review, decision: event.decision, at }
  const { feedback, exit, revisionRequested } = event
  // The current plugin stores a requested revision as a marked `keep`.
  const action = revisionRequested ? 'revise' : event.action
  return { type: 'operator', review, action, feedback, exit, at }
}
