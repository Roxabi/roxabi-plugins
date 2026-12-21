import { existsSync } from 'node:fs'
import { basename } from 'node:path'
import type { ExtensionAPI } from '@oh-my-pi/pi-coding-agent'
import { knownClone } from './clone.ts'
import { decisionBinding, existingDecisionNumbers } from './decisions.ts'
import { needsReactivation } from './inbox.ts'
import { entryOrigin, journalPath, readEntries, readLogical, repositoryRoute } from './journal.ts'
import { pendingReviews } from './loop.ts'
import { dispatcher, type Registry, registry } from './orchestrators.ts'

// Read-only projection of the review journals for omp-identity's pane cards. Identity asks
// synchronously on this channel and receives plain data back; nothing is written, no reply is
// offered, and the cards never grant authority: opening one re-reads the live inbox.
//
// Request (set by the asker): { version: 1, repos: { repo, project }[], tree?, sessionId?, result? }
// Reply (set on `request.result`): { version: 1, ids, cards, missing }
//   ids      `<journal hash 12>:<review>:<decisionId>` of proposals whose live authority is the operator
//            (a stale or unreachable coordinator grant included)
//   cards    operator-held, then coordinator-held, then confirmed autonomous (newest first); at most 16
//   missing  pending proposals without a number yet
export const PANE_PROJECTION_CHANNEL = 'omp-review-loop:projection'
const MAX_CARDS = 16
const MAX_REPOS = 64
const MAX_GOAL = 400

export type PaneScope = {
  repos: { repo: string; project: string }[]
  tree?: string
  sessionId?: string
}

export type PaneCard = {
  reference: string
  pr: number
  goal: string
  at: number
  binding: string
  project: string
  delegated: boolean
  responder?: 'coordinator' | 'independent'
}

export type PaneProjection = { version: 1; ids: string[]; cards: PaneCard[]; missing: number }

type Item = {
  path: string
  project: string
  pr: number
  decisionId: number
  review: number
  at: number
  goal: string
  reference?: string
  delegated: boolean
  responder?: 'coordinator' | 'independent'
  answeredAt?: number
}

function goalOf(decision: unknown): string {
  if (!decision || typeof decision !== 'object') return ''
  const raw =
    'action' in decision
      ? decision.action
      : 'brief' in decision && decision.brief && typeof decision.brief === 'object' && 'goal' in decision.brief
        ? decision.brief.goal
        : 'plan' in decision
          ? decision.plan
          : undefined
  return typeof raw === 'string' ? raw.slice(0, MAX_GOAL) : ''
}

const ordinal = (reference: string | undefined) => (reference ? Number(reference.slice(1)) : Number.MAX_SAFE_INTEGER)

export function projectPaneDecisions(scope: PaneScope, view: Registry): PaneProjection {
  const who = scope.sessionId ? dispatcher(scope.sessionId) : undefined
  const pending: Item[] = []
  const closed: Item[] = []
  const seen = new Set<string>()
  for (const { repo, project } of scope.repos) {
    const clone = knownClone(repo)
    const route = clone && repositoryRoute(clone.repository)
    const path = route?.members[0].path ?? journalPath(repo)
    const key = route?.indexed ? route.repository : path
    if (seen.has(key) || !existsSync(path)) continue
    seen.add(key)
    const entries = route?.indexed
      ? readLogical(route)
      : readEntries(path)?.filter((entry) => entry.repository === route?.members[0].partition)
    if (!entries) continue
    const members = route?.indexed ? route.members : undefined
    const origin = (id: number) => (members ? entryOrigin(members, id) : { path, id })
    const live = pendingReviews(entries, view.resolve, (row, tree, review) => {
      if (scope.tree && tree !== scope.tree) return
      const decision = origin(row.decisionId)
      const started = origin(review)
      closed.push({
        path: decision.path,
        project,
        pr: row.pr,
        decisionId: decision.id,
        review: started.id,
        at: row.at,
        goal: goalOf(row.decision),
        delegated: true,
        responder: row.actor,
        answeredAt: row.answeredAt,
      })
    })
    for (const row of live) {
      if (scope.tree && row.tree !== scope.tree) continue
      const decision = origin(row.decisionId)
      const started = origin(row.review)
      const item: Item = {
        path: decision.path,
        project,
        pr: row.pr,
        decisionId: decision.id,
        review: started.id,
        at: row.at,
        goal: goalOf(row.decision),
        delegated: row.authority === 'coordinator' && !needsReactivation(row, view, who),
      }
      pending.push(item)
    }
  }
  closed.sort((a, b) => (b.answeredAt ?? 0) - (a.answeredAt ?? 0) || b.decisionId - a.decisionId)
  if (closed.length > MAX_CARDS) closed.length = MAX_CARDS
  const all = [...pending, ...closed]
  const references = all.length ? existingDecisionNumbers(all) : []
  for (const [index, item] of all.entries()) item.reference = references[index]
  const rank = (a: Item, b: Item) => ordinal(a.reference) - ordinal(b.reference)
  const ids = pending
    .filter((item) => !item.delegated)
    .map((item) => `${basename(item.path, '.sqlite').slice(0, 12)}:${item.review}:${item.decisionId}`)
    .sort()
  all.sort(
    (a, b) =>
      Number(a.delegated) - Number(b.delegated) ||
      Number(!!a.responder) - Number(!!b.responder) ||
      (a.responder ? 0 : rank(a, b)),
  )
  const cards: PaneCard[] = []
  const used = new Set<string>()
  for (const item of all) {
    if (cards.length === MAX_CARDS) break
    if (!item.reference || used.has(item.reference)) continue
    used.add(item.reference)
    cards.push({
      reference: item.reference,
      pr: item.pr,
      goal: item.goal,
      at: item.at,
      binding: decisionBinding(item.path, item.decisionId, item.at),
      project: item.project,
      delegated: item.delegated,
      ...(item.responder && { responder: item.responder }),
    })
  }
  return {
    version: 1,
    ids,
    cards,
    missing: pending.filter((item) => !item.reference).length,
  }
}

function scopeOf(request: unknown): PaneScope | undefined {
  if (!request || typeof request !== 'object' || !('version' in request) || request.version !== 1) return undefined
  if (!('repos' in request) || !Array.isArray(request.repos) || request.repos.length > MAX_REPOS) return undefined
  const repos: PaneScope['repos'] = []
  for (const item of request.repos) {
    if (!item || typeof item !== 'object' || !('repo' in item) || !('project' in item)) return undefined
    if (typeof item.repo !== 'string' || !item.repo) return undefined
    if (typeof item.project !== 'string' || !item.project) return undefined
    repos.push({ repo: item.repo, project: item.project })
  }
  const tree = 'tree' in request && typeof request.tree === 'string' && request.tree ? request.tree : undefined
  const sessionId =
    'sessionId' in request && typeof request.sessionId === 'string' && request.sessionId ? request.sessionId : undefined
  return { repos, tree, sessionId }
}

// Answers synchronously: the EventBus runs a listener before `emit` returns. Any failure (unreadable or
// invalid journal, registry error) leaves the request unanswered, so the asker falls back to its own scan.
export function registerPaneProjection(pi: ExtensionAPI): () => void {
  let view: Registry | undefined
  return pi.events.on(PANE_PROJECTION_CHANNEL, (request) => {
    const scope = scopeOf(request)
    if (!scope || typeof request !== 'object' || request === null) return
    try {
      view = registry(view)
      Object.assign(request, { result: projectPaneDecisions(scope, view) })
    } catch {
      /* leave unanswered */
    }
  })
}
