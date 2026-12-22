import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import type { AttachEvent } from './events.ts'
import { appendEvent, type Entry, labelPath, readJournal, withDatabase } from './journal.ts'

/** A PR that must finish in the current plugin. `sha` is the commit of its pending or refused review. */
export type UnfinishedPr = { pr: number; sha: string; reason: 'pending review' | 'refused' }

export interface Past {
  unfinished: UnfinishedPr[]
  /** Journals of the current plugin to record with the next event, so that they follow the clone when it moves. */
  attach: string[]
}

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
 * `entries`. Writes nothing. Throws when a journal cannot be read without repairing it.
 */
export function readPast(cwd: string, entries: readonly Entry[]): Past {
  const git = realpathSync(dirname(labelPath(cwd)))
  const own = recordedPath(git)
  const attached = new Set(entries.flatMap(({ event }) => (event.currentJournals as string[] | undefined) ?? []))
  const sources = [...attached].filter((journal) => journal !== own)
  const here = readStates(git, own)
  // Journals share no order. The one at the path of the clone comes last and wins: the current plugin uses it now.
  const states = new Map([...sources.flatMap((journal) => [...readStates(git, journal)]), ...here])
  return {
    unfinished: [...states.values()].filter((state) => state !== undefined).sort((a, b) => a.pr - b.pr),
    attach: here.size > 0 && !attached.has(own) ? [own] : [],
  }
}

/**
 * Attaches a journal of the current plugin, named by its file or by the former path of the clone.
 * Returns the path of the journal.
 */
export function attachPast(cwd: string, source: string, session: string): string {
  const path = resolve(cwd, source.replace(/^~(?=\/|$)/, homedir()))
  const journal = path.endsWith('.sqlite') ? path : recordedPath(join(path, '.git'))
  if (!existsSync(journal)) throw new Error(`The current plugin has no journal for ${path}`)
  if (readStates(realpathSync(dirname(labelPath(cwd))), journal).size === 0) {
    throw new Error(`No review in ${journal} names a commit of this clone`)
  }
  const { attach } = readPast(cwd, readJournal(cwd) ?? [])
  const event: AttachEvent = { kind: 'attach', currentJournals: [...new Set([...attach, journal])] }
  appendEvent(cwd, () => ({ ...event, session }))
  return journal
}

/** Where the current plugin keeps the journal of a common Git directory. */
function recordedPath(git: string): string {
  const directory = process.env.OMP_REVIEW_LOOP_DIR || join(homedir(), '.local', 'state', 'omp-review-loop')
  return resolve(directory, `${createHash('sha256').update(git).digest('hex')}.sqlite`)
}

/**
 * The state of each PR of a journal, undefined once finished. Several repositories may have used its path in turn, so
 * only the reviews whose commit exists in the clone count.
 */
function readStates(git: string, journal: string): Map<number, UnfinishedPr | undefined> {
  const states = new Map<number, UnfinishedPr | undefined>()
  // Without its journal, the current plugin knows no unfinished PR either.
  if (!existsSync(journal)) return states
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
  const reviews = new Map<number, { pr: number; sha: string }>()
  const pending = new Set<number>()
  for (const row of rows) {
    if (row.kind === 'begin') {
      const { id, pr, sha } = row
      if (!commits.has(sha)) continue
      reviews.set(id, { pr, sha })
      pending.add(id)
      if (!states.has(pr)) states.set(pr, undefined)
      continue
    }
    const review = reviews.get(row.review)
    if (!review) continue
    pending.delete(row.review)
    // A stop gives no verdict: the last one still counts.
    if (row.kind === 'verdict') {
      states.set(review.pr, row.verdict === 'block' ? { ...review, reason: 'refused' } : undefined)
    }
  }
  for (const [id, review] of reviews) {
    if (pending.has(id)) states.set(review.pr, { ...review, reason: 'pending review' })
  }
  return states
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
