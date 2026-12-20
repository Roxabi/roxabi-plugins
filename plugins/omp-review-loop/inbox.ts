import type { ExtensionContext } from '@oh-my-pi/pi-coding-agent'
import {
  decisionBinding,
  decisionNumber,
  existingDecisionNumber,
  existingDecisionNumbers,
  findDecision,
  snapshots,
} from './decisions.ts'
import { askInbox, confirmResponse, maxNote, type ResponseBrief } from './dialog.ts'
import { readEntries, StaleJournal } from './journal.ts'
import { delegationTargets, type PendingReview, type ProposalKey, pendingReviews } from './loop.ts'
import { dispatcher, type Registry, registry, sameInstance, withRegistry } from './orchestrators.ts'
import { changesMandate, type Dispatcher, type Entry } from './types.ts'
import { inReviewedTree, reviewedRepo } from './workspace.ts'

export const decisionReference = /^D(?:00[1-9]|0[1-9]\d|[1-9]\d{2,})$/
export const responseReasonLimit = 200
const responseNext = {
  confirm: 'The review owner resumes the correction. No approval or merge is implied.',
  revise: 'The review owner must redesign within the original mandate. No correction is authorized.',
  stop: 'The review is stopped without approval.',
} as const
type ResponseRequest = Pick<ResponseBrief, 'reference' | 'action' | 'feedback' | 'reason'>
type OperatorAnswer = { action: 'confirm' | 'keep' | 'stop'; feedback?: string; source?: 'respond' }
type RecordedItem = ProposalKey & { path: string; pr: number; at: number }

// Bumped on session switch or shutdown. A confirmation opened before cannot commit afterwards.
let responseEpoch = 0
export function invalidateResponses() {
  responseEpoch++
}

function boundedText(value: string | undefined, max: number, label: string) {
  if (value === undefined) return
  if (typeof value !== 'string' || /(?!\r?\n)[\p{Cc}\u2028\u2029]/u.test(value)) throw new Error(label)
  if (!value.trim() || value.length > max) throw new Error(label)
  return value
}

// The inbox and one-shot reply share this write. Journal append still guards the expected id.
function recordOperatorAnswer(item: RecordedItem, answer: OperatorAnswer) {
  return inReviewedTree(item.tree, item.path, (loop) => {
    const current = loop.status()
    if (
      current.phase !== 'operator' ||
      current.review !== item.review ||
      current.pr !== item.pr ||
      current.sha !== item.sha ||
      current.decisionId !== item.decisionId ||
      current.decisionAt !== item.at
    )
      throw new Error('Proposition périmée')
    return loop.operator(item.review, answer.action, item.decisionId, answer.feedback, answer.source)
  })
}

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
  const { blocks, recoverable } = mandates(who, view, grants)
  for (const path of grants) missed.add(path)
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
  const next =
    action === 'analyze'
      ? 'The owner must trace callers and code smells before resubmitting for arbitration. No correction is authorized.'
      : responseNext[action]
  return { coordinated: { tree, sha, review, decisionId }, action, next }
}

function incomplete(count: number) {
  return `Liste incomplète. Journaux absents ou illisibles : ${count}.`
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
      recordOperatorAnswer(item, answer)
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

function requireDossier(reference: string) {
  return { state: 'not_recorded' as const, openCommand: `/review-loop open ${reference}` }
}

function pendingTarget(reference: string, view: Registry, shown?: RecordedItem) {
  const record = findDecision(reference)
  if (!record) throw new Error(`Décision ${reference} introuvable.`)
  if (record.outcome !== 'pending') throw new Error('This decision is no longer pending. Check the review inbox.')
  const { path, at, pr } = record
  if (shown && (shown.path !== path || shown.at !== at || shown.pr !== pr || !matchesProposal(record, shown)))
    throw new Error('Proposition périmée')
  const item = pendingItems([{ path, entries: readEntries(path) ?? [] }], view).find(
    (row) => row.at === at && row.pr === pr && row.reference === reference && matchesProposal(row, record),
  )
  if (!item) throw new Error('This decision is no longer pending. Check the review inbox.')
  const recommendation = 'brief' in item.decision ? item.decision.brief.recommendation : undefined
  if (item.outdatedEvidence || item.reactivationRequired || changesMandate(item.decision) || !recommendation?.trim())
    return requireDossier(reference)
  return { item, recommendation }
}

function interactive(ctx: ExtensionContext) {
  if (ctx.agent.kind !== 'main' || !ctx.hasUI || (ctx.mode !== 'tui' && ctx.mode !== 'rpc'))
    throw new Error('Operator confirmation requires an interactive main session')
  if (ctx.mode === 'tui' ? !ctx.ui.custom : !ctx.ui.formDialog)
    throw new Error('Operator confirmation requires an interactive main session')
}

export async function respondToDecision(ctx: ExtensionContext, request: ResponseRequest, signal?: AbortSignal) {
  interactive(ctx)
  if (signal?.aborted) return { state: 'not_recorded' as const }
  if (!decisionReference.test(request.reference)) throw new Error('Invalid decision reference')
  if (request.action !== 'confirm' && request.action !== 'revise' && request.action !== 'stop')
    throw new Error('Invalid response action')
  const feedback = boundedText(request.feedback, maxNote, 'Invalid operator feedback')
  const reason = boundedText(request.reason, responseReasonLimit, 'Invalid response reason')
  const target = pendingTarget(request.reference, registry())
  if ('openCommand' in target) return target
  const { item, recommendation } = target
  const opened = responseEpoch
  const sessionId = ctx.sessionManager.getSessionId()
  const brief: ResponseBrief = {
    reference: request.reference,
    pr: item.pr,
    tree: item.tree,
    sha: item.sha,
    review: item.review,
    action: request.action,
    recommendation,
    feedback,
    reason,
  }
  let accepted = false
  try {
    accepted = await confirmResponse(ctx, brief, signal)
  } catch (error) {
    if (signal?.aborted || (error instanceof Error && error.name === 'AbortError'))
      return { state: 'not_recorded' as const }
    throw error
  }
  if (!accepted || signal?.aborted || opened !== responseEpoch || sessionId !== ctx.sessionManager.getSessionId())
    return { state: 'not_recorded' as const }
  // Coordinator shutdown writes to the registry, not the journal. Serialize only the final check and append.
  return withRegistry((view) => {
    const current = pendingTarget(brief.reference, view, item)
    if ('openCommand' in current) return current
    try {
      const status = recordOperatorAnswer(current.item, {
        action: brief.action === 'revise' ? 'keep' : brief.action,
        feedback,
        source: 'respond',
      })
      if (status.phase === 'operator' && status.decisionId === item.decisionId) return requireDossier(brief.reference)
      return {
        state: 'recorded' as const,
        reference: brief.reference,
        action: brief.action,
        noted: feedback !== undefined,
        pr: item.pr,
        review: item.review,
        decisionId: item.decisionId,
        phase: status.phase,
        next: responseNext[brief.action],
      }
    } catch (error) {
      // The confirmation belongs to the old journal version. Never replay it on a newer one.
      if (error instanceof StaleJournal) return requireDossier(brief.reference)
      throw error
    }
  })
}

// Read-only bridge for monitors. Answers are recorded only after interactive confirmation.
if (import.meta.main) {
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
