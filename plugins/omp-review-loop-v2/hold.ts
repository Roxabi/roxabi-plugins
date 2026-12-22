import { spawnSync } from 'node:child_process'
import type { ExtensionAPI } from '@oh-my-pi/pi-coding-agent'
import { missingStepBacks } from './cycle.ts'
import { attachments, type CycleEvent, namedReviews } from './events.ts'
import { readJournal } from './journal.ts'
import { loadPast } from './past.ts'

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

/** Makes a branch read-only while a refusal recorded on it lacks a step back. */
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
      reason: `Branch ${hold.branch} is read-only until its step backs are recorded with review_loop_v2, so ${toolName === 'task' ? 'an isolated task' : toolName} is blocked. Missing: ${hold.missing}. Reading, search, questions, agents and messages to agent:// stay available`,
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
    if (!entries) return
    const branch = currentBranch(cwd)
    const events = entries.map(({ event }) => event as CycleEvent)
    if (!branch || !events.some((event) => event.kind === 'review' && event.branch === branch)) return
    // This runs before every tool call that can write: read the current plugin only when a refusal of it is named.
    const past = events.some((event) => namedReviews(event).some((name) => typeof name === 'string'))
      ? loadPast(cwd)
      : { ...attachments(entries), journals: [], pending: [] }
    const missing = missingStepBacks(entries, past, branch)
    return missing ? { branch, missing } : undefined
  } catch {
    // Outside a repository there is no branch to hold. With an unusable label or journal, of either plugin, `review_loop_v2`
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
