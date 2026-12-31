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
  consumeOpenRequests: vi.fn(() => ({ targets: [], missed: 0 })),
  openTokenFor: vi.fn(() => 'a'.repeat(32)),
  detectPendingOperatorDecisionCards: vi.fn(() => ({ ids: [], cards: [], missing: 0 })),
  projectDecisionCards: vi.fn(),
  removeOpenRequests: vi.fn(),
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
  consumeOpenRequests,
  detectGitIdentity,
  detectPendingOperatorDecisionCards,
  detectReviewLoopPr,
  isNestedPaneProcess,
  projectDecisionCards,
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
    events: { emit: vi.fn(), hasListeners: (channel: string) => channel.startsWith('omp-review-loop:') },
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
  const card = {
    reference: 'D007',
    pr: 8,
    goal: 'Choisir',
    at: 5,
    binding: 'b'.repeat(32),
    project: 'app',
    delegated: false,
  }
  vi.mocked(detectPendingOperatorDecisionCards).mockReturnValue({
    ids: ['abcdef012345:8:11'],
    cards: [card],
    missing: 0,
  })
  handlers.tool_execution_end({ toolName: 'review_loop' }, ctx)
  expect(writePaneState).toHaveBeenLastCalledWith(
    '/cache',
    expect.objectContaining({ pendingDecisions: 1, pendingDecisionIds: ['abcdef012345:8:11'], decisions: [card] }),
  )
  vi.mocked(detectPendingOperatorDecisionCards).mockReturnValue({ ids: [], cards: [], missing: 0 })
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
    events: { emit: vi.fn(), hasListeners: (channel: string) => channel.startsWith('omp-review-loop:') },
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

it('keeps a review-only wake quiet independently of human requests on other PRs', () => {
  vi.useFakeTimers()
  vi.stubEnv('OMP_IDENTITY', '1')
  vi.stubEnv('TERN_PANE', '123')
  vi.mocked(resolveRole).mockReturnValue({
    role: 'orchestrator',
    claimedRepo: 'alpha',
    claimedRepoKey: '/repo/.git',
    claimedRepoKeys: ['/repo/.git'],
    claimCount: 1,
    matchesCwdRepo: true,
    wipActive: 1,
    wipDone: 0,
    wipPanes: ['10'],
    wipDonePanes: [],
    wipLimit: 5,
  })
  const handlers: Record<string, (event: unknown, ctx: ExtensionContext) => unknown> = {}
  extension({
    on: (name: string, handler: (typeof handlers)[string]) => {
      handlers[name] = handler
    },
    registerCommand: vi.fn(),
    events: { emit: vi.fn(), hasListeners: (channel: string) => channel.startsWith('omp-review-loop:') },
  } as unknown as ExtensionAPI)
  const ctx = {
    cwd: '/repo',
    hasUI: true,
    agent: { kind: 'main' },
    sessionManager: { getSessionId: () => 'session' },
    ui: { setStatus: vi.fn(), notify: vi.fn() },
  } as unknown as ExtensionContext
  const quiet = () => vi.mocked(writePaneState).mock.calls.at(-1)?.[1].quietReview
  const wake = { message: { role: 'custom', customType: 'review-loop', display: false } }
  handlers.session_start({}, ctx)
  handlers.agent_start({}, ctx)
  handlers.message_start(wake, ctx)
  handlers.message_start({ message: { role: 'assistant' } }, ctx)
  expect(quiet()).toBe(true)
  handlers.message_start({ message: { role: 'user' } }, ctx)
  expect(quiet()).toBeUndefined()
  handlers.message_start(wake, ctx)
  expect(quiet()).toBeUndefined()
  handlers.agent_start({}, ctx)
  handlers.message_start(wake, ctx)
  expect(quiet()).toBe(true)
  vi.mocked(projectDecisionCards).mockReturnValue({ ids: ['abcdef012345:8:12'], cards: [], missing: 1 })
  handlers.turn_end({}, ctx)
  expect(quiet()).toBe(true)
  expect(vi.mocked(writePaneState).mock.calls.at(-1)?.[1].pendingDecisions).toBe(1)
  handlers.agent_start({}, ctx)
  expect(quiet()).toBeUndefined()
  handlers.session_shutdown({}, ctx)
})

it('registers nothing when disabled', () => {
  vi.stubEnv('OMP_IDENTITY', '0')
  const pi = { on: vi.fn(), registerCommand: vi.fn() } as unknown as ExtensionAPI
  extension(pi)
  expect(pi.on).not.toHaveBeenCalled()
})

it('dispatches consumed Tern open requests to the review loop listener', () => {
  vi.stubEnv('OMP_IDENTITY', '1')
  vi.stubEnv('TERN_PANE', '123')
  const handlers: Record<string, (event: unknown, ctx: ExtensionContext) => unknown> = {}
  const emit = vi.fn()
  const pi = {
    on: (name: string, handler: (typeof handlers)[string]) => {
      handlers[name] = handler
    },
    registerCommand: vi.fn(),
    events: { emit, hasListeners: (channel: string) => channel.startsWith('omp-review-loop:') },
  } as unknown as ExtensionAPI
  const ctx = {
    cwd: '/repo',
    hasUI: true,
    agent: { kind: 'main' },
    sessionManager: { getSessionId: () => 'session' },
    ui: { setStatus: vi.fn(), notify: vi.fn() },
  } as unknown as ExtensionContext
  const card = {
    reference: 'D001',
    pr: 8,
    goal: 'Choisir',
    at: 5,
    binding: 'b'.repeat(32),
    project: 'app',
    delegated: true,
  }
  vi.mocked(detectPendingOperatorDecisionCards).mockReturnValue({ ids: [], cards: [card], missing: 0 })
  vi.mocked(consumeOpenRequests).mockReturnValueOnce({
    targets: [{ reference: 'D001', binding: card.binding }, { reference: 'history' }],
    missed: 0,
  })
  extension(pi)
  handlers.session_start({}, ctx)
  expect(writePaneState).toHaveBeenLastCalledWith(
    '/cache',
    expect.objectContaining({ pendingDecisions: undefined, decisions: [card], openToken: 'a'.repeat(32) }),
  )
  expect(consumeOpenRequests).toHaveBeenLastCalledWith('/cache', expect.anything(), {
    token: 'a'.repeat(32),
    cards: [card],
  })
  expect(emit.mock.calls).toEqual([
    ['omp-review-loop:open', { reference: 'D001', binding: card.binding, ctx }],
    ['omp-review-loop:open', { reference: 'history', ctx }],
  ])
  handlers.session_shutdown({}, ctx)
})

it('publishes no open token and dispatches nothing while the review-loop listener is disabled', () => {
  vi.stubEnv('OMP_IDENTITY', '1')
  vi.stubEnv('TERN_PANE', '123')
  const handlers: Record<string, (event: unknown, ctx: ExtensionContext) => unknown> = {}
  const emit = vi.fn()
  const pi = {
    on: (name: string, handler: (typeof handlers)[string]) => {
      handlers[name] = handler
    },
    registerCommand: vi.fn(),
    events: { emit, hasListeners: () => false },
  } as unknown as ExtensionAPI
  const notify = vi.fn()
  const ctx = {
    cwd: '/repo',
    hasUI: true,
    agent: { kind: 'main' },
    sessionManager: { getSessionId: () => 'session' },
    ui: { setStatus: vi.fn(), notify },
  } as unknown as ExtensionContext
  vi.mocked(consumeOpenRequests).mockReturnValueOnce({ targets: [], missed: 1 })
  extension(pi)
  handlers.session_start({}, ctx)
  expect(writePaneState).toHaveBeenLastCalledWith('/cache', expect.objectContaining({ openToken: undefined }))
  expect(consumeOpenRequests).toHaveBeenLastCalledWith('/cache', expect.anything(), undefined)
  expect(emit).not.toHaveBeenCalled()
  expect(notify).toHaveBeenCalledWith(expect.stringContaining('omp-review-loop'), 'warning')
  handlers.session_shutdown({}, ctx)
})

it('signals the reconcile listener at most once per interval while proposals are unnumbered', () => {
  vi.useFakeTimers()
  vi.stubEnv('OMP_IDENTITY', '1')
  vi.stubEnv('TERN_PANE', '123')
  const handlers: Record<string, (event: unknown, ctx: ExtensionContext) => unknown> = {}
  const emit = vi.fn()
  const listening = new Set<string>()
  const pi = {
    on: (name: string, handler: (typeof handlers)[string]) => {
      handlers[name] = handler
    },
    registerCommand: vi.fn(),
    events: { emit, hasListeners: (channel: string) => listening.has(channel) },
  } as unknown as ExtensionAPI
  const ctx = {
    cwd: '/repo',
    hasUI: true,
    agent: { kind: 'main' },
    sessionManager: { getSessionId: () => 'session' },
    ui: { setStatus: vi.fn(), notify: vi.fn() },
  } as unknown as ExtensionContext
  vi.mocked(detectPendingOperatorDecisionCards).mockReturnValue({ ids: [], cards: [], missing: 2 })
  extension(pi)
  // The open listener alone is not the reconcile listener.
  listening.add('omp-review-loop:open')
  handlers.session_start({}, ctx)
  expect(emit).not.toHaveBeenCalledWith('omp-review-loop:reconcile', undefined)
  expect(writePaneState).toHaveBeenLastCalledWith('/cache', expect.objectContaining({ unnumberedDecisions: 2 }))
  listening.add('omp-review-loop:reconcile')
  handlers.turn_end({}, ctx)
  handlers.turn_end({}, ctx)
  expect(emit.mock.calls.filter(([channel]) => channel === 'omp-review-loop:reconcile')).toEqual([
    ['omp-review-loop:reconcile', undefined],
  ])
  vi.advanceTimersByTime(30_000)
  expect(emit.mock.calls.filter(([channel]) => channel === 'omp-review-loop:reconcile')).toHaveLength(2)
  vi.mocked(detectPendingOperatorDecisionCards).mockReturnValue({ ids: [], cards: [], missing: 0 })
  handlers.turn_end({}, ctx)
  expect(writePaneState).toHaveBeenLastCalledWith('/cache', expect.objectContaining({ unnumberedDecisions: undefined }))
  handlers.session_shutdown({}, ctx)
})

it('publishes the live review-loop projection instead of the journal scan, counting only operator proposals', () => {
  vi.stubEnv('OMP_IDENTITY', '1')
  vi.stubEnv('TERN_PANE', '123')
  const handlers: Record<string, (event: unknown, ctx: ExtensionContext) => unknown> = {}
  const pi = {
    on: (name: string, handler: (typeof handlers)[string]) => {
      handlers[name] = handler
    },
    registerCommand: vi.fn(),
    events: { emit: vi.fn(), hasListeners: (channel: string) => channel.startsWith('omp-review-loop:') },
  } as unknown as ExtensionAPI
  const ctx = {
    cwd: '/repo',
    hasUI: true,
    agent: { kind: 'main' },
    sessionManager: { getSessionId: () => 'session' },
    ui: { setStatus: vi.fn(), notify: vi.fn() },
  } as unknown as ExtensionContext
  const card = { reference: 'D009', pr: 3, goal: 'Clos', at: 4, binding: 'c'.repeat(32), project: 'app' }
  const closed = { ...card, delegated: true, responder: 'independent' as const }
  vi.mocked(projectDecisionCards).mockReturnValue({ ids: [], cards: [closed], missing: 0 })
  extension(pi)
  handlers.session_start({}, ctx)
  expect(projectDecisionCards).toHaveBeenCalledWith(
    pi.events,
    'omp-review-loop',
    ['/repo/.git'],
    '/repo',
    'session',
    expect.objectContaining({ repoKey: '/repo/.git' }),
  )
  expect(detectPendingOperatorDecisionCards).not.toHaveBeenCalled()
  expect(writePaneState).toHaveBeenLastCalledWith(
    '/cache',
    expect.objectContaining({ pendingDecisions: undefined, pendingDecisionIds: undefined, decisions: [closed] }),
  )
})
