import { isDeepStrictEqual } from 'node:util'
import type { ExtensionAPI, ExtensionContext } from '@oh-my-pi/pi-coding-agent'
import { decisionNumber } from './decisions.ts'
import { assignedTo, inbox, mandates, targets } from './inbox.ts'
import { type JournalObserver, journalPaths, observeJournal } from './journal.ts'
import { type PendingReview, type ProposalKey, pendingReviews } from './loop.ts'
import { dispatcher, type Registry, registry, sameInstance, withRegistry } from './orchestrators.ts'
import type { Dispatcher, StoredDecision } from './types.ts'
import { inReviewedTree } from './workspace.ts'

type Request =
  | { kind: 'delegate' | 'revoke'; pr: number; tree?: string }
  | { kind: 'delegate-blocks' | 'revoke-blocks' | 'resume-delegations' }
type Owns = (ctx: ExtensionContext, key: ProposalKey, decision: StoredDecision) => boolean

type Identity = Required<Dispatcher>
const rights =
  'Autoriser une correction technique, demander un autre plan ou arrêter la revue, même après épuisement du budget. Un risque hypothétique peut être renvoyé pour révision. Aucun changement de périmètre, de critères ou de risque accepté, aucune approbation ni fusion.'
const scope =
  'Tous les blocs déjà lancés et futurs de cette session, tous dépôts locaux confondus. Les délégations et exclusions par PR restent prioritaires.'
const next =
  'Check delegated now. Use coordinate with feedback only on listed proposals. For reviewRiskOnly, only revise speculative hardening.'

// Prompt history is not authority. The fingerprint changes on cold restart, not on a session switch.
const launchOffers = new Set<string>()
const recoveryOffers = new Set<string>()

function guidance(item: PendingReview) {
  if (item.reviewRiskOnly) return 'Risque hypothétique : revise uniquement, jamais accepter de risque.'
  if (item.delegatedCapReached)
    return 'Plafond atteint : revise ou stop uniquement ; la confirmation revient à l’opérateur.'
  if (!item.arbitrationChain) return 'Arbitrage technique dans le mandat initial.'
  if (!process.env.TERN_PANE)
    return `Arbitrages en chaîne (${item.arbitrationCount}). Compare les causes ; analyse facultative avec analyze.`
  const instruction = item.analysisRequired
    ? 'Demande une analyse d’architecture et des code smells avec analyze avant arbitrage.'
    : 'Examine la réponse à la demande d’analyse et compare au plan précédent.'
  return `Arbitrages en chaîne (${item.arbitrationCount}). ${instruction}`
}

function targetFor(view: Registry, pr: number, tree?: string) {
  const matches = []
  for (const item of targets(view)) if (item.pr === pr && (!tree || item.tree === tree)) matches.push(item)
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
  if (request.kind !== 'resume-delegations') {
    const grant = request.kind === 'delegate-blocks'
    if (grant && previous?.target)
      throw new Error('Mandat déjà accordé. Après redémarrage, utilisez /review-loop resume.')
    if (!grant && !previous?.target) throw new Error('Aucun mandat de blocs à révoquer pour cette session.')
    return {
      title: grant ? 'Déléguer les arbitrages de vos blocs à cette session ?' : 'Révoquer la délégation des blocs ?',
      description: `Session ${who.pid} · ${scope}\n${grant ? rights : 'Les décisions enregistrées restent valables.'}`,
      apply(current: Registry) {
        if (previous?.id !== current.blocks.get(who.owner)?.id)
          throw new Error('Block delegation changed; check delegated')
        return {
          state: grant ? ('delegated' as const) : ('revoked' as const),
          scope: 'blocks',
          next: grant ? next : undefined,
        }
      },
    }
  }
  const plan = recoveryPlan(who, mandates(who, view))
  if (!plan) throw new Error('Aucune délégation à réactiver pour cette session.')
  return plan
}

function recoveryPlan(who: Identity, inventory: ReturnType<typeof mandates>) {
  const { blocks } = inventory
  const prs = inventory.recoverable()
  if (!blocks && !prs.length) return
  const list = prs.map(({ pr, tree }) => `PR #${pr} · ${tree}`)
  if (blocks) list.unshift(scope)
  return {
    title: 'Réactiver ces délégations dans cette session ?',
    description: `Session ${who.pid} · Les anciens titulaires sont remplacés. Aucune décision ne sera prise.\n${list.join('\n')}\n${rights}`,
    apply(current: Registry) {
      const latest = mandates(who, current)
      // Only a change of mandate invalidates consent for the whole group.
      // A checkout removed while the dialog was open fails its own write below.
      if (latest.blocks !== blocks || !isDeepStrictEqual(latest.prs, inventory.prs))
        throw new Error('Delegations changed during confirmation; check delegated')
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
  const seen = new Set<string>()

  function clear() {
    stop?.()
    seen.clear()
    const who = holder
    holder = undefined
    if (who) withRegistry((_, record) => record('offline', who))
  }

  function watch(ctx: ExtensionContext, who: Identity, signalFirst: boolean) {
    stop?.()
    const initial = registry()
    // Returning to this exact instance restores presence even without explicit grants:
    // it may still be responsible for a separate bounded launch.
    if (initial.offline.has(who.session)) withRegistry((_, record) => record('online', who))
    const inventory = mandates(who, initial)
    const { activePaths } = inventory
    if (!activePaths.size && !sameInstance(initial.blocks.get(who.owner)?.target, who)) return inventory
    holder = who
    const readers = new Map<string, JournalObserver>()
    const sessionId = ctx.sessionManager.getSessionId()
    let view = initial
    const check = () => {
      if (ctx.sessionManager.getSessionId() !== sessionId) return clear()
      view = registry(view)
      const all = sameInstance(view.blocks.get(who.owner)?.target, who)
      if (!all && !activePaths.size) return stop?.()
      for (const path of all ? journalPaths() : activePaths) {
        let reader = readers.get(path)
        if (!reader) {
          reader = observeJournal(path)
          if (!reader) continue
          readers.set(path, reader)
        }
        const entries = reader.changes()
        if (!entries) continue
        for (const item of pendingReviews(entries, view.resolve)) {
          const key = `${path}:${item.decisionId}`
          if (!item.delegationId || seen.has(key) || !assignedTo(item, who) || owns(ctx, item, item.decision)) continue
          seen.add(key)
          if (signalFirst) {
            const reference = decisionNumber(path, item.decisionId, item.at)
            const open = reference ? `/review-loop open ${reference}` : '/review-loop inbox'
            pi.sendMessage(
              {
                customType: 'review-loop',
                display: true,
                content: `${item.tree} · PR #${item.pr} · ${open} : consulte review_loop delegated. ${guidance(item)}`,
              },
              { deliverAs: 'nextTurn', triggerTurn: true },
            )
          }
        }
      }
      signalFirst = true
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

  async function change(ctx: ExtensionContext, request: Request, fromCommand: boolean, signal?: AbortSignal) {
    if (!ctx.hasUI || !ctx.ui.confirm) throw new Error('Delegation requires interactive operator confirmation')
    const who = dispatcher(ctx.sessionManager.getSessionId())
    const plan = prepare(request, who, (item, decision) => owns(ctx, item, decision))
    return confirm(ctx, who, request.kind, plan, fromCommand, signal)
  }

  async function confirm(
    ctx: ExtensionContext,
    who: Identity,
    kind: Request['kind'],
    plan: ReturnType<typeof prepare>,
    fromCommand: boolean,
    signal?: AbortSignal,
  ) {
    const sessionId = ctx.sessionManager.getSessionId()
    const confirmed = await ctx.ui.confirm(plan.title, plan.description, { signal })
    if (confirmed !== true || signal?.aborted || sessionId !== ctx.sessionManager.getSessionId())
      return { state: 'cancelled' as const }
    const result = withRegistry((view, record) => {
      const applied = plan.apply(view)
      if (kind === 'delegate-blocks' || kind === 'revoke-blocks') record(kind, who)
      else if ('blocks' in applied && applied.blocks) record('delegate-blocks', who)
      return applied
    })
    watch(ctx, who, fromCommand)
    return result
  }

  async function prepareDispatch(ctx: ExtensionContext, signal?: AbortSignal) {
    const who = dispatcher(ctx.sessionManager.getSessionId())
    const prior = registry().blocks.get(who.owner)
    if (sameInstance(prior?.target, who)) return { state: 'active' as const }
    if (prior && !prior.target) return { state: 'revoked' as const }
    const offered = prior ? recoveryOffers : launchOffers
    if (offered.has(who.session)) return { state: 'already-offered' as const }
    if (!ctx.hasUI || !ctx.ui.confirm) return { state: 'unavailable' as const }
    offered.add(who.session)
    return change(ctx, { kind: prior ? 'resume-delegations' : 'delegate-blocks' }, false, signal)
  }

  async function restore(ctx: ExtensionContext) {
    if (ctx.agent.kind !== 'main') return
    const who = dispatcher(ctx.sessionManager.getSessionId())
    const inventory = watch(ctx, who, true)
    if (!ctx.hasUI) return
    const plan = recoveryPlan(who, inventory)
    if (!plan) return
    if (!process.env.TERN_PANE || !ctx.ui.confirm || recoveryOffers.has(who.session)) {
      ctx.ui.notify('Délégation à réactiver · /review-loop resume', 'warning')
      return
    }
    // A restart offers only the existing set, never a new blanket grant for a PR-only holder.
    recoveryOffers.add(who.session)
    const result = await confirm(ctx, who, 'resume-delegations', plan, true)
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

  return { change, prepareDispatch }
}
