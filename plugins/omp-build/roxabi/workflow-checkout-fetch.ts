import type { GitRunner } from './workflow-checkout.ts'

const SHA = /^[0-9a-f]{40}$/

/** Make Git wait for a sibling's ref lock; the setting depends on the ref format of the repository. */
export const REF_LOCK_WAIT = ['-c', 'core.filesRefLockTimeout=10000', '-c', 'reftable.lockTimeout=10000']

/**
 * Fetch one origin branch and return its current tip, or null when it cannot be
 * proved current. A sibling preparation can make this fetch fail although the
 * origin answers: it updates the same tracking ref, or it is registering its
 * worktree. Git waits for the ref lock; the origin then says whether the tip the
 * sibling fetched is the current one.
 */
export async function fetchTip(git: GitRunner, principal: string, branch: string): Promise<string | null> {
  const source = `refs/heads/${branch}`
  const tracking = `refs/remotes/origin/${branch}`
  const fetched = await git(principal, [...REF_LOCK_WAIT, 'fetch', 'origin', `+${source}:${tracking}`])
  const parsed = await git(principal, ['rev-parse', '--verify', tracking])
  const tip = parsed.stdout.trim()
  if (parsed.code !== 0 || !SHA.test(tip)) return null
  if (fetched.code === 0) return tip
  const remote = await git(principal, ['ls-remote', 'origin', source])
  return remote.code === 0 && remote.stdout.trim() === `${tip}\t${source}` ? tip : null
}
