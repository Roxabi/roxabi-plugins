import { isDeepStrictEqual } from 'node:util'
import type { ExtensionAPI, ExtensionContext } from '@oh-my-pi/pi-coding-agent'
import type { ProposalKey, ReviewLoop } from './loop.ts'
import type { StoredDecision } from './types.ts'

const marker = 'review-loop-wait'
type Wait = { session: string; cwd: string; review: number; decisionId: number; sha: string }

// Before the wait marker existed, only a paired decision call + successful result in the
// original session proves authorship. Seeing the proposal via status or arbitrate does not.
function ownsLegacyDecision(ctx: ExtensionContext, key: ProposalKey, decision: StoredDecision) {
  const header = ctx.sessionManager.getHeader()
  if (
    !header ||
    header.id !== ctx.sessionManager.getSessionId() ||
    header.cwd !== key.tree ||
    header.parentSession ||
    header.previousSessionFiles?.length
  )
    return false

  const expected = { kind: 'decision', review: key.review, decision }
  const calls = new Set<string>()
  for (const entry of ctx.sessionManager.getBranch()) {
    if (entry.type !== 'message') continue
    const message = entry.message
    if (message.role === 'assistant') {
      for (const part of message.content) {
        if (part.type !== 'toolCall' || !part.id) continue
        if (part.name === 'review_loop' && isDeepStrictEqual(part.arguments.action, expected)) calls.add(part.id)
        else calls.delete(part.id)
      }
    } else if (message.role === 'toolResult' && calls.delete(message.toolCallId)) {
      if (message.toolName !== 'review_loop' || message.isError !== false) continue
      const state = message.details as (Partial<ProposalKey> & { phase?: string; decision?: unknown }) | undefined
      if (
        state?.phase === 'operator' &&
        state.review === key.review &&
        state.decisionId === key.decisionId &&
        state.sha === key.sha &&
        isDeepStrictEqual(state.decision, decision)
      )
        return true
    }
  }
  return false
}

// A journal can be shared by many sessions. Only the owner that queued this exact decision wakes.
export function continuations(pi: ExtensionAPI, get: (cwd: string) => ReviewLoop | undefined) {
  let cancel: (() => void) | undefined
  let active: Wait | undefined

  function arm(ctx: ExtensionContext, wait: Wait) {
    cancel?.()
    active = wait
    const timer = ctx.setInterval(() => {
      if (ctx.cwd !== wait.cwd || ctx.sessionManager.getSessionId() !== wait.session) {
        cancel?.()
        return
      }
      const loop = get(ctx.cwd)
      const gate = loop?.gate()
      if (
        gate?.phase === 'operator' &&
        gate.review === wait.review &&
        gate.sha === wait.sha &&
        gate.decisionId === wait.decisionId
      )
        return
      const state = loop?.status()
      cancel?.()
      pi.appendEntry(marker, null)
      if (!state || state.phase === 'idle' || state.review !== wait.review || state.sha !== wait.sha) return
      const rejected = state.phase === 'diagnosis' && state.operator === 'keep'
      if (!rejected && (state.phase !== 'correction' || state.decisionId !== wait.decisionId)) return
      pi.sendMessage(
        {
          customType: 'review-loop',
          display: true,
          content: `Review ${wait.review} (#${state.pr}): ${rejected ? 'keep the original mandate and redesign' : 'correction authorized, not approved for merge'}. Read review_loop status before resuming.`,
        },
        { deliverAs: 'nextTurn', triggerTurn: true },
      )
    }, 2000)
    cancel = () => {
      ctx.clearTimer(timer)
      active = undefined
      cancel = undefined
    }
  }

  function restore(ctx: ExtensionContext) {
    cancel?.()
    if (ctx.agent.kind !== 'main') return
    const entry = ctx.sessionManager.getBranch().findLast((e) => e.type === 'custom' && e.customType === marker)
    if (entry?.type !== 'custom' || !entry.data) return
    const wait = entry.data as Wait
    if (wait.session === ctx.sessionManager.getSessionId() && wait.cwd === ctx.cwd) arm(ctx, wait)
  }

  pi.on('session_start', (_, ctx) => restore(ctx))
  pi.on('session_switch', (_, ctx) => restore(ctx))
  pi.on('session_shutdown', () => cancel?.())

  return {
    owns(ctx: ExtensionContext, key: ProposalKey, decision: StoredDecision) {
      if ('changesScope' in decision) return ownsLegacyDecision(ctx, key, decision)
      return (
        active !== undefined &&
        active.session === ctx.sessionManager.getSessionId() &&
        active.cwd === ctx.cwd &&
        active.review === key.review &&
        active.sha === key.sha &&
        active.decisionId === key.decisionId
      )
    },
    queue(ctx: ExtensionContext, review: number, decisionId: number, sha: string) {
      const wait = { session: ctx.sessionManager.getSessionId(), cwd: ctx.cwd, review, decisionId, sha }
      pi.appendEntry(marker, wait)
      arm(ctx, wait)
    },
    clear() {
      if (!cancel) return
      cancel()
      pi.appendEntry(marker, null)
    },
  }
}
