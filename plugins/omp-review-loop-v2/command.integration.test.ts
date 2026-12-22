import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, expect, it } from 'vitest'

// Loads the plugin with the OMP loader, then plays the steps in turn: an action of the tool, a call to `edit`, or a
// command of the operator. A command receives the given answers from its dialogs; an answer can first run an action of
// the tool, as an agent working while the dialog is open.
const script = `
  import { renameSync } from 'node:fs'
  import { loadExtensions } from '@oh-my-pi/pi-coding-agent/extensibility/extensions/loader'
  const { extensions, errors } = await loadExtensions([process.env.TEST_ENTRY], process.env.HOME)
  if (errors.length > 0) throw new Error(JSON.stringify(errors))
  const [{ tools, commands, handlers }] = extensions
  const act = (action, session, cwd) =>
    tools.get('review_loop_v2').definition.execute('id', { action }, undefined, undefined, { cwd, agent: { id: 'Main' }, sessionManager: { getSessionId: () => session } })
  const results = []
  for (const { cwd, session = 'worker', action, command, answers = [], agent = 'main', hasUI = true } of JSON.parse(process.env.TEST_STEPS)) {
    const shown = []
    const answer = async (...text) => {
      shown.push(text.filter((part) => typeof part === 'string').join('\\n'))
      const next = answers.shift()
      if (next?.meanwhile) await act(next.meanwhile, session, cwd)
      for (const [from, to] of next?.moves ?? []) renameSync(from, to)
      return next?.meanwhile || next?.moves ? next.answer : next
    }
    const ui = { select: answer, confirm: answer, editor: answer, input: answer, notify: (text) => shown.push(text) }
    const ctx = { cwd, hasUI, ui, agent: { kind: agent }, sessionManager: { getSessionId: () => 'operator' } }
    try {
      if (action) results.push({ details: (await act(action, session, cwd)).details })
      else if (command) results.push({ shown, done: await commands.get('review-loop-v2').handler(command, ctx) })
      else results.push({ blocked: (await handlers.get('tool_call')[0]({ toolName: 'edit', input: {} }, { cwd }))?.reason })
    } catch (error) {
      results.push({ shown, error: error.message })
    }
  }
  console.log(JSON.stringify(results))
`

let home: string
let repo: string
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'review-loop-v2-command-'))
  repo = newRepository('repo')
})
afterEach(() => rmSync(home, { recursive: true, force: true }))

function newRepository(name: string) {
  const cwd = join(home, name)
  mkdirSync(cwd)
  execFileSync('git', ['init', '--quiet', '--initial-branch', 'topic'], { cwd, stdio: 'pipe' })
  return cwd
}

type Step = {
  cwd?: string
  session?: string
  action?: object
  command?: string
  answers?: unknown[]
  agent?: string
  hasUI?: boolean
}
type Result = { details?: Record<string, unknown>; shown?: string[]; error?: string; blocked?: string }

function play(...steps: Step[]): Result[] {
  const result = spawnSync('bun', ['--no-install', '-e', script], {
    cwd: fileURLToPath(new URL('../..', import.meta.url)),
    encoding: 'utf8',
    env: {
      ...process.env,
      HOME: home,
      OMP_REVIEW_LOOP: '0',
      OMP_REVIEW_COORDINATOR_SESSION: 'lead',
      TEST_ENTRY: fileURLToPath(new URL('./index.ts', import.meta.url)),
      TEST_STEPS: JSON.stringify(steps.map((step) => ({ cwd: repo, ...step }))),
    },
  })
  expect(result.status, result.stderr).toBe(0)
  return JSON.parse(result.stdout)
}

const commit = (n: number) => String(n).padStart(40, '0')
const review = (n: number, answers?: number[]) => ({
  action: {
    kind: 'review',
    pr: 1,
    sha: commit(n),
    tier: 'M',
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
    waiting: [{ id: 3, nature: 'scope', review: 1, operatorCommand: '/review-loop-v2 R001' }],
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
  // The answer opens the next review; it gives no verdict.
  expect(open.details).toMatchObject({ pending: [{ pr: 1, failureCount: 0 }] })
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
  rmSync(join(repo, '.git', 'omp-review-loop-v2'))
  expect(play(decision('technical'))[0].details?.reference).toBe('R004')
})

it('lets the operator hold a PR, read-only branch included, instruct it and resume it', () => {
  const [, asked, blocked, instructed, , refused, resumed, free, open] = play(
    review(1, []),
    { command: 'hold 1', answers: ['Wait for the demo'] },
    {},
    { command: `instruct #1 ${repo}`, cwd: home, answers: ['Reuse the parser'] },
    refusal(1, 1),
    review(2),
    { command: 'resume 1', answers: [true] },
    {},
    review(2),
  )
  expect(asked.shown?.[0]).toContain('Author: session worker\nOrchestrator: session lead')
  expect(blocked.blocked).toContain('Branch topic is read-only, so edit is blocked. Now the operator holds PR 1')
  expect(instructed.error).toBeUndefined()
  expect(refused.error).toContain('with /review-loop-v2 resume 1. Reason: Wait for the demo')
  expect(resumed.error).toBeUndefined()
  expect(free).toEqual({})
  expect(open.details).toMatchObject({ pending: [{ operatorInstructions: ['Reuse the parser'] }] })
})

it('records nothing when another repository takes the path of the one shown', () => {
  const other = newRepository('other')
  const away = join(home, 'away')
  const moves = [
    [repo, away],
    [other, repo],
  ]
  const [, , held, taken, shown] = play(
    review(1, []),
    { ...review(1, []), cwd: other },
    { command: 'hold 1', answers: [{ moves, answer: 'Wait' }] },
    state,
    { ...state, cwd: away },
  )
  expect(held.shown?.[0]).toContain(`Repository: ${repo}`)
  expect(held.error).toBe(`Another repository took ${repo} while the PR was shown. Nothing was recorded`)
  for (const { details } of [taken, shown]) {
    expect(details).toMatchObject({ pending: [{ pr: 1 }] })
    expect(details?.pending).not.toMatchObject([{ heldByOperator: expect.anything() }])
  }
})

it('lets the operator replace or remove the orchestrator', () => {
  const [, named, first, here, second, removed, third, again] = play(
    review(1, []),
    { command: 'replace 1', answers: ['lead 2', true] },
    state,
    { command: 'replace 1', answers: ['', true] },
    state,
    { command: 'remove 1', answers: [true] },
    state,
    { command: 'remove 1', answers: [true] },
  )
  expect([named, here, removed].map(({ error }) => error)).toEqual([undefined, undefined, undefined])
  expect(first.details).toMatchObject({ pending: [{ orchestrator: 'lead 2' }] })
  expect(second.details).toMatchObject({ pending: [{ orchestrator: 'operator' }] })
  expect(third.details?.pending).not.toMatchObject([{ orchestrator: expect.anything() }])
  expect(again.error).toBe('PR 1 has no orchestrator')
})

it('takes nothing from an agent, a session without interface, a cancelled dialog or an empty text', () => {
  const results = play(
    decision('scope'),
    { command: 'R001', agent: 'sub', answers: ['Accept'] },
    { command: 'R001', hasUI: false, answers: ['Accept'] },
    { action: { kind: 'ruling', decision: 1, ruling: 'accepted' } },
    { action: { kind: 'intervention', pr: 1, act: 'resume', text: 'Go' } },
    { command: 'R001', answers: ['Send back', '  '] },
    { command: 'approve 1' },
    state,
  )
  expect(results.slice(1, 3).map(({ error }) => error)).toEqual(Array(2).fill('Only the operator can use this command'))
  for (const { error } of results.slice(3, 5)) expect(error).toBeDefined()
  expect(results[6].error).toContain('Use /review-loop-v2 R001')
  expect(results[7].details).toMatchObject({ waiting: [{ id: 1 }] })
})

it('creates nothing when there is nothing to answer', () => {
  const [unknown, hold] = play({ command: 'R001' }, { command: 'hold 1' })
  expect(unknown.error).toBe('R001 is not a decision of this machine')
  expect(hold.error).toBe(`No review is recorded in ${repo}`)
  expect(existsSync(join(home, '.local'))).toBe(false)
})
