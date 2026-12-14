import { createHash, randomUUID } from 'node:crypto'
import type { ExtensionContext } from '@oh-my-pi/pi-coding-agent'
import { askInbox } from './dialog.ts'
import { snapshots } from './journal.ts'
import { type ProposalKey, pendingReviews } from './loop.ts'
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

function assigned(sessionId: string) {
  const session = dispatcherFingerprint(sessionId, dispatcherInstance)
  return inbox().filter(
    (row) =>
      row.authority === 'coordinator' &&
      row.coordinator === process.pid &&
      session !== undefined &&
      row.coordinatorSession === session,
  )
}

// Discovery grants nothing. Re-read the assignment and the exact proposal again at decision time.
export function delegated(sessionId: string) {
  return assigned(sessionId).map(({ path: _, coordinatorSession: _session, ...item }) => item)
}

export function coordinate(key: ProposalKey, sessionId: string) {
  const item = assigned(sessionId).find(
    (row) =>
      row.tree === key.tree && row.sha === key.sha && row.review === key.review && row.decisionId === key.decisionId,
  )
  if (!item) throw new Error('No matching technical decision delegated to this session')
  inReviewedTree(item.tree, item.path, (loop) => loop.coordinate(item.review, item.decisionId, process.pid))
  return { coordinated: key, next: 'The review owner resumes the correction. No approval or merge is implied.' }
}

export async function showInbox(ctx: ExtensionContext, pr?: number, target?: ProposalKey, signal?: AbortSignal) {
  if (!ctx.hasUI || !ctx.ui.formDialog || (ctx.mode === 'tui' && !ctx.ui.custom))
    throw new Error('Open the inbox in an interactive OMP session with form support')
  const all = inbox()
  const items = pr === undefined ? all : all.filter((item) => item.pr === pr)
  if (pr !== undefined && items.length > 1) {
    ctx.ui.notify(
      `Plusieurs dépôts ont une PR #${pr} en attente. Ouvrez /review-loop inbox pour identifier le dossier.`,
      'warning',
    )
    return { state: 'ambiguous' as const }
  }
  const selected = items[0]
  if (
    target &&
    (selected?.tree !== target.tree ||
      selected.sha !== target.sha ||
      selected.review !== target.review ||
      selected.decisionId !== target.decisionId)
  )
    throw new Error('This decision is no longer pending. Check the review inbox.')
  if (!items.length) {
    ctx.ui.notify(
      pr === undefined ? 'Aucun arbitrage en attente.' : `Aucun arbitrage en attente pour la PR #${pr}.`,
      'info',
    )
    return { state: 'empty' as const }
  }
  const answers = await askInbox(ctx, items, all, inbox, signal)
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
    const action = answer.feedback ? 'revise' : answer.action
    recorded.push({ pr: item.pr, decisionId: item.decisionId, action })
    ctx.ui.notify(`${label} : ${answer.feedback ? 'retour enregistré' : `${answer.action} enregistré`}.`, 'info')
  }
  return { state: recorded.length ? 'recorded' : 'not_recorded', recorded } as const
}

// Read-only bridge for monitors. Only the interactive command records human decisions.
if (import.meta.main)
  console.log(JSON.stringify(inbox().map(({ path: _, coordinatorSession: _session, ...item }) => item)))
