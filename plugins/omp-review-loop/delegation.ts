import { isDeepStrictEqual } from 'node:util'
import type { ExtensionAPI, ExtensionContext } from '@oh-my-pi/pi-coding-agent'
import { decisionBinding, decisionNumber } from './decisions.ts'
import { assignedTo, inbox, mandates, targets } from './inbox.ts'
import { type JournalObserver, journalPaths, observeJournal, UnreadableJournal } from './journal.ts'
import { type PendingReview, type ProposalKey, pendingReviews } from './loop.ts'
import {
  type Autonomy,
  dispatcher,
  type Registry,
  type RegistryEvent,
  registry,
  sameInstance,
  withRegistry,
} from './orchestrators.ts'
import type { Dispatcher, StoredDecision } from './types.ts'
import { inReviewedTree } from './workspace.ts'

type Request =
  | { kind: 'delegate' | 'revoke'; pr: number; tree?: string }
  | { kind: 'delegate-blocks' | 'revoke-blocks' | 'resume-delegations' | 'autonomy' }
type Owns = (ctx: ExtensionContext, key: ProposalKey, decision: StoredDecision) => boolean

type Identity = Required<Dispatcher>
const rights =
  'Autoriser une correction technique, demander un autre plan ou arrêter la revue, même après épuisement du budget. Un risque hypothétique peut être renvoyé pour révision. Aucun changement de périmètre, de critères ou de risque accepté, aucune approbation ni fusion.'
const scope =
  'Tous les blocs déjà lancés et futurs de cette session, tous dépôts locaux confondus. Les délégations et exclusions par PR restent prioritaires.'
const autonomyRights =
  'Pour les nouveaux travaux en mode bounded, l’orchestrateur pourra autoriser les plans structurels, même avant le plafond du tier, et une seule correction technique au-delà de ce plafond par cycle de revue. Sans orchestrateur, ces décisions vous reviennent. Vous gardez les choix de périmètre, de critères et de risque, et le bilan de sortie. Aucune approbation de PR ni fusion. Révocation : /review-loop revoke blocks.'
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
    process.env.OMP_REVIEW_BUDGET,
  ].some((value) => value !== undefined)
}

// The registry allows one active grant kind per session: manual blocks or autonomy.
function holds(view: Registry, who: Identity) {
  return (
    sameInstance(view.blocks.get(who.owner)?.target, who) || sameInstance(view.autonomy.get(who.owner)?.target, who)
  )
}

function staleAutonomy(view: Registry, who: Identity): Autonomy | undefined {
  const own = view.autonomy.get(who.owner)
  return own?.target && !sameInstance(own.target, who) ? own : undefined
}

function guidance(item: PendingReview) {
  if (item.reviewRiskOnly) return 'Risque hypothétique : revise uniquement, jamais accepter de risque.'
  if (item.delegatedCapReached)
    return 'Plafond atteint : revise ou stop uniquement ; la confirmation revient à l’opérateur.'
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

// Collect a closed set of PR grants before opening the dialog. Confirmation covers no later grants.
function prepare(request: Request, who: Identity, owns: (item: ProposalKey, decision: StoredDecision) => boolean) {
  const view = registry()
  if ('pr' in request) {
    const { pr, tree, path, sha, review, delegationId, delegationScope, delegate } = targetFor(
      view,
      request.pr,
      request.tree,
    )
    const grant = request.kind === 'delegate'
    if (grant) {
      if (inbox(view).some((item) => item.path === path && item.pr === pr && owns(item, item.decision)))
        throw new Error('Delegate from the orchestrator, not the proposing session')
    } else if (!delegate) throw new Error('No explicit delegation to revoke for this PR')
    return {
      title: grant ? `Déléguer la PR #${pr} à cette session ?` : `Révoquer la délégation de la PR #${pr} ?`,
      description: `${tree} · ${sha.slice(0, 8)}\n${
        grant
          ? `Cette session (${who.pid}) pour les arbitrages restants de cette PR. ${rights}${delegate ? ` Remplace la délégation au processus ${delegate}.` : ''}`
          : `Exclure cette PR de la délégation, y compris après une reprise. Les décisions déjà enregistrées restent valables.`
      }`,
      apply(current: Registry) {
        inReviewedTree(
          tree,
          path,
          (loop) => loop.setDelegation(pr, review, delegationId, grant ? who : undefined, delegationScope),
          current,
        )
        return {
          state: grant ? ('delegated' as const) : ('revoked' as const),
          pr,
          tree,
          next: grant ? next : undefined,
        }
      },
    }
  }
  const previous = view.blocks.get(who.owner)
  const own = view.autonomy.get(who.owner)
  if (request.kind === 'autonomy') {
    if (previous?.target || own?.target)
      throw new Error('Mandat déjà accordé. Révoquez-le, ou après redémarrage utilisez /review-loop resume.')
    return {
      title: 'Autoriser l’autonomie technique de cette session ?',
      description: `Session ${who.pid} · OMP et Tern, tous dépôts. Aucun travail déjà engagé ne change de régime.\n${autonomyRights}`,
      apply(current: Registry, record: (kind: RegistryEvent, who: Identity) => void) {
        if (current.autonomy.get(who.owner)?.event !== own?.event || current.blocks.get(who.owner)?.id !== previous?.id)
          throw new Error('Autonomy changed; check delegated')
        record('autonomy', who)
        return { state: 'delegated' as const, scope: 'autonomy', next }
      },
    }
  }
  if (request.kind !== 'resume-delegations') {
    const grant = request.kind === 'delegate-blocks'
    if (grant && (previous?.target || own?.target))
      throw new Error('Mandat déjà accordé. Après redémarrage, utilisez /review-loop resume.')
    if (!grant && !previous?.target && !own?.target)
      throw new Error('Aucun mandat de blocs à révoquer pour cette session.')
    return {
      title: grant ? 'Déléguer les arbitrages de vos blocs à cette session ?' : 'Révoquer la délégation des blocs ?',
      description: `Session ${who.pid} · ${scope}\n${grant ? rights : `Met aussi fin à l’autonomie de session si elle est active. Les décisions enregistrées restent valables.`}`,
      apply(current: Registry, record: (kind: RegistryEvent, who: Identity) => void) {
        if (previous?.id !== current.blocks.get(who.owner)?.id || own?.event !== current.autonomy.get(who.owner)?.event)
          throw new Error('Block delegation changed; check delegated')
        if (grant) record('delegate-blocks', who)
        else {
          if (previous?.target) record('revoke-blocks', who)
          if (own?.target) record('autonomy-revoke', who)
        }
        return {
          state: grant ? ('delegated' as const) : ('revoked' as const),
          scope: 'blocks',
          next: grant ? next : undefined,
        }
      },
    }
  }
  const plan = recoveryPlan(who, mandates(who, view), staleAutonomy(view, who))
  if (!plan) throw new Error('Aucune délégation à réactiver pour cette session.')
  return plan
}

function recoveryPlan(who: Identity, inventory: ReturnType<typeof mandates>, session?: Autonomy) {
  const { blocks } = inventory
  const prs = inventory.recoverable()
  if (!blocks && !prs.length && !session) return
  const list = prs.map(({ pr, tree }) => `PR #${pr} · ${tree}`)
  if (blocks) list.unshift(scope)
  if (session)
    list.unshift(
      'Autonomie : travaux déjà couverts et nouveaux travaux de cette session. Les exclusions restent en place.',
    )
  return {
    autonomy: !!session,
    title: 'Réactiver ces délégations dans cette session ?',
    description: `Session ${who.pid} · Les anciens titulaires sont remplacés. Aucune décision ne sera prise.\n${list.join('\n')}\n${blocks || prs.length ? rights : ''}${session ? `\n${autonomyRights}` : ''}`,
    apply(current: Registry, record: (kind: RegistryEvent, who: Identity) => void) {
      const latest = mandates(who, current)
      // Only a change of mandate invalidates consent for the whole group.
      // A checkout removed while the dialog was open fails its own write below.
      if (
        latest.blocks !== blocks ||
        !isDeepStrictEqual(latest.prs, inventory.prs) ||
        // Autonomy is part of the consent only when it was listed in the dialog.
        (session && current.autonomy.get(who.owner)?.event !== session.event)
      )
        throw new Error('Delegations changed during confirmation; check delegated')
      // The epoch keeps its original id: reviews frozen under it stay covered, none is added.
      if (session) record('autonomy-resume', who)
      if (blocks) record('delegate-blocks', who)
      const failed = []
      for (const { path, tree, pr, review, delegationId } of prs) {
        try {
          inReviewedTree(tree, path, (loop) => loop.setDelegation(pr, review, delegationId, who, 'pr'), current)
        } catch (error) {
          // A removed checkout cannot be rebound. Never claim that it was restored.
          failed.push({ tree, pr, reason: error instanceof Error ? error.message : String(error) })
        }
      }
      return {
        state: failed.length ? ('incomplete' as const) : ('resumed' as const),
        blocks: !!blocks,
        autonomy: !!session,
        prs: prs.length - failed.length,
        failed,
        next,
      }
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
    delete process.env.OMP_REVIEW_DISPATCH_AUTONOMY
    epoch++
    stop?.()
    seen.clear()
    reported.clear()
    const who = holder
    holder = undefined
    if (who) withRegistry((_, record) => record('offline', who))
  }

  function watch(ctx: ExtensionContext, who: Identity) {
    stop?.()
    const initial = registry()
    // Launched workers carry the consent that existed at dispatch, not at
    // first review. It is an identifier, never proof of a live authorization.
    const sessionGrant = initial.autonomy.get(who.owner)
    if (sessionGrant && sameInstance(sessionGrant.target, who))
      process.env.OMP_REVIEW_DISPATCH_AUTONOMY = String(sessionGrant.id)
    else delete process.env.OMP_REVIEW_DISPATCH_AUTONOMY
    // Returning to this exact instance restores presence even without explicit grants:
    // it may still be responsible for a separate bounded launch.
    if (initial.offline.has(who.session)) withRegistry((_, record) => record('online', who))
    // The subscription needs only readable journals. Grant changes re-read every journal and fail closed.
    const unreadable: string[] = []
    const inventory = { ...mandates(who, initial, unreadable), partial: false }
    inventory.partial = unreadable.length > 0
    const { activePaths } = inventory
    if (!activePaths.size && !holds(initial, who) && !launchers.has(who.session)) return inventory
    holder = who
    const readers = new Map<string, JournalObserver>()
    const sessionId = ctx.sessionManager.getSessionId()
    let view = initial
    const check = () => {
      if (ctx.sessionManager.getSessionId() !== sessionId) return clear()
      view = registry(view)
      const all = holds(view, who) || launchers.has(who.session)
      if (!all && !activePaths.size) return stop?.()
      const paths = new Set(all ? journalPaths() : activePaths)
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
          const entries = reader.changes()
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
    return inventory
  }

  async function change(ctx: ExtensionContext, request: Request, signal?: AbortSignal) {
    if (!ctx.hasUI || !ctx.ui.confirm) throw new Error('Delegation requires interactive operator confirmation')
    const who = dispatcher(ctx.sessionManager.getSessionId())
    const plan = prepare(request, who, (item, decision) => owns(ctx, item, decision))
    return confirm(ctx, who, plan, signal)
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
    const manual = view.blocks.get(who.owner)
    const own = view.autonomy.get(who.owner)
    // Refusal and revocation are final until the operator enables the session explicitly.
    if (!manual?.target && !own?.target && (manual || own)) return { state: 'revoked' as const }
    const prior = manual?.target || own?.target
    const offered = prior ? recoveryOffers : launchOffers
    if (offered.has(who.session)) return { state: 'already-offered' as const }
    if (!ctx.hasUI || !ctx.ui.confirm) return { state: 'unavailable' as const }
    offered.add(who.session)
    try {
      return await change(ctx, { kind: prior ? 'resume-delegations' : 'autonomy' }, signal)
    } catch (error) {
      // An unreadable journal blocks a grant change, never the preparation itself.
      if (!(error instanceof UnreadableJournal)) throw error
      offered.delete(who.session)
      ctx.ui.notify('Un journal de revue est illisible : délégation non modifiée.', 'warning')
      return { state: 'unavailable' as const }
    }
  }

  // Explicit opt-in after a refusal or revocation. It opens a new epoch for new work only.
  async function enableSession(ctx: ExtensionContext, signal?: AbortSignal) {
    if (isWorker() || ctx.agent.kind !== 'main')
      throw new Error('Activez la délégation dans la session d’origine, pas dans un bloc.')
    return change(ctx, { kind: 'autonomy' }, signal)
  }

  async function restore(ctx: ExtensionContext) {
    if (ctx.agent.kind !== 'main') return
    const who = dispatcher(ctx.sessionManager.getSessionId())
    const inventory = watch(ctx, who)
    if (!ctx.hasUI) return
    if (inventory.partial) {
      ctx.ui.notify('Un journal de revue est illisible : délégations non vérifiées · /review-loop resume', 'warning')
      return
    }
    const plan = recoveryPlan(who, inventory, staleAutonomy(registry(), who))
    if (!plan) return
    // Autonomy asks for consent outside Tern too; legacy-only grants stay on request there.
    if ((!process.env.TERN_PANE && !plan.autonomy) || !ctx.ui.confirm || recoveryOffers.has(who.session)) {
      ctx.ui.notify('Délégation à réactiver · /review-loop resume', 'warning')
      return
    }
    // A restart offers only the existing set, never a new blanket grant for a PR-only holder.
    recoveryOffers.add(who.session)
    const result = await confirm(ctx, who, plan)
    if (result.state === 'resumed') ctx.ui.notify('Délégations réactivées', 'info')
    else if (result.state === 'incomplete') {
      const missing = result.failed.map((item) => `${item.tree} #${item.pr}`).join(' · ')
      ctx.ui.notify(`Reprise incomplète : ${missing}`, 'warning')
    } else ctx.ui.notify('Délégations non réactivées · /review-loop resume', 'warning')
  }

  pi.on('session_start', (_, ctx) => restore(ctx))
  pi.on('session_switch', (_, ctx) => {
    clear()
    return restore(ctx)
  })
  pi.on('session_shutdown', clear)

  return { change, prepareDispatch, enableSession, observeLaunches, offerDispatch }
}
