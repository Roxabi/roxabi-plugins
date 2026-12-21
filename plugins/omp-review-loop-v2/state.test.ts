import { homedir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { stateDirectory } from './state.ts'

afterEach(() => vi.unstubAllEnvs())

it('keeps its state apart from the current plugin, even when that one is redirected', () => {
  vi.stubEnv('OMP_REVIEW_LOOP_V2_DIR', '')
  vi.stubEnv('OMP_REVIEW_LOOP_DIR', '/elsewhere/current')
  expect(stateDirectory()).toBe(join(homedir(), '.local', 'state', 'omp-review-loop-v2'))
})

it('uses the directory given by OMP_REVIEW_LOOP_V2_DIR', () => {
  vi.stubEnv('OMP_REVIEW_LOOP_V2_DIR', '/elsewhere/v2')
  expect(stateDirectory()).toBe('/elsewhere/v2')
})

it('refuses a relative directory, which each worktree would resolve differently', () => {
  vi.stubEnv('OMP_REVIEW_LOOP_V2_DIR', '.review-state')
  expect(() => stateDirectory()).toThrow('OMP_REVIEW_LOOP_V2_DIR must be an absolute path: .review-state')
})
