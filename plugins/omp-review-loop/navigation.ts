import { createHash } from 'node:crypto'
import { resolve } from 'node:path'
import type { ExtensionAPI, ExtensionContext } from '@oh-my-pi/pi-coding-agent'
import {
  type DecisionRecord,
  decisionHistoryReport,
  ensureDecisionNumbers,
  findDecision,
  RegistryUnavailable,
  refreshDecision,
} from './decisions.ts'
import { showClosed, showHistory } from './history.ts'
import { showInbox } from './inbox.ts'

const scheme = 'review-decision'
const destination = /^(?:history|D(?:00[1-9]|0[1-9]\d|[1-9]\d{2,}))$/

// Same opaque binding as the identity card. A reference is only a local display number:
// a link retained across a restore must not silently open a different proposal.
function binding(path: string, entry: number, at: number) {
  return createHash('sha256')
    .update(`${resolve(path)}:${entry}:${at}`)
    .digest('hex')
    .slice(0, 32)
}

export function decisionLink(ctx: ExtensionContext, reference: string, path: string, entry: number, at: number) {
  return ctx.ui.getLinkClicksAvailable?.()
    ? `[${reference}](${scheme}:${reference}/${binding(path, entry, at)})`
    : reference
}

// A link or widget can only select a dossier. Never forward a command or an answer from either one.
export function registerNavigation(pi: ExtensionAPI) {
  let active: AbortController | undefined
  let unsubscribe: (() => void) | undefined

  async function navigate(ctx: ExtensionContext, target: string, expected?: string) {
    if (!ctx.hasUI || ctx.agent.kind !== 'main' || !destination.test(target)) return
    if (active) {
      ctx.ui.notify('Fermez le dossier en cours avant d’en ouvrir un autre.', 'warning')
      return
    }
    const request = new AbortController()
    active = request
    const { signal } = request
    try {
      const open = async (record: DecisionRecord) => {
        if (signal.aborted) return
        if (record.outcome !== 'pending') return showClosed(ctx, record, signal)
        // Re-read the live inbox after selection: the list is not authority to answer.
        await showInbox(ctx, record.pr, record, signal)
      }
      if (target === 'history') {
        const { records, unreadable } = decisionHistoryReport()
        if (unreadable.length) {
          ctx.ui.notify(`Historique incomplet. Journaux illisibles : ${unreadable.length}.`, 'warning')
          if (!records.length) return
        }
        await showHistory(
          ctx,
          records,
          async (selection) => {
            // A different session may have answered while the picker was open.
            const current = refreshDecision(selection)
            if (current) await open(current)
            else ctx.ui.notify('Dossier introuvable. Actualisez l’historique.', 'warning')
          },
          signal,
        )
        return
      }
      const record = findDecision(target)
      if (!record || (expected !== undefined && expected !== binding(record.path, record.decisionId, record.at))) {
        ctx.ui.notify(`Décision ${target} introuvable. Consultez /review-loop history.`, 'warning')
        return
      }
      await open(record)
    } catch (error) {
      if (signal.aborted) return
      if (error instanceof RegistryUnavailable)
        ctx.ui.notify('Numérotation indisponible. Retrouvez les dossiers avec /review-loop history.', 'warning')
      else ctx.ui.notify(`Ouverture impossible : ${error instanceof Error ? error.message : error}`, 'error')
    } finally {
      if (active === request) active = undefined
    }
  }

  function detach() {
    unsubscribe?.()
    unsubscribe = undefined
    active?.abort()
    active = undefined
  }
  function attach(ctx: ExtensionContext) {
    detach()
    if (ctx.agent.kind !== 'main' || !ctx.hasUI) return
    const offOpen = pi.events.on('omp-review-loop:open', (request) => {
      if (!request || typeof request !== 'object' || !('reference' in request)) return
      if (request.reference === 'history') return navigate(ctx, 'history')
      if (typeof request.reference === 'string' && 'binding' in request && typeof request.binding === 'string')
        return navigate(ctx, request.reference, request.binding)
    })
    let warned = false
    const reconcile = () => {
      try {
        ensureDecisionNumbers()
        warned = false
      } catch (error) {
        if (warned) return
        warned = true
        ctx.ui.notify(
          `Numérotation indisponible. Utilisez /review-loop inbox. ${error instanceof Error ? error.message : error}`,
          'warning',
        )
      }
    }
    const offReconcile = pi.events.on('omp-review-loop:reconcile', reconcile)
    unsubscribe = () => {
      offOpen()
      offReconcile()
    }
    if (process.env.TERN_PANE) reconcile()
  }

  pi.on('session_start', (_, ctx) => attach(ctx))
  pi.on('session_switch', (_, ctx) => attach(ctx))
  pi.on('session_shutdown', detach)
  pi.registerLinkScheme(scheme)
  pi.on('link_activate', (event, ctx) => {
    const link = /^review-decision:(D\d{3,})\/([a-f0-9]{32})$/.exec(event.url)
    if (link) return navigate(ctx, link[1], link[2])
  })
  return async (ctx: ExtensionContext, command: string) => {
    const target = command === 'history' ? command : /^open\s+(\S+)$/.exec(command)?.[1]?.toUpperCase()
    if (!target || !destination.test(target)) return false
    await navigate(ctx, target)
    return true
  }
}
