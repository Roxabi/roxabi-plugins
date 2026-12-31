import { type ChildProcess, execFile } from 'node:child_process'
import { isDeepStrictEqual } from 'node:util'
import type { ExtensionAPI, ExtensionContext } from '@oh-my-pi/pi-coding-agent'
import {
  captureParentBinding,
  consumeOpenRequests,
  detectGitIdentity,
  detectPendingOperatorDecisionCards,
  detectReviewLoopPr,
  extractIssueFromBranch,
  formatOmpStatus,
  isNestedPaneProcess,
  liveInspectPanes,
  openTokenFor,
  type PaneState,
  type ParentBinding,
  paneDirectory,
  processStart,
  projectDecisionCards,
  pruneStalePaneStates,
  type ReviewSource,
  removeOpenRequests,
  removePaneState,
  resolveRole,
  writePaneState,
} from './state.ts'

const RECONCILE_INTERVAL_MS = 30_000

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
  let claimedOwnerEnv: string | undefined
  let reconcileAt = 0
  let origin: 'review' | 'other' | undefined

  // Only pane IDs belong to the Tern instance. Recompute claims and done marks
  // for the current session, even when an inspection fails or is still pending.
  let livePanes: ReadonlySet<number> | null = null
  let inspection: ChildProcess | undefined
  const readPanes = () => livePanes

  function refreshPanes() {
    if (!inspection) {
      inspection = execFile('tern', ['inspect', '--json'], { timeout: 5_000 }, (error, output) => {
        inspection = undefined
        if (error || !current) return
        const next = liveInspectPanes(output)
        if (!next || isDeepStrictEqual(next, livePanes)) return
        livePanes = next
        sync(current)
      })
    }
    return livePanes
  }

  function sync(ctx: ExtensionContext, panes = readPanes) {
    if (ctx.agent.kind === 'sub' || binding === undefined || ctx.hasUI === false) return
    current = ctx
    const git = detectGitIdentity(ctx.cwd)
    const sessionId = ctx.sessionManager.getSessionId()
    const resolved = resolveRole(git?.repoKey, sessionId, pane, process.env, process.pid, binding, panes)
    const { claimedRepo, claimedRepoKey, claimedRepoKeys, claimCount, matchesCwdRepo, ...roleFields } =
      resolved.role === 'orchestrator'
        ? resolved
        : {
            claimedRepo: undefined,
            claimedRepoKey: undefined,
            claimedRepoKeys: [] as string[],
            claimCount: 0,
            matchesCwdRepo: false,
            ...resolved,
          }
    const preferClaimedRepo =
      resolved.role === 'orchestrator' && Boolean(claimedRepo) && (!git || !matchesCwdRepo || claimCount > 1)
    const decisionRepos =
      resolved.role === 'orchestrator'
        ? [...claimedRepoKeys, ...(git?.repoKey ? [git.repoKey] : [])]
        : git?.repoKey
          ? [git.repoKey]
          : []
    const source: ReviewSource = pi.events.hasListeners('omp-oversight:projection')
      ? 'omp-oversight'
      : 'omp-review-loop'
    const tree = resolved.role === 'orchestrator' ? undefined : git?.tree
    const {
      ids: pendingDecisionIds,
      cards: decisions,
      missing,
      pr: followedPr,
    } = projectDecisionCards(pi.events, source, decisionRepos, tree, sessionId, git) ??
    (source === 'omp-review-loop'
      ? { ...detectPendingOperatorDecisionCards(decisionRepos, tree), pr: undefined }
      : { ids: [], cards: [], missing: 0, pr: undefined })
    const pendingDecisions = pendingDecisionIds.length
    // Tern may only offer clicks while the review plugin listens in this session.
    const listening = pi.events.hasListeners(`${source}:open`)
    // Ask the numbering owner to repair unnumbered proposals, at most once per interval; the next tick rescans.
    if (missing === 0) reconcileAt = 0
    else if (pi.events.hasListeners('omp-review-loop:reconcile') && Date.now() - reconcileAt >= RECONCILE_INTERVAL_MS) {
      reconcileAt = Date.now()
      pi.events.emit('omp-review-loop:reconcile', undefined)
    }
    const record: Omit<PaneState, 'updatedAt'> = {
      schema: 1,
      pane,
      pid: process.pid,
      procStart,
      sessionId,
      repo: preferClaimedRepo ? claimedRepo : (git?.repo ?? claimedRepo),
      repoKey: git?.repoKey ?? claimedRepoKey,
      branch: git?.branch,
      issue: git ? extractIssueFromBranch(git.branch) : undefined,
      pr: source === 'omp-review-loop' && git ? detectReviewLoopPr(git.repoKey, git.tree, git.headSha) : followedPr,
      pendingDecisions: pendingDecisions > 0 ? pendingDecisions : undefined,
      quietReview: origin === 'review' && resolved.role === 'orchestrator' ? true : undefined,
      pendingDecisionIds: pendingDecisions > 0 ? pendingDecisionIds.slice(0, 64) : undefined,
      decisions: decisions.length > 0 ? decisions : undefined,
      unnumberedDecisions: missing > 0 ? missing : undefined,
      openToken: listening && procStart ? openTokenFor({ pane, pid: process.pid, procStart }, sessionId) : undefined,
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
    if (dir && published !== last && !isNestedPaneProcess(pane, process.env, process.pid)) {
      if (!claimedOwnerEnv && procStart) {
        claimedOwnerEnv = `${pane}:${process.pid}:${procStart}`
        process.env.OMP_IDENTITY_PANE_OWNER = claimedOwnerEnv
      }
      try {
        writePaneState(dir, { ...record, updatedAt: Date.now() })
        published = last
      } catch {
        /* Keep OMP status when the cache is unavailable. */
      }
    }
    // Only the interactive owner of the published pane may consume Tern open requests.
    if (dir && published && procStart && !isNestedPaneProcess(pane, process.env, process.pid)) {
      // Dispatch against what this session itself published, and only to an active listener.
      const token = listening && published?.openToken === last?.openToken ? published?.openToken : undefined
      const { targets, missed } = consumeOpenRequests(
        dir,
        { pane, pid: process.pid, procStart },
        token ? { token, cards: published?.decisions ?? [] } : undefined,
      )
      // omp-oversight keeps no session context of its own.
      for (const target of targets) pi.events.emit(`${source}:open`, { ...target, ctx })
      if (missed > 0) {
        ctx.ui.notify(
          'Ouverture depuis Tern impossible : ni omp-oversight ni omp-review-loop n’est actif dans cette session.',
          'warning',
        )
      }
    }
  }
  pi.on('session_start', (_event, ctx) => {
    if (ctx.agent.kind === 'sub' || ctx.hasUI === false) return
    discardOpenRequests()
    if (binding === undefined) binding = captureParentBinding() ?? null
    if (dir && !isNestedPaneProcess(pane, process.env, process.pid)) pruneStalePaneStates(dir)
    sync(ctx, refreshPanes)
    timer ??= setInterval(() => {
      if (current) sync(current, refreshPanes)
    }, 3_000).unref()
  })
  // Only an internal review wake may silence a completion. Never infer the
  // origin from a pending card: a prompt can arrive while a decision is open.
  pi.on('agent_start', (_event, ctx) => {
    if (ctx.agent.kind === 'sub') return
    origin = undefined
    if (last?.quietReview) sync(ctx)
  })
  pi.on('message_start', ({ message }, ctx) => {
    if (ctx.agent.kind === 'sub' || !dir || origin === 'other') return
    if (message.role === 'custom' && message.customType === 'review-loop' && message.display === false) {
      if (!origin) {
        origin = 'review'
        sync(ctx)
      }
    } else if (!origin || message.role === 'user' || message.role === 'custom') {
      origin = 'other'
      if (last?.quietReview) sync(ctx)
    }
  })
  pi.on('before_agent_start', (_event, ctx) => sync(ctx))
  pi.on('turn_end', (_event, ctx) => sync(ctx))
  // Clicks made in the previous session must not reach the new one.
  const discardOpenRequests = () => {
    if (dir && procStart) removeOpenRequests(dir, { pane, pid: process.pid, procStart })
  }
  pi.on('session_switch', (_event, ctx) => {
    origin = undefined
    discardOpenRequests()
    sync(ctx, refreshPanes)
  })
  pi.on('tool_execution_end', (event, ctx) => {
    if (['bash', 'eval', 'oversight', 'review_loop'].includes(event.toolName)) sync(ctx)
  })
  pi.on('session_shutdown', (_event, ctx) => {
    if (ctx.agent.kind === 'sub') return
    clearInterval(timer)
    timer = undefined
    current = undefined
    inspection?.kill()
    livePanes = null
    if (dir && published) {
      removeOpenRequests(dir, published)
      removePaneState(dir, published)
    }
    published = undefined
    if (claimedOwnerEnv && process.env.OMP_IDENTITY_PANE_OWNER === claimedOwnerEnv) {
      delete process.env.OMP_IDENTITY_PANE_OWNER
    }
    claimedOwnerEnv = undefined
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
