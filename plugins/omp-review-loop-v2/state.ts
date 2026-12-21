import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'

/** Computes the private state directory without creating it. */
export function stateDirectory(): string {
  const directory = process.env.OMP_REVIEW_LOOP_V2_DIR
  if (!directory) return join(homedir(), '.local', 'state', 'omp-review-loop-v2')
  // A relative path would give each worktree its own directory.
  if (!isAbsolute(directory)) throw new Error(`OMP_REVIEW_LOOP_V2_DIR must be an absolute path: ${directory}`)
  return resolve(directory)
}
