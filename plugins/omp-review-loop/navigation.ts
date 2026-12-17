import type { ExtensionAPI, ExtensionContext } from '@oh-my-pi/pi-coding-agent'
import { decisionHistory, ensureDecisionNumbers, findDecision } from './decisions.ts'
import { showClosed, showHistory } from './history.ts'
import { showInbox } from './inbox.ts'

const scheme = 'review-decision'
const destination = /^(?:history|D(?:00[1-9]|0[1-9]\d|[1-9]\d{2,}))$/

export function decisionLink(ctx: ExtensionContext, reference: string) {
  return ctx.ui.getLinkClicksAvailable?.() ? `[${reference}](${scheme}:${reference})` : reference
}

// A link or widget can only select a dossier. Never forward a command or an answer from either one.
export function registerNavigation(pi: ExtensionAPI) {
  let active: AbortController | undefined
  let unsubscribe: (() => void) | undefined

  async function navigate(ctx: ExtensionContext, target: string) {
    if (!ctx.hasUI || ctx.agent.kind !== 'main' || !destination.test(target)) return
    if (active) {
      ctx.ui.notify('Fermez le dossier en cours avant d’en ouvrir un autre.', 'warning')
      return
    }
    const request = new AbortController()
    active = request
    const { signal } = request
    try {
      const open = async (reference: string) => {
        if (signal.aborted) return
        const record = findDecision(reference)
        if (!record) {
          ctx.ui.notify(`Décision ${reference} introuvable. Consultez /review-loop history.`, 'warning')
          return
        }
        if (record.outcome !== 'pending') return showClosed(ctx, record, signal)
        // Re-read the live inbox after selection: the list is not authority to answer.
        await showInbox(ctx, record.pr, record, signal)
      }
      if (target === 'history') await showHistory(ctx, decisionHistory(), open, signal)
      else await open(target)
    } catch (error) {
      if (!signal.aborted)
        ctx.ui.notify(`Ouverture impossible : ${error instanceof Error ? error.message : error}`, 'error')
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
    unsubscribe = pi.events.on('omp-review-loop:open', (request) => {
      if (request && typeof request === 'object' && 'reference' in request && typeof request.reference === 'string')
        return navigate(ctx, request.reference)
    })
    if (process.env.TERN_PANE) {
      try {
        ensureDecisionNumbers()
      } catch (error) {
        ctx.ui.notify(
          `Numérotation des décisions indisponible : ${error instanceof Error ? error.message : error}`,
          'warning',
        )
      }
    }
  }

  pi.on('session_start', (_, ctx) => attach(ctx))
  pi.on('session_switch', (_, ctx) => attach(ctx))
  pi.on('session_shutdown', detach)
  pi.registerLinkScheme(scheme)
  pi.on('link_activate', (event, ctx) => {
    if (event.url.startsWith(`${scheme}:`)) return navigate(ctx, event.url.slice(scheme.length + 1))
  })
  return async (ctx: ExtensionContext, command: string) => {
    const target = command === 'history' ? command : /^open\s+(\S+)$/.exec(command)?.[1]?.toUpperCase()
    if (!target || !destination.test(target)) return false
    await navigate(ctx, target)
    return true
  }
}
