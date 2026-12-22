import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { appendEvent, type Entry, type JournalEvent, labelPath, withDatabase } from './journal.ts'

/** A PR that must finish in the current plugin. `sha` is the commit of its pending or refused review. */
export type UnfinishedPr = { pr: number; sha: string; reason: 'pending review' | 'refused' }

/**
 * With an error, the unfinished PRs are unknown, and no review can open. `own` is the journal at the path of the clone,
 * when it holds one of its reviews.
 */
type Past = { unfinished: UnfinishedPr[]; own?: string; error?: string }

/** The only facts read from a journal of the current plugin. */
type Row =
  | { id: number; kind: 'begin'; pr: number; sha: string }
  | { id: number; kind: 'verdict'; review: number; verdict: 'approve' | 'block' }
  | { id: number; kind: 'stop'; review: number }

const FACTS = `
  SELECT id, CASE WHEN kind IN ('operator', 'coordinator') THEN 'stop' ELSE kind END AS kind,
    payload ->> '$.pr' AS pr, payload ->> '$.sha' AS sha,
    payload ->> '$.review' AS review, payload ->> '$.verdict' AS verdict
  FROM (SELECT id, payload, payload ->> '$.kind' AS kind FROM entries)
  WHERE kind IN ('begin', 'verdict') OR (kind IN ('operator', 'coordinator') AND payload ->> '$.action' = 'stop')
  ORDER BY id`

/**
 * Finds the PRs that the current plugin has not finished in the clone that holds `cwd`, whose journal here holds
 * `entries`. Writes nothing.
 */
export function readPast(cwd: string, entries: readonly Entry[]): Past {
  const git = realpathSync(dirname(labelPath(cwd)))
  const own = recordedPath(git)
  // The journals remembered follow the clone when it moves. The operator replaces them by attaching one.
  const attached = entries.findLastIndex(({ event }) => event.kind === 'attach')
  const remembered = entries
    .slice(Math.max(attached, 0))
    .flatMap(({ event }) => (event.currentJournals as string[] | undefined) ?? [])
  try {
    const found = new Map([...new Set([...remembered, own])].map((journal) => [journal, readPrs(git, journal)]))
    // Journals share no order, so none prevails: a PR is unfinished as soon as one of them says so.
    const unfinished = new Map([...found.values()].flatMap((prs) => [...(prs ?? [])]))
    return {
      unfinished: [...unfinished.values()].sort((a, b) => a.pr - b.pr),
      own: found.get(own) && own,
    }
  } catch (error) {
    return {
      unfinished: [],
      error: `No review can open in this clone, because the PRs not finished in the current plugin are unknown. ${(error as Error).message}. If a write was interrupted, read the status with the current plugin, review_loop, in the clone that uses this journal: it repairs its own file`,
    }
  }
}

/**
 * Like `appendEvent`, for every action in a clone: `admit` also receives what the current plugin has not finished, read
 * under the write lock. The event remembers the journal at the path of the clone.
 */
export function recordEvent(
  cwd: string,
  admit: (entries: readonly Entry[], journal: string, past: Past) => JournalEvent,
): Entry[] {
  return appendEvent(cwd, (entries, journal) => {
    const past = readPast(cwd, entries)
    const event = admit(entries, journal, past)
    return past.own ? { currentJournals: [past.own], ...event } : event
  })
}

/**
 * Attaches a journal of the current plugin, named by its file or by the former path of the clone, in place of those
 * remembered. Returns the path of the journal.
 */
export function attachPast(cwd: string, source: string, session: string): string {
  const path = resolve(cwd, source.replace(/^~(?=\/|$)/, homedir()))
  const journal = path.endsWith('.sqlite') ? path : recordedPath(join(path, '.git'))
  if (!readPrs(realpathSync(dirname(labelPath(cwd))), journal)) {
    throw new Error(`The current plugin has no review of a commit of this clone in ${journal}`)
  }
  recordEvent(cwd, (_entries, _journal, { own = journal }) => ({
    kind: 'attach',
    currentJournals: [journal, own],
    session,
  }))
  return journal
}

/** Where the current plugin keeps the journal of a common Git directory. */
function recordedPath(git: string): string {
  const directory = process.env.OMP_REVIEW_LOOP_DIR || join(homedir(), '.local', 'state', 'omp-review-loop')
  return resolve(directory, `${createHash('sha256').update(git).digest('hex')}.sqlite`)
}

/**
 * The unfinished PRs of a journal, by number, or undefined when it holds no review of the clone. Several repositories
 * may have used its path in turn, so only the reviews whose commit exists in the clone count.
 */
function readPrs(git: string, journal: string): Map<number, UnfinishedPr> | undefined {
  // Without its journal, the current plugin knows no unfinished PR either.
  if (!existsSync(journal)) return
  // Never open for writing, even to roll back an interrupted write: only the current plugin changes its files.
  const rows = withDatabase('journal of the current plugin', journal, 'view', (db) =>
    // The current plugin creates the file before its table.
    db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'entries'").get()
      ? db.query<Row, []>(FACTS).all()
      : [],
  )
  const commits = existingCommits(
    git,
    rows.flatMap((row) => (row.kind === 'begin' ? [row.sha] : [])),
  )
  const unfinished = new Map<number, UnfinishedPr>()
  const reviews = new Map<number, { pr: number; sha: string }>()
  const pending = new Set<number>()
  for (const row of rows) {
    if (row.kind === 'begin') {
      if (!commits.has(row.sha)) continue
      reviews.set(row.id, { pr: row.pr, sha: row.sha })
      pending.add(row.id)
      continue
    }
    const review = reviews.get(row.review)
    if (!review) continue
    pending.delete(row.review)
    // A stop gives no verdict: the last one still counts.
    if (row.kind === 'stop') continue
    if (row.verdict === 'block') unfinished.set(review.pr, { ...review, reason: 'refused' })
    else unfinished.delete(review.pr)
  }
  for (const [id, review] of reviews) {
    if (pending.has(id)) unfinished.set(review.pr, { ...review, reason: 'pending review' })
  }
  return reviews.size > 0 ? unfinished : undefined
}

function existingCommits(git: string, shas: string[]): Set<string> {
  if (shas.length === 0) return new Set()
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
  return new Set(result.stdout.split('\n').flatMap((line) => (line.endsWith(' commit') ? [line.split(' ')[0]] : [])))
}
