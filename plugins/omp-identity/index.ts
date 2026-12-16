import type { ExtensionAPI, ExtensionContext } from '@oh-my-pi/pi-coding-agent'
import {
  detectGitIdentity,
  detectReviewLoopPr,
  extractIssueFromBranch,
  formatOmpStatus,
  type PaneState,
  paneDirectory,
  processStart,
  pruneStalePaneStates,
  removePaneState,
  resolveRole,
  writePaneState,
} from './state.ts'

export default function ompIdentityExtension(pi: ExtensionAPI) {
  if (process.env.OMP_IDENTITY === '0') return
  let last: PaneState | undefined
  let ownedPane: string | undefined
  function sync(ctx: ExtensionContext) {
    if (ctx.agent.kind === 'sub') return
    const pane = process.env.TERN_PANE || ''
    const git = detectGitIdentity(ctx.cwd)
    const sessionId = ctx.sessionManager.getSessionId()
    const resolved = resolveRole(git?.repoKey, sessionId, pane)
    const { claimedRepo, claimedRepoKey, ...roleFields } =
      resolved.role === 'orchestrator' ? resolved : { claimedRepo: undefined, claimedRepoKey: undefined, ...resolved }
    const record: PaneState = {
      schema: 1,
      pane,
      pid: process.pid,
      procStart: processStart(process.pid),
      sessionId,
      repo: git?.repo ?? claimedRepo,
      repoKey: git?.repoKey ?? claimedRepoKey,
      branch: git?.branch,
      issue: git ? extractIssueFromBranch(git.branch) : undefined,
      pr: git ? detectReviewLoopPr(git.repoKey, git.tree, git.headSha) : undefined,
      ...roleFields,
      updatedAt: Date.now(),
    }
    last = record
    ctx.ui?.setStatus?.('omp-identity', formatOmpStatus(record))
    if (/^[1-9][0-9]*$/.test(pane)) {
      try {
        writePaneState(paneDirectory(), record)
        ownedPane = pane
      } catch {
        /* Status remains available without the pane cache. */
      }
    }
  }
  pi.on('session_start', (_event, ctx) => {
    if (ctx.agent.kind !== 'sub') {
      pruneStalePaneStates(paneDirectory())
      sync(ctx)
    }
  })
  pi.on('before_agent_start', (_event, ctx) => sync(ctx))
  pi.on('turn_end', (_event, ctx) => sync(ctx))
  pi.on('session_switch', (_event, ctx) => sync(ctx))
  pi.on('tool_execution_end', (event, ctx) => {
    if (event.toolName === 'bash' || event.toolName === 'review_loop') sync(ctx)
  })
  pi.on('session_shutdown', (_event, ctx) => {
    if (ctx.agent.kind !== 'sub' && ownedPane) removePaneState(paneDirectory(), ownedPane)
  })
  pi.registerCommand('omp-identity', {
    description: 'Show the current OMP session identity',
    handler: async (_args, ctx) => {
      if (ctx.agent.kind === 'sub') return
      sync(ctx)
      ctx.ui.notify(last ? formatOmpStatus(last) || 'No repository identity' : 'No repository identity', 'info')
    },
  })
}
