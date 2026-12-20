import type { ExtensionContext } from '@oh-my-pi/pi-coding-agent'
import {
  type DecisionRecord,
  decisionBinding,
  decisionHistoryReport,
  decisionNumber,
  existingDecisionNumber,
  existingDecisionNumbers,
  snapshots,
} from './decisions.ts'
import { askInbox } from './dialog.ts'
import { openReader, readEntries } from './journal.ts'
import { delegationTargets, type PendingReview, type ProposalKey, pendingReviews } from './loop.ts'
import { dispatcher, type Registry, registry, sameInstance, withRegistry } from './orchestrators.ts'
import type { Dispatcher, Entry } from './types.ts'
import { inReviewedTree, reviewedRepo } from './workspace.ts'

export function assignedTo(row: PendingReview & { reactivationRequired?: boolean }, who: Dispatcher) {
  return (
    !row.reactivationRequired &&
    (row.authority === 'coordinator' ||
      row.reviewRiskOnly ||
      (row.delegatedCapReached && row.delegationId !== undefined)) &&
    row.coordinator === who.pid &&
    row.coordinatorSession === who.session
  )
}

export function inbox(view = registry(), who?: Dispatcher) {
  return pendingItems(snapshots(), view, who)
}

export function needsReactivation(proposal: PendingReview, view: Registry, who?: Dispatcher) {
  const { coordinator: pid, coordinatorSession: session, coordinatorOwner: owner } = proposal
  return (
    proposal.delegationId !== undefined &&
    (proposal.authority === 'coordinator' || proposal.reviewRiskOnly || proposal.delegatedCapReached) &&
    pid !== undefined &&
    session !== undefined &&
    (!view.reachable({ pid, session }) ||
      (who !== undefined && owner === who.owner && !sameInstance({ pid, session }, who)))
  )
}

// A bounded launch has no grant to resume: once its dispatcher is gone, only the operator can answer.
export function launchLost(proposal: PendingReview, view: Registry) {
  const { coordinator: pid, coordinatorSession: session } = proposal
  return (
    proposal.delegationId === undefined &&
    proposal.authority === 'coordinator' &&
    pid !== undefined &&
    session !== undefined &&
    !view.reachable({ pid, session })
  )
}

// Discovery is not authority: the original clone and exact active proposal
// must still be verified before an answer can be recorded.
export function inboxReport(view = registry(), who?: Dispatcher) {
  const unreadable: string[] = []
  return { items: pendingItems(snapshots({ unreadable, absent: unreadable }), view, who), unreadable }
}

function pendingItems(source: Iterable<{ path: string; entries: Entry[] }>, view: Registry, who?: Dispatcher) {
  const items = []
  for (const { path, entries } of source) {
    for (const proposal of pendingReviews(entries, view.resolve)) {
      const stale = needsReactivation(proposal, view, who)
      if (stale || launchLost(proposal, view)) {
        proposal.authority = 'operator'
        proposal.reviewRiskOnly = false
        proposal.analysisRequired = false
      }
      items.push({
        ...proposal,
        path,
        reference: undefined as string | undefined,
        reactivationRequired: stale || undefined,
        state: stale ? 'reactivation_required' : `awaiting_${proposal.authority}`,
      })
    }
  }
  if (items.length) {
    const references = existingDecisionNumbers(items)
    for (const [index, item] of items.entries()) item.reference = references[index]
  }
  return items.sort((a, b) => a.at - b.at)
}

export function* targets(view: Registry, delegatedOwner?: string, unreadable?: string[]) {
  for (const { path, entries } of snapshots({ owner: delegatedOwner, unreadable })) {
    for (const item of delegationTargets(entries, view.resolve)) yield { ...item, path }
  }
}

export function mandates(who: Required<Dispatcher>, view: Registry, unreadable?: string[]) {
  const blocks = view.blocks.get(who.owner)
  const prs: { path: string; tree: string; pr: number; review: number; delegationId?: number }[] = []
  const activePaths = new Set<string>()
  // Per-PR grants commit to the clone journal, independently of the block registry.
  for (const item of targets(view, who.owner, unreadable)) {
    if (item.delegationScope !== 'pr' || item.delegateOwner !== who.owner) continue
    if (item.delegateSession === who.session && item.delegate === who.pid) activePaths.add(item.path)
    else
      prs.push({
        path: item.path,
        tree: item.tree,
        pr: item.pr,
        review: item.review,
        delegationId: item.delegationId,
      })
  }
  return {
    blocks: blocks?.target && !sameInstance(blocks.target, who) ? blocks.id : undefined,
    prs,
    activePaths,
    recoverable: () => prs.filter(({ tree, path }) => typeof reviewedRepo(tree, path) === 'string'),
  }
}

export type ResolvedOutcome = {
  tree: string
  pr: number
  sha: string
  review: number
  decisionId: number
  reference?: string
  outcome: Exclude<DecisionRecord['outcome'], 'pending'>
  exit?: DecisionRecord['exit']
  responder?: DecisionRecord['responder']
  answeredAt: number
  feedback?: string
  replacedBy?: { decisionId: number; reference?: string }
}

// History replay does not resolve block grants. A bounded launch still matches its recorded
// coordinator, and an explicit PR grant matches coordinatorOwner. Mandates contribute (tree, pr)
// so a resolved proposal stays with the orchestrator who holds the grant.
function mandatedPairs(
  who: Required<Dispatcher>,
  view: Registry,
  items: { tree: string; pr: number; coordinator?: number; coordinatorSession?: string }[],
  held: { prs: { tree: string; pr: number }[] },
  unreadable: string[],
) {
  const covered = new Set<string>()
  for (const row of items)
    if (row.coordinator === who.pid && row.coordinatorSession === who.session) covered.add(`${row.tree}\0${row.pr}`)
  for (const pr of held.prs) covered.add(`${pr.tree}\0${pr.pr}`)
  for (const item of targets(view, who.owner, unreadable)) {
    const holder =
      item.delegateOwner === who.owner || (item.delegate === who.pid && item.delegateSession === who.session)
    if (holder && (item.delegationScope === 'pr' || item.delegationScope === 'blocks'))
      covered.add(`${item.tree}\0${item.pr}`)
  }
  return covered
}

export function resolvedOutcomes(records: DecisionRecord[], limit = 20): ResolvedOutcome[] {
  const byReview = new Map<string, DecisionRecord[]>()
  for (const record of records) {
    const key = `${record.path}\0${record.review}`
    const group = byReview.get(key)
    if (group) group.push(record)
    else byReview.set(key, [record])
  }
  const successor = new Map<DecisionRecord, DecisionRecord>()
  for (const group of byReview.values()) {
    group.sort((a, b) => a.decisionId - b.decisionId)
    for (const current of group) {
      const next = group.find((item) => item.decisionId > current.decisionId)
      if (next) successor.set(current, next)
    }
  }
  const resolved: ResolvedOutcome[] = []
  for (const record of records) {
    if (record.outcome === 'pending' || record.answeredAt === undefined) continue
    const next = successor.get(record)
    resolved.push({
      tree: record.tree,
      pr: record.pr,
      sha: record.sha,
      review: record.review,
      decisionId: record.decisionId,
      ...(record.reference !== undefined && { reference: record.reference }),
      outcome: record.outcome,
      ...(record.exit !== undefined && { exit: record.exit }),
      ...(record.responder !== undefined && { responder: record.responder }),
      answeredAt: record.answeredAt,
      ...(record.feedback !== undefined && { feedback: record.feedback }),
      ...(next && {
        replacedBy: {
          decisionId: next.decisionId,
          ...(next.reference !== undefined && { reference: next.reference }),
        },
      }),
    })
  }
  resolved.sort((a, b) => b.answeredAt - a.answeredAt || b.decisionId - a.decisionId)
  return resolved.slice(0, limit)
}

// Observing a held proposal, including one in a different clone, never grants a right to answer it.
export function delegated(
  sessionId: string,
  owns?: (proposal: PendingReview) => boolean,
  // Exact origin of each returned row, for the caller's wake bookkeeping. Never part of the result.
  delivered?: (row: { path: string; decisionId: number; at: number }) => void,
) {
  const who = dispatcher(sessionId)
  const view = registry()
  const actionable = []
  const unavailable = []
  const arbitrationAlerts = []
  const report = inboxReport(view, who)
  const missed = new Set(report.unreadable)
  for (const row of report.items) {
    if (row.arbitrationChain && row.coordinator === who.pid && row.coordinatorSession === who.session) {
      const { tree, pr, review, decisionId, reference, arbitrationCount, previousArbitration, authority } = row
      arbitrationAlerts.push({
        tree,
        pr,
        review,
        decisionId,
        reference,
        arbitrationCount,
        previousArbitration,
        authority,
      })
    }
    if (row.reactivationRequired) {
      const { tree, pr, sha, review, decisionId, reference, delegationScope, state } = row
      unavailable.push({
        tree,
        pr,
        sha,
        review,
        decisionId,
        reference,
        delegationScope,
        state,
        reactivationRequired: true,
      })
    } else if (assignedTo(row, who) && !owns?.(row)) {
      const { path: _, coordinatorSession: _session, coordinatorOwner: _owner, ...item } = row
      actionable.push(item)
      delivered?.({ path: row.path, decisionId: row.decisionId, at: row.at })
    }
  }
  const grants: string[] = []
  const held = mandates(who, view, grants)
  for (const path of grants) missed.add(path)
  const history = decisionHistoryReport({ allocate: false })
  for (const path of history.unreadable) if (!stillPublishing(path)) missed.add(path)
  const grantMisses: string[] = []
  const covered = mandatedPairs(who, view, report.items, held, grantMisses)
  for (const path of grantMisses) missed.add(path)
  const recentOutcomes = resolvedOutcomes(
    history.records.filter(
      (record) =>
        (record.coordinator === who.pid && record.coordinatorSession === who.session) ||
        record.coordinatorOwner === who.owner ||
        covered.has(`${record.tree}\0${record.pr}`),
    ),
    10,
  )
  const { blocks, recoverable } = held
  const session = view.autonomy.get(who.owner)?.target
  const autonomy = session && !sameInstance(session, who)
  const prs = recoverable()
  const next =
    autonomy || blocks || prs.length
      ? 'Délégation à réactiver : /review-loop resume dans cette session. Seule la liste delegated autorise coordinate.'
      : unavailable.length
        ? 'Décisions en attente ailleurs. Réactiver dans la session d’origine ou déléguer explicitement par PR et dépôt.'
        : undefined
  return {
    delegated: actionable,
    recentOutcomes,
    arbitrationAlerts,
    unavailable,
    reactivation: {
      blocks: blocks !== undefined,
      ...(autonomy && { autonomy: true }),
      prs: prs.map(({ tree, pr }) => ({ tree, pr })),
    },
    ...(missed.size > 0 && { unreadable: missed.size }),
    next: missed.size
      ? `Lecture partielle : journaux absents ou illisibles (${missed.size}). ${next ?? 'Des décisions peuvent manquer.'}`
      : next,
  }
}

function matchesProposal(row: ProposalKey, key: ProposalKey) {
  return row.tree === key.tree && row.sha === key.sha && row.review === key.review && row.decisionId === key.decisionId
}

type Coordination = ProposalKey & { action: 'confirm' | 'revise' | 'stop' | 'analyze'; feedback?: string }

export function coordinate(key: Coordination, sessionId: string, owns?: (proposal: PendingReview) => boolean) {
  const who = dispatcher(sessionId)
  const item = inboxReport(registry(), who).items.find((row) => matchesProposal(row, key) && assignedTo(row, who))
  if (!item || owns?.(item)) throw new Error('No matching technical decision delegated to this session')
  const { tree, sha, review, decisionId, action, feedback } = key
  withRegistry((view) => {
    if (view.offline.has(who.session)) throw new Error('Inactive orchestrator session')
    inReviewedTree(
      tree,
      item.path,
      (loop) => {
        const current = loop.status()
        if (
          current.phase !== 'operator' ||
          current.review !== review ||
          current.decisionId !== decisionId ||
          current.sha !== sha ||
          current.delegationId !== item.delegationId ||
          current.delegationScope !== item.delegationScope
        )
          throw new Error('The active delegation or proposal has changed')
        if (process.env.TERN_PANE && current.analysisRequired && (action === 'confirm' || action === 'revise'))
          throw new Error('Analyze this technical arbitration and await the owner’s reply before deciding')
        loop.coordinate(review, decisionId, who.pid, who.session, action, feedback)
      },
      view,
    )
  })
  const next = {
    confirm: 'The review owner resumes the correction. No approval or merge is implied.',
    revise: 'The review owner must redesign within the original mandate. No correction is authorized.',
    analyze:
      'The owner must trace callers and code smells before resubmitting for arbitration. No correction is authorized.',
    stop: 'The review is stopped without approval.',
  }
  return { coordinated: { tree, sha, review, decisionId }, action, next: next[action] }
}

function incomplete(count: number) {
  return `Liste incomplète. Journaux absents ou illisibles : ${count}.`
}

// A file with no entries table is a clone still publishing its first begin. Snapshots ignore
// that window; treating it as missing would make every fresh checkout look like a partial read.
// Corruption and a vanished file throw, so they stay in the unreadable set.
function stillPublishing(path: string) {
  try {
    const db = openReader(path, 'entries')
    if (!db) return true
    db.close()
    return false
  } catch {
    return false
  }
}

type Selection = ProposalKey & ({ path: string; at: number } | { binding: string })

export async function showInbox(ctx: ExtensionContext, pr?: number, target?: Selection, signal?: AbortSignal) {
  if (!ctx.hasUI || !ctx.ui.formDialog || (ctx.mode === 'tui' && !ctx.ui.custom))
    throw new Error('Open the inbox in an interactive OMP session with form support')
  // Numbered links already know the journal. A relay must match its original
  // selection even if a different clone is now the sole visible match.
  const path = target && 'path' in target ? target.path : undefined
  const { items: all, unreadable } = path
    ? { items: pendingItems([{ path, entries: readEntries(path) ?? [] }], registry()), unreadable: [] }
    : inboxReport()
  if (unreadable.length) ctx.ui.notify(incomplete(unreadable.length), 'warning')
  const items =
    !target && pr === undefined
      ? all
      : all.filter((item) => {
          if (item.pr !== pr) return false
          if (!target) return true
          if (!matchesProposal(item, target)) return false
          return 'path' in target
            ? target.path === item.path && target.at === item.at
            : target.binding === decisionBinding(item.path, item.decisionId, item.at)
        })
  if (target && !items.length) throw new Error('This decision is no longer pending. Check the review inbox.')
  if (pr !== undefined && items.length > 1) {
    ctx.ui.notify(
      `Plusieurs dépôts ont une PR #${pr} en attente. Ouvrez /review-loop inbox pour identifier le dossier.`,
      'warning',
    )
    return { state: 'ambiguous' as const }
  }
  if (!items.length) {
    if (!unreadable.length)
      ctx.ui.notify(
        pr === undefined ? 'Aucun arbitrage en attente.' : `Aucun arbitrage en attente pour la PR #${pr}.`,
        'info',
      )
    return { state: 'empty' as const }
  }
  const proposals = items.map((item) => ({
    ...item,
    reference: item.reference ?? decisionNumber(item.path, item.decisionId, item.at),
    previousReference:
      item.previousArbitration && existingDecisionNumber(item.path, item.previousArbitration.decisionId),
  }))
  const answers = await askInbox(ctx, proposals, signal)
  const recorded = []
  for (const [index, item] of proposals.entries()) {
    const answer = answers[index]
    if (!answer) continue
    const label = `${item.reference ? `${item.reference} · ` : ''}${item.tree} · #${item.pr} · ${item.sha.slice(0, 8)}`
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
        loop.operator(item.review, answer.action, item.decisionId, answer.feedback, answer.exit)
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
if (import.meta.main) {
  if (process.argv.includes('--outcomes')) {
    const history = decisionHistoryReport({ allocate: false })
    if (history.unreadable.length) console.error(incomplete(history.unreadable.length))
    console.log(
      JSON.stringify({
        outcomes: resolvedOutcomes(history.records, 50),
        unreadable: history.unreadable.length,
      }),
    )
  } else {
    const { items, unreadable } = inboxReport()
    if (unreadable.length) console.error(incomplete(unreadable.length))
    console.log(
      JSON.stringify(
        items.map(({ path, coordinatorSession: _session, coordinatorOwner: _owner, ...item }) => ({
          ...item,
          binding: decisionBinding(path, item.decisionId, item.at),
        })),
      ),
    )
  }
}
