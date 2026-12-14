import type { ExtensionContext } from '@oh-my-pi/pi-coding-agent'
import { changesMandate, type Finding, type StoredDecision } from './types.ts'

export type Proposal = {
  pr: number
  tier: string
  blocks: number
  limit: number
  decision: StoredDecision
  tree?: string
  sha?: string
  review?: number
  at?: number
  authority?: 'operator' | 'coordinator'
  stream?: string
  budget?: 'strict' | 'bounded'
  findings?: Finding[]
  decisionId?: number
}

type Action = 'confirm' | 'keep' | 'stop'

function escapeHtml(value: string | number): string {
  return String(value)
    .replace(/\p{Cc}/gu, ' ')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

const impacts = {
  technical: 'Correction technique à mandat constant',
  integration: 'Défaut après intégration',
  criteria: 'Modification des critères d’acceptation',
  scope: 'Changement de périmètre',
  risk: 'Risque supplémentaire à accepter',
}
const choices = { redesign: 'Refonte', remove: 'Retrait', split: 'Découpage' }

function renderProposal(proposal: Proposal, field: string, now: number): string {
  const { pr, tier, blocks, limit, decision } = proposal
  const nature =
    'impact' in decision
      ? impacts[decision.impact.kind]
      : decision.changesScope
        ? 'Changement de mandat (ancien format)'
        : 'Correction technique (ancien format)'
  const mandate = changesMandate(decision)
  const brief =
    'brief' in decision
      ? (decision.brief as {
          goal: string
          risk: string
          likelihood: 'low' | 'medium' | 'high' | 'unknown'
          basis: string
          cause: 'confirmed' | 'suspected' | 'unknown'
          evidence: string
          level: string
          check: string
        })
      : undefined
  const likelihood = { low: 'faible', medium: 'moyenne', high: 'élevée', unknown: 'inconnue' }
  const cause = { confirmed: 'établie', suspected: 'suspectée', unknown: 'inconnue' }
  const minutes = proposal.at === undefined ? undefined : Math.max(0, Math.floor((now - proposal.at) / 60000))
  const identity = [
    proposal.stream !== undefined ? `Flux : ${escapeHtml(proposal.stream)}` : '',
    proposal.tree !== undefined ? `Arbre : ${escapeHtml(proposal.tree)}` : '',
    proposal.sha !== undefined ? `SHA : ${escapeHtml(proposal.sha)}` : '',
    proposal.review !== undefined ? `Revue : ${escapeHtml(proposal.review)}` : '',
    proposal.decisionId !== undefined ? `Décision : ${escapeHtml(proposal.decisionId)}` : '',
    minutes !== undefined
      ? `En attente depuis ${minutes >= 60 ? `${Math.floor(minutes / 60)} h ` : ''}${minutes % 60} min`
      : '',
  ]
    .filter(Boolean)
    .join(' · ')
  const reason = mandate
    ? 'Le mandat proposé change : l’opérateur doit décider.'
    : proposal.authority === 'coordinator'
      ? 'Dernière prolongation technique bornée : la décision est déléguée à l’orchestrateur.'
      : blocks > limit
        ? proposal.budget === 'strict'
          ? 'Budget strict épuisé : l’opérateur doit décider.'
          : 'Seuil dépassé : l’opérateur doit décider avant de poursuivre.'
        : blocks >= limit
          ? 'Seuil atteint : une décision est demandée à l’opérateur.'
          : 'Une décision est demandée à l’opérateur à ce stade.'
  const seen = new Set<string>()
  const detail = (label: string, value: string | undefined) => {
    if (!value || seen.has(value)) return ''
    seen.add(value)
    return `<strong>${label} :</strong> ${escapeHtml(value)}`
  }
  const line = (...parts: string[]) => parts.filter(Boolean).join(' · ')
  const goal = brief?.goal
  if (goal) seen.add(goal)
  const impact = 'impact' in decision ? decision.impact : undefined
  const problem = line(
    detail('Problème', impact?.before),
    detail('Attendu', impact?.after),
    ...(!brief
      ? (proposal.findings ?? []).flatMap((finding) => [
          detail('Surface', finding.surface),
          detail('Mécanisme', finding.mechanism),
          detail('Invariant du blocage', finding.invariant),
        ])
      : []),
  )
  const risk = line(
    brief ? detail('Risque', brief.risk) : '<strong>Risque :</strong> non renseigné',
    `<strong>Probabilité :</strong> ${brief ? likelihood[brief.likelihood] : 'inconnue'}`,
    brief ? detail('Base', brief.basis) : '',
  )
  const diagnosis = line(
    `<strong>Cause :</strong> ${brief ? cause[brief.cause] : 'inconnue'}`,
    brief ? detail('Preuve', brief.evidence) : '',
  )
  const correction = line(
    detail(choices[decision.choice], decision.plan),
    brief ? detail('Niveau', brief.level) : '',
    detail('Pourquoi et risque résiduel', impact?.why),
  )
  const criterion = line(`<strong>Mandat :</strong> ${escapeHtml(nature)}`, detail('Critère exact', impact?.criterion))
  const verification = brief ? line(detail('Vérification', brief.check)) : ''
  const keep = mandate
    ? `<label><input type="radio" name="${field}" value="keep"> Garder les exigences initiales et revoir le plan</label>`
    : ''
  const confirm = mandate ? 'Accepter ce changement de mandat' : 'Autoriser une correction de plus'
  const context = line(
    detail('Exigence', decision.invariant),
    detail('Hypothèse en défaut', decision.assumption),
    'unblocks' in decision ? detail('Débloque', decision.unblocks) : '',
  )
  const question = [
    `${goal ? `${escapeHtml(goal)} · ` : ''}PR #${escapeHtml(pr)}`,
    `${reason} ${escapeHtml(blocks)} blocage${blocks === 1 ? '' : 's'} ; seuil ${escapeHtml(limit)}.`,
    problem,
    risk,
    diagnosis,
    correction,
    criterion,
    verification,
    context,
    `<strong>Repères :</strong> Niveau ${escapeHtml(tier)}${identity ? ` · ${identity}` : ''}`,
    'Décider sans approuver ni fusionner la PR',
  ]
    .filter(Boolean)
    .join('<br>')
  return `<section>
<fieldset><legend>${question}</legend>
<label><input type="radio" name="${field}" value="pending"> Laisser en attente</label>
<label><input type="radio" name="${field}" value="confirm"> ${confirm}</label>
${keep}
<label><input type="radio" name="${field}" value="stop"> Arrêter sans approuver</label>
</fieldset>
</section>`
}

async function ask(
  ctx: ExtensionContext,
  proposals: Proposal[],
  fields: string[],
  signal?: AbortSignal,
): Promise<Array<Action | undefined>> {
  const unanswered = () => proposals.map(() => undefined)
  if (!proposals.length || !ctx.hasUI || !ctx.ui.formDialog || signal?.aborted) return unanswered()

  const now = Date.now()
  const html = `<form>\n${proposals.map((proposal, i) => renderProposal(proposal, fields[i], now)).join('\n')}\n</form>`
  try {
    const result = await ctx.ui.formDialog(html, { signal })
    if (signal?.aborted || !result || result.timedOut || !result.data) return unanswered()
    return proposals.map((proposal, i) => {
      const action = result.data[fields[i]]
      if (action === 'confirm' || action === 'stop' || (action === 'keep' && changesMandate(proposal.decision))) {
        return action
      }
      return undefined
    })
  } catch (error) {
    if (signal?.aborted || (error instanceof Error && error.name === 'AbortError')) return unanswered()
    throw error
  }
}

export async function askOperator(
  ctx: ExtensionContext,
  proposal: Proposal,
  signal?: AbortSignal,
): Promise<Action | undefined> {
  return (await ask(ctx, [proposal], ['action'], signal))[0]
}

export async function askInbox(
  ctx: ExtensionContext,
  proposals: Proposal[],
  signal?: AbortSignal,
): Promise<Array<Action | undefined>> {
  return ask(
    ctx,
    proposals,
    proposals.map((_, i) => `action${i}`),
    signal,
  )
}
