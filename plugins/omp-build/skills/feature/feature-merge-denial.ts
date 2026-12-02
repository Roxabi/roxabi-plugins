import { isRecord } from '../../roxabi/feature-engine.ts'

type PullTarget = { repository: string; pr: number; base: string }
type Denial = 'waiting' | 'refused' | null

const redIcon = '\u001b[0;31mX\u001b[0m'
const boldStart = '  \u001b[0;1;39m'
const styleReset = '\u001b[0m'
const autoAdvice = 'To have the pull request merged after all the requirements have been met, add the `--auto` flag.'
const adminAdvice = 'To use administrator privileges to immediately merge the pull request, add the `--admin` flag.'
const conflictAdvice = 'Run the following to resolve the merge conflicts locally:'

function isConflictCommand(command: string | undefined, target: PullTarget): boolean {
  if (command === undefined) return false
  const plain =
    command.startsWith(boldStart) && command.endsWith(styleReset)
      ? `  ${command.slice(boldStart.length, -styleReset.length)}`
      : command
  const prefix = `  gh pr checkout ${target.pr} && git fetch `
  if (!plain.startsWith(prefix)) return false
  const [remote = ''] = plain.slice(prefix.length).split(' ', 1)
  return /^[\w./-]+$/.test(remote) && plain === `${prefix}${remote} && git merge ${remote}/${target.base}`
}

function preflightDenial(stderr: string, target: PullTarget): Denial {
  const [heading = '', advice, action, command, extra] = stderr.split(/\r?\n/, 5)
  if (extra !== undefined || (advice !== undefined && advice !== autoAdvice)) return null
  const icon = heading.startsWith(redIcon) ? redIcon : 'X'
  const prefix = `${icon} Pull request ${target.repository}#${target.pr} is not mergeable: `
  if (!heading.startsWith(prefix)) return null
  const reason = heading.slice(prefix.length)
  if (reason === 'the merge commit cannot be cleanly created.')
    return action === undefined || (action === conflictAdvice && isConflictCommand(command, target)) ? 'refused' : null
  if (command !== undefined || (action !== undefined && action !== adminAdvice)) return null
  if (reason === 'the base branch policy prohibits the merge.') return 'waiting'
  if (reason === 'the head branch is not up to date with the base branch.') return 'refused'
  return null
}

function mutationDenial(stderr: string): Denial {
  const response = /^GraphQL: ([^\r\n]+) \(mergePullRequest\)$/.exec(stderr)?.[1]
  if (!response) return null
  if (/^Required status check "[^"\r\n]+" is (?:expected|pending|failing)\.$/.test(response)) return 'waiting'
  if (
    /^(?:Base|Head) branch was modified\. Review and try the merge again\.$/.test(response) ||
    /^Pull request is not mergeable\.?$/i.test(response) ||
    response === 'Resource not accessible by integration'
  )
    return 'refused'
  return null
}

export function mergeDenial(error: unknown, target: PullTarget): Denial {
  if (!isRecord(error) || error.code !== 1 || error.signal != null || typeof error.stderr !== 'string') return null
  // execFile's message includes the command line. Only allowlisted gh stderr is evidence.
  const stderr = error.stderr.trimEnd()
  return mutationDenial(stderr) ?? preflightDenial(stderr, target)
}
