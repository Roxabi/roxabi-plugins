import { spawnSync } from 'node:child_process'
import type { ExtensionAPI } from '@oh-my-pi/pi-coding-agent'
import { missingStepBacks, operatorHold } from './cycle.ts'
import { readJournal } from './journal.ts'

// They cannot change the branch.
const ALLOWED = [
  'read',
  'find',
  'grep',
  'glob',
  'ast_grep',
  'web_search',
  'review_loop_v2',
  'ask',
  'todo',
  'think',
  'wait',
  // Without it, a read-only agent cannot return its result.
  'yield',
]

/** Makes a branch read-only while a refusal recorded on it lacks a step back, or while the operator holds its PR. */
export function registerHold(pi: ExtensionAPI) {
  pi.on('tool_call', ({ toolName, input }, ctx) => {
    if (ALLOWED.includes(toolName)) return
    // A message to another agent changes no file.
    if (toolName === 'write' && 'path' in input && String(input.path).startsWith('agent://')) return
    // An agent launched in the same checkout runs this extension too, so its own edits are blocked.
    if (toolName === 'task' && !isIsolated(input)) return
    const hold = findHold(ctx.cwd)
    if (!hold) return
    return {
      block: true,
      reason: `Branch ${hold.branch} is read-only${hold.missing ? ' until its step backs are recorded with review_loop_v2' : ''}, so ${toolName === 'task' ? 'an isolated task' : toolName} is blocked. ${hold.missing ? `Missing: ${hold.missing}` : `Now ${hold.operator}`}. Reading, search, questions, agents and messages to agent:// stay available`,
    }
  })
}

// An isolated agent edits a private copy, which has neither the branch nor the label. OMP then applies its changes to
// the branch without any tool call.
function isIsolated(input: object): boolean {
  const tasks = 'tasks' in input && Array.isArray(input.tasks) ? input.tasks : []
  return [input, ...tasks].some((task) => task?.isolated === true)
}

function findHold(cwd: string) {
  try {
    const entries = readJournal(cwd)
    const branch = entries && currentBranch(cwd)
    if (!branch) return
    const operator = operatorHold(entries, branch)
    const missing = operator ? '' : missingStepBacks(entries, branch)
    return operator || missing ? { branch, operator, missing } : undefined
  } catch {
    // Outside a repository there is no branch to hold. With an unusable label or journal, `review_loop_v2`
    // refuses the review and names the file: blocking the shell as well would prevent its repair.
    return undefined
  }
}

/** The branch checked out in `cwd`, or undefined on a detached HEAD. */
export function currentBranch(cwd: string): string | undefined {
  const git = spawnSync('git', ['symbolic-ref', '--quiet', 'HEAD'], {
    cwd,
    encoding: 'utf8',
    // Inherited from a Git hook, for example, it would name another worktree than the one holding `cwd`.
    env: { ...process.env, GIT_DIR: undefined, GIT_COMMON_DIR: undefined },
  })
  return git.status === 0 ? git.stdout.trim().replace(/^refs\/heads\//, '') : undefined
}
