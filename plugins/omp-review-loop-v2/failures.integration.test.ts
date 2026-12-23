import { execFileSync, spawnSync } from 'node:child_process'
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { addCommits, commit } from './commits-test-fixture.ts'

// Failures that identity by path, by GitHub repository or by checkout caused in the current plugin, played with both
// plugins present: a copy of the current one, disabled in the session as the README asks, and this one.
const project = fileURLToPath(new URL('../..', import.meta.url))

let root: string
let plugin: string
let current: string
let repo: string
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'review-loop-v2-failures-')))
  plugin = join(root, 'plugins', 'omp-review-loop')
  current = join(root, '.local', 'state', 'omp-review-loop')
  cpSync(join(project, 'plugins', 'omp-review-loop'), plugin, { recursive: true })
  symlinkSync(join(project, 'node_modules'), join(root, 'node_modules'))
  repo = init('repo')
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], {
    cwd,
    encoding: 'utf8',
    stdio: 'pipe',
  }).trim()
const head = (cwd: string) => git(cwd, 'rev-parse', 'HEAD')

function init(name: string) {
  const cwd = join(root, name)
  mkdirSync(cwd)
  git(cwd, 'init', '--quiet', '--initial-branch', 'main')
  // The message makes the commit differ from those of the other repositories.
  git(cwd, 'commit', '--quiet', '--allow-empty', '-m', `first of ${name}`)
  addCommits(cwd)
  return cwd
}

function bun(code: string, call: object, extra: NodeJS.ProcessEnv = {}) {
  const result = spawnSync('bun', ['--no-install', '-e', code], {
    cwd: project,
    encoding: 'utf8',
    env: {
      ...process.env,
      HOME: root,
      OMP_REVIEW_LOOP: '0',
      OMP_REVIEW_LOOP_DIR: '',
      OMP_REVIEW_COORDINATOR_SESSION: '',
      TEST_CALL: JSON.stringify(call),
      ...extra,
    },
  })
  expect(result.status, result.stderr).toBe(0)
  return JSON.parse(result.stdout)
}

const contents = (directory: string) =>
  existsSync(directory)
    ? readdirSync(directory, { recursive: true, encoding: 'utf8' })
        .sort()
        .map((file) => {
          const path = join(directory, file)
          const stat = statSync(path)
          return [file, stat.mtimeMs, stat.isFile() ? readFileSync(path, 'base64') : 'directory']
        })
    : []

type Step = { cwd?: string; session?: string; action?: object; command?: string; answers?: unknown[] }
type Result = { details?: Record<string, unknown>; error?: string }

/**
 * Plays actions of the tool and commands of the operator in a new process, as after a restart, with both plugins
 * loaded. No file of the current plugin may change, neither its code nor its journals.
 */
function play(steps: Step[], extra?: NodeJS.ProcessEnv): Result[] {
  const before = [contents(plugin), contents(current)]
  const { registered, results } = bun(
    `
      import { loadExtensions } from '@oh-my-pi/pi-coding-agent/extensibility/extensions/loader'
      const { entries, steps } = JSON.parse(process.env.TEST_CALL)
      const { extensions, errors } = await loadExtensions(entries, process.env.HOME)
      if (errors.length > 0) throw new Error(JSON.stringify(errors))
      const { tools, commands } = extensions[1]
      const results = []
      for (const { cwd, session = 'author', action, command, answers = [] } of steps) {
        const answer = () => answers.shift()
        const ui = { confirm: answer, input: answer, editor: answer, select: answer, notify() {} }
        const sessionManager = { getSessionId: () => session }
        const ctx = { cwd, hasUI: true, ui, agent: { id: 'Main', kind: 'main' }, sessionManager }
        try {
          if (command) results.push({ done: await commands.get('review-loop-v2').handler(command, ctx) })
          else results.push({ details: (await tools.get('review_loop_v2').definition.execute('id', { action }, undefined, undefined, ctx)).details })
        } catch (error) {
          results.push({ error: error.message })
        }
      }
      console.log(JSON.stringify({ registered: extensions.map(({ tools }) => [...tools.keys()]), results }))
    `,
    {
      entries: [join(plugin, 'index.ts'), fileURLToPath(new URL('./index.ts', import.meta.url))],
      steps: steps.map((step) => ({ cwd: repo, ...step })),
    },
    extra,
  )
  expect(registered).toEqual([[], ['review_loop_v2']])
  expect([contents(plugin), contents(current)]).toEqual(before)
  return results
}

/** Records events with the current plugin itself, at the path of `cwd`. */
const record = (cwd: string, events: object[]) =>
  bun(
    `
      const { module, repo, events } = JSON.parse(process.env.TEST_CALL)
      const { openJournal } = await import(module)
      const journal = openJournal(repo)
      for (const event of events) journal.append(journal.lastId(), 'tree', event)
      journal.close()
      console.log('true')
    `,
    { module: join(plugin, 'journal.ts'), repo: join(cwd, '.git'), events },
  )

const review = (n: number, options: object = {}) => ({
  action: {
    kind: 'review',
    pr: 1,
    sha: commit(n),
    tier: 'M',
    workstream: 'work',
    goal: 'Goal',
    applies: [],
    ...options,
  },
})
const refusal = (n: number, id: number) => ({
  action: {
    kind: 'verdict',
    review: id,
    sha: commit(n),
    verdict: 'refused',
    reason: 'Because',
    reviewers: ['Critic'],
    findings: [],
  },
})
const stepBack = (id: number, kind: string) => ({
  action: {
    kind: 'step-back',
    review: id,
    stepBack: kind,
    finding: 'A',
    decision: 'B',
    nature: 'technical',
    check: 'C',
  },
})
const state = { action: { kind: 'state' } }
const errors = (results: Result[]) => results.map(({ error }) => error)

it('keeps the reviews of a clone when its GitHub name changes, and gives none to the repository that takes the name', () => {
  const [name, renamed] = ['https://github.com/example/product.git', 'https://github.com/example/renamed.git']
  // Any call to GitHub would leave a file.
  const bin = join(root, 'bin')
  mkdirSync(bin)
  writeFileSync(join(bin, 'gh'), '#!/bin/sh\ntouch "$0.called"\n', { mode: 0o755 })
  const path = { PATH: `${bin}:${process.env.PATH}` }

  git(repo, 'remote', 'add', 'origin', name)
  expect(errors(play([review(1, { answers: [] }), refusal(1, 1)], path))).toEqual([undefined, undefined])
  git(repo, 'remote', 'set-url', 'origin', renamed)
  const newcomer = init('newcomer')
  git(newcomer, 'remote', 'add', 'origin', name)

  const [kept, empty, opened] = play(
    [state, { ...state, cwd: newcomer }, { ...review(2, { answers: [] }), cwd: newcomer }],
    path,
  )
  expect(kept.details).toMatchObject({ unanswered: [{ id: 1, pr: 1 }] })
  expect(empty.details).toMatchObject({ pending: [], unanswered: [] })
  expect(opened.details).toMatchObject({ pending: [{ id: 1, pr: 1, statement: 'PR 1 answers no refusal' }] })
  expect(existsSync(join(bin, 'gh.called'))).toBe(false)
})

it('follows a PR reviewed from two worktrees, then from a third one once both are gone', () => {
  const [one, two] = [join(root, 'one'), join(root, 'two')]
  git(repo, 'worktree', 'add', '--quiet', '-b', 'topic', one)
  git(repo, 'worktree', 'add', '--quiet', '--detach', two)
  const [, second, closed, corrected, failed] = play([
    { ...review(1, { answers: [] }), cwd: one },
    { ...review(2), cwd: two },
    { ...refusal(1, 1), cwd: two },
    { ...review(2), cwd: two },
    { ...refusal(2, 3), cwd: one },
  ])
  expect(second.error).toContain('PR 1 already has a pending review')
  expect(errors([closed, corrected])).toEqual([undefined, undefined])
  expect(failed.details).toMatchObject({ pending: [], unanswered: [{ id: 3, failureCount: 1 }] })

  for (const tree of [one, two]) git(repo, 'worktree', 'remove', tree)
  const three = join(root, 'three')
  git(repo, 'worktree', 'add', '--quiet', three, 'topic')
  const third = [review(3), stepBack(3, 'diagnosis'), review(3)].map((step) => ({ ...step, cwd: three }))
  const [read, held, recorded, open] = play([state, ...third])
  expect([one, two].filter(existsSync)).toEqual([])
  expect(read.details).toMatchObject({ pending: [], unanswered: [{ id: 3, pr: 1, failureCount: 1 }] })
  expect(held.error).toContain('Missing: on refusal 3, a diagnosis')
  expect(recorded.error).toBeUndefined()
  expect(open.details).toMatchObject({ pending: [{ pr: 1, statement: 'PR 1 answers refusals 3' }] })
})

it('starts without history in an unlabelled clone moved before its first review here, and leaves its former path to the next one', () => {
  record(repo, [
    { kind: 'begin', stream: 'work', pr: 1, sha: head(repo), tier: 'M' },
    { kind: 'verdict', review: 1, verdict: 'block', findings: [] },
  ])
  // Some versions of the current plugin write it.
  rmSync(join(repo, '.git', 'omp-review-loop-journal'), { force: true })
  const moved = join(root, 'moved')
  renameSync(repo, moved)
  renameSync(init('newcomer'), repo)
  const [first, taken, unseen] = play([
    { ...review(1, { answers: [] }), cwd: moved },
    state,
    { ...review(1, { answers: [], sha: head(repo) }) },
  ])
  expect(first.details).toMatchObject({ pending: [{ pr: 1, statement: 'PR 1 answers no refusal' }] })
  expect(taken.details).toMatchObject({ pending: [], unfinishedInCurrentPlugin: [] })
  expect(unseen.error).toBeUndefined()
})

it.each([
  ['approve', []],
  ['block', [{ pr: 1, reason: 'refused' }]],
])('reads the verdict (%s) after an old receipt whose decision has no recorded arbitration', (verdict, unfinished) => {
  const [first, second, next] = ['first', 'second', 'third'].map((message) =>
    git(repo, 'commit-tree', 'HEAD^{tree}', '-p', 'HEAD', '-m', message),
  )
  // The current plugin plays every event itself, except the two that it no longer writes this way: a decision without
  // its arbitration, then the review that applies it, its receipt. It then reads the whole journal again.
  const { held, settled } = bun(
    `
      const { loop, journal, compare, repo, shas: [first, second, next], verdict } = JSON.parse(process.env.TEST_CALL)
      const { ReviewLoop, pendingReviews } = await import(loop)
      const { openJournal } = await import(journal)
      const comparison = await import(compare)
      const entries = openJournal(repo)
      const autonomy = { id: 5, standalone: false }
      const launch = { pid: 7, session: 'launch' }
      const newLoop = () => new ReviewLoop(entries, 'tree', () => ({ id: 100, target: launch, autonomy: 5 }))
      const match = (current, history) => comparison.compare(current, history, async () => [])
      const begin = { kind: 'begin', stream: 'work', pr: 1, tier: 'M', budget: 'bounded', launch, autonomy }
      const findings = [{ invariant: 'One charge per purchase', surface: 'checkout', mechanism: 'duplicate insert' }]
      const current = newLoop()
      let review
      for (const sha of [first, second]) {
        ;({ review } = await current.run({ ...begin, sha }, match))
        await current.run({ kind: 'verdict', review, sha, verdict: 'block', findings }, match)
      }
      const decision = { kind: 'technical', problem: 'A', action: 'B', cost: 'C', check: 'D' }
      const { id: appliedDecision } = entries.append(entries.lastId(), 'tree', { kind: 'decision', review, decision })
      const held = pendingReviews(entries.read())
      const receipt = entries.append(entries.lastId(), 'tree', { ...begin, sha: next, appliedDecision })
      const last = { kind: 'verdict', review: receipt.id, sha: next, verdict, findings: verdict === 'block' ? findings : [] }
      await newLoop().run(last, match)
      const settled = pendingReviews(entries.read())
      entries.close()
      console.log(JSON.stringify({ held, settled }))
    `,
    {
      loop: join(plugin, 'loop.ts'),
      journal: join(plugin, 'journal.ts'),
      compare: join(plugin, 'compare.ts'),
      repo: join(repo, '.git'),
      shas: [first, second, next],
      verdict,
    },
  )
  // Without its arbitration, the decision would wait for the operator. The receipt proves that it was applied.
  expect(held).toMatchObject([{ pr: 1, authority: 'operator' }])
  expect(settled).toEqual([])

  const [read, opened] = play([state, review(1, { answers: [] })])
  expect(read.details).toMatchObject({ waiting: [], unfinishedInCurrentPlugin: unfinished })
  if (verdict === 'approve') expect(opened.error).toBeUndefined()
  else expect(opened.error).toContain(`its last verdict is a refusal, of commit ${next}`)
})

/** Two failed corrections by a launched worker: the assessment is due from its orchestrator. */
function awaitAssessment() {
  const steps = [
    ...[review(1, { answers: [] }), refusal(1, 1), review(2), refusal(2, 3)],
    ...[stepBack(3, 'diagnosis'), review(3), refusal(3, 6)],
  ]
  const results = play(
    steps.map((step) => ({ ...step, session: 'worker' })),
    { OMP_REVIEW_COORDINATOR_SESSION: 'lead' },
  )
  expect(errors(results)).toEqual(steps.map(() => undefined))
}
const assessment = stepBack(6, 'assessment')

it('gives a restored orchestrator its role back, without declaring anything', () => {
  awaitAssessment()
  const lead = { session: 'lead' }
  expect(errors(play([{ action: { kind: 'stop', pr: 1, reason: 'Wait' }, ...lead }]))).toEqual([undefined])
  // Each call to play is a new process: nothing of the role lives in the session.
  const [resumed, assessed, opened] = play([
    { action: { kind: 'resume', pr: 1, reason: 'Go' }, ...lead },
    { ...assessment, ...lead },
    { ...review(4), session: 'worker' },
  ])
  expect(errors([resumed, assessed])).toEqual([undefined, undefined])
  expect(opened.details).toMatchObject({ pending: [{ author: 'worker', orchestrator: 'lead' }] })
})

it('keeps the role of a silent orchestrator until the operator replaces it', () => {
  awaitAssessment()
  const owed = 'a strategic assessment, owed by the orchestrator, session lead'
  const denied = 'Only the orchestrator of PR 1 can do this: session lead'
  const other = { session: 'other' }
  const [held, author, taken, successor] = play([
    { ...review(4), session: 'worker' },
    { ...assessment, session: 'worker' },
    // Taking over the work of the author does not give the role either.
    { action: { kind: 'takeover', pr: 1 }, ...other },
    { ...assessment, ...other },
  ])
  expect(held.error).toContain(owed)
  expect(author.error).toContain(denied)
  expect(taken.error).toBeUndefined()
  expect(successor.error).toContain(denied)

  const [replaced, assessed, opened] = play([
    { command: 'replace 1', session: 'operator', answers: ['lead 2', true] },
    { ...assessment, session: 'lead 2' },
    { ...review(4), ...other },
  ])
  expect(errors([replaced, assessed])).toEqual([undefined, undefined])
  expect(opened.details).toMatchObject({ pending: [{ author: 'other', orchestrator: 'lead 2' }] })
})
