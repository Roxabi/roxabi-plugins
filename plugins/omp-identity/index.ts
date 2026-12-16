import { isDeepStrictEqual } from 'node:util'
import type { ExtensionAPI, ExtensionContext } from '@oh-my-pi/pi-coding-agent'
import {
  captureParentBinding,
  detectGitIdentity,
  detectReviewLoopPr,
  extractIssueFromBranch,
  formatOmpStatus,
  type PaneState,
  type ParentBinding,
  paneDirectory,
  processStart,
  pruneStalePaneStates,
  removePaneState,
  resolveRole,
  writePaneState,
} from './state.ts'

export default function ompIdentityExtension(pi: ExtensionAPI) {
  if (process.env.OMP_IDENTITY === '0') return
  const pane = process.env.TERN_PANE || ''
  const procStart = /^[1-9][0-9]*$/.test(pane) ? processStart(process.pid) : undefined
  const dir = procStart ? paneDirectory() : undefined
  let binding: ParentBinding | null | undefined
  let current: ExtensionContext | undefined
  let timer: NodeJS.Timeout | undefined
  let last: Omit<PaneState, 'updatedAt'> | undefined
  let published: typeof last
  let status: string | undefined
  let ui: ExtensionContext['ui'] | undefined

  function sync(ctx: ExtensionContext) {
    if (ctx.agent.kind === 'sub' || binding === undefined) return
    current = ctx
    const git = detectGitIdentity(ctx.cwd)
    const sessionId = ctx.sessionManager.getSessionId()
    const resolved = resolveRole(git?.repoKey, sessionId, pane, process.env, process.pid, binding)
    const { claimedRepo, claimedRepoKey, ...roleFields } =
      resolved.role === 'orchestrator' ? resolved : { claimedRepo: undefined, claimedRepoKey: undefined, ...resolved }
    const record: Omit<PaneState, 'updatedAt'> = {
      schema: 1,
      pane,
      pid: process.pid,
      procStart,
      sessionId,
      repo: git?.repo ?? claimedRepo,
      repoKey: git?.repoKey ?? claimedRepoKey,
      branch: git?.branch,
      issue: git ? extractIssueFromBranch(git.branch) : undefined,
      pr: git ? detectReviewLoopPr(git.repoKey, git.tree, git.headSha) : undefined,
      ...roleFields,
    }
    let nextStatus = status
    if (!isDeepStrictEqual(last, record)) {
      last = record
      nextStatus = formatOmpStatus(record)
    }
    if (nextStatus !== status || ui !== ctx.ui) {
      status = nextStatus
      ui = ctx.ui
      ui.setStatus('omp-identity', status)
    }
    if (dir && published !== last) {
      try {
        writePaneState(dir, { ...record, updatedAt: Date.now() })
        published = last
      } catch {
        /* Keep OMP status when the cache is unavailable. */
      }
    }
  }
  pi.on('session_start', (_event, ctx) => {
    if (ctx.agent.kind === 'sub') return
    if (binding === undefined) binding = captureParentBinding() ?? null
    if (dir) pruneStalePaneStates(dir)
    sync(ctx)
    timer ??= setInterval(() => {
      if (current?.isIdle()) sync(current)
    }, 3_000).unref()
  })
  pi.on('before_agent_start', (_event, ctx) => sync(ctx))
  pi.on('turn_end', (_event, ctx) => sync(ctx))
  pi.on('session_switch', (_event, ctx) => sync(ctx))
  pi.on('tool_execution_end', (event, ctx) => {
    if (event.toolName === 'bash' || event.toolName === 'review_loop') sync(ctx)
  })
  pi.on('session_shutdown', (_event, ctx) => {
    if (ctx.agent.kind === 'sub') return
    clearInterval(timer)
    timer = undefined
    current = undefined
    if (dir && published) removePaneState(dir, published)
    published = undefined
  })
  pi.registerCommand('omp-identity', {
    description: 'Show the current OMP session identity',
    handler: async (_args, ctx) => {
      if (ctx.agent.kind === 'sub') return
      sync(ctx)
      ctx.ui.notify(status || 'No repository identity', 'info')
    },
  })
}
