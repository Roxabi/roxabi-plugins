import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { addCommits, commit } from './commits-test-fixture.ts'

// Loads the plugin with the OMP loader, binds it again as a subagent does, then plays the steps in turn:
// an action of the tool, or a call to any tool, whose block reason is printed for the session and the subagent.
const script = `
  import { bindPreparedExtensions, loadExtensions } from '@oh-my-pi/pi-coding-agent/extensibility/extensions/loader'
  const root = await loadExtensions([process.env.TEST_ENTRY], process.env.HOME)
  const child = await bindPreparedExtensions(root.preparedExtensions, process.env.HOME)
  const sessions = [root, child].map(({ extensions }) => extensions[0])
  const results = []
  for (const { cwd, action, checkout, session = 'worker', toolName, input = {} } of JSON.parse(process.env.TEST_STEPS)) {
    if (action) {
      const { definition } = sessions[0].tools.get('review_loop_v2')
      const ctx = { cwd, agent: { id: 'Main' }, sessionManager: { getSessionId: () => session } }
      results.push(await definition.execute('id', { action, checkout }, undefined, undefined, ctx).then(() => null, (error) => error.message))
    } else {
      const reasons = []
      for (const { handlers } of sessions) {
        const result = await handlers.get('tool_call')[0]({ type: 'tool_call', toolCallId: 'id', toolName, input }, { cwd })
        reasons.push(result?.block ? result.reason : null)
      }
      results.push(reasons)
    }
  }
  console.log(JSON.stringify(results))
`

let home: string
let repo: string
let tree: string
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'review-loop-v2-hold-'))
  repo = join(home, 'repo')
  tree = join(home, 'tree')
  mkdirSync(repo)
  git('init', '--quiet', '--initial-branch', 'main')
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--quiet', '--allow-empty', '-m', 'first')
  git('worktree', 'add', '--quiet', '-b', 'topic/work', tree)
  addCommits(repo)
})
afterEach(() => rmSync(home, { recursive: true, force: true }))

const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, stdio: 'pipe' })

type Step = { cwd: string; action?: object; checkout?: string; session?: string; toolName?: string; input?: object }

function play(...steps: Step[]) {
  const result = spawnSync('bun', ['--no-install', '-e', script], {
    cwd: fileURLToPath(new URL('../..', import.meta.url)),
    encoding: 'utf8',
    env: {
      ...process.env,
      HOME: home,
      OMP_REVIEW_LOOP: '0',
      OMP_REVIEW_COORDINATOR_SESSION: 'lead',
      TEST_ENTRY: fileURLToPath(new URL('./index.ts', import.meta.url)),
      TEST_STEPS: JSON.stringify(steps),
    },
  })
  expect(result.status, result.stderr).toBe(0)
  return JSON.parse(result.stdout)
}

const call = (toolName: string, cwd = tree, input = {}): Step => ({ cwd, toolName, input })
const review = (n: number, options = {}): Step => ({
  cwd: tree,
  action: {
    kind: 'review',
    pr: 1,
    sha: commit(n),
    tier: 'S',
    workstream: 'work',
    goal: 'Goal',
    applies: [],
    ...options,
  },
})
const refusal = (n: number, id: number): Step => ({
  cwd: tree,
  action: {
    kind: 'verdict',
    review: id,
    sha: commit(n),
    verdict: 'refused',
    reason: 'Because',
    reviewers: ['Reviewer'],
    findings: [],
  },
})
// The second refusal, number 3, requires a diagnosis.
const failCorrection = () =>
  expect(play(review(1, { answers: [] }), refusal(1, 1), review(2), refusal(2, 3))).toEqual([null, null, null, null])

const free = [null, null]
const reason = expect.stringMatching(/^Branch topic\/work is read-only .*Missing: on refusal 3, a diagnosis, owed by/)
const held = [reason, reason]

it('blocks the tools that can write, in the session and its subagents, until the step back is recorded', () => {
  // A first refusal requires no step back.
  const other = { answers: [], pr: 9 }
  expect(play(review(8, other), refusal(8, 1), call('edit'))).toEqual([null, null, free])
  rmSync(join(repo, '.git', 'omp-review-loop-v2'))
  failCorrection()

  const writing = [
    ...['edit', 'bash', 'eval', 'ast_edit', 'lsp', 'mcp__server_tool'].map((name) => call(name)),
    call('write', tree, { path: 'file.ts' }),
    call('write', tree, { path: 'proc://job/kill' }),
    // OMP applies the changes of an isolated agent to the branch by itself.
    call('task', tree, { task: 'Fix', isolated: true }),
    call('task', tree, { tasks: [{ task: 'Read' }, { task: 'Fix', isolated: true }] }),
  ]
  expect(play(...writing)).toEqual(writing.map(() => held))
  const thinking = [
    ...['read', 'find', 'grep', 'glob', 'web_search', 'ask', 'task', 'wait', 'yield', 'review_loop_v2'].map((name) =>
      call(name),
    ),
    call('write', tree, { path: 'agent://Reviewer' }),
    call('task', tree, { tasks: [{ task: 'Read', isolated: false }] }),
  ]
  expect(play(...thinking)).toEqual(thinking.map(() => free))
  const stepBack = {
    kind: 'step-back',
    review: 3,
    stepBack: 'diagnosis',
    finding: 'A',
    decision: 'B',
    nature: 'technical',
    check: 'C',
  }
  expect(play({ cwd: tree, action: stepBack }, call('edit'), call('bash'))).toEqual([null, free, free])
})

it('lets the orchestrator record its assessment from another directory while the branch is read-only', () => {
  // The branch is that of the checkout named, not of the current directory.
  const from = (step: Step): Step => ({ ...step, cwd: repo, checkout: tree })
  const stepBack = (id: number, kind: string): Step => ({
    cwd: tree,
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
  expect(play(from(review(1, { answers: [] })), refusal(1, 1), from(review(2)), refusal(2, 3))).toEqual(
    Array(4).fill(null),
  )
  expect(play(call('edit'), call('edit', repo))).toEqual([held, free])
  expect(play(stepBack(3, 'diagnosis'), from(review(3)), refusal(3, 6))).toEqual(Array(3).fill(null))

  const assessment = stepBack(6, 'assessment')
  const owed = expect.stringContaining('a strategic assessment, owed by the orchestrator, session lead')
  expect(play(call('edit'), assessment)).toEqual([[owed, owed], expect.stringContaining('Only the orchestrator')])
  expect(play({ ...from(assessment), session: 'lead' }, call('edit'), review(4))).toEqual([null, free, null])
})

it('follows the branch when its worktree moves, and leaves the other branches free', () => {
  failCorrection()
  const moved = join(home, 'moved')
  git('worktree', 'move', tree, moved)
  git('worktree', 'add', '--quiet', '-b', 'other', tree)
  expect(play(call('edit', moved), call('edit', tree), call('edit', repo))).toEqual([held, free, free])
})

it.each([
  ['on a detached HEAD', ['checkout', '--quiet', '--detach']],
  ['after a branch rename', ['branch', '--move', 'renamed']],
])('still refuses the review %s, where the branch is not read-only', (_name, change) => {
  failCorrection()
  git('-C', tree, ...change)
  const [edit, next] = play(call('edit'), review(3))
  expect(edit).toEqual(free)
  expect(next).toContain('Missing: on refusal 3, a diagnosis')
})

it('leaves the shell free for a review opened on a detached HEAD, outside a repository and to repair the label', () => {
  git('-C', tree, 'checkout', '--quiet', '--detach')
  failCorrection()
  git('-C', tree, 'checkout', '--quiet', 'topic/work')
  expect(play(call('bash'), call('bash', home))).toEqual([free, free])

  writeFileSync(join(repo, '.git', 'omp-review-loop-v2'), 'damaged')
  const [shell, next] = play(call('bash'), review(3))
  expect(shell).toEqual(free)
  expect(next).toContain('Invalid review label')
})
