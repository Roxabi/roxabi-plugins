import { createHash, randomUUID } from 'node:crypto'
import type { ExtensionAPI, ExtensionContext } from '@oh-my-pi/pi-coding-agent'
import { askInbox } from './dialog.ts'
import { observeJournal, snapshots } from './journal.ts'
import { delegationTargets, type PendingReview, type ProposalKey, pendingReviews } from './loop.ts'
import type { StoredDecision } from './types.ts'
import { inReviewedTree } from './workspace.ts'

export function inbox() {
  const items = []
  for (const { path, entries } of snapshots()) {
    for (const proposal of pendingReviews(entries)) {
      items.push({ ...proposal, path, state: `awaiting_${proposal.authority}` })
    }
  }
  return items.sort((a, b) => a.at - b.at)
}

// A PID can be reused and a session can be restored. This identifier is minted on
// load, never restored from the environment, journal or caller's proposal key.
export const dispatcherInstance = randomUUID()

export function dispatcherFingerprint(session?: string, instance?: string) {
  if (!session || !instance) return undefined
  return createHash('sha256')
    .update(JSON.stringify([session, instance]))
    .digest('hex')
}

function assignedTo(row: PendingReview, session: string | undefined) {
  return (
    (row.authority === 'coordinator' || row.reviewRiskOnly) &&
    row.coordinator === process.pid &&
    session !== undefined &&
    row.coordinatorSession === session
  )
}

function assigned(sessionId: string) {
  const session = dispatcherFingerprint(sessionId, dispatcherInstance)
  return inbox().filter((row) => assignedTo(row, session))
}

// Discovery grants nothing. Re-read the assignment and the exact proposal again at decision time.
export function delegated(sessionId: string) {
  return assigned(sessionId).map(({ path: _, coordinatorSession: _session, ...item }) => item)
}

function matchesProposal(row: ProposalKey, key: ProposalKey) {
  return row.tree === key.tree && row.sha === key.sha && row.review === key.review && row.decisionId === key.decisionId
}

type Coordination = ProposalKey & { action?: 'confirm' | 'revise' | 'stop'; feedback?: string }
type Owns = (ctx: ExtensionContext, key: ProposalKey, decision: StoredDecision) => boolean

export function coordinate(key: Coordination, sessionId: string, owns?: (proposal: PendingReview) => boolean) {
  const item = assigned(sessionId).find((row) => matchesProposal(row, key))
  if (!item || owns?.(item)) throw new Error('No matching technical decision delegated to this session')
  const { tree, sha, review, decisionId, action = 'confirm', feedback } = key
  inReviewedTree(tree, item.path, (loop) =>
    loop.coordinate(review, decisionId, process.pid, item.coordinatorSession, action, feedback),
  )
  const next = {
    confirm: 'The review owner resumes the correction. No approval or merge is implied.',
    revise: 'The review owner must redesign within the original mandate. No correction is authorized.',
    stop: 'The review is stopped without approval.',
  }
  return { coordinated: { tree, sha, review, decisionId }, action, next: next[action] }
}

type DelegationRequest = { kind: 'delegate' | 'revoke'; pr: number; tree?: string }

function targetFor({ pr, tree }: DelegationRequest) {
  const matches = []
  for (const { path, entries } of snapshots()) {
    const target = delegationTargets(entries).find((item) => item.pr === pr && (!tree || item.tree === tree))
    if (target) matches.push({ ...target, path })
  }
  if (!matches.length) throw new Error(`Aucune revue locale pour la PR #${pr} dans ce dépôt.`)
  if (matches.length > 1)
    throw new Error(
      `Plusieurs dépôts pour la PR #${pr}. Précisez le répertoire : ${matches.map((m) => m.tree).join(' · ')}`,
    )
  return matches[0]
}

export function delegations(pi: ExtensionAPI, owns: Owns) {
  const watches = new Map<string, () => void>()
  const clear = () => {
    for (const stop of watches.values()) stop()
  }
  pi.on('session_switch', clear)
  pi.on('session_shutdown', clear)

  function watch(ctx: ExtensionContext, path: string, pr: number, session: string, signalFirst: boolean) {
    const key = `${path}:${pr}`
    watches.get(key)?.()
    const reader = observeJournal(path)
    // A previous worktree can still raise a risk while the new head needs a technical decision.
    const seen = new Set<number>()
    const stop = () => {
      ctx.clearTimer(timer)
      reader.close()
      watches.delete(key)
    }
    const check = () => {
      if (session !== dispatcherFingerprint(ctx.sessionManager.getSessionId(), dispatcherInstance)) return stop()
      const entries = reader.changes()
      if (!entries) return
      const grant = entries.findLast(({ event }) => event.kind === 'delegation' && event.pr === pr)?.event
      if (grant?.kind !== 'delegation' || grant.target?.session !== session || grant.target.pid !== process.pid)
        return stop()
      for (const item of pendingReviews(entries)) {
        if (item.pr !== pr || seen.has(item.decisionId) || !assignedTo(item, session) || owns(ctx, item, item.decision))
          continue
        seen.add(item.decisionId)
        if (signalFirst) {
          pi.sendMessage(
            {
              customType: 'review-loop',
              display: true,
              content: `PR #${pr} · décision ${item.decisionId} : consulte review_loop delegated. ${item.reviewRiskOnly ? 'Vérifie le déclencheur du risque. Si seul un développement hypothétique le crée, renvoie le plan avec revise sans durcissement. Aucun risque ne peut être accepté à la place de l’opérateur.' : 'Arbitrage technique délégué : guide la session dans le mandat initial.'}`,
            },
            { deliverAs: 'nextTurn', triggerTurn: true },
          )
        }
      }
      signalFirst = true
    }
    const timer = ctx.setInterval(check, 2000)
    watches.set(key, stop)
    check()
  }

  return async (ctx: ExtensionContext, request: DelegationRequest, fromCommand: boolean, signal?: AbortSignal) => {
    if (!ctx.hasUI || !ctx.ui.confirm) throw new Error('Delegation requires interactive operator confirmation')
    const sessionId = ctx.sessionManager.getSessionId()
    const session = dispatcherFingerprint(sessionId, dispatcherInstance)
    if (!session) throw new Error('Missing orchestrator session')
    const { pr, tree, path, review, sha, delegationId, delegate } = targetFor(request)
    const granting = request.kind === 'delegate'
    if (granting) {
      if (inbox().some((item) => item.path === path && item.pr === pr && owns(ctx, item, item.decision)))
        throw new Error('Delegate from the orchestrator, not the proposing session')
    } else if (!delegate) throw new Error('No explicit delegation to revoke for this PR')
    const title = granting ? `Déléguer la PR #${pr} à cette session ?` : `Révoquer la délégation de la PR #${pr} ?`
    const description = granting
      ? `Cette session (${process.pid}) pourra autoriser une correction technique, demander un autre plan ou arrêter la revue pour les arbitrages restants de cette PR, même après épuisement du budget. Elle pourra renvoyer un risque hypothétique, jamais accepter de risque supplémentaire, changer le périmètre ou les critères, approuver ou fusionner.${delegate ? ` Remplace la délégation au processus ${delegate}.` : ''}`
      : `Cette session retirera au processus ${delegate} le droit de trancher les prochains arbitrages techniques. Les décisions déjà enregistrées restent valables.`
    const confirmed = await ctx.ui.confirm(title, `${tree} · ${sha.slice(0, 8)}\n${description}`, { signal })
    if (confirmed !== true || signal?.aborted || sessionId !== ctx.sessionManager.getSessionId())
      return { state: 'cancelled', pr } as const
    inReviewedTree(tree, path, (loop) =>
      loop.setDelegation(pr, review, delegationId, granting ? { pid: process.pid, session } : undefined),
    )
    if (granting) watch(ctx, path, pr, session, fromCommand)
    else watches.get(`${path}:${pr}`)?.()
    return granting
      ? ({
          state: 'delegated',
          pr,
          tree,
          next: 'Check delegated now. Use coordinate with feedback. For reviewRiskOnly, only revise speculative hardening; leave real exposure to the operator.',
        } as const)
      : ({ state: 'revoked', pr, tree } as const)
  }
}

export async function showInbox(ctx: ExtensionContext, pr?: number, target?: ProposalKey, signal?: AbortSignal) {
  if (!ctx.hasUI || !ctx.ui.formDialog || (ctx.mode === 'tui' && !ctx.ui.custom))
    throw new Error('Open the inbox in an interactive OMP session with form support')
  const all = inbox()
  const items =
    pr === undefined ? all : all.filter((item) => item.pr === pr && (!target || matchesProposal(item, target)))
  if (target && !items.length) throw new Error('This decision is no longer pending. Check the review inbox.')
  if (pr !== undefined && items.length > 1) {
    ctx.ui.notify(
      `Plusieurs dépôts ont une PR #${pr} en attente. Ouvrez /review-loop inbox pour identifier le dossier.`,
      'warning',
    )
    return { state: 'ambiguous' as const }
  }
  if (!items.length) {
    ctx.ui.notify(
      pr === undefined ? 'Aucun arbitrage en attente.' : `Aucun arbitrage en attente pour la PR #${pr}.`,
      'info',
    )
    return { state: 'empty' as const }
  }
  const answers = await askInbox(ctx, items, signal)
  const recorded = []
  for (const [index, item] of items.entries()) {
    const answer = answers[index]
    if (!answer) continue
    const label = `${item.tree} · #${item.pr} · ${item.sha.slice(0, 8)}`
    try {
      inReviewedTree(item.tree, item.path, (loop) => {
        const current = loop.status()
        if (
          current.phase !== 'operator' ||
          current.review !== item.review ||
          current.pr !== item.pr ||
          current.sha !== item.sha ||
          current.decisionAt !== item.at
        )
          throw new Error('Proposition périmée')
        loop.operator(item.review, answer.action, item.decisionId, answer.feedback)
      })
    } catch (error) {
      ctx.ui.notify(`${label} : réponse non enregistrée. ${error instanceof Error ? error.message : error}`, 'error')
      continue
    }
    const action = answer.revision ? 'revise' : answer.action
    recorded.push({ pr: item.pr, decisionId: item.decisionId, action })
    ctx.ui.notify(`${label} : ${action} enregistré${answer.feedback ? ' avec note' : ''}.`, 'info')
  }
  return { state: recorded.length ? 'recorded' : 'not_recorded', recorded } as const
}

// Read-only bridge for monitors. Only the interactive command records human decisions.
if (import.meta.main)
  console.log(JSON.stringify(inbox().map(({ path: _, coordinatorSession: _session, ...item }) => item)))
