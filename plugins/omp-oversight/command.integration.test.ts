import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { addCommits, commit } from './commits-test-fixture.ts'

// Loads the plugin with the OMP loader, then plays the steps in turn: an action of the tool, or a command of the
// operator. A command receives the given answers from its dialogs; an answer can first run an action of the tool, as
// an agent working while the dialog is open. `clicks` are decisions opened from another extension, all before the first
// answer. The messages sent to the session are kept, with their options.
const script = `
  import { renameSync } from 'node:fs'
  import { loadExtensions } from '@oh-my-pi/pi-coding-agent/extensibility/extensions/loader'
  import { EventBus } from '@oh-my-pi/pi-coding-agent/utils/event-bus'
  const events = new EventBus()
  const { extensions, errors, runtime } = await loadExtensions([process.env.TEST_ENTRY], process.env.HOME, events)
  if (errors.length > 0) throw new Error(JSON.stringify(errors))
  const [{ tools, commands }] = extensions
  let sent
  runtime.sendMessage = (message, options) => { sent = { ...message, options } }
  const act = (action, session, cwd, { ui, hasUI, agent } = {}) =>
    tools.get('oversight').definition.execute('id', { action }, undefined, undefined, { cwd, ui, hasUI, agent: { id: 'Main', ...agent }, sessionManager: { getSessionId: () => session } })
  const results = []
  for (const { cwd, session = 'worker', action, command, clicks, answers = [], agent = 'main', hasUI = true } of JSON.parse(process.env.TEST_STEPS)) {
    const shown = []
    sent = undefined
    const answer = async (...text) => {
      shown.push(text.filter((part) => typeof part === 'string').join('\\n'))
      if (clicks) await new Promise(setImmediate)
      if (text.at(-1)?.signal?.aborted) return
      const next = answers.shift()
      // Chooses a line of a list by its place, and shows the whole list.
      if (typeof next === 'number') {
        shown.push(...text[1].map(({ label, description }) => label + '\\n' + description))
        return text[1][next]?.label
      }
      // Presses Enter without choosing.
      if (next === 'Enter') return text[1][text[2]?.initialIndex ?? 0].label
      if (next?.meanwhile) await act(next.meanwhile, session, cwd)
      for (const [from, to] of next?.moves ?? []) renameSync(from, to)
      return next?.meanwhile || next?.moves ? next.answer : next
    }
    const ui = { select: answer, confirm: answer, editor: answer, input: answer, notify: (text) => shown.push(text) }
    const ctx = { cwd, hasUI, ui, agent: { kind: agent }, sessionManager: { getSessionId: () => 'operator' } }
    try {
      if (action) results.push({ shown, details: (await act(action, session, cwd, ctx)).details })
      else if (clicks) {
        for (const reference of clicks) events.emit('omp-oversight:open', { reference, ctx })
        for (let turn = 0; turn < 5; turn++) await new Promise(setImmediate)
        results.push({ shown, sent })
      } else {
        await commands.get('oversight').handler(command, ctx)
        results.push({ shown, sent })
      }
    } catch (error) {
      results.push({ shown, error: error.message })
    }
  }
  console.log(JSON.stringify(results))
`

let home: string
let repo: string
let launcher: string
beforeEach(() => {
  launcher = 'lead'
  home = mkdtempSync(join(tmpdir(), 'oversight-command-'))
  repo = newRepository('repo')
})
afterEach(() => rmSync(home, { recursive: true, force: true }))

function newRepository(name: string) {
  const cwd = join(home, name)
  mkdirSync(cwd)
  execFileSync('git', ['init', '--quiet', '--initial-branch', 'topic'], { cwd, stdio: 'pipe' })
  addCommits(cwd)
  return cwd
}

type Step = {
  cwd?: string
  session?: string
  action?: object
  command?: string
  clicks?: string[]
  answers?: unknown[]
  agent?: string
  hasUI?: boolean
}
type Result = {
  details?: Record<string, unknown>
  shown?: string[]
  error?: string
  sent?: { content: string; options: object }
}

function play(...steps: Step[]): Result[] {
  const result = spawnSync('bun', ['--no-install', '-e', script], {
    cwd: fileURLToPath(new URL('../..', import.meta.url)),
    encoding: 'utf8',
    env: {
      ...process.env,
      HOME: home,
      OMP_REVIEW_LOOP: '0',
      OMP_REVIEW_LOOP_DIR: '',
      OMP_REVIEW_COORDINATOR_SESSION: launcher,
      TEST_ENTRY: fileURLToPath(new URL('./index.ts', import.meta.url)),
      TEST_STEPS: JSON.stringify(steps.map((step) => ({ cwd: repo, ...step }))),
    },
  })
  expect(result.status, result.stderr).toBe(0)
  return JSON.parse(result.stdout)
}

const review = (n: number, answers?: number[]) => ({
  action: {
    kind: 'review',
    pr: 1,
    sha: commit(n),
    workstream: 'work',
    goal: 'Export',
    answers,
    applies: [],
  },
})
const refusal = (n: number, id: number) => ({
  action: {
    kind: 'verdict',
    review: id,
    sha: commit(n),
    verdict: 'refused',
    reason: 'Too slow',
    reviewers: ['Reviewer'],
    findings: [],
  },
})
const decision = (nature: string, options = {}) => ({
  action: { kind: 'decision', workstream: 'work', decision: 'Drop the export', nature, ...options },
})
const state = { action: { kind: 'state', workstream: 'work' } }

it('holds the correction until the operator answers, from any directory', () => {
  const [, , asked, held] = play(review(1, []), refusal(1, 1), decision('scope', { review: 1 }), review(2))
  expect(asked.details).toMatchObject({
    recorded: 3,
    reference: 'R001',
    waiting: [{ id: 3, nature: 'scope', review: 1, operatorCommand: '/oversight R001' }],
  })
  expect(held.error).toContain('Decision 3 (R001) waits for the operator, as it is about: scope')

  const [cancelled, answered, read, open] = play(
    { command: 'R001', cwd: home },
    { command: 'R001', cwd: home, answers: ['Send back', 'Keep the CSV export'] },
    state,
    review(2),
  )
  expect(cancelled).toEqual({ shown: [expect.stringContaining('R001 · scope · work\nPR 1, refusal 1: Too slow')] })
  expect(answered.shown?.[0]).toContain(`Decision: Drop the export\nRecorded from: ${repo}`)
  expect(read.details).toMatchObject({
    waiting: [],
    decisions: [{ id: 3, ruling: { ruling: 'returned', instruction: 'Keep the CSV export' } }],
  })
  // The answer opens the next review, whose statement gives it; it gives no verdict.
  expect(open.details).toMatchObject({
    review: { pr: 1, failureCount: 0, statement: expect.stringContaining('returned: Keep the CSV export') },
  })
})

it('opens a decision clicked in another extension like the command does, and only the last one clicked', () => {
  play(review(1, []), refusal(1, 1), decision('scope', { review: 1 }), decision('risk', { review: 1 }))
  const [clicked, listed, unknown] = play(
    { clicks: ['R001', 'R002'], answers: ['Accept'] },
    { clicks: ['history'], answers: [0, 'Refuse'] },
    { clicks: ['R009'] },
  )
  expect(clicked.sent?.options).toEqual({ deliverAs: 'nextTurn', triggerTurn: true })
  expect(clicked.sent?.content).toContain('Operator answer to R002, accepted')
  expect(listed.shown?.[0]).toContain('Decisions that wait for you: 1')
  expect(listed.sent?.content).toContain('Operator answer to R001, refused')
  expect(unknown).toEqual({ shown: ['R009 is not a decision of this machine'] })
})

it('wakes the session of the command to tell each agent concerned the answer, and only once it is recorded', () => {
  play(review(1, []), refusal(1, 1), decision('scope', { review: 1 }))
  const [cancelled, answered, replaced] = play(
    { command: 'R001' },
    { command: '', answers: [0, 'Accept on a condition', 'Keep the CSV export'] },
    { command: 'replace 1', answers: ['lead 2', true] },
  )
  expect(cancelled.sent).toBeUndefined()
  // Without these options, an idle session would do nothing.
  expect(answered.sent?.options).toEqual({ deliverAs: 'nextTurn', triggerTurn: true })
  expect(answered.sent?.content).toContain(
    'Operator answer to R001, accepted on this condition: Keep the CSV export\nDecision, from session worker in work: Drop the export\nPR 1: author worker, orchestrator lead\nThis is session operator.',
  )
  expect(replaced.sent?.content).toContain('The operator gave the direction of PR 1 to session lead 2\n')
  expect(replaced.sent?.content).toContain('Author: session worker\nOrchestrator: session lead 2\n')
})

it('records nothing when the decision changes while it is shown', () => {
  const withdrawal = { kind: 'invalidation', decision: 1, reason: 'Better idea' }
  const [, raced, read, reopened] = play(
    decision('risk'),
    { command: 'R001', answers: [{ meanwhile: withdrawal, answer: 'Accept' }] },
    state,
    { command: 'R001', answers: ['Accept'] },
  )
  expect(raced.error).toBe('R001 changed while it was shown. Nothing was recorded. Open it again')
  expect(read.details).toMatchObject({ decisions: [{ id: 1, invalid: 'Better idea' }] })
  expect(read.details?.decisions).not.toMatchObject([{ ruling: expect.anything() }])
  expect(reopened.shown).toEqual([expect.stringContaining('Withdrawn: Better idea')])
})

it('numbers decisions across the repositories of the machine and never reuses a number', () => {
  const other = newRepository('other')
  const references = play(
    decision('technical'),
    { ...decision('scope'), cwd: other },
    // Refused, so it takes no number.
    decision('scope', { review: 9 }),
    decision('technical'),
  ).map(({ details }) => details?.reference)
  expect(references).toEqual(['R001', 'R002', undefined, 'R003'])
  const [second, unknown] = play({ command: 'R002' }, { command: 'R004' })
  expect(second.shown?.[0]).toContain(`Recorded from: ${other}`)
  expect(unknown.error).toBe('R004 is not a decision of this machine')
  // Losing a journal gives none of its numbers back.
  rmSync(join(repo, '.git', 'omp-oversight'))
  expect(play(decision('technical'))[0].details?.reference).toBe('R004')
})

it('records nothing when another repository takes the path of the one shown', () => {
  const other = newRepository('other')
  const away = join(home, 'away')
  const moves = [
    [repo, away],
    [other, repo],
  ]
  const [, , replaced, taken, shown] = play(
    review(1, []),
    { ...review(1, []), cwd: other },
    { command: 'replace 1', answers: ['lead 2', { moves, answer: true }] },
    state,
    { ...state, cwd: away },
  )
  expect(replaced.shown?.[1]).toContain(`Repository: ${repo}`)
  expect(replaced.error).toBe(`Another repository took ${repo} while the PR was shown. Nothing was recorded`)
  for (const { details } of [taken, shown]) {
    expect(details).toMatchObject({ reviews: [{ pr: 1, orchestrator: 'lead' }] })
  }
})

it('lets the operator replace the orchestrator, by default with the session of the command', () => {
  const [, named, first, here, second, again] = play(
    review(1, []),
    { command: 'replace 1', answers: ['lead 2', true] },
    state,
    { command: `replace #1 ${repo}`, cwd: home, answers: ['', true] },
    state,
    { command: 'replace 1', answers: ['', true] },
  )
  expect([named, here].map(({ error }) => error)).toEqual([undefined, undefined])
  expect(named.shown?.[1]).toContain('Author: session worker\nOrchestrator: session lead')
  expect(first.details).toMatchObject({ reviews: [{ orchestrator: 'lead 2' }] })
  expect(second.details).toMatchObject({ reviews: [{ orchestrator: 'operator' }] })
  expect(again.error).toBe('PR 1 already has session operator as orchestrator')
})

it('takes nothing from an agent, a session without interface, a cancelled dialog or an empty text', () => {
  const results = play(
    decision('scope'),
    { command: 'R001', agent: 'sub', answers: ['Accept'] },
    { command: 'R001', hasUI: false, answers: ['Accept'] },
    { action: { kind: 'ruling', decision: 1, ruling: 'accepted' } },
    { action: { kind: 'appointment', pr: 1, orchestrator: 'worker' } },
    { command: 'R001', answers: ['Send back', '  '] },
    { command: 'R001', answers: ['Accept on a condition', '  '] },
    { command: 'approve 1' },
    state,
  )
  expect(results.slice(1, 3).map(({ error }) => error)).toEqual(Array(2).fill('Only the operator can use this command'))
  for (const { error } of results.slice(3, 5)) expect(error).toBeDefined()
  expect(results.slice(5, 7).map(({ sent }) => sent)).toEqual([undefined, undefined])
  expect(results[7].error).toContain('Use /oversight alone')
  expect(results[8].details).toMatchObject({ waiting: [{ id: 1 }] })
})

const relay = (answer: object, options: Step = {}) => ({
  action: { kind: 'relay', reference: 'R001', answer },
  session: 'lead',
  ...options,
})

const waits = (reference: string) => `${reference} waits for your answer: /oversight ${reference}`
const stepBack = (nature: string, stepBack = 'diagnosis') => ({
  action: { kind: 'step-back', review: 1, stepBack, finding: 'Slow', decision: 'Cache', nature, check: 'Time it' },
})

it('leaves the decisions of a launched worker to its orchestrator, and still lists them', () => {
  const [asked, , listed] = play(decision('scope'), review(1, []), { command: '', answers: [-1] })
  expect(asked.shown).toEqual([])
  expect(listed.shown?.[1]).toContain('R001')
  // Restored without its launcher, the worker still has the orchestrator recorded on its PR.
  launcher = ''
  const [restored, directed, , alone] = play(
    decision('scope'),
    { ...decision('scope'), session: 'lead' },
    // Another author of the same workstream, without an orchestrator, presents its own.
    { ...review(1, []), action: { ...review(1, []).action, pr: 2 }, session: 'alone' },
    { ...decision('scope'), session: 'alone' },
  )
  expect(restored.shown).toEqual([])
  expect(directed.shown).toEqual([waits('R003')])
  expect(alone.shown).toEqual([waits('R004')])
})

it('tells the operator once about each decision that starts to wait, in the session that recorded it', () => {
  launcher = ''
  const opinion = { kind: 'opinion', review: 1, finding: 'A', recommendation: 'B', objections: 'C' }
  const answer = { kind: 'answer', opinion: 7, answer: 'Accepted', decision: 'Drop it', nature: 'scope', check: 'None' }
  const results = play(
    review(1, []),
    refusal(1, 1),
    stepBack('criteria'),
    { ...stepBack('technical', 'assessment'), session: 'other' },
    stepBack('technical', 'assessment'),
    decision('technical'),
    decision('risk'),
    { action: opinion, session: 'adviser' },
    { action: answer },
    state,
  )
  expect(results[3].error).toBeDefined()
  expect(results.map(({ shown }) => shown)).toEqual([
    [],
    [],
    [waits('R001')],
    [],
    [],
    [],
    [waits('R004')],
    [],
    [waits('R005')],
    [],
  ])
})

it('tells the operator about a contested decision, in the session that contested it', () => {
  launcher = ''
  // The first one is contested again: it already waits.
  const opinion = { kind: 'opinion', review: 1, finding: 'A', recommendation: 'B', objections: 'C', contests: [2, 4] }
  const results = play(
    review(1, []),
    decision('technical'),
    decision('technical'),
    decision('technical'),
    { action: { ...refusal(1, 1).action, contests: [2, 3] } },
    { action: opinion, session: 'adviser' },
  )
  expect(results.filter(({ error }) => error)).toEqual([])
  expect(results.map(({ shown }) => shown)).toEqual([[], [], [], [], [waits('R001'), waits('R002')], [waits('R003')]])
})

it('records a waiting decision without an interface, with the same result', () => {
  launcher = ''
  const [seen] = play(decision('scope'))
  rmSync(home, { recursive: true })
  mkdirSync(home)
  newRepository('repo')
  const [unseen] = play({ ...decision('scope'), hasUI: false })
  expect(unseen).toEqual({ details: seen.details, shown: [] })
  expect(unseen.details).toMatchObject({ waiting: [{ reference: 'R001', operatorCommand: '/oversight R001' }] })
})

it('records the answer that the operator wrote to an agent, only once they confirm it', () => {
  const instruction = 'Keep the CSV export'
  const returned = { ruling: 'returned', instruction }
  const [, entered, cancelled, waiting, relayed, read] = play(
    decision('scope'),
    relay(returned, { answers: ['Enter'] }),
    relay(returned),
    state,
    relay(returned, { cwd: home, answers: ['Record it'] }),
    state,
  )
  for (const { error } of [entered, cancelled]) {
    expect(error).toBe('The operator did not confirm the answer to R001. Nothing was recorded')
  }
  expect(waiting.details).toMatchObject({ waiting: [{ reference: 'R001' }] })
  expect(relayed.shown?.[0]).toContain('R001 · scope · work')
  expect(relayed.shown?.[0]).toContain(`Your answer, as the agent understood it: Send back: ${instruction}`)
  // The turn of the agent goes on, so the result tells it what to pass on.
  expect(relayed.details).toMatchObject({
    session: 'lead',
    waiting: [],
    message: expect.stringContaining(`Operator answer to R001, returned: ${instruction}\n`),
  })
  expect(read.details).toMatchObject({ waiting: [], decisions: [{ ruling: returned }] })
})

it('relays nothing without the operator, about another text, or on a decision no longer proposed', () => {
  const accepted = { ruling: 'accepted' }
  const answers = ['Record it']
  const withdrawal = { kind: 'invalidation', decision: 1, reason: 'Better idea' }
  const [, sub, headless, unknown, silent, waiting, raced, withdrawn] = play(
    decision('risk'),
    relay(accepted, { agent: 'sub', answers }),
    relay(accepted, { hasUI: false, answers }),
    { action: { kind: 'relay', reference: 'R009', answer: accepted }, answers },
    // Sent back without saying what to propose instead.
    relay({ ruling: 'returned' }, { answers }),
    state,
    relay(accepted, { session: 'worker', answers: [{ meanwhile: withdrawal, answer: 'Record it' }] }),
    relay(accepted, { answers }),
  )
  for (const { error } of [sub, headless]) expect(error).toContain('Give them /oversight R001')
  expect(unknown.error).toBe('R009 is not a decision of this machine')
  expect(silent.error).toBeDefined()
  expect(waiting.details).toMatchObject({ waiting: [{ id: 1 }] })
  expect(raced.error).toBe('R001 changed while it was shown. Nothing was recorded. Open it again')
  expect(withdrawn.error).toBe('R001 is no longer proposed: Better idea')
})

const stateFiles = () => {
  const directory = join(home, '.local/state/omp-oversight')
  return readdirSync(directory).map((name) => [name, readFileSync(join(directory, name), 'hex')])
}

const journal = (cwd: string) =>
  join(home, '.local/state/omp-oversight', `${readFileSync(join(cwd, '.git/omp-oversight'), 'utf8').trim()}.sqlite`)

/** Kills a writer in the middle of a transaction, once SQLite has already changed the file. */
function interruptWrite(file: string) {
  const writer = `
    import { Database } from 'bun:sqlite'
    const db = new Database(process.env.TEST_FILE)
    db.run('PRAGMA cache_size = 2')
    db.run('BEGIN IMMEDIATE')
    db.run('CREATE TABLE unfinished (text TEXT)')
    for (let i = 0; i < 200; i++) db.run('INSERT INTO unfinished VALUES (?)', ['x'.repeat(3000)])
    process.kill(process.pid, 'SIGKILL')
  `
  const { signal } = spawnSync('bun', ['-e', writer], { cwd: home, env: { ...process.env, TEST_FILE: file } })
  expect(signal).toBe('SIGKILL')
  expect(existsSync(`${file}-journal`)).toBe(true)
}

it('writes nothing in a view after an interrupted write, and says how to repair the journal', () => {
  const other = newRepository('other')
  play(review(1, []), decision('scope'), { ...decision('risk'), cwd: other })
  interruptWrite(journal(repo))
  const before = stateFiles()
  const [listed, past] = play({ command: '', answers: [-1] }, { command: '1' })
  const advice = /If a write was interrupted, have an agent read the state with oversight in this clone/
  expect(listed.shown).toEqual([
    'Decisions that wait for you: 1\nIncomplete list. Unreadable journals: 1',
    expect.stringMatching(advice),
    expect.stringContaining(`R002 · ${other}`),
  ])
  expect(listed.shown?.[1]).toContain(`Unreadable journal: ${journal(repo)}\nRepository: ${repo}`)
  expect(past.error).toMatch(advice)
  expect(past.error).toContain(journal(repo))
  expect(stateFiles()).toEqual(before)

  const [, repaired, history] = play(state, { command: '', answers: [-1] }, { command: '1' })
  expect(repaired.shown).toEqual([
    'Decisions that wait for you: 2',
    expect.stringContaining('R001'),
    expect.stringContaining('R002'),
  ])
  expect(history.shown?.[0]).toContain('R001, scope: Drop the export')
})

it('says that nothing can be listed when the registry of numbers is unreadable', () => {
  play(decision('scope'))
  interruptWrite(join(home, '.local/state/omp-oversight/decisions.sqlite'))
  const before = stateFiles()
  const [listed] = play({ command: '' })
  expect(listed.error).toMatch(/^The waiting decisions cannot be listed\. .*decisions\.sqlite.*by its number/)
  expect(listed.shown).toEqual([])
  expect(stateFiles()).toEqual(before)

  const [opened, repaired] = play({ command: 'R001' }, { command: '', answers: [-1] })
  expect(opened.shown?.[0]).toContain('Decision: Drop the export')
  expect(repaired.shown?.[0]).toBe('Decisions that wait for you: 1')
})

it('lists the decisions that wait in every clone, and opens the one chosen', () => {
  const other = newRepository('other')
  play(
    review(1, []),
    refusal(1, 1),
    decision('scope', { review: 1 }),
    decision('technical'),
    { ...decision('risk'), cwd: other },
    { ...review(1, []), cwd: other },
  )
  const before = stateFiles()
  const [listed] = play({ command: '', cwd: home, answers: [1] })
  expect(listed.shown).toEqual([
    'Decisions that wait for you: 2',
    `R001 · ${repo} · PR 1\nscope: Drop the export`,
    `R003 · ${other} · PR 1\nrisk: Drop the export`,
    expect.stringContaining('R003 · risk · work'),
  ])
  expect(stateFiles()).toEqual(before)

  const [, after] = play({ command: '', answers: [0, 'Accept'] }, { command: '', answers: [-1] })
  // The first answer picks the line, the second one rules on the decision.
  expect(after.shown?.slice(0, 2)).toEqual(['Decisions that wait for you: 1', expect.stringContaining('R003')])
})

it('reports each unreadable journal with its path and still lists the others', () => {
  const [first, second, third, interrupted] = ['first', 'second', 'third', 'interrupted'].map(newRepository)
  play(
    decision('scope'),
    { ...decision('scope'), cwd: first },
    { ...decision('scope'), cwd: second },
    { ...decision('scope'), cwd: third },
    { ...decision('scope'), cwd: interrupted },
  )
  writeFileSync(journal(first), 'not a database '.repeat(100))
  rmSync(journal(second))
  // What an interrupted first action leaves: its number, without a journal or a label.
  rmSync(journal(interrupted))
  rmSync(join(interrupted, '.git/omp-oversight'))
  const before = stateFiles()
  const [listed] = play({ command: '', answers: [0] })
  expect(listed.shown).toEqual([
    'Decisions that wait for you: 2\nIncomplete list. Unreadable journals: 2',
    expect.stringContaining(`Unreadable journal: ${journal(first)}\n`),
    expect.stringContaining(`Unreadable journal: ${journal(second)}\n`),
    `R001 · ${repo} · no PR yet, work\nscope: Drop the export`,
    `R004 · ${third} · no PR yet, work\nscope: Drop the export`,
    expect.stringContaining(`Repository: ${first}`),
  ])
  expect(stateFiles()).toEqual(before)
})

it('shows the history of a PR of the current or named repository, and records nothing', () => {
  play(review(1, []), refusal(1, 1))
  const before = stateFiles()
  const [here, named, unknown] = play(
    { command: '1' },
    { command: `#1 ${repo}`, cwd: home },
    { command: '2', answers: [] },
  )
  expect(here.shown?.[0]).toContain(`PR 1 · ${repo}\nAuthor: session worker\n`)
  expect(here.shown?.[0]).toContain('Review 1 (PR 1) refused: Too slow')
  expect(named).toEqual(here)
  expect(unknown.error).toBe('PR 2 has no recorded review')
  expect(stateFiles()).toEqual(before)
})

it('creates nothing when there is nothing to answer or show', () => {
  const [unknown, replaced, list, past] = play(
    { command: 'R001' },
    { command: 'replace 1' },
    { command: '' },
    { command: '1' },
  )
  expect(unknown.error).toBe('R001 is not a decision of this machine')
  expect(replaced.error).toBe(`No review is recorded in ${repo}`)
  expect(list.shown).toEqual(['No decision waits for you'])
  expect(past.error).toBe(`No review is recorded in ${repo}`)
  expect(existsSync(join(home, '.local'))).toBe(false)
})
