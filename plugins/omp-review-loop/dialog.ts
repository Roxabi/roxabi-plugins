import type { ExtensionContext } from '@oh-my-pi/pi-coding-agent'
import { changesMandate, type Decision, type Finding, type StoredDecision } from './types.ts'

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
  technical: 'Correction technique',
  integration: 'Correction après intégration',
  criteria: 'Changement des critères',
  scope: 'Changement de périmètre',
  risk: 'Risque supplémentaire à accepter',
}
const grades = { low: 'faible', medium: 'moyenne', high: 'élevée', unknown: 'inconnue' }
const causes = { confirmed: 'établie', suspected: 'suspectée', unknown: 'inconnue' }
const choices = { redesign: 'Refonte', remove: 'Retrait', split: 'Découpage' }

function reason({ decision, authority, blocks, limit, budget }: Proposal) {
  if (changesMandate(decision))
    return `À vous de décider · ${'impact' in decision ? impacts[decision.impact.kind] : 'Changement de mandat'}`
  if (authority === 'coordinator') return 'Orchestrateur d’origine habilité · Dernière correction technique'
  if (blocks > limit) {
    if (budget === 'strict') return 'À vous de décider · Budget strict épuisé'
    if (budget === 'bounded' && blocks > limit + 1) return 'À vous de décider · Dernière prolongation épuisée'
    return 'À vous de décider · Aucune prolongation déléguée'
  }
  return 'À vous de décider · Correction technique'
}

function identity(p: Proposal) {
  return `PR #${p.pr}${p.decisionId === undefined ? '' : ` · Décision ${p.decisionId}`}`
}

function line(label: string, value: string) {
  return `<strong>${label}</strong> ${escapeHtml(value)}`
}

// A legacy excerpt is for locating the request, never for authorizing it.
function excerpt(text: string, length: number) {
  if (text.length <= length) return text
  const prefix = text.slice(0, length).replace(/[\uD800-\uDBFF]$/, '')
  const sentence = prefix.lastIndexOf('. ')
  const end = sentence >= 0 ? sentence + 1 : prefix.lastIndexOf(' ')
  return `${(end > 0 ? prefix.slice(0, end) : prefix).trimEnd()}…`
}

function hasCard(d: StoredDecision): d is Decision {
  return 'brief' in d && !!d.brief.recommendation && !!d.brief.tradeoff && !!d.brief.severity
}

function summary(p: Proposal) {
  const d = p.decision
  const brief = 'brief' in d ? d.brief : undefined
  const problem = 'impact' in d ? d.impact.before : (p.findings?.[0]?.mechanism ?? d.assumption)
  const goal = brief?.goal ?? p.findings?.[0]?.surface ?? p.stream ?? d.invariant
  const checkout = p.tree?.split('/').at(-1)
  const label = checkout ? ` · ${escapeHtml(excerpt(checkout, 38))}` : ''
  const title = `<strong>${escapeHtml(excerpt(goal, 80))}</strong><br>${identity(p)}${label}`
  const why = `${reason(p)} · ${p.blocks} blocages, seuil ${p.limit}`
  const facts = `Gravité : ${grades[brief?.severity ?? 'unknown']} · Probabilité : ${grades[brief?.likelihood ?? 'unknown']} · Cause : ${causes[brief?.cause ?? 'unknown']}`
  const lines = [title, '', line('Problème :', excerpt(problem, 120))]
  if (brief) lines.push(line('Risque :', excerpt(brief.risk, 100)))
  lines.push(facts, '')
  if (hasCard(d)) {
    lines.push(
      line('Recommandation :', d.brief.recommendation),
      line('Contrepartie :', d.brief.tradeoff),
      line('Niveau :', d.brief.level),
    )
  } else {
    lines.push(
      line('Proposition initiale :', excerpt(d.plan, 140)),
      'Ancien format : consultez le dossier complet pour décider.',
    )
  }
  lines.push('', `<strong>${why}</strong> · Sans fusion`)
  return lines.join('<br>')
}

function dossier(p: Proposal, now: number) {
  const d = p.decision
  const rows = [
    `<strong>${identity(p)} · Dossier complet</strong>`,
    `${reason(p)} · ${p.blocks} blocages, seuil ${p.limit}`,
  ]
  const add = (label: string, value?: string) => {
    if (value) rows.push(line(`${label} :`, value))
  }
  if ('brief' in d) {
    const b = d.brief
    add('Objectif', b.goal)
    add('Problème', d.impact.before)
    add('Attendu', d.impact.after)
    add('Risque', b.risk)
    if (hasCard(d)) {
      add('Gravité', grades[d.brief.severity])
      add('Recommandation', d.brief.recommendation)
      add('Contrepartie', d.brief.tradeoff)
    }
    add('Probabilité', `${grades[b.likelihood]} · ${b.basis}`)
    add('Cause', `${causes[b.cause]} · ${b.evidence}`)
    add('Niveau', b.level)
    add('Mandat', impacts[d.impact.kind])
    add('Critère', d.impact.criterion)
    add('Justification et risque résiduel', d.impact.why)
    add('Vérification', b.check)
    add('Débloque', d.unblocks)
  } else {
    rows.push('Risque non renseigné · Probabilité et cause inconnues')
    for (const finding of p.findings ?? []) {
      add('Opération', finding.surface)
      add('Mécanisme', finding.mechanism)
      add('Critère du blocage', finding.invariant)
    }
  }
  add(choices[d.choice], d.plan)
  add('Exigence', d.invariant)
  add('Hypothèse en défaut', d.assumption)
  add('Niveau de revue', p.tier)
  add('Flux', p.stream)
  add('Arbre', p.tree)
  add('SHA', p.sha)
  if (p.review !== undefined) add('Revue', String(p.review))
  if (p.at !== undefined) add('En attente depuis', `${Math.max(0, Math.floor((now - p.at) / 60_000))} min`)
  rows.push(`${identity(p)} · Cette décision ne valide ni ne fusionne la PR.`)
  return rows.join('<br>')
}

function actions(change: boolean, name: string) {
  const option = (value: string, label: string) =>
    `<label><input type="radio" name="${name}" value="${value}"> ${label}</label>`
  return {
    pending: option('pending', 'Laisser en attente'),
    details: option('details', 'Voir le dossier complet et décider'),
    decide: [
      option('confirm', change ? 'Accepter ce changement de mandat' : 'Autoriser une correction de plus'),
      change ? option('keep', 'Garder les exigences initiales et revoir le plan') : '',
      option('stop', 'Arrêter sans approuver'),
    ].join('\n'),
  }
}

function answer(value: unknown, p: Proposal): Action | undefined {
  if (value === 'confirm' || value === 'stop' || (value === 'keep' && changesMandate(p.decision))) return value
  return undefined
}

// A guest sees just the text block immediately before a choice. Keep the entire
// short question there, not in a section title or in separate, host-only blocks.
function section(question: string, options: string) {
  return `<fieldset><p>${question}</p>\n${options}</fieldset>`
}

async function ask(
  ctx: ExtensionContext,
  proposals: Proposal[],
  fields: string[],
  signal?: AbortSignal,
): Promise<Array<Action | undefined>> {
  const answers = new Array<Action | undefined>(proposals.length).fill(undefined)
  if (!proposals.length || !ctx.hasUI || !ctx.ui.formDialog || signal?.aborted) return answers
  const counts = new Map<number, number>()
  for (const p of proposals) counts.set(p.pr, (counts.get(p.pr) ?? 0) + 1)
  const direct = proposals.map((p) => hasCard(p.decision) && counts.get(p.pr) === 1)
  const cards = proposals.map((p, i) => {
    const controls = actions(changesMandate(p.decision), fields[i])
    const context = counts.get(p.pr) === 1 ? '' : '<br>Numéro de PR partagé : vérifiez le dossier et le dépôt.'
    return section(
      summary(p) + context,
      [controls.pending, direct[i] ? controls.decide : '', controls.details].join('\n'),
    )
  })
  try {
    const result = await ctx.ui.formDialog(`<form>${cards.join('\n')}</form>`, { signal })
    if (signal?.aborted || !result || result.timedOut || !result.data) return answers
    const requested: number[] = []
    for (const [i, p] of proposals.entries()) {
      const value = result.data[fields[i]]
      if (value === 'details') requested.push(i)
      else if (direct[i]) answers[i] = answer(value, p)
    }
    if (!requested.length) return answers
    const now = Date.now()
    const pages = requested.map((i) => {
      const p = proposals[i]
      const controls = actions(changesMandate(p.decision), `detail${i}`)
      return section(dossier(p, now), `${controls.pending}\n${controls.decide}`)
    })
    const detail = await ctx.ui.formDialog(`<form>${pages.join('\n')}</form>`, { signal })
    if (signal?.aborted) return answers.fill(undefined)
    if (detail && !detail.timedOut && detail.data) {
      for (const i of requested) answers[i] = answer(detail.data[`detail${i}`], proposals[i])
    }
    return answers
  } catch (error) {
    if (signal?.aborted || (error instanceof Error && error.name === 'AbortError')) return answers.fill(undefined)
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
