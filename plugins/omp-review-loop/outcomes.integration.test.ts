import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const src = (name: string) => JSON.stringify(fileURLToPath(new URL(name, import.meta.url)))

// Isolated journals, decisions.sqlite and orchestrators.sqlite. The child stamps entry times so
// D-numbers and answeredAt order do not depend on the clock.
const script = `
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { Database } from 'bun:sqlite'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { journalDirectory, journalPath, openJournal } from ${src('./journal.ts')}
import { decisionHistoryReport } from ${src('./decisions.ts')}
import { delegated, resolvedOutcomes } from ${src('./inbox.ts')}
import { dispatcher, registry, withRegistry } from ${src('./orchestrators.ts')}

const dir = journalDirectory()
const inbox = ${src('./inbox.ts')}
const sha = 'a'.repeat(40)
const finding = { invariant: 'i', surface: 's', mechanism: 'm' }
const brief = { goal: 'g', cause: 'confirmed', basis: 'b', evidence: 'e', level: 'l', check: 'c', risk: 'r', likelihood: 'low' }
const scope = (text) => ({ invariant: 'i', assumption: 'a', choice: 'redesign', plan: text, brief, impact: { kind: 'scope', criterion: 'c', before: 'b', after: 'a', why: 'w' } })
const who = dispatcher('orch-a')
const other = dispatcher('orch-b')
withRegistry((_view, record) => record('autonomy', who))
const epoch = registry().resolve(who)?.autonomy
assert.equal(typeof epoch, 'number')

function writeJournal(repo, events, base) {
  // A repository is a directory: its journal label is written there.
  mkdirSync(repo, { recursive: true })
  const journal = openJournal(repo, dir)
  const tree = '/tree/' + repo
  const written = []
  for (const event of events) written.push(journal.append(journal.lastId(), tree, event))
  journal.close()
  const path = journalPath(repo, dir)
  const db = new Database(path)
  for (const [index, entry] of written.entries()) db.run('UPDATE entries SET at = ? WHERE id = ?', [base + index, entry.id])
  db.close()
  return {
    path,
    id: (kind, nth = 0) => written.filter((entry) => entry.event.kind === kind)[nth].id,
  }
}

function begin(pr, holder, optedIn = holder.owner === who.owner) {
  return {
    kind: 'begin',
    stream: 's' + pr,
    pr,
    sha,
    tier: 'S',
    budget: 'bounded',
    coordinator: holder.pid,
    coordinatorSession: holder.session,
    launch: holder,
    ...(optedIn && { autonomy: { id: epoch, standalone: false } }),
  }
}

function opened(pr, holder, optedIn = holder.owner === who.owner) {
  return [
    begin(pr, holder, optedIn),
    { kind: 'verdict', review: 1, verdict: 'block', findings: [finding] },
    { kind: 'compared', review: 1, matches: [] },
  ]
}

const revised = writeJournal('revised', [
  ...opened(11, who),
  { kind: 'decision', review: 1, decision: scope('plan-hold') },
  { kind: 'operator', review: 1, action: 'keep', feedback: 'hold the mandate' },
  { kind: 'decision', review: 1, decision: scope('plan-next') },
], 1000)
const confirmed = writeJournal('confirmed', [
  ...opened(12, who),
  { kind: 'decision', review: 1, decision: scope('plan-kept') },
  { kind: 'operator', review: 1, action: 'keep', feedback: 'try another design' },
  { kind: 'decision', review: 1, decision: scope('plan-revised') },
  { kind: 'operator', review: 1, action: 'confirm', feedback: 'ship it' },
], 3000)
const previous = { pid: who.pid + 1, session: 'previous-session', owner: who.owner }
const blocked = writeJournal('blocked', [
  ...opened(13, previous),
  { kind: 'decision', review: 1, decision: scope('plan-stop') },
  { kind: 'operator', review: 1, action: 'stop' },
], 5000)
const withdrawn = writeJournal('withdrawn', [
  ...opened(14, who),
  { kind: 'decision', review: 1, decision: scope('plan-drop') },
  { kind: 'withdraw', review: 1, decisionId: 4 },
], 7000)
const grantTarget = { pid: 777, session: 'held-session', owner: who.owner }
const explicit = writeJournal('explicit', [
  ...opened(15, { pid: 9, session: 'foreign-session', owner: 'f'.repeat(64) }),
  { kind: 'delegation', review: 1, pr: 15, target: grantTarget },
  { kind: 'decision', review: 1, decision: scope('plan-grant') },
  { kind: 'operator', review: 1, action: 'stop', feedback: 'enough' },
], 9000)
const replaced = writeJournal('replaced', [
  ...opened(17, who),
  { kind: 'decision', review: 1, decision: scope('plan-old') },
  { kind: 'decision', review: 1, decision: scope('plan-new') },
], 15000)
const foreign = writeJournal('foreign', [
  ...opened(99, other),
  { kind: 'decision', review: 1, decision: scope('plan-foreign') },
  { kind: 'operator', review: 1, action: 'stop', feedback: 'not yours' },
], 11000)
const pending = writeJournal('pending', [
  ...opened(16, who),
  { kind: 'decision', review: 1, decision: scope('plan-wait') },
], 13000)
const shipped = writeJournal('shipped', [
  ...opened(18, who),
  { kind: 'decision', review: 1, decision: scope('plan-ship') },
  { kind: 'operator', review: 1, action: 'confirm', exit: 'ship' },
], 17000)
const legacy = writeJournal('legacy', [
  ...opened(19, previous, false),
  { kind: 'decision', review: 1, decision: scope('plan-legacy') },
  { kind: 'operator', review: 1, action: 'stop', feedback: 'not opted in' },
], 19000)
assert.equal(withdrawn.id('decision'), 4)
assert.equal(confirmed.id('decision'), 4)
assert.equal(confirmed.id('decision', 1), 6)
assert.equal(explicit.id('decision'), 5)

writeFileSync(join(dir, 'e'.repeat(64) + '.sqlite'), 'not a database')
assert.equal(existsSync(join(dir, 'orchestrators.sqlite')), true)

function runInbox(args) {
  return spawnSync(process.execPath, ['--no-install', inbox, ...args], { env: process.env, encoding: 'utf8' })
}
const registryFile = join(dir, 'decisions.sqlite')
const unnumbered = delegated('orch-a')
const early = runInbox(['--outcomes'])
assert.equal(early.status, 0, early.stderr)
assert.equal(existsSync(registryFile), false)
assert.ok(unnumbered.recentOutcomes.length > 0)
assert.equal(unnumbered.recentOutcomes.some((row) => 'reference' in row), false)
assert.equal(JSON.parse(early.stdout).outcomes.some((row) => 'reference' in row), false)

const history = decisionHistoryReport()
assert.equal(existsSync(registryFile), true)
const registryBefore = readFileSync(registryFile)
const mine = delegated('orch-a')
const theirs = delegated('orch-b')
assert.ok(mine.unreadable > 0)
assert.match(mine.next, /Lecture partielle/)
const shippedOutcome = mine.recentOutcomes.find((row) => row.pr === 18)
assert.equal(shippedOutcome.outcome, 'confirmed')
assert.equal(shippedOutcome.exit, 'ship')
assert.equal(mine.recentOutcomes.find((row) => row.pr === 12 && row.outcome === 'confirmed').exit, undefined)
const kept = history.records.find((record) => record.path === confirmed.path && record.outcome === 'kept')
const successor = history.records.find((record) => record.path === confirmed.path && record.decisionId === confirmed.id('decision', 1))
const held = history.records.find((record) => record.path === revised.path && record.outcome === 'kept')
const heldNext = history.records.find((record) => record.path === revised.path && record.outcome === 'pending')
const stopped = history.records.find((record) => record.path === blocked.path)
const dropped = history.records.find((record) => record.path === withdrawn.path)
const granted = history.records.find((record) => record.path === explicit.path)
const swapped = history.records.find((record) => record.path === replaced.path && record.outcome === 'replaced')
const swappedNext = history.records.find((record) => record.path === replaced.path && record.outcome === 'pending')
assert.equal(stopped.coordinator, previous.pid)
assert.equal(stopped.coordinatorOwner, undefined)
assert.equal(granted.coordinator, 9)
assert.equal(granted.coordinatorOwner, undefined)
assert.notEqual(granted.coordinator, who.pid)

const keptOutcome = mine.recentOutcomes.find((row) => row.pr === 12 && row.outcome === 'kept')
assert.equal(keptOutcome.reference, kept.reference)
assert.match(keptOutcome.reference, /^D\\d{3}$/)
assert.equal(keptOutcome.responder, 'operator')
assert.equal(keptOutcome.feedback, 'try another design')
assert.equal(keptOutcome.tree, '/tree/confirmed')
assert.equal(keptOutcome.sha, sha)
assert.equal(keptOutcome.review, 1)
assert.equal(keptOutcome.decisionId, confirmed.id('decision'))
assert.deepEqual(keptOutcome.replacedBy, { decisionId: successor.decisionId, reference: successor.reference })
const confirmedOutcome = mine.recentOutcomes.find((row) => row.pr === 12 && row.outcome === 'confirmed')
assert.equal(confirmedOutcome.reference, successor.reference)
assert.equal(confirmedOutcome.responder, 'operator')
assert.equal(confirmedOutcome.feedback, 'ship it')
assert.equal(confirmedOutcome.replacedBy, undefined)
const heldOutcome = mine.recentOutcomes.find((row) => row.pr === 11 && row.outcome === 'kept')
assert.equal(heldOutcome.feedback, 'hold the mandate')
assert.equal(heldOutcome.responder, 'operator')
assert.deepEqual(heldOutcome.replacedBy, { decisionId: heldNext.decisionId, reference: heldNext.reference })
assert.equal(mine.recentOutcomes.some((row) => row.decisionId === heldNext.decisionId && row.pr === 11), false)
assert.equal(mine.recentOutcomes.find((row) => row.pr === 13).outcome, 'stopped')
assert.equal(mine.recentOutcomes.find((row) => row.pr === 13).responder, 'operator')
assert.equal(mine.recentOutcomes.find((row) => row.pr === 14).outcome, 'withdrawn')
assert.equal(mine.recentOutcomes.find((row) => row.pr === 14).reference, dropped.reference)
assert.equal(mine.recentOutcomes.find((row) => row.pr === 15), undefined)
assert.equal(mine.recentOutcomes.find((row) => row.pr === 19), undefined)
const replacedOutcome = mine.recentOutcomes.find((row) => row.pr === 17 && row.outcome === 'replaced')
assert.equal(replacedOutcome.responder, undefined)
assert.deepEqual(replacedOutcome.replacedBy, { decisionId: swappedNext.decisionId, reference: swappedNext.reference })
assert.equal(mine.recentOutcomes.some((row) => row.pr === 99), false)
assert.equal(theirs.recentOutcomes.some((row) => row.pr === 12 || row.pr === 13 || row.pr === 11), false)
assert.equal(theirs.recentOutcomes.find((row) => row.pr === 99).outcome, 'stopped')
assert.equal(theirs.recentOutcomes.find((row) => row.pr === 99).feedback, 'not yours')
const answered = mine.recentOutcomes.map((row) => row.answeredAt)
assert.deepEqual(answered, [...answered].sort((a, b) => b - a))
assert.ok(mine.recentOutcomes.length <= 10)
assert.equal(mine.recentOutcomes.some((row) => row.outcome === 'pending'), false)
for (const row of mine.recentOutcomes) {
  assert.equal('path' in row, false)
  assert.equal('coordinator' in row, false)
  assert.equal('coordinatorSession' in row, false)
  assert.equal('coordinatorOwner' in row, false)
  assert.equal('decision' in row, false)
}
const leaked = JSON.stringify(mine.recentOutcomes)
assert.equal(leaked.includes('plan-kept'), false)
assert.equal(leaked.includes('plan-revised'), false)
assert.equal(leaked.includes(confirmed.path), false)
assert.equal(leaked.includes(who.session), false)
assert.equal(leaked.includes(who.owner), false)
const newest = resolvedOutcomes(history.records, 1)
assert.equal(newest.length, 1)
assert.equal(newest[0].answeredAt, Math.max(...history.records.flatMap((record) => record.answeredAt ?? [])))
assert.equal(resolvedOutcomes(history.records, 2).length, 2)

const before = readFileSync(confirmed.path)
const bare = runInbox([])
assert.equal(bare.status, 0, bare.stderr)
const pendingItems = JSON.parse(bare.stdout)
assert.ok(Array.isArray(pendingItems))
assert.equal(pendingItems.some((item) => item.pr === 16), true)
assert.equal(pendingItems.some((item) => item.pr === 11 && item.decisionId === heldNext.decisionId), true)
assert.equal(pendingItems.some((item) => item.decisionId === kept.decisionId && item.pr === 12), false)
assert.equal(pendingItems.some((item) => item.outcome === 'kept'), false)
assert.equal(bare.stdout.includes('recentOutcomes'), false)
const flagged = runInbox(['--outcomes'])
assert.equal(flagged.status, 0, flagged.stderr)
assert.match(flagged.stderr, /Liste incomplète/)
const snapshot = JSON.parse(flagged.stdout)
assert.ok(snapshot.unreadable > 0)
assert.deepEqual(snapshot.outcomes, resolvedOutcomes(decisionHistoryReport().records, 50))
assert.deepEqual(snapshot.outcomes.find((row) => row.pr === 12 && row.outcome === 'kept'), keptOutcome)
assert.equal(snapshot.outcomes.some((row) => row.outcome === 'stopped' && row.pr === 13), true)
assert.equal(snapshot.outcomes.some((row) => row.outcome === 'withdrawn'), true)
assert.deepEqual(readFileSync(confirmed.path), before)
assert.deepEqual(readFileSync(registryFile), registryBefore)
assert.equal(swapped.outcome, 'replaced')
assert.equal(dropped.outcome, 'withdrawn')
`

describe('resolved outcomes', () => {
  it('replays keep, confirm, stop and withdraw for the owning orchestrator only', () => {
    const root = mkdtempSync(join(tmpdir(), 'resolved-outcomes-'))
    try {
      const child = spawnSync('bun', ['-e', script], {
        cwd: root,
        env: { ...process.env, OMP_REVIEW_LOOP_DIR: join(root, 'state') },
        encoding: 'utf8',
        timeout: 30_000,
      })
      expect(child.status, `${child.error ?? ''}\n${child.stderr}\n${child.stdout}`).toBe(0)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }, 60_000)
})
