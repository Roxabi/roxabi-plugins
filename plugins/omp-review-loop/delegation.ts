import type { ExtensionAPI, ExtensionContext } from '@oh-my-pi/pi-coding-agent'
import { decisionBinding, decisionNumber } from './decisions.ts'
import { assignedTo, targets } from './inbox.ts'
import {
  indexedRoutes,
  type JournalObserver,
  journalPaths,
  observeJournal,
  readEntries,
  watchedEntries,
} from './journal.ts'
import { type PendingReview, type ProposalKey, pendingReviews } from './loop.ts'
import {
  dispatcher,
  type Mandate,
  type Registry,
  type RegistryEvent,
  registry,
  sameInstance,
  withRegistry,
} from './orchestrators.ts'
import type { Dispatcher, StoredDecision } from './types.ts'
import { inReviewedTree } from './workspace.ts'

// The session mandate is the only delegation. A PR exclusion is its only override.
type Request =
  | { kind: 'revoke'; pr: number; tree?: string }
  | { kind: 'session' | 'revoke-session' | 'resume-delegations' }
type Owns = (ctx: ExtensionContext, key: ProposalKey, decision: StoredDecision) => boolean

type Identity = Required<Dispatcher>
const rights =
  'Pour les nouveaux travaux en mode bounded, l’orchestrateur pourra autoriser les plans structurels, même avant le plafond du tier, et une seule correction technique au-delà de ce plafond par cycle de revue ; il peut aussi demander un autre plan ou arrêter la revue. Un risque hypothétique peut être renvoyé pour révision. Sans orchestrateur, ces décisions vous reviennent. Vous gardez les choix de périmètre, de critères et de risque, et le bilan de sortie. Aucune approbation de PR ni fusion. Exclure une PR : /review-loop revoke <PR>. Révocation : /review-loop revoke session.'
const next =
  'Check delegated now. Use coordinate with feedback only on listed proposals. Prefer removing or reusing a path if it meets the existing criteria. On recurrence, state what changed and why. For reviewRiskOnly, only revise speculative hardening.'

// Prompt history is not authority. The fingerprint changes on cold restart, not on a session switch.
const launchOffers = new Set<string>()
const recoveryOffers = new Set<string>()
// Dispatchers that announced a launch with prepare-dispatch, whatever the answer. Only these
// watch journals for the exact pid and session of their bounded workers without holding a grant.
const launchers = new Set<string>()

// A dispatched worker never grants itself its dispatcher's rights.
export function isWorker() {
  return [
    process.env.OMP_REVIEW_COORDINATOR,
    process.env.OMP_REVIEW_COORDINATOR_SESSION,
    process.env.OMP_REVIEW_COORDINATOR_INSTANCE,
    process.env.OMP_REVIEW_COORDINATOR_AUTONOMY,
    process.env.OMP_REVIEW_DISPATCH_AT,
    process.env.OMP_REVIEW_BUDGET,
  ].some((value) => value !== undefined)
}

function holds(view: Registry, who: Identity) {
  return sameInstance(view.mandates.get(who.owner)?.target, who)
}

// A live mandate of this session held by a previous instance: only a confirmed resume rebinds it.
function staleMandate(view: Registry, who: Identity): Mandate | undefined {
  const own = view.mandates.get(who.owner)
  return own?.target && !sameInstance(own.target, who) ? own : undefined
}

function guidance(item: PendingReview) {
  if (item.reviewRiskOnly) return 'Risque hypothétique : revise uniquement, jamais accepter de risque.'
  const advice = 'Recommande l’action la plus simple qui respecte le mandat et dis ce qu’elle résout.'
  if (!item.arbitrationChain) return `Arbitrage technique. ${advice}`
  const chain = `Arbitrages en chaîne (${item.arbitrationCount}). Compare les causes et dis ce qui change par rapport au plan précédent`
  if (!process.env.TERN_PANE) return `${chain} ; analyse facultative avec analyze. ${advice}`
  const instruction = item.analysisRequired
    ? 'Demande une analyse d’architecture et des code smells avec analyze avant arbitrage.'
    : 'Examine la réponse à la demande d’analyse.'
  return `${chain}. ${instruction} ${advice}`
}

function targetFor(view: Registry, pr: number, tree?: string) {
  const matches = []
  // A PR alone needs the full active inventory. An explicit tree is also
  // checked against the selected journal inside the locked write.
  for (const item of targets(view, undefined, tree ? [] : undefined))
    if (item.pr === pr && (!tree || item.tree === tree)) matches.push(item)
  if (!matches.length) throw new Error(`Aucune revue locale pour la PR #${pr} dans ce dépôt.`)
  if (matches.length > 1)
    throw new Error(
      `Plusieurs dépôts pour la PR #${pr}. Précisez le répertoire : ${matches.map((m) => m.tree).join(' · ')}`,
    )
  return matches[0]
}

// Each plan names exactly what the operator confirms. Its write re-checks that nothing changed meanwhile.
function prepare(request: Request, who: Identity) {
  const view = registry()
  if (request.kind === 'revoke') {
    const held = targetFor(view, request.pr, request.tree)
    const { pr, tree, path, sha, review, delegationId, delegate } = held
    if (delegationId === undefined || delegate === undefined)
      throw new Error('Aucun mandat de session ne couvre cette PR.')
    return {
      title: `Exclure la PR #${pr} du mandat de session ?`,
      description: `${tree} · ${sha.slice(0, 8)}\nCette PR et les PR liées après elle reviennent à l’opérateur, y compris après une reprise. Les décisions déjà enregistrées restent valables.`,
      apply(current: Registry) {
        inReviewedTree(
          tree,
          path,
          (loop) => loop.exclude(pr, review, delegationId),
          current,
          held.repository && held.checkout ? { repository: held.repository, checkout: held.checkout } : undefined,
        )
        return { state: 'revoked' as const, pr, tree }
      },
    }
  }
  const own = view.mandates.get(who.owner)
  if (request.kind === 'session') {
    if (own?.target)
      throw new Error('Mandat déjà accordé. Révoquez-le, ou après redémarrage utilisez /review-loop resume.')
    return {
      title: 'Déléguer les arbitrages techniques à cette session ?',
      description: `Session ${who.pid} · OMP et Tern, tous dépôts. Aucun travail déjà engagé ne change de régime.\n${rights}`,
      apply(current: Registry, record: (kind: RegistryEvent, who: Identity) => void) {
        if (current.mandates.get(who.owner)?.event !== own?.event) throw new Error('Mandate changed; check delegated')
        record('autonomy', who)
        return { state: 'delegated' as const, next }
      },
    }
  }
  if (request.kind === 'revoke-session') {
    if (!own?.target) throw new Error('Aucun mandat de session à révoquer.')
    return {
      title: 'Révoquer le mandat de session ?',
      description: `Session ${who.pid} · Les travaux couverts reviennent à l’opérateur, pour de bon. Les décisions enregistrées restent valables.`,
      apply(current: Registry, record: (kind: RegistryEvent, who: Identity) => void) {
        if (current.mandates.get(who.owner)?.event !== own.event) throw new Error('Mandate changed; check delegated')
        record('autonomy-revoke', who)
        return { state: 'revoked' as const }
      },
    }
  }
  const plan = recoveryPlan(who, staleMandate(view, who))
  if (!plan) throw new Error('Aucune délégation à réactiver pour cette session.')
  return plan
}

function recoveryPlan(who: Identity, mandate?: Mandate) {
  if (!mandate) return
  return {
    title: 'Réactiver le mandat de session ?',
    description: `Session ${who.pid} · L’ancien titulaire est remplacé. Aucune décision ne sera prise.\nTravaux déjà couverts et nouveaux travaux de cette session. Les exclusions restent en place.\n${rights}`,
    apply(current: Registry, record: (kind: RegistryEvent, who: Identity) => void) {
      if (current.mandates.get(who.owner)?.event !== mandate.event)
        throw new Error('Delegations changed during confirmation; check delegated')
      // The epoch keeps its original id: reviews frozen under it stay covered, none is added.
      record('autonomy-resume', who)
      return { state: 'resumed' as const, next }
    },
  }
}

export function delegations(pi: ExtensionAPI, owns: Owns) {
  let stop: (() => void) | undefined
  let holder: Identity | undefined
  // Bumped on shutdown or switch: a confirmation opened before cannot commit afterwards.
  let epoch = 0
  const seen = new Set<string>()
  // An unreadable journal is reported once; healthy ones keep being watched.
  const reported = new Set<string>()
  // One exact proposal of one journal file: a recreated journal at a reused path never collides.
  const rowKey = (path: string, row: { decisionId: number; at: number }) =>
    decisionBinding(path, row.decisionId, row.at)

  function clear() {
    epoch++
    stop?.()
    seen.clear()
    reported.clear()
    const who = holder
    holder = undefined
    if (who) withRegistry((_, record) => record('offline', who))
  }

  // Workers resolve the mandate from the registry at their own launch instant; nothing is published here.
  function watch(ctx: ExtensionContext, who: Identity) {
    stop?.()
    const initial = registry()
    // Returning to this exact instance restores presence even without a grant:
    // it may still be responsible for a separate bounded launch.
    if (initial.offline.has(who.session)) withRegistry((_, record) => record('online', who))
    if (!holds(initial, who) && !launchers.has(who.session)) return
    holder = who
    const readers = new Map<string, JournalObserver>()
    const spanSeen = new Map<string, number>()
    const sessionId = ctx.sessionManager.getSessionId()
    let view = initial
    const check = () => {
      if (ctx.sessionManager.getSessionId() !== sessionId) return clear()
      view = registry(view)
      if (!holds(view, who) && !launchers.has(who.session)) return stop?.()
      const paths = new Set(journalPaths())
      const spans = new Map(
        indexedRoutes()
          .filter((route) => route.members.length > 1)
          .map((route) => [route.members[0].path, route.members.length]),
      )
      // A removed journal releases its handle; the observer itself detects a replaced file.
      for (const [path, reader] of readers) {
        if (paths.has(path)) continue
        reader.close()
        readers.delete(path)
      }
      for (const path of paths) {
        try {
          let reader = readers.get(path)
          if (!reader) {
            reader = observeJournal(path)
            readers.set(path, reader)
          }
          const changed = reader.changes()
          const span = spans.get(path) ?? 0
          if (!changed && span === (spanSeen.get(path) ?? 0)) continue
          spanSeen.set(path, span)
          const entries = watchedEntries(path, changed ?? (span ? readEntries(path) : undefined))
          if (!entries) continue
          for (const item of pendingReviews(entries, view.resolve)) {
            // assignedTo matches the exact pid and session of the launch or grant: a wake grants nothing.
            if (!assignedTo(item, who) || owns(ctx, item, item.decision)) continue
            const key = rowKey(path, item)
            if (seen.has(key)) continue
            const reference = decisionNumber(path, item.decisionId, item.at)
            const command = reference ? `/review-loop open ${reference}` : '/review-loop inbox'
            pi.sendMessage(
              {
                customType: 'review-loop',
                display: false,
                content: `${item.tree} · PR #${item.pr} · ${command} : consulte review_loop delegated. ${guidance(item)}`,
              },
              { deliverAs: 'nextTurn', triggerTurn: true },
            )
            seen.add(key)
          }
        } catch {
          // Retry from a fresh handle on the next tick; never let one journal blind the others.
          readers.get(path)?.close()
          readers.delete(path)
          if (!reported.has(path) && ctx.hasUI) {
            reported.add(path)
            ctx.ui.notify('Un journal de revue est illisible : surveillance partielle.', 'warning')
          }
        }
      }
    }
    const timer = ctx.setInterval(check, 2000)
    stop = () => {
      ctx.clearTimer(timer)
      for (const reader of readers.values()) reader.close()
      stop = undefined
    }
    check()
  }

  async function change(ctx: ExtensionContext, request: Request, signal?: AbortSignal) {
    if (!ctx.hasUI || !ctx.ui.confirm) throw new Error('Delegation requires interactive operator confirmation')
    const who = dispatcher(ctx.sessionManager.getSessionId())
    return confirm(ctx, who, prepare(request, who), signal)
  }

  async function confirm(ctx: ExtensionContext, who: Identity, plan: ReturnType<typeof prepare>, signal?: AbortSignal) {
    const sessionId = ctx.sessionManager.getSessionId()
    const opened = epoch
    const confirmed = await ctx.ui.confirm(plan.title, plan.description, { signal })
    if (confirmed !== true || signal?.aborted || opened !== epoch || sessionId !== ctx.sessionManager.getSessionId())
      return { state: 'cancelled' as const }
    const result = withRegistry((view, record) => plan.apply(view, record))
    watch(ctx, who)
    return result
  }

  // Arming never grants anything. `delivered` are the exact rows the caller already returned:
  // only those are not signalled again. A row that appeared meanwhile still wakes the dispatcher.
  function observeLaunches(
    ctx: ExtensionContext,
    delivered: Iterable<{ path: string; decisionId: number; at: number }> = [],
  ) {
    if (isWorker() || ctx.agent.kind !== 'main') return
    const who = dispatcher(ctx.sessionManager.getSessionId())
    launchers.add(who.session)
    for (const row of delivered) seen.add(rowKey(row.path, row))
    if (!stop) watch(ctx, who)
  }

  // Cancellation, refusal, revocation or no UI leave the dispatcher answerable for the bounded workers it launches.
  async function prepareDispatch(ctx: ExtensionContext, signal?: AbortSignal) {
    if (isWorker()) return { state: 'unavailable' as const }
    const who = dispatcher(ctx.sessionManager.getSessionId())
    observeLaunches(ctx)
    return offerDispatch(ctx, who, signal)
  }

  async function offerDispatch(ctx: ExtensionContext, who: Identity, signal?: AbortSignal) {
    const view = registry()
    if (holds(view, who)) return { state: 'active' as const }
    const own = view.mandates.get(who.owner)
    // Revocation is final until the operator enables the session explicitly.
    if (own && !own.target) return { state: 'revoked' as const }
    const offered = own ? recoveryOffers : launchOffers
    if (offered.has(who.session)) return { state: 'already-offered' as const }
    if (!ctx.hasUI || !ctx.ui.confirm) return { state: 'unavailable' as const }
    offered.add(who.session)
    return change(ctx, { kind: own ? 'resume-delegations' : 'session' }, signal)
  }

  // Explicit opt-in after a refusal or revocation. It opens a new epoch for new work only.
  async function enableSession(ctx: ExtensionContext, signal?: AbortSignal) {
    if (isWorker() || ctx.agent.kind !== 'main')
      throw new Error('Activez la délégation dans la session d’origine, pas dans un bloc.')
    return change(ctx, { kind: 'session' }, signal)
  }

  async function restore(ctx: ExtensionContext) {
    if (ctx.agent.kind !== 'main') return
    const who = dispatcher(ctx.sessionManager.getSessionId())
    watch(ctx, who)
    if (!ctx.hasUI) return
    const plan = recoveryPlan(who, staleMandate(registry(), who))
    if (!plan) return
    if (!ctx.ui.confirm || recoveryOffers.has(who.session)) {
      ctx.ui.notify('Délégation à réactiver · /review-loop resume', 'warning')
      return
    }
    // A restart offers only the existing mandate, never a new one.
    recoveryOffers.add(who.session)
    const result = await confirm(ctx, who, plan)
    ctx.ui.notify(
      result.state === 'resumed' ? 'Délégations réactivées' : 'Délégations non réactivées · /review-loop resume',
      result.state === 'resumed' ? 'info' : 'warning',
    )
  }

  pi.on('session_start', (_, ctx) => restore(ctx))
  pi.on('session_switch', (_, ctx) => {
    clear()
    return restore(ctx)
  })
  pi.on('session_shutdown', clear)

  return { change, prepareDispatch, enableSession, observeLaunches, offerDispatch }
}
