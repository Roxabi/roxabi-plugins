import { spawn, spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const src = (name: string) => JSON.stringify(fileURLToPath(new URL(name, import.meta.url)))

// Builds journals in $OMP_REVIEW_LOOP_DIR. `propose(repo, at)` appends a full operator-phase proposal
// whose decision entry is stamped with `at`; `internal(repo)` appends an in-budget plan.
const prelude = `
import assert from 'node:assert/strict'
import { Database } from 'bun:sqlite'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { journalPath, openJournal, journalDirectory } from ${src('./journal.ts')}
import * as d from ${src('./decisions.ts')}
const dir = journalDirectory()
const sha = 'a'.repeat(40)
const brief = { goal: 'g', cause: 'confirmed', basis: 'b', evidence: 'e', level: 'l', check: 'c', risk: 'r', likelihood: 'low' }
const plan = (kind, text) => ({ invariant: 'i', assumption: 'a', choice: 'redesign', plan: text, brief, impact: { kind, criterion: 'c', before: 'b', after: 'a', why: 'w' } })
function propose(repo, at, kind = 'scope', pr = 1) {
  // A repository is a directory: its journal label is written there.
  mkdirSync(repo, { recursive: true })
  const j = openJournal(repo, dir)
  const tree = '/tree/' + repo
  const events = [
    { kind: 'begin', stream: 's', pr, sha, tier: 'S' },
    { kind: 'verdict', review: j.lastId() + 1, verdict: 'block', findings: [{ invariant: 'i', surface: 's', mechanism: 'm' }] },
    { kind: 'compared', review: j.lastId() + 1, matches: [] },
    { kind: 'decision', review: j.lastId() + 1, decision: plan(kind, 'plan ' + repo + at) },
  ]
  const first = j.lastId() + 1
  let last
  for (const e of events) last = j.append(j.lastId(), tree, e.kind === 'begin' ? e : { ...e, review: first })
  j.close()
  const db = new Database(journalPath(repo, dir))
  db.run('UPDATE entries SET at = ? WHERE id = ?', [at, last.id])
  db.close()
  return { path: journalPath(repo, dir), id: last.id }
}
`

function run(source: string, root: string, timeout = 30_000) {
  const child = spawnSync('bun', ['-e', prelude + source], {
    cwd: root,
    env: { ...process.env, OMP_REVIEW_LOOP_DIR: join(root, 'state') },
    encoding: 'utf8',
    timeout,
  })
  expect(child.status, `${child.error ?? ''}\n${child.stderr}\n${child.stdout}`).toBe(0)
  return child.stdout.trim()
}

function withRoot<T>(body: (root: string) => T): T {
  const root = mkdtempSync(join(tmpdir(), 'decision-ledger-'))
  try {
    return body(root)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

describe('decision registry', () => {
  it('numbers proposals chronologically, survives restart and never reassigns on backfill', () =>
    withRoot((root) => {
      run(
        `
        const b = propose('repo-b', 2000)
        const a = propose('repo-a', 1000)
        // Legacy collision: both journals have the same entry id.
        assert.equal(a.id, b.id)
        assert.equal(d.existingDecisionNumber(a.path, a.id), undefined)
        assert.equal(d.decisionNumber(b.path, b.id), 'D002')
        assert.equal(d.findDecision('D001').path, a.path)
        assert.equal(d.findDecision('D002').path, b.path)
        assert.equal(d.findDecision('D-001'), undefined)
        assert.equal(d.findDecision('D999'), undefined)
        assert.equal(d.decisionNumber(a.path, a.id), 'D001')
        assert.equal(d.existingDecisionNumber(a.path, a.id), 'D001')
        // A later backfill of an older proposal does not renumber.
        const c = propose('repo-c', 500)
        assert.equal(d.decisionNumber(c.path, c.id), 'D003')
        assert.equal(d.decisionNumber(a.path, a.id), 'D001')
        `,
        root,
      )
      // Restart: a new process sees the same references, newest first.
      const out = run(
        `
        console.log(JSON.stringify(d.decisionHistory().map((r) => [r.reference, r.at, r.outcome])))
        `,
        root,
      )
      expect(JSON.parse(out)).toEqual([
        ['D002', 2000, 'pending'],
        ['D001', 1000, 'pending'],
        ['D003', 500, 'pending'],
      ])
    }))

  it('breaks identical timestamps by path then entry id', () =>
    withRoot((root) => {
      run(
        `
        const x = propose('one', 700)
        const y = propose('two', 700)
        const [first, second] = [x, y].sort((p, q) => (p.path < q.path ? -1 : 1))
        d.ensureDecisionNumbers()
        assert.equal(d.decisionNumber(second.path, second.id), 'D002')
        assert.equal(d.existingDecisionNumber(first.path, first.id), 'D001')
        `,
        root,
      )
    }))

  it('gives no number to in-budget plans and rejects stale or foreign bindings', () =>
    withRoot((root) => {
      run(
        `
        const internal = propose('inner', 100, 'technical')
        assert.equal(d.decisionNumber(internal.path, internal.id), undefined)
        const real = propose('real', 200)
        assert.equal(d.decisionNumber(real.path, real.id), 'D001')
        // The journal is recreated: same hash and entry id, another instant. New slot, no rebinding.
        const db = new Database(real.path)
        db.run('UPDATE entries SET at = at + 1 WHERE id = ?', [real.id])
        db.close()
        assert.equal(d.existingDecisionNumber(real.path, real.id), undefined)
        assert.equal(d.decisionNumber(real.path, real.id), 'D002')
        assert.equal(d.findDecision('D001'), undefined)
        assert.equal(d.findDecision('D002').path, real.path)
        assert.equal(d.existingDecisionNumber(real.path, real.id, 200), 'D001')
        // The recorded proposal is gone from the live journal: listed as new, history flagged incomplete.
        const recreated = d.decisionHistoryReport()
        assert.deepEqual(recreated.records.map((r) => r.reference), ['D002'])
        assert.deepEqual(recreated.unreadable, [real.path])
        // Paths outside the journal directory and non-decision entries never resolve.
        assert.equal(d.existingDecisionNumber(join(dir, 'x', 'y.sqlite'), 1), undefined)
        assert.equal(d.existingDecisionNumber(real.path, 1), undefined)
        `,
        root,
      )
    }))

  it('never creates or writes anything on read-only lookups', () =>
    withRoot((root) => {
      run(
        `
        const p = propose('quiet', 10)
        assert.equal(d.existingDecisionNumber(p.path, p.id), undefined)
        assert.deepEqual(d.existingDecisionNumbers([{ path: p.path, decisionId: p.id }]), [undefined])
        assert.equal(await Bun.file(join(dir, 'decisions.sqlite')).exists(), false)
        d.ensureDecisionNumbers()
        assert.equal(d.existingDecisionNumber(p.path, p.id), 'D001')
        // A proposal is numbered on demand, and never by a read-only lookup.
        const q = propose('later', 20)
        assert.equal(d.existingDecisionNumber(q.path, q.id), undefined)
        assert.equal(d.decisionNumber(q.path, q.id), 'D002')
        `,
        root,
      )
    }))

  it('reconciles a committed but unnumbered decision after restart, despite the marker', () =>
    withRoot((root) => {
      run(
        `
        const p = propose('first', 10)
        d.ensureDecisionNumbers()
        assert.equal(d.existingDecisionNumber(p.path, p.id), 'D001')
        // The process died after the journal commit and before numbering.
        const q = propose('second', 20)
        assert.equal(d.existingDecisionNumber(q.path, q.id), undefined)
        `,
        root,
      )
      run(
        `
        d.ensureDecisionNumbers()
        const found = d.findDecision('D002')
        assert.equal(found?.at, 20)
        assert.equal(d.existingDecisionNumbers([{ path: found.path, decisionId: found.decisionId, at: 20 }])[0], 'D002')
        `,
        root,
      )
    }))

  it('degrades displayed numbers when the registry is broken, but fails closed elsewhere and writes no journal', () =>
    withRoot((root) => {
      run(
        `
        import { readFileSync, writeFileSync } from 'node:fs'
        const p = propose('shown', 10)
        d.ensureDecisionNumbers()
        const journal = readFileSync(p.path)
        const file = join(dir, 'decisions.sqlite')
        writeFileSync(file, 'not a database')
        const item = { path: p.path, decisionId: p.id, at: 10 }
        assert.deepEqual(d.existingDecisionNumbers([item, item]), [undefined, undefined])
        assert.equal(d.existingDecisionNumber(p.path, p.id), undefined)
        assert.equal(d.decisionNumber(p.path, p.id), undefined)
        assert.throws(() => d.ensureDecisionNumbers())
        assert.deepEqual(d.decisionHistory().map((r) => [r.decisionId, r.reference]), [[p.id, undefined]])
        assert.throws(() => d.findDecision('D001'), (e) => e instanceof d.RegistryUnavailable)
        assert.equal(readFileSync(file, 'utf8'), 'not a database')
        assert.deepEqual(readFileSync(p.path), journal)
        // A journal failure is not a display failure: it still surfaces.
        writeFileSync(p.path, 'not a database')
        assert.throws(() => d.existingDecisionNumber(p.path, p.id))
        `,
        root,
      )
    }))

  it('distinguishes an initializing clone from a lost indexed journal during dispatch and recovery', () =>
    withRoot((root) => {
      run(
        `
        import { truncateSync, renameSync, symlinkSync, unlinkSync } from 'node:fs'
        import { prepareJournal, observeJournal } from ${src('./journal.ts')}
        import { delegated, showInbox, targets } from ${src('./inbox.ts')}
        import { dispatcher, registry } from ${src('./orchestrators.ts')}
        const healthy = propose('healthy', 1)
        const prior = propose('prior', 10)
        d.ensureDecisionNumbers()
        prepareJournal(journalPath('new', dir))
        const observe = observeJournal(prior.path)
        assert.equal(observe.changes().at(-1).at, 10)
        assert.equal(delegated('dispatcher').unreadable, undefined)
        const who = dispatcher('dispatcher')
        assert.deepEqual([...targets(registry(), who.owner)], [])
        renameSync(prior.path, prior.path + '.old')
        assert.equal(delegated('dispatcher').unreadable, 1)
        assert.deepEqual([...d.snapshots()].map(x => x.path), [healthy.path])
        assert.deepEqual([...targets(registry(), who.owner)], [])
        for (const destination of [prior.path + '.old', prior.path + '.missing']) {
          symlinkSync(destination, prior.path)
          assert.throws(() => [...targets(registry(), who.owner)], /not a regular file/)
          assert.equal(delegated('dispatcher').unreadable, 1)
          unlinkSync(prior.path)
        }
        prepareJournal(prior.path)
        const partial = delegated('dispatcher')
        assert.equal(partial.unreadable, 1)
        assert.match(partial.next, /Lecture partielle/)
        assert.throws(() => [...targets(registry(), who.owner)], /Indexed review journal/)
        openJournal('prior', dir).close()
        assert.throws(() => [...targets(registry(), who.owner)], /emptied/)
        const replacement = propose('prior', 20)
        assert.equal(replacement.id, prior.id)
        // Same worktree, PR, commit and numeric identifiers. Neither the old
        // timestamp nor another journal with the new timestamp can select it.
        const ctx = { hasUI: true, ui: { formDialog: async () => assert.fail('stale request reached the operator'), notify() {} } }
        const target = { tree: '/tree/prior', sha, review: 1, decisionId: prior.id }
        for (const binding of [d.decisionBinding(prior.path, prior.id, 10), d.decisionBinding(healthy.path, prior.id, 20)]) {
          await assert.rejects(showInbox(ctx, 1, { ...target, binding }), /no longer pending/)
        }
        let shown = 0
        ctx.ui.formDialog = async () => { shown++ }
        await showInbox(ctx, 1, { ...target, binding: d.decisionBinding(replacement.path, replacement.id, 20) })
        assert.equal(shown, 1)
        assert.equal(observe.changes().at(-1).at, 20)
        assert.equal(observe.changes(), undefined)
        observe.close()
        truncateSync(prior.path, 0)
        const missing = []
        assert.deepEqual([...d.snapshots({ unreadable: missing })].map(x => x.path), [healthy.path])
        assert.deepEqual(missing, [prior.path])
        `,
        root,
      )
    }))

  it('builds history from journals alone, flagging zeroed, missing and truncated indexed journals', () =>
    withRoot((root) => {
      run(
        `
        import { rmSync, truncateSync } from 'node:fs'
        const answered = propose('answered', 10)
        const a = openJournal('answered', dir)
        a.append(a.lastId(), '/tree/answered', { kind: 'operator', review: 1, action: 'confirm', feedback: 'go' })
        a.close()
        const zeroed = propose('zeroed', 20)
        const gone = propose('gone', 30)
        const cut = propose('cut', 40)
        const live = propose('live', 50)
        d.ensureDecisionNumbers()
        // Normal: complete, numbered, with the reply and its feedback.
        let report = d.decisionHistoryReport()
        assert.deepEqual(report.unreadable, [])
        const done = report.records.find((r) => r.path === answered.path)
        assert.deepEqual([done.outcome, done.responder, done.feedback, done.reference], ['confirmed', 'operator', 'go', 'D001'])
        // A formerly indexed journal is zeroed, one deleted and one truncated: never reported complete.
        truncateSync(zeroed.path, 0)
        rmSync(gone.path)
        truncateSync(cut.path, 4096)
        const broken = d.decisionHistoryReport()
        assert.deepEqual(new Set(broken.unreadable), new Set([zeroed.path, gone.path, cut.path]))
        assert.deepEqual(broken.records.map((r) => r.reference).sort(), ['D001', 'D005'])
        assert.throws(() => d.decisionHistory(), (e) => e instanceof d.IncompleteHistory)
        // An unnumbered record next to a numbered one, with the registry unusable: still listed.
        await Bun.write(join(dir, 'decisions.sqlite'), 'not a database')
        const late = propose('late', 60)
        const degraded = d.decisionHistoryReport()
        // Without the index a deleted journal cannot be known; present-but-broken ones still are.
        assert.deepEqual(new Set(degraded.unreadable), new Set([zeroed.path, cut.path]))
        const byPath = Object.fromEntries(degraded.records.map((r) => [r.path, r]))
        assert.equal(byPath[late.path].reference, undefined)
        assert.equal(byPath[late.path].outcome, 'pending')
        assert.equal(byPath[answered.path].reference, undefined)
        assert.equal(byPath[answered.path].feedback, 'go')
        `,
        root,
      )
    }))

  it('warns even for a zero-byte journal that was never indexed', () =>
    withRoot((root) => {
      run(
        `
        import { writeFileSync } from 'node:fs'
        const p = propose('only', 10)
        writeFileSync(join(dir, 'e'.repeat(64) + '.sqlite'), '')
        const report = d.decisionHistoryReport()
        assert.deepEqual(report.unreadable, [join(dir, 'e'.repeat(64) + '.sqlite')])
        assert.deepEqual(report.records.map((r) => r.path), [p.path])
        `,
        root,
      )
    }))

  it('judges completeness against recorded proposals and never lowers a high-water mark', () =>
    withRoot((root) => {
      run(
        `
        import { truncateSync } from 'node:fs'
        const keep = propose('keep', 10)
        const lost = propose('lost', 20)
        d.ensureDecisionNumbers()
        assert.deepEqual(d.decisionHistoryReport().unreadable, [])
        // Normal growth after reconciliation is not a loss: a reply, then a new proposal elsewhere.
        const k = openJournal('keep', dir)
        k.append(k.lastId(), '/tree/keep', { kind: 'operator', review: 1, action: 'stop' })
        k.close()
        const fresh = propose('fresh', 30)
        assert.deepEqual(d.decisionHistoryReport().unreadable, [])
        d.ensureDecisionNumbers()
        assert.deepEqual(d.decisionHistoryReport().unreadable, [])
        // Truncation to zero, then a status read recreates a valid empty schema: still a loss.
        truncateSync(lost.path, 0)
        openJournal('lost', dir).close()
        const emptied = d.decisionHistoryReport()
        assert.deepEqual(emptied.unreadable, [lost.path])
        assert.deepEqual(emptied.records.map((r) => r.path).sort(), [fresh.path, keep.path].sort())
        // Reconciliation cannot lower the stored mark and hide it.
        d.ensureDecisionNumbers()
        d.decisionNumber(keep.path, keep.id)
        assert.deepEqual(d.decisionHistoryReport().unreadable, [lost.path])
        // Rollback: a restored older copy loses the recorded answer; keep is flagged too.
        const answer = new Database(keep.path)
        const reply = answer.query('SELECT id, at FROM entries ORDER BY id DESC LIMIT 1').get()
        answer.run('DELETE FROM entries WHERE id = ?', [reply.id])
        answer.close()
        const incomplete = new Set([lost.path, keep.path])
        assert.deepEqual(new Set(d.decisionHistoryReport().unreadable), incomplete)
        // The next blocked edit records a guard with a higher id, not the missing reply.
        const j = openJournal('keep', dir)
        const guard = j.append(j.lastId(), '/tree/keep', { kind: 'guard', review: 1, tool: 'edit' })
        j.close()
        assert.ok(guard.id > reply.id)
        assert.deepEqual(new Set(d.decisionHistoryReport().unreadable), incomplete)
        for (let i = 0; i < 2; i++) {
          d.ensureDecisionNumbers()
          assert.deepEqual(new Set(d.decisionHistoryReport().unreadable), incomplete)
        }
        // A different event reusing the original id is not the checkpoint either.
        const reused = new Database(keep.path)
        reused.run('UPDATE entries SET id = ?, at = ? WHERE id = ?', [reply.id, reply.at + 1, guard.id])
        reused.close()
        d.ensureDecisionNumbers()
        assert.deepEqual(new Set(d.decisionHistoryReport().unreadable), incomplete)
        `,
        root,
      )
    }))

  it('refreshes the exact live proposal from its journal without the registry', () =>
    withRoot((root) => {
      run(
        `
        const p = propose('live', 10)
        const [pending] = d.decisionHistoryReport().records
        assert.equal(pending.outcome, 'pending')
        // The response lands after the item was listed.
        const j = openJournal('live', dir)
        j.append(j.lastId(), '/tree/live', { kind: 'operator', review: 1, action: 'keep', feedback: 'no' })
        j.close()
        const closed = d.refreshDecision(pending)
        assert.deepEqual([closed.outcome, closed.responder, closed.feedback], ['kept', 'operator', 'no'])
        // The listing numbered it; with a usable registry the live record is decorated.
        assert.equal(closed.reference, 'D001')
        // Unusable registry: undecorated, still resolved.
        await Bun.write(join(dir, 'decisions.sqlite'), 'not a database')
        assert.equal(d.refreshDecision(pending).reference, undefined)
        assert.equal(d.refreshDecision(pending).outcome, 'kept')
        // Stale: any mismatch of the exact proposal, or a vanished journal, gives nothing.
        assert.equal(d.refreshDecision({ ...pending, sha: 'b'.repeat(40) }), undefined)
        assert.equal(d.refreshDecision({ ...pending, review: pending.review + 1 }), undefined)
        assert.equal(d.refreshDecision({ ...pending, tree: '/other' }), undefined)
        const db = new Database(p.path)
        db.run('UPDATE entries SET at = at + 1 WHERE id = ?', [p.id])
        db.close()
        assert.equal(d.refreshDecision(pending), undefined)
        assert.equal(d.refreshDecision({ ...pending, path: join(dir, 'a'.repeat(64) + '.sqlite') }), undefined)
        `,
        root,
      )
    }))

  it('keeps displaying and numbering when registry storage is read-only', () =>
    withRoot((root) => {
      run(
        `
        import { chmodSync } from 'node:fs'
        if (process.getuid?.() === 0) process.exit(0)
        const p = propose('first', 10)
        d.ensureDecisionNumbers()
        const file = join(dir, 'decisions.sqlite')
        const q = propose('second', 20)
        const bad = propose('own', 30)
        // Restored mode: read-only registry in a read-only directory. SQLite cannot write.
        chmodSync(file, 0o400)
        chmodSync(dir, 0o500)
        const item = { path: q.path, decisionId: q.id, at: 20 }
        assert.deepEqual(d.existingDecisionNumbers([item, { path: p.path, decisionId: p.id, at: 10 }]), [undefined, 'D001'])
        assert.equal(d.decisionNumber(q.path, q.id), undefined)
        assert.equal(d.decisionNumber(q.path, q.id, 20), undefined)
        assert.throws(() => d.ensureDecisionNumbers(), (e) => e instanceof d.RegistryUnavailable)
        assert.deepEqual(d.decisionHistory().map((r) => r.reference), [undefined, undefined, 'D001'])
        assert.throws(() => d.findDecision('D002'), (e) => e instanceof d.RegistryUnavailable)
        // An own-journal failure is not hidden by the display boundary.
        await Bun.write(bad.path, 'not a database')
        assert.throws(() => d.decisionNumber(bad.path, bad.id, 30), (e) => !(e instanceof d.RegistryUnavailable))
        // Restoring write access recovers numbering without losing the mapping.
        chmodSync(dir, 0o700)
        chmodSync(file, 0o600)
        assert.equal(d.decisionNumber(q.path, q.id), 'D002')
        assert.equal(d.existingDecisionNumber(p.path, p.id, 10), 'D001')
        `,
        root,
      )
    }))

  it('skips an unreadable sibling during the first backfill and numbers it once readable', () =>
    withRoot((root) => {
      run(
        `
        import { rmSync } from 'node:fs'
        const a = propose('good-a', 10)
        const bad = propose('bad', 15)
        const c = propose('good-c', 20)
        await Bun.write(bad.path, 'not a database')
        d.ensureDecisionNumbers()
        assert.equal(d.existingDecisionNumber(a.path, a.id, 10), 'D001')
        assert.equal(d.existingDecisionNumber(c.path, c.id, 20), 'D002')
        // The listing says it is incomplete instead of looking complete.
        const report = d.decisionHistoryReport()
        assert.deepEqual(report.unreadable, [bad.path])
        assert.deepEqual(report.records.map((r) => r.reference), ['D002', 'D001'])
        assert.throws(() => d.decisionHistory(), (e) => e instanceof d.IncompleteHistory)
        // The sibling was not marked seen: once repaired it is replayed and numbered.
        rmSync(bad.path)
        const fixed = propose('bad', 15)
        assert.equal(fixed.path, bad.path)
        d.ensureDecisionNumbers()
        assert.equal(d.existingDecisionNumber(fixed.path, fixed.id, 15), 'D003')
        assert.deepEqual(d.decisionHistory().map((r) => r.reference), ['D002', 'D003', 'D001'])
        `,
        root,
      )
    }))

  it('skips an unreadable sibling when other journals moved', () =>
    withRoot((root) => {
      run(
        `
        const a = propose('stays', 10)
        const b = propose('breaks', 20)
        d.ensureDecisionNumbers()
        await Bun.write(b.path, 'not a database')
        const c = propose('moves', 30)
        d.ensureDecisionNumbers()
        assert.equal(d.existingDecisionNumber(c.path, c.id, 30), 'D003')
        assert.equal(d.existingDecisionNumber(a.path, a.id, 10), 'D001')
        // A sibling failure never degrades a healthy journal's own lookup.
        assert.equal(d.decisionNumber(a.path, a.id, 10), 'D001')
        assert.throws(() => d.decisionHistory(), (e) => e instanceof d.IncompleteHistory)
        `,
        root,
      )
    }))

  it('recovers a hot registry journal with a targeted writable open', () =>
    withRoot((root) => {
      run(
        `
        import { copyFileSync } from 'node:fs'
        const p = propose('hot', 10)
        d.ensureDecisionNumbers()
        const file = join(dir, 'decisions.sqlite')
        const scratch = join(dir, 'scratch.tmp')
        copyFileSync(file, scratch)
        const db = new Database(scratch)
        db.run('PRAGMA cache_size = 1')
        db.run('BEGIN')
        for (let i = 0; i < 20000; i++) db.run('INSERT INTO meta (key, value) VALUES (?, ?)', ['k' + i, 'x'.repeat(200)])
        copyFileSync(scratch, file)
        copyFileSync(scratch + '-journal', file + '-journal')
        db.run('ROLLBACK')
        db.close()
        assert.equal(d.existingDecisionNumber(p.path, p.id, 10), 'D001')
        assert.equal(d.findDecision('D001')?.at, 10)
        `,
        root,
      )
    }))

  it('lists without writing once numbered, and lists unnumbered on a corrupt registry', () =>
    withRoot((root) => {
      run(
        `
        import { statSync, writeFileSync } from 'node:fs'
        const p = propose('calm', 10)
        assert.deepEqual(d.decisionHistory().map((r) => r.reference), ['D001'])
        const file = join(dir, 'decisions.sqlite')
        const before = statSync(file).mtimeMs
        await Bun.sleep(20)
        d.decisionHistory()
        d.ensureDecisionNumbers()
        assert.equal(d.existingDecisionNumber(p.path, p.id, 10), 'D001')
        assert.equal(statSync(file).mtimeMs, before)
        // Absent registry or journal: no reference, no throw.
        assert.equal(d.existingDecisionNumber(join(dir, '0'.repeat(64) + '.sqlite'), 1, 1), undefined)
        writeFileSync(file, 'not a database')
        assert.deepEqual(d.decisionHistory().map((r) => r.reference), [undefined])
        `,
        root,
      )
    }))

  it('continues from D999 to D1000', () =>
    withRoot((root) => {
      run(
        `
        const p = propose('limit', 10)
        const q = propose('limit-2', 20)
        d.ensureDecisionNumbers()
        const db = new Database(join(dir, 'decisions.sqlite'))
        db.run('DELETE FROM decisions')
        db.run("INSERT INTO decisions (number, journal, entry, at) VALUES (999, ?, 99, 1)", ['f'.repeat(64)])
        db.close()
        assert.equal(d.decisionNumber(p.path, p.id), 'D1000')
        assert.equal(d.decisionNumber(q.path, q.id), 'D1001')
        `,
        root,
      )
    }))

  it('serialises allocation across concurrent processes', async () => {
    const root = mkdtempSync(join(tmpdir(), 'decision-ledger-'))
    try {
      run(
        `
        for (let i = 0; i < 12; i++) propose('repo-' + i, 1000 + (i * 7) % 12)
        `,
        root,
      )
      const results = await Promise.all(
        Array.from({ length: 6 }, () => {
          const child = spawn(
            'bun',
            [
              '-e',
              `${prelude}\nconsole.log(JSON.stringify(d.decisionHistory().map((r) => [r.path, r.decisionId, r.reference])))`,
            ],
            { env: { ...process.env, OMP_REVIEW_LOOP_DIR: join(root, 'state') } },
          )
          return new Promise<string>((resolve, reject) => {
            let out = ''
            let err = ''
            child.stdout.on('data', (chunk) => {
              out += chunk
            })
            child.stderr.on('data', (chunk) => {
              err += chunk
            })
            child.on('close', (code) => (code === 0 ? resolve(out) : reject(new Error(err))))
          })
        }),
      )
      const parsed = results.map((out) => JSON.parse(out.trim()) as [string, number, string][])
      for (const items of parsed) expect(items).toEqual(parsed[0])
      const references = parsed[0].map((item) => item[2])
      expect(new Set(references).size).toBe(12)
      expect([...references].sort()).toEqual(Array.from({ length: 12 }, (_, i) => `D${String(i + 1).padStart(3, '0')}`))
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }, 60_000)
})
