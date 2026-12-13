import type { ExtensionContext } from '@oh-my-pi/pi-coding-agent'
import type { Decision } from './types.ts'

function escapeHtml(value: string | number): string {
  return String(value)
    .replace(/\p{Cc}/gu, ' ')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

export async function askOperator(
  ctx: ExtensionContext,
  proposal: { pr: number; tier: string; blocks: number; limit: number; decision: Decision },
  signal?: AbortSignal,
): Promise<'confirm' | 'keep' | 'stop' | undefined> {
  if (!ctx.hasUI || !ctx.ui.formDialog || signal?.aborted) return undefined

  const { pr, tier, blocks, limit, decision } = proposal
  const reasons = [
    decision.changesScope ? 'Le plan modifie les critères, le périmètre ou le risque accepté.' : '',
    blocks > limit
      ? `La revue reste bloquée malgré la prolongation (${escapeHtml(blocks)} blocages, seuil ${escapeHtml(limit)}).`
      : '',
  ]
    .filter(Boolean)
    .join(' ')
  const keep = decision.changesScope
    ? '<label><input type="radio" name="action" value="keep" required> Garder les exigences initiales et revoir le plan</label>'
    : ''
  const html = `<form>
<h2>PR #${escapeHtml(pr)} · ${escapeHtml(tier)}</h2>
<p>${reasons}</p>
<p><strong>Exigence :</strong> ${escapeHtml(decision.invariant)}</p>
<p><strong>Hypothèse en défaut :</strong> ${escapeHtml(decision.assumption)}</p>
<p><strong>Recommandation :</strong> ${escapeHtml(decision.plan)}</p>
<fieldset><legend>Que souhaitez-vous faire ?</legend>
<label><input type="radio" name="action" value="confirm" required> Confirmer uniquement cette correction</label>
${keep}
<label><input type="radio" name="action" value="stop" required> Arrêter sans approuver</label>
</fieldset>
</form>`

  try {
    const result = await ctx.ui.formDialog(html, { signal })
    if (signal?.aborted || !result || result.timedOut) return undefined
    const action = result.data.action
    if (action === 'confirm' || action === 'stop' || (action === 'keep' && decision.changesScope)) return action
    return undefined
  } catch (error) {
    if (signal?.aborted || (error instanceof Error && error.name === 'AbortError')) return undefined
    throw error
  }
}
