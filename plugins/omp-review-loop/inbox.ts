import { createHash, randomUUID } from 'node:crypto'
import type { ExtensionContext } from '@oh-my-pi/pi-coding-agent'
import { askInbox } from './dialog.ts'
import { snapshots } from './journal.ts'
import { type ProposalKey, pendingReviews } from './loop.ts'
import { inReviewedTree } from './workspace.ts'

function inbox() {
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

export function coordinate(key: ProposalKey, sessionId: string) {
  const session = dispatcherFingerprint(sessionId, dispatcherInstance)
  const item = inbox().find(
    (row) =>
      row.authority === 'coordinator' &&
      row.coordinator === process.pid &&
      session !== undefined &&
      row.coordinatorSession === session &&
      row.tree === key.tree &&
      row.sha === key.sha &&
      row.review === key.review &&
      row.decisionId === key.decisionId,
  )
  if (!item) throw new Error('No matching technical decision delegated to this session')
  inReviewedTree(item.tree, item.path, (loop) => loop.coordinate(item.review, item.decisionId, process.pid))
  return { coordinated: key, next: 'The review owner resumes the correction. No approval or merge is implied.' }
}

export async function showInbox(ctx: ExtensionContext) {
  if (!ctx.hasUI || !ctx.ui.formDialog) throw new Error('Open the inbox in an interactive session')
  const items = inbox()
  if (!items.length) {
    ctx.ui.notify('Aucun arbitrage en attente.', 'info')
    return
  }
  const answers = await askInbox(ctx, items)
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
        loop.operator(item.review, answer, item.decisionId)
      })
    } catch (error) {
      ctx.ui.notify(`${label} : réponse non enregistrée. ${error instanceof Error ? error.message : error}`, 'error')
      continue
    }
    ctx.ui.notify(`${label} : ${answer} enregistré.`, 'info')
  }
}

// Read-only bridge for monitors. Only the interactive command records human decisions.
if (import.meta.main)
  console.log(JSON.stringify(inbox().map(({ path: _, coordinatorSession: _session, ...item }) => item)))
