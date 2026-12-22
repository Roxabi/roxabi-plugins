import { Database } from 'bun:sqlite'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { realpathSync, rmSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { appendEvent, labelPath, readJournal, readLabel } from './journal.ts'
import { awaitingOperator } from './mandate.ts'
import type { Fact } from './progress.ts'

/** What the current plugin recorded and stays in force. The reviews and verdicts are facts for `deriveProgress`. */
export type PastEvent = { at: number } & (
  | (Extract<Fact, { type: 'review' }> & { pr: number; sha: string; tier: 'S' | 'M' | 'L'; stream: string })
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
 * Returns what the current plugin recorded for the clone that holds `cwd`, oldest first.
 * Read again at each call: that plugin may still be recording.
 */
export function readPast(cwd: string): PastEvent[] {
  const { git, noted, own, detached } = sources(cwd)
  return translate(ownEntries(git, own && !detached ? [...new Set([...noted, own])] : noted))
}

/** Records the journal found at the path of this clone, if it holds reviews of this clone, so that a move keeps it. */
export function rememberPast(cwd: string): void {
  const { git, noted, own, detached } = sources(cwd)
  if (!own || detached || noted.includes(own) || !ownEntries(git, [own])[0].length) return
  appendEvent(cwd, { kind: 'attach', journal: own })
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
  rememberPast(cwd)
  appendEvent(cwd, { kind: 'attach', journal })
  return journal
}

/**
 * Gives the clone that holds `cwd` a new journal without any history. The former one is not modified.
 * Returns the identifier of the former journal.
 */
export function detachClone(cwd: string): string | undefined {
  const label = labelPath(cwd)
  const former = readLabel(label)
  rmSync(label, { force: true })
  // Without this note, the journal at the path of the clone would be found again.
  appendEvent(cwd, { kind: 'detach' })
  return former
}

/**
 * Returns the review of this PR that still awaits its verdict in the current plugin.
 * Detaching drops history, not a review in progress at this path.
 */
export function pendingInCurrentPlugin(cwd: string, pr: number): { sha: string; journal: string } | undefined {
  const { git, noted, own } = sources(cwd)
  const journals = own ? [...new Set([...noted, own])] : noted
  for (const [index, entries] of ownEntries(git, journals).entries()) {
    const closed = new Set(
      entries.flatMap(({ event }) =>
        event.kind === 'verdict' || (event.kind === 'operator' && event.action === 'stop') ? [event.review] : [],
      ),
    )
    for (const { id, event } of entries) {
      if (event.kind === 'begin' && event.pr === pr && !closed.has(id)) {
        return { sha: event.sha, journal: journals[index] }
      }
    }
  }
}

/** Throws when a correction answers a refusal of the current plugin whose decision still awaits the operator. */
export function requireOperatorAnswers(past: readonly PastEvent[], answers: readonly string[]): void {
  const waiting = awaitingOperator(past, answers)
  const prs = past.flatMap((event) => (event.type === 'review' && waiting.includes(event.review) ? [event.pr] : []))
  if (!prs.length) return
  throw new Error(
    `The operator has not answered the last decision on ${[...new Set(prs)].map((pr) => `PR #${pr}`).join(', ')}. The answer is given in the current review loop, not here; no correction of that refusal can be reviewed before it.`,
  )
}

function sources(cwd: string) {
  const git = realpathSync(dirname(labelPath(cwd)))
  const noted = new Set<string>()
  let detached = false
  for (const { event } of readJournal(cwd) ?? []) {
    if (event.kind === 'attach') noted.add(event.journal as string)
    if (event.kind === 'detach') detached = true
  }
  return { git, noted: [...noted], own: existing(recordedPath(git)), detached }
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
 */
function ownEntries(git: string, journals: readonly string[]): Recorded[][] {
  const read = journals.map(readRecorded)
  const commits = existingCommits(
    git,
    read.flat().flatMap(({ event }) => (event.kind === 'begin' ? [event.sha] : [])),
  )
  return read.map((entries) => {
    const kept = new Set(
      entries.flatMap(({ id, event }) => (event.kind === 'begin' && commits.has(event.sha) ? [id] : [])),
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

function translate(journals: Recorded[][]): PastEvent[] {
  // The refusals the next review of each PR answers: its last one, or none once approved.
  const open = new Map<number, string[]>()
  const prs = new Map<string, number>()
  return (
    journals
      // Attached journals are only ever added, so the position is a stable name.
      .map((entries, index) => ({ entries, name: (id: number) => `v1-${index + 1}-${id}` }))
      .filter(({ entries }) => entries.length)
      .sort((a, b) => a.entries[0].at - b.entries[0].at)
      .flatMap(({ entries, name }) =>
        entries.map(({ id, at, event }): PastEvent => {
          if (event.kind === 'begin') {
            const { pr, sha, tier, stream, from, prerequisite } = event
            const review = name(id)
            // A later PR names its predecessor in `from`; a prerequisite corrects nothing.
            const answers = open.get(pr) ?? (from === undefined || prerequisite ? [] : (open.get(from) ?? []))
            open.set(pr, answers)
            prs.set(review, pr)
            return { type: 'review', review, answers, pr, sha, tier, stream, at }
          }
          const review = name(event.review)
          if (event.kind === 'verdict') {
            const refused = event.verdict === 'block'
            open.set(prs.get(review) as number, refused ? [review] : [])
            return { type: 'verdict', review, verdict: refused ? 'refused' : 'approved', findings: event.findings, at }
          }
          if (event.kind === 'decision') return { type: 'decision', review, decision: event.decision, at }
          const { feedback, exit, revisionRequested } = event
          // The current plugin stores a requested revision as a marked `keep`.
          const action = revisionRequested ? 'revise' : event.action
          return { type: 'operator', review, action, feedback, exit, at }
        }),
      )
  )
}
