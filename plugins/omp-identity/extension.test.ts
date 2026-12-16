import type { ExtensionAPI, ExtensionContext } from '@oh-my-pi/pi-coding-agent'
import { afterEach, expect, it, vi } from 'vitest'
import extension from './index.ts'

vi.mock('./state.ts', () => ({
  captureParentBinding: vi.fn(),
  detectGitIdentity: vi.fn(() => ({
    repo: 'example-app',
    repoKey: '/repo/.git',
    tree: '/repo',
    branch: 'feat/42-auth',
    headSha: 'a'.repeat(40),
  })),
  detectReviewLoopPr: vi.fn(),
  extractIssueFromBranch: vi.fn(() => 42),
  formatOmpStatus: vi.fn((record: { pr?: number }) => `example-app · feat/42-auth · #${record.pr ?? 42}`),
  paneDirectory: vi.fn(() => '/cache'),
  processStart: vi.fn(() => '100'),
  pruneStalePaneStates: vi.fn(),
  removePaneState: vi.fn(),
  resolveRole: vi.fn(() => ({ role: 'solo' })),
  writePaneState: vi.fn(),
}))

import {
  captureParentBinding,
  detectGitIdentity,
  detectReviewLoopPr,
  pruneStalePaneStates,
  removePaneState,
  writePaneState,
} from './state.ts'

afterEach(() => {
  vi.useRealTimers()
  vi.resetAllMocks()
  vi.unstubAllEnvs()
})
it('refreshes an idle session after an external commit or stop without republishing unchanged state', () => {
  vi.useFakeTimers()
  vi.stubEnv('OMP_IDENTITY', '1')
  vi.stubEnv('TERN_PANE', '123')
  const git = detectGitIdentity('/repo')
  if (!git) throw new Error('Expected Git fixture')
  vi.mocked(detectReviewLoopPr).mockReturnValue(88)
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
    isIdle: () => true,
    sessionManager: { getSessionId: () => 'session' },
    ui: { setStatus: vi.fn(), notify: vi.fn() },
  } as unknown as ExtensionContext
  extension(pi)
  const sub = { ...ctx, agent: { kind: 'sub' } } as ExtensionContext
  handlers.session_start({}, sub)
  expect(writePaneState).not.toHaveBeenCalled()
  expect(captureParentBinding).not.toHaveBeenCalled()
  handlers.session_start({}, ctx)
  handlers.session_start({}, ctx)
  expect(captureParentBinding).toHaveBeenCalledOnce()
  expect(pruneStalePaneStates).toHaveBeenCalledWith('/cache')
  expect(detectReviewLoopPr).toHaveBeenCalledWith('/repo/.git', '/repo', 'a'.repeat(40))
  expect(ctx.ui.setStatus).toHaveBeenLastCalledWith('omp-identity', 'example-app · feat/42-auth · #88')

  vi.advanceTimersByTime(3_000)
  expect(writePaneState).toHaveBeenCalledOnce()
  expect(ctx.ui.setStatus).toHaveBeenCalledOnce()

  vi.mocked(detectGitIdentity).mockReturnValue({ ...git, headSha: 'b'.repeat(40) })
  vi.mocked(detectReviewLoopPr).mockReturnValue(undefined)
  vi.advanceTimersByTime(3_000)
  expect(detectReviewLoopPr).toHaveBeenLastCalledWith('/repo/.git', '/repo', 'b'.repeat(40))
  expect(ctx.ui.setStatus).toHaveBeenLastCalledWith('omp-identity', 'example-app · feat/42-auth · #42')
  expect(writePaneState).toHaveBeenLastCalledWith('/cache', expect.objectContaining({ pr: undefined }))

  vi.mocked(detectReviewLoopPr).mockReturnValue(89)
  vi.advanceTimersByTime(3_000)
  expect(ctx.ui.setStatus).toHaveBeenLastCalledWith('omp-identity', 'example-app · feat/42-auth · #89')
  vi.mocked(detectReviewLoopPr).mockReturnValue(undefined)
  vi.advanceTimersByTime(3_000)
  expect(ctx.ui.setStatus).toHaveBeenLastCalledWith('omp-identity', 'example-app · feat/42-auth · #42')

  handlers.session_shutdown({}, ctx)
  expect(removePaneState).toHaveBeenCalledWith(
    '/cache',
    expect.objectContaining({ pane: '123', pid: process.pid, procStart: '100' }),
  )
  const polls = vi.mocked(detectReviewLoopPr).mock.calls.length
  vi.advanceTimersByTime(3_000)
  handlers.turn_end({}, sub)
  expect(detectReviewLoopPr).toHaveBeenCalledTimes(polls)
})
it('registers nothing when disabled', () => {
  vi.stubEnv('OMP_IDENTITY', '0')
  const pi = { on: vi.fn(), registerCommand: vi.fn() } as unknown as ExtensionAPI
  extension(pi)
  expect(pi.on).not.toHaveBeenCalled()
})
