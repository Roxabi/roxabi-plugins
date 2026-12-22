import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'

const src = (file: string) => JSON.stringify(fileURLToPath(new URL(file, import.meta.url)))

it('finds the review journal through the clone label, and through the path hash without one', () => {
  const root = mkdtempSync(join(tmpdir(), 'identity-label-'))
  try {
    const child = spawnSync(
      'bun',
      [
        '-e',
        `
        import assert from 'node:assert/strict'
        import { execFileSync } from 'node:child_process'
        import { createHash } from 'node:crypto'
        import { readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
        import { join } from 'node:path'
        import { openJournal } from ${src('../omp-review-loop/journal.ts')}
        import { detectPendingOperatorDecisionIds, detectReviewLoopPr } from ${src('./state.ts')}
        const tree = realpathSync(process.env.TEST_ROOT)
        execFileSync('git', ['init', '-q', tree])
        const common = join(tree, '.git')
        const label = join(common, 'omp-review-loop-journal')
        const record = (pr) => {
          const journal = openJournal(common)
          const sha = 'a'.repeat(40)
          const review = journal.append(journal.lastId(), tree, { kind: 'begin', stream: 's', pr, sha, tier: 'S' }).id
          const decision = journal.append(journal.lastId(), tree, { kind: 'decision', review, decision: {} }).id
          journal.close()
          return review + ':' + decision
        }
        writeFileSync(label, 'b'.repeat(64) + '\\n')
        const labelled = record(7)
        assert.equal(detectReviewLoopPr(common, tree), 7)
        assert.deepEqual(detectPendingOperatorDecisionIds([common]), ['b'.repeat(12) + ':' + labelled])

        // A journal written before labels is named by the path.
        const name = createHash('sha256').update(common).digest('hex')
        writeFileSync(label, name + '\\n')
        const legacy = record(8)
        rmSync(label)
        assert.equal(detectReviewLoopPr(common, tree), 8)
        assert.deepEqual(detectPendingOperatorDecisionIds([common]), [name.slice(0, 12) + ':' + legacy])

        writeFileSync(label, 'not-a-name\\n')
        assert.equal(detectReviewLoopPr(common, tree), undefined)
        assert.deepEqual(detectPendingOperatorDecisionIds([common]), [])
        `,
      ],
      {
        env: { ...process.env, TEST_ROOT: root, OMP_REVIEW_LOOP_DIR: join(root, 'state') },
        encoding: 'utf8',
        timeout: 30_000,
      },
    )
    expect(child.status, `${child.error ?? ''}\n${child.stderr}\n${child.stdout}`).toBe(0)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
