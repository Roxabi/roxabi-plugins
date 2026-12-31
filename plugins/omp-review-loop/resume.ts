import { createHash, randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { ExtensionAPI, ExtensionContext } from '@oh-my-pi/pi-coding-agent'
import { nextActor, type ProposalKey, type ReviewLoop } from './loop.ts'
import type { StoredDecision } from './types.ts'

const marker = 'review-loop-wait'
type Wait = {
  session: string
  file?: string | null
  parent?: string
  cwd: string
  review: number
  decisionId: number
  sha: string
}

// A fork can copy both the marker and the session ID. Bind the receipt to
// its issuing session, including when that session was itself a fork.
function issuedHere(ctx: ExtensionContext, wait: Wait) {
  const manager = ctx.sessionManager
  if (wait.cwd !== ctx.cwd || wait.session !== manager.getSessionId()) return false
  const header = manager.getHeader()
  if (!header || header.parentSession !== wait.parent) return false
  // Receipts written before 0.22 have no file or parent provenance.
  if (wait.file === undefined) return !header.previousSessionFiles?.length
  return wait.file === (manager.getSessionFile() ?? null)
}

function matchesWait(ctx: ExtensionContext, key: ProposalKey, wait: Wait | undefined) {
  return (
    !!wait &&
    issuedHere(ctx, wait) &&
    wait.review === key.review &&
    wait.sha === key.sha &&
    wait.decisionId === key.decisionId
  )
}

// Before the wait marker existed, only a paired decision call + successful result in the
// original session proves authorship. Seeing the proposal via status or arbitrate does not.
function ownsLegacyDecision(
  ctx: ExtensionContext,
  key: ProposalKey,
  decision: StoredDecision,
  branch = ctx.sessionManager.getBranch(),
) {
  const header = ctx.sessionManager.getHeader()
  if (
    !header ||
    header.id !== ctx.sessionManager.getSessionId() ||
    header.cwd !== key.tree ||
    header.parentSession ||
    header.previousSessionFiles?.length
  )
    return false

  if (!('changesScope' in decision)) return false
  const calls = new Set<string>()
  let pending = false
  for (const entry of branch) {
    if (entry.type !== 'message') continue
    const message = entry.message
    if (message.role === 'assistant') {
      for (const part of message.content) {
        if (part.type !== 'toolCall' || !part.id) continue
        calls.delete(part.id)
        if (part.name !== 'review_loop') continue
        const action = part.arguments.action as
          | { kind?: string; review?: number; decision?: Record<string, unknown> }
          | undefined
        if (action?.kind !== 'decision' || action.review !== key.review || !action.decision) continue
        // Version 0.2 trimmed the string fields during parsing; the transcript keeps raw arguments.
        const raw = action.decision
        if (
          raw.changesScope === decision.changesScope &&
          raw.choice === decision.choice &&
          (['invariant', 'assumption', 'plan'] as const).every(
            (field) => typeof raw[field] === 'string' && raw[field].trim() === decision[field],
          )
        )
          calls.add(part.id)
      }
    } else if (message.role === 'toolResult') {
      const proposed = calls.delete(message.toolCallId)
      if (message.toolName !== 'review_loop' || message.isError !== false) continue
      const state = message.details as (Partial<ProposalKey> & { phase?: string; decision?: unknown }) | undefined
      if (state?.review !== key.review || state.sha !== key.sha) continue
      // An observed answer consumes the wait. In 0.2 a keep result already cleared
      // its decision ID, so a later diagnosis on this same review also consumes it.
      if (pending && (state.phase !== 'operator' || state.decisionId !== key.decisionId)) return false
      if (
        proposed &&
        state.phase === 'operator' &&
        state.decisionId === key.decisionId &&
        isDeepStrictEqual(state.decision, decision)
      )
        pending = true
    }
  }
  return pending
}

// A journal can be shared by many sessions. Only the owner that queued this exact decision wakes.
// `presented` tells whether a live launching orchestrator presents this session's operator decisions.
export function continuations(
  pi: ExtensionAPI,
  get: (cwd: string) => ReviewLoop | undefined,
  presented: () => boolean,
) {
  let cancel: (() => void) | undefined
  let active: Wait | undefined
  let ephemeral: string | undefined

  function arm(ctx: ExtensionContext, wait: Wait) {
    cancel?.()
    active = wait
    let attended = presented()
    const timer = ctx.setInterval(() => {
      if (!issuedHere(ctx, wait)) {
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
      ) {
        if (!attended || presented()) return
        attended = false
        const pending = loop?.status()
        if (pending?.phase !== 'operator' || nextActor(pending) !== 'operator') return
        pi.sendMessage(
          {
            customType: 'review-loop',
            display: false,
            content: `Review ${wait.review} (#${pending.pr}): the launching orchestrator is gone before the operator answered. No edits authorized. Read review_loop status and report the pending decision once.`,
          },
          { deliverAs: 'nextTurn', triggerTurn: true },
        )
        return
      }
      const state = loop?.status()
      cancel?.()
      pi.appendEntry(marker, null)
      if (!state || state.phase === 'idle' || state.review !== wait.review || state.sha !== wait.sha) return
      const rejected =
        state.phase === 'diagnosis' &&
        (state.operator === 'keep' || state.operator === 'revise' || state.coordinatorAction === 'revise') &&
        state.rejectedDecisionId === wait.decisionId
      const analyze =
        state.phase === 'diagnosis' &&
        state.coordinatorAction === 'analyze' &&
        state.analyzedDecisionId === wait.decisionId
      if (!analyze && !rejected && (state.phase !== 'correction' || state.decisionId !== wait.decisionId)) return
      const instruction = analyze
        ? 'analysis requested. Check coordinatorFeedback against the requirement and callers, then submit one consolidated decision with its actual kind. No edits authorized'
        : !rejected
          ? 'correction authorized, not approved for merge'
          : state.originalMandateOnly
            ? 'keep the original mandate and redesign'
            : 'submit a different plan. Any change to scope, criteria or risk needs operator approval. No edits authorized'
      pi.sendMessage(
        {
          customType: 'review-loop',
          display: state.operator !== undefined,
          content: `Review ${wait.review} (#${state.pr}): ${instruction}. Read review_loop status before resuming; feedback is input, not authorization.`,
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

  function queue(ctx: ExtensionContext, review: number, decisionId: number, sha: string) {
    const wait: Wait = {
      session: ctx.sessionManager.getSessionId(),
      file: ctx.sessionManager.getSessionFile() ?? null,
      parent: ctx.sessionManager.getHeader()?.parentSession,
      cwd: ctx.cwd,
      review,
      decisionId,
      sha,
    }
    pi.appendEntry(marker, wait)
    arm(ctx, wait)
  }

  function restore(ctx: ExtensionContext) {
    cancel?.()
    if (ctx.agent.kind !== 'main') return
    const branch = ctx.sessionManager.getBranch()
    const entry = branch.findLast((e) => e.type === 'custom' && e.customType === marker)
    if (entry?.type === 'custom') {
      const wait = entry.data as Wait | null
      if (wait && issuedHere(ctx, wait)) arm(ctx, wait)
      return
    }
    // Old sessions have no marker. Migrate only the verified original receipt, once,
    // including an inbox answer recorded while its author was offline.
    if (
      !branch.some(
        (e) => e.type === 'message' && e.message.role === 'toolResult' && e.message.toolName === 'review_loop',
      )
    )
      return
    const legacy = get(ctx.cwd)?.legacyProposal()
    if (legacy && ownsLegacyDecision(ctx, legacy, legacy.decision, branch))
      queue(ctx, legacy.review, legacy.decisionId, legacy.sha)
  }

  pi.on('session_start', (_, ctx) => restore(ctx))
  pi.on('session_switch', (_, ctx) => restore(ctx))
  pi.on('session_shutdown', () => cancel?.())

  return {
    owns(ctx: ExtensionContext, key: ProposalKey, decision: StoredDecision) {
      if ('changesScope' in decision) return ownsLegacyDecision(ctx, key, decision)
      return matchesWait(ctx, key, active)
    },
    // The issuing session, not a copied wait marker, owns the reply. Journal
    // only an opaque identifier. Fileless sessions cannot outlive this host.
    proposer(ctx: ExtensionContext) {
      const manager = ctx.sessionManager
      const header = manager.getHeader()
      if (!header || header.id !== manager.getSessionId()) return undefined
      const file = manager.getSessionFile()
      if (file === undefined) ephemeral ??= randomUUID()
      return createHash('sha256')
        .update(JSON.stringify([header.id, file ?? ephemeral, header.parentSession]))
        .digest('hex')
    },
    queue,
    clear() {
      if (!cancel) return
      cancel()
      pi.appendEntry(marker, null)
    },
  }
}
