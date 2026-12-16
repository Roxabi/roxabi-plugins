import type { ExtensionAPI, ExtensionContext } from '@oh-my-pi/pi-coding-agent'
import { afterEach, expect, it, vi } from 'vitest'
import extension from './index.ts'

vi.mock('./state.ts', () => ({
  detectGitIdentity: vi.fn(() => ({
    repo: 'example-app',
    repoKey: '/repo/.git',
    tree: '/repo',
    branch: 'feat/42-auth',
    headSha: 'a'.repeat(40),
  })),
  detectReviewLoopPr: vi.fn(),
  extractIssueFromBranch: vi.fn(() => 42),
  formatOmpStatus: vi.fn(() => 'example-app · feat/42-auth · #42'),
  paneDirectory: vi.fn(() => '/cache'),
  processStart: vi.fn(() => '100'),
  pruneStalePaneStates: vi.fn(),
  removePaneState: vi.fn(),
  resolveRole: vi.fn(() => ({ role: 'solo' })),
  writePaneState: vi.fn(),
}))

import { detectReviewLoopPr, pruneStalePaneStates, removePaneState, writePaneState } from './state.ts'

afterEach(() => {
  vi.clearAllMocks()
  vi.unstubAllEnvs()
})
it('updates only main sessions and cleans up its pane', async () => {
  vi.stubEnv('OMP_IDENTITY', '1')
  vi.stubEnv('TERN_PANE', '123')
  const handlers: Record<string, (event: unknown, ctx: ExtensionContext) => unknown> = {}
  const pi = {
    on: (name: string, handler: (typeof handlers)[string]) => {
      handlers[name] = handler
    },
    registerCommand: vi.fn(),
  } as unknown as ExtensionAPI
  const ctx = {
    cwd: '/repo',
    agent: { kind: 'main' },
    sessionManager: { getSessionId: () => 'session' },
    ui: { setStatus: vi.fn(), notify: vi.fn() },
  } as unknown as ExtensionContext
  extension(pi)
  handlers.session_start({}, ctx)
  expect(pruneStalePaneStates).toHaveBeenCalledOnce()
  expect(detectReviewLoopPr).toHaveBeenCalledWith('/repo/.git', '/repo', 'a'.repeat(40))
  expect(writePaneState).toHaveBeenCalledOnce()
  expect(ctx.ui.setStatus).toHaveBeenCalledWith('omp-identity', 'example-app · feat/42-auth · #42')
  handlers.tool_execution_end({ toolName: 'read' }, ctx)
  expect(writePaneState).toHaveBeenCalledOnce()
  handlers.tool_execution_end({ toolName: 'bash' }, ctx)
  expect(writePaneState).toHaveBeenCalledTimes(2)
  handlers.session_shutdown({}, ctx)
  expect(removePaneState).toHaveBeenCalledWith('/cache', '123')
  handlers.turn_end({}, { ...ctx, agent: { kind: 'sub' } } as ExtensionContext)
  expect(writePaneState).toHaveBeenCalledTimes(2)
})
it('registers nothing when disabled', () => {
  vi.stubEnv('OMP_IDENTITY', '0')
  const pi = { on: vi.fn(), registerCommand: vi.fn() } as unknown as ExtensionAPI
  extension(pi)
  expect(pi.on).not.toHaveBeenCalled()
})
