import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { addCommits, commit } from './commits-test-fixture.ts'

// Loads the plugin with the OMP loader, binds it again as a subagent does, then plays the steps in turn:
// an action of the tool, a command of the operator, or a call to any tool, whose block reason is printed for the
// session and the subagent.
const script = `
  import { bindPreparedExtensions, loadExtensions } from '@oh-my-pi/pi-coding-agent/extensibility/extensions/loader'
  const root = await loadExtensions([process.env.TEST_ENTRY], process.env.HOME)
  const child = await bindPreparedExtensions(root.preparedExtensions, process.env.HOME)
  const sessions = [root, child].map(({ extensions }) => extensions[0])
  const results = []
  const ui = { editor: async () => 'Wait', confirm: async () => true, notify: () => {} }
  for (const { cwd, action, checkout, command, toolName, input = {} } of JSON.parse(process.env.TEST_STEPS)) {
    if (command) {
      const ctx = { cwd, hasUI: true, ui, agent: { kind: 'main' }, sessionManager: { getSessionId: () => 'operator' } }
      results.push(await sessions[0].commands.get('review-loop-v2').handler(command, ctx).then(() => null, (error) => error.message))
    } else if (action) {
      const { definition } = sessions[0].tools.get('review_loop_v2')
      const ctx = { cwd, agent: { id: 'Main' }, sessionManager: { getSessionId: () => 'worker' } }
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

type Step = { cwd: string; action?: object; checkout?: string; command?: string; toolName?: string; input?: object }

function play(...steps: Step[]) {
  const result = spawnSync('bun', ['--no-install', '-e', script], {
    cwd: fileURLToPath(new URL('../..', import.meta.url)),
    encoding: 'utf8',
    env: {
      ...process.env,
      HOME: home,
      OMP_REVIEW_LOOP: '0',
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
const operator = (command: string): Step => ({ cwd: repo, command })
// The branch is that of the checkout named, not of the current directory.
const holdPr = (act = 'hold') =>
  expect(play({ ...review(1, { answers: [] }), cwd: repo, checkout: tree }, operator(`${act} 1`))).toEqual([null, null])

const free = [null, null]
const reason = expect.stringMatching(/^Branch topic\/work is read-only, so .* is blocked\. Now the operator .* PR 1/)
const held = [reason, reason]

const writing = [
  ...['edit', 'bash', 'eval', 'ast_edit', 'lsp', 'mcp__server_tool'].map((name) => ({ toolName: name })),
  { toolName: 'write', input: { path: 'file.ts' } },
  { toolName: 'write', input: { path: 'proc://job/kill' } },
  // OMP applies the changes of an isolated agent to the branch by itself.
  { toolName: 'task', input: { task: 'Fix', isolated: true } },
  { toolName: 'task', input: { tasks: [{ task: 'Read' }, { task: 'Fix', isolated: true }] } },
]

it('leaves every tool free while a step back is missing, and still refuses the review', () => {
  // The second refusal, number 3, requires a diagnosis.
  expect(play(review(1, { answers: [] }), refusal(1, 1), review(2), refusal(2, 3))).toEqual(Array(4).fill(null))
  const results = play(...writing.map((step) => ({ cwd: tree, ...step })), review(3))
  expect(results.slice(0, -1)).toEqual(writing.map(() => free))
  expect(results.at(-1)).toContain(
    'PR 1 cannot be reviewed before these step backs. Missing: on refusal 3, a diagnosis, owed by the author',
  )
})

it.each(['hold', 'stop'])('blocks the tools that can write, in the session and its subagents, after a %s', (act) => {
  holdPr(act)
  expect(play(...writing.map((step) => ({ cwd: tree, ...step })))).toEqual(writing.map(() => held))
  const thinking = [
    ...['read', 'find', 'grep', 'glob', 'web_search', 'ask', 'task', 'wait', 'yield', 'review_loop_v2'].map((name) =>
      call(name),
    ),
    call('write', tree, { path: 'agent://Reviewer' }),
    call('task', tree, { tasks: [{ task: 'Read', isolated: false }] }),
  ]
  expect(play(...thinking)).toEqual(thinking.map(() => free))
  expect(play(operator('resume 1'), call('edit'), call('bash'))).toEqual([null, free, free])
})

it('follows the branch when its worktree moves, and leaves the other branches free', () => {
  holdPr()
  const moved = join(home, 'moved')
  git('worktree', 'move', tree, moved)
  git('worktree', 'add', '--quiet', '-b', 'other', tree)
  expect(play(call('edit', moved), call('edit', tree), call('edit', repo))).toEqual([held, free, free])
})

it.each([
  ['on a detached HEAD', ['checkout', '--quiet', '--detach']],
  ['after a branch rename', ['branch', '--move', 'renamed']],
])('still refuses the review of a held PR %s, where the branch is not read-only', (_name, change) => {
  holdPr()
  git('-C', tree, ...change)
  const [edit, , next] = play(call('edit'), refusal(1, 1), review(2))
  expect(edit).toEqual(free)
  expect(next).toContain('PR 1 cannot be reviewed: the operator holds PR 1')
})

it('leaves the shell free for a review opened on a detached HEAD, outside a repository and to repair the label', () => {
  git('-C', tree, 'checkout', '--quiet', '--detach')
  holdPr()
  git('-C', tree, 'checkout', '--quiet', 'topic/work')
  expect(play(call('bash'), call('bash', home))).toEqual([free, free])

  writeFileSync(join(repo, '.git', 'omp-review-loop-v2'), 'damaged')
  const [shell, next] = play(call('bash'), review(3))
  expect(shell).toEqual(free)
  expect(next).toContain('Invalid review label')
})
