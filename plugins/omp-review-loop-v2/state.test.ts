import { homedir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { stateDirectory } from './state.ts'

afterEach(() => vi.unstubAllEnvs())

it('keeps its state apart from the current plugin, even when that one is redirected', () => {
  vi.stubEnv('OMP_REVIEW_LOOP_DIR', '/elsewhere/current')
  expect(stateDirectory()).toBe(join(homedir(), '.local', 'state', 'omp-review-loop-v2'))
})
