import { homedir } from 'node:os'
import { join } from 'node:path'

/** Computes the private state directory without creating it. */
export function stateDirectory(): string {
  return join(homedir(), '.local', 'state', 'omp-review-loop-v2')
}
