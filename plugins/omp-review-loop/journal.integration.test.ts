import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'

const journal = fileURLToPath(new URL('./journal.ts', import.meta.url))

// The repositories below are bare directories: a journal label is written there.
function run(source: string, root: string): void {
  for (const repo of ['repo/.git', 'other/.git', 'checkout', 'truncated/.git']) {
    mkdirSync(join(root, repo), { recursive: true })
  }
  const child = spawnSync('bun', ['-e', source], {
    cwd: root,
    env: { ...process.env, TEST_ROOT: root },
    encoding: 'utf8',
    timeout: 20_000,
  })
  expect(child.status, `${child.error ?? ''}\n${child.stderr}\n${child.stdout}`).toBe(0)
}

it('persists ordered entries privately and isolates repositories and worktrees', () => {
  const root = mkdtempSync(join(tmpdir(), 'review-journal-'))
  try {
    run(
      `
      import assert from 'node:assert/strict'
      import { readdirSync, statSync } from 'node:fs'
      import { join } from 'node:path'
      import { openJournal, existingJournal, StaleJournal } from ${JSON.stringify(journal)}
      const root = process.env.TEST_ROOT
      const dir = join(root, 'state')
      const repo = join(root, 'repo', '.git')
      const other = join(root, 'other', '.git')
      const tree = join(root, 'worktree')
      const event = { kind: 'begin', stream: 'feature', pr: 1, sha: 'abc', tier: 'S' }
      const first = openJournal(repo, dir)
      const second = openJournal(repo, dir)
      assert.deepEqual(first.read(), [])
      assert.equal(first.lastId(), 0)
      const before = Date.now()
      const a = first.append(0, tree, event)
      assert.equal(a.id, 1)
      assert.ok(a.at >= before && a.at <= Date.now())
      assert.deepEqual(a.event, event)
      assert.throws(() => second.append(0, tree, event), StaleJournal)
      const b = second.append(a.id, join(root, 'another-tree'), { kind: 'operator', review: a.id, action: 'confirm' })
      assert.ok(b.id > a.id)
      assert.deepEqual(first.read(), [a, b])
      assert.equal(first.lastId(), b.id)
      const isolated = openJournal(other, dir)
      assert.deepEqual(isolated.read(), [])
      assert.equal(isolated.append(0, tree, event).id, 1)
      isolated.close()
      first.close()
      second.close()
      const reopened = existingJournal(repo, dir)
      assert.ok(reopened)
      assert.deepEqual(reopened.read(), [a, b])
      assert.ok(reopened.append(b.id, tree, event).id > b.id)
      reopened.close()
      assert.equal(statSync(dir).mode & 0o777, 0o700)
      const files = readdirSync(dir)
      assert.equal(files.length, 2)
      for (const file of files) {
        assert.match(file, /^[a-f0-9]{64}\\.sqlite$/)
        assert.equal(statSync(join(dir, file)).mode & 0o777, 0o600)
        assert.ok(!file.includes('repo'))
      }
    `,
      root,
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

it('invalidates an open proposal for legacy relays without confusing a revision with a keep on replay', () => {
  const root = mkdtempSync(join(tmpdir(), 'review-journal-'))
  try {
    run(
      `
      import assert from 'node:assert/strict'
      import { Database } from 'bun:sqlite'
      import { journalPath, openJournal, readEntries } from ${JSON.stringify(journal)}
      const dir = process.env.TEST_ROOT
      const repo = 'checkout'
      const writer = openJournal(repo, dir)
      const path = journalPath(repo, dir)
      const relay = new Database(path, { readonly: true })
      const keep = { kind: 'operator', review: 1, action: 'keep', feedback: 'Try a different design' }
      const revise = { ...keep, review: 2, action: 'revise' }
      const first = writer.append(0, repo, keep)
      const second = writer.append(first.id, repo, revise)
      // A 0.20.0 relay reads the raw event and rejects the proposal only for this action.
      const legacy = JSON.parse(relay.query('SELECT payload FROM entries WHERE id = ?').get(second.id).payload)
      assert.equal(legacy.kind, 'operator')
      assert.equal(legacy.review, revise.review)
      assert.equal(legacy.action, 'keep')
      assert.deepEqual(second.event, revise)
      assert.deepEqual(writer.read().map(row => row.event), [keep, revise])
      assert.deepEqual(readEntries(path).map(row => row.event), [keep, revise])
      relay.close()
      writer.close()
    `,
      root,
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

it('leaves absent journals untouched and honors the default directory override', () => {
  const root = mkdtempSync(join(tmpdir(), 'review-journal-'))
  try {
    run(
      `
      import assert from 'node:assert/strict'
      import { existsSync, mkdirSync, readdirSync } from 'node:fs'
      import { join } from 'node:path'
      import { openJournal, existingJournal, journalPath } from ${JSON.stringify(journal)}
      const root = process.env.TEST_ROOT
      const dir = join(root, 'absent')
      const repo = join(root, 'repo', '.git')
      const path = journalPath(repo, dir)
      assert.equal(existingJournal(repo, dir), undefined)
      assert.equal(existsSync(dir), false)
      assert.equal(existsSync(path), false)
      mkdirSync(dir)
      assert.equal(existingJournal(repo, dir), undefined)
      assert.deepEqual(readdirSync(dir), [])
      process.env.OMP_REVIEW_LOOP_DIR = dir
      const opened = openJournal(repo)
      opened.append(0, root, { kind: 'guard', review: 1, tool: 'test' })
      opened.close()
      const reopened = existingJournal(repo)
      assert.equal(reopened.read()[0].event.kind, 'guard')
      reopened.close()
    `,
      root,
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

it('serializes competing writes from independent Bun processes', () => {
  const root = mkdtempSync(join(tmpdir(), 'review-journal-'))
  try {
    run(
      `
      import assert from 'node:assert/strict'
      import { spawn } from 'node:child_process'
      import { once } from 'node:events'
      import { join } from 'node:path'
      import { openJournal } from ${JSON.stringify(journal)}
      const root = process.env.TEST_ROOT
      const dir = join(root, 'state')
      const repo = join(root, 'repo', '.git')
      openJournal(repo, dir).close()
      const worker = \`
        import { once } from 'node:events'
        import { join } from 'node:path'
        import { openJournal, StaleJournal } from ${JSON.stringify(journal)}
        const root = process.env.TEST_ROOT
        const journal = openJournal(join(root, 'repo', '.git'), join(root, 'state'))
        const expected = journal.lastId()
        console.log('ready')
        await once(process.stdin, 'data')
        try {
          journal.append(expected, root, { kind: 'guard', review: 1, tool: 'test' })
          console.log('appended')
        } catch (error) {
          if (!(error instanceof StaleJournal)) throw error
          console.log('stale')
        } finally {
          journal.close()
        }
      \`
      const children = ['1', '2'].map(() => {
        const child = spawn(process.execPath, ['-e', worker], { env: process.env })
        let output = ''
        let errors = ''
        child.stdout.on('data', (data) => { output += data })
        child.stderr.on('data', (data) => { errors += data })
        const ready = once(child.stdout, 'data')
        const { promise: finished, resolve, reject } = Promise.withResolvers()
        child.on('error', reject)
        child.on('close', (code) => code === 0 ? resolve(output.trim().split('\\n').at(-1)) : reject(new Error(errors)))
        return { child, ready, finished }
      })
      await Promise.all(children.map(({ ready }) => ready))
      for (const { child } of children) child.stdin.end('go')
      assert.deepEqual((await Promise.all(children.map(({ finished }) => finished))).sort(), ['appended', 'stale'])
      const result = openJournal(repo, dir)
      assert.equal(result.read().length, 1)
      result.close()
    `,
      root,
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

it('fails closed without mutating truncated, schema-less, or corrupted existing journals', () => {
  const root = mkdtempSync(join(tmpdir(), 'review-journal-'))
  try {
    run(
      `
      import assert from 'node:assert/strict'
      import { Database } from 'bun:sqlite'
      import { mkdirSync, readFileSync, statSync, truncateSync, writeFileSync } from 'node:fs'
      import { join } from 'node:path'
      import { existingJournal, journalPath, openJournal } from ${JSON.stringify(journal)}
      const root = process.env.TEST_ROOT
      const dir = join(root, 'state')
      mkdirSync(dir, { recursive: true })

      // 1. Truncated 0-byte existing journal stays 0 bytes and throws
      const truncatedRepo = join(root, 'truncated', '.git')
      const opened = openJournal(truncatedRepo, dir)
      opened.append(0, root, { kind: 'guard', review: 1, tool: 'test' })
      opened.close()
      const truncatedPath = journalPath(truncatedRepo, dir)
      truncateSync(truncatedPath, 0)
      assert.throws(() => existingJournal(truncatedRepo, dir), /Unable to open journal/)
      assert.equal(statSync(truncatedPath).size, 0)

      // Only a labelled clone keeps one journal name before it records a review.
      const labelled = (repo, name) => {
        mkdirSync(repo, { recursive: true })
        writeFileSync(join(repo, 'omp-review-loop-journal'), name.repeat(64) + '\\n')
        return journalPath(repo, dir)
      }

      // 2. Valid SQLite file missing the entries table stays untouched and throws
      const schemaLessRepo = join(root, 'schemaless', '.git')
      const schemaLessPath = labelled(schemaLessRepo, 'c')
      const seed = new Database(schemaLessPath, { create: true })
      seed.run('CREATE TABLE other (x INTEGER)')
      seed.close()
      const beforeSchemaLess = readFileSync(schemaLessPath)
      assert.throws(() => existingJournal(schemaLessRepo, dir), /Unable to open journal/)
      assert.deepEqual(readFileSync(schemaLessPath), beforeSchemaLess)

      // 3. Corrupted non-SQLite file stays untouched and throws
      const corruptRepo = join(root, 'corrupt', '.git')
      const corruptPath = labelled(corruptRepo, 'd')
      const garbage = Buffer.from('not a sqlite journal')
      writeFileSync(corruptPath, garbage)
      assert.throws(() => existingJournal(corruptRepo, dir), /Unable to open journal/)
      assert.deepEqual(readFileSync(corruptPath), garbage)
    `,
      root,
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
