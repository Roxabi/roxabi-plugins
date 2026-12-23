import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { labelPath, readLabel, withDatabase } from './journal.ts'

/** A PR that must finish in the current plugin. `sha` is the commit of its pending or refused review. */
export type UnfinishedPr = { pr: number; sha: string; reason: 'pending review' | 'refused' }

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
 * Finds the PRs that the current plugin has not finished in the clone that holds `cwd`. Writes and remembers nothing.
 * The label of that plugin names the journal and follows a clone that moves. Without a label, the present path does.
 * Several repositories may have used one path in turn, so only the reviews whose commit exists in the clone count.
 */
export function readUnfinished(cwd: string): UnfinishedPr[] {
  const git = realpathSync(dirname(labelPath(cwd)))
  const directory = process.env.OMP_REVIEW_LOOP_DIR || join(homedir(), '.local', 'state', 'omp-review-loop')
  const name =
    readLabel(join(git, 'omp-review-loop-journal'), /^[0-9a-f]{64}$/) ?? createHash('sha256').update(git).digest('hex')
  const journal = join(directory, `${name}.sqlite`)
  if (!existsSync(journal)) return []
  const rows = readFacts(journal)
  const commits = existingCommits(
    git,
    rows.flatMap((row) => (row.kind === 'begin' ? [row.sha] : [])),
  )
  const reviews = new Map<number, { pr: number; sha: string }>()
  const pending = new Set<number>()
  const unfinished = new Map<number, UnfinishedPr>()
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
  return [...unfinished.values()].sort((a, b) => a.pr - b.pr)
}

function readFacts(journal: string): Row[] {
  try {
    // Never open for writing, even to roll back an interrupted write: only the current plugin changes its files.
    return withDatabase('journal of the current plugin', journal, 'view', (db) =>
      // The current plugin creates the file before its table.
      db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'entries'").get()
        ? db.query<Row, []>(FACTS).all()
        : [],
    )
  } catch (error) {
    throw new Error(
      `No review can open in this clone, because the PRs not finished in the current plugin are unknown. ${(error as Error).message}. If a write was interrupted, read the status with the current plugin, review_loop, in this clone: it repairs its own file`,
      { cause: error },
    )
  }
}

/** Refuses a commit that the clone holding `cwd` lacks: the agent is in the wrong directory, or must fetch it. */
export function requireCommit(cwd: string, sha: string) {
  if (existingCommits(dirname(labelPath(cwd)), [sha]).has(sha)) return
  throw new Error(
    `Commit ${sha} is not in the clone of ${cwd}. Fetch it there, or name in checkout a directory of the clone that holds it. Nothing was recorded`,
  )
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
