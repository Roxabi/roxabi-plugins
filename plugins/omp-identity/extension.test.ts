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
  detectPendingOperatorDecisionIds: vi.fn(() => []),
  detectReviewLoopPr: vi.fn(),
  extractIssueFromBranch: vi.fn(() => 42),
  formatOmpStatus: vi.fn(
    (record: { repo?: string; pr?: number }) => `${record.repo ?? 'example-app'} · feat/42-auth · #${record.pr ?? 42}`,
  ),
  isNestedPaneProcess: vi.fn(() => false),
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
  detectPendingOperatorDecisionIds,
  detectReviewLoopPr,
  isNestedPaneProcess,
  pruneStalePaneStates,
  removePaneState,
  resolveRole,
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
  let idle = true
  const ctx = {
    cwd: '/repo',
    hasUI: true,
    agent: { kind: 'main' },
    isIdle: () => idle,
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

  // Polling keeps working while the session is busy in a turn, and eval triggers an immediate sync.
  idle = false
  vi.mocked(detectReviewLoopPr).mockReturnValue(89)
  vi.advanceTimersByTime(3_000)
  expect(ctx.ui.setStatus).toHaveBeenLastCalledWith('omp-identity', 'example-app · feat/42-auth · #89')
  vi.mocked(detectReviewLoopPr).mockReturnValue(undefined)
  handlers.tool_execution_end({ toolName: 'eval' }, ctx)
  expect(ctx.ui.setStatus).toHaveBeenLastCalledWith('omp-identity', 'example-app · feat/42-auth · #42')
  expect(process.env.OMP_IDENTITY_PANE_OWNER).toBe(`123:${process.pid}:100`)

  handlers.session_shutdown({}, ctx)
  expect(process.env.OMP_IDENTITY_PANE_OWNER).toBeUndefined()
  expect(removePaneState).toHaveBeenCalledWith(
    '/cache',
    expect.objectContaining({ pane: '123', pid: process.pid, procStart: '100' }),
  )
  const polls = vi.mocked(detectReviewLoopPr).mock.calls.length
  vi.advanceTimersByTime(3_000)
  handlers.turn_end({}, sub)
  expect(detectReviewLoopPr).toHaveBeenCalledTimes(polls)

  // Publishes nonzero pendingDecisions + opaque pendingDecisionIds and clears them once resolved.
  vi.mocked(detectPendingOperatorDecisionIds).mockReturnValue(['abcdef012345:8:11'])
  handlers.tool_execution_end({ toolName: 'review_loop' }, ctx)
  expect(writePaneState).toHaveBeenLastCalledWith(
    '/cache',
    expect.objectContaining({ pendingDecisions: 1, pendingDecisionIds: ['abcdef012345:8:11'] }),
  )
  vi.mocked(detectPendingOperatorDecisionIds).mockReturnValue([])
  handlers.tool_execution_end({ toolName: 'review_loop' }, ctx)
  expect(writePaneState).toHaveBeenLastCalledWith(
    '/cache',
    expect.objectContaining({ pendingDecisions: undefined, pendingDecisionIds: undefined }),
  )
})
it('prefers claimedRepo for multi-claim orchestrators and blocks headless or nested pane publishes', () => {
  vi.useFakeTimers()
  vi.stubEnv('OMP_IDENTITY', '1')
  vi.stubEnv('TERN_PANE', '123')
  const handlers: Record<string, (event: unknown, ctx: ExtensionContext) => unknown> = {}
  const pi = {
    on: (name: string, handler: (typeof handlers)[string]) => {
      handlers[name] = handler
    },
    registerCommand: vi.fn(),
  } as unknown as ExtensionAPI
  extension(pi)

  // Headless sub-omp (hasUI: false) must never touch the pane cache or start a poll timer.
  const headless = {
    cwd: '/repo',
    hasUI: false,
    agent: { kind: 'main' },
    isIdle: () => true,
    sessionManager: { getSessionId: () => 'headless' },
    ui: { setStatus: vi.fn(), notify: vi.fn() },
  } as unknown as ExtensionContext
  handlers.session_start({}, headless)
  expect(writePaneState).not.toHaveBeenCalled()
  expect(pruneStalePaneStates).not.toHaveBeenCalled()

  // Nested omp inheriting TERN_PANE from a live outer owner keeps OMP status but skips pane writes.
  vi.mocked(isNestedPaneProcess).mockReturnValue(true)
  vi.mocked(resolveRole).mockReturnValue({
    role: 'orchestrator',
    claimedRepo: 'alpha +1',
    claimedRepoKey: '/repos/alpha/.git',
    claimedRepoKeys: ['/repos/alpha/.git', '/repos/beta/.git'],
    claimCount: 2,
    matchesCwdRepo: false,
    wipActive: 3,
    wipDone: 1,
    wipPanes: ['10', '11', '12'],
    wipDonePanes: ['11'],
    wipLimit: 8,
  })
  const nested = {
    cwd: '/repo',
    hasUI: true,
    agent: { kind: 'main' },
    isIdle: () => false,
    sessionManager: { getSessionId: () => 'nested' },
    ui: { setStatus: vi.fn(), notify: vi.fn() },
  } as unknown as ExtensionContext
  handlers.session_start({}, nested)
  expect(nested.ui.setStatus).toHaveBeenLastCalledWith('omp-identity', 'alpha +1 · feat/42-auth · #42')
  expect(writePaneState).not.toHaveBeenCalled()
  expect(pruneStalePaneStates).not.toHaveBeenCalled()
  handlers.session_shutdown({}, nested)
})

it('registers nothing when disabled', () => {
  vi.stubEnv('OMP_IDENTITY', '0')
  const pi = { on: vi.fn(), registerCommand: vi.fn() } as unknown as ExtensionAPI
  extension(pi)
  expect(pi.on).not.toHaveBeenCalled()
})
