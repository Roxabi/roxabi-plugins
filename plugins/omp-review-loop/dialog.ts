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

function plain(value: string) {
  return value.replace(/[\p{Cc}\u2028\u2029]/gu, ' ')
}

function escapeHtml(value: string) {
  return plain(value)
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

type Row = string | [label: string, value: string]

function text(rows: Row[]) {
  return rows.map((row) => plain(typeof row === 'string' ? row : row.join(' '))).join('\n')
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

function card(p: Proposal, collision: boolean) {
  const d = p.decision
  const brief = 'brief' in d ? d.brief : undefined
  const problem = 'impact' in d ? d.impact.before : (p.findings?.[0]?.mechanism ?? d.assumption)
  const goal = brief?.goal ?? p.findings?.[0]?.surface ?? p.stream ?? d.invariant
  const checkout = p.tree?.split('/').at(-1)
  const label = checkout ? ` · ${excerpt(checkout, 38)}` : ''
  const why = `${reason(p)} · ${p.blocks} blocages, seuil ${p.limit}`
  const facts = `Gravité : ${grades[brief?.severity ?? 'unknown']} · Probabilité : ${grades[brief?.likelihood ?? 'unknown']} · Cause : ${causes[brief?.cause ?? 'unknown']}`
  const owner = !changesMandate(d) && p.authority === 'coordinator' ? 'Orchestrateur habilité' : 'Opérateur'
  const lines: Row[] = [`${identity(p)} · ${owner}${label}`, excerpt(goal, 80), ['Problème :', excerpt(problem, 120)]]
  if (brief) lines.push(['Risque :', excerpt(brief.risk, 100)])
  lines.push(facts)
  if (hasCard(d)) {
    lines.push(
      ['Recommandation :', d.brief.recommendation],
      ['Contrepartie :', d.brief.tradeoff],
      ['Niveau :', d.brief.level],
    )
  } else {
    lines.push(['Proposition initiale :', excerpt(d.plan, 140)])
    lines.push('Ancien format : consultez le dossier complet pour décider.')
  }
  if (collision) lines.push('Numéro de PR partagé : vérifiez le dossier et le dépôt.')
  lines.push(`${why} · Sans fusion`)
  return lines
}

function dossier(p: Proposal, now: number) {
  const d = p.decision
  const rows: Row[] = [`${identity(p)} · Dossier complet`, `${reason(p)} · ${p.blocks} blocages, seuil ${p.limit}`]
  const add = (label: string, value?: string) => {
    if (value) rows.push([`${label} :`, value])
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
  return rows
}

type Option = [Action | 'pending' | 'details', string]

function options(p: Proposal, canDecide: boolean, details: boolean) {
  const choices: Option[] = [['pending', 'Laisser en attente']]
  if (canDecide) {
    const change = changesMandate(p.decision)
    choices.push(['confirm', change ? 'Accepter ce changement de mandat' : 'Autoriser une correction de plus'])
    if (change) choices.push(['keep', 'Garder les exigences initiales et revoir le plan'])
    choices.push(['stop', 'Arrêter sans approuver'])
  }
  if (details) choices.push(['details', 'Voir le dossier complet et décider'])
  return choices
}

function answer(value: unknown, p: Proposal): Action | undefined {
  if (value === 'confirm' || value === 'stop' || (value === 'keep' && changesMandate(p.decision))) return value
  return undefined
}

function section(rows: Row[], name: string, choices: Option[]) {
  const question = rows.map((row, i) => {
    if (typeof row !== 'string') return `<strong>${escapeHtml(row[0])}</strong> ${escapeHtml(row[1])}`
    return i < 2 || i === rows.length - 1 ? `<strong>${escapeHtml(row)}</strong>` : escapeHtml(row)
  })
  const radios = choices.map(
    ([key, label]) => `<label><input type="radio" name="${name}" value="${key}"> ${label}</label>`,
  )
  return `<fieldset><p>${question.join('<br>')}</p>\n${radios.join('\n')}</fieldset>`
}

const words = { confirm: 'OUI', keep: 'GARDER', stop: 'STOP', details: 'DOSSIER', pending: '' }

// Only the current request is replayed to a joining terminal. Never rely on
// another reader's previous screen or a fixed-height selector for context.
async function terminal(ui: ExtensionContext['ui'], p: Proposal, collision: boolean, signal?: AbortSignal) {
  for (const full of [false, true]) {
    const rows = full ? dossier(p, Date.now()) : card(p, collision)
    const choices = options(p, full || (hasCard(p.decision) && !collision), !full)
    const actions = choices.slice(1).map(([key, label]) => {
      if (key === 'details') return 'DOSSIER : détails'
      if (key === 'keep') return 'GARDER : mandat initial'
      return `${words[key]} : ${label}`
    })
    const prompt = `${text(rows)}\n${actions.join(' · ')}\nChoix (vide = en attente) :`
    const title = `${identity(p)} · ↑ Lire ${full ? 'le dossier' : 'la fiche'} · Choix en bas`
    const result = await ui.editor(title, prompt, { signal })
    if (signal?.aborted || result === undefined) return 'cancel'
    if (result.startsWith(prompt)) {
      const typed = result.slice(prompt.length).trim().toUpperCase()
      const key = choices.find(([key]) => words[key] === typed)?.[0]
      if (key === 'details') continue
      if (key) return { action: answer(key, p), full }
    }
    ui.notify('Texte modifié ou choix inconnu : demande laissée en attente.', 'warning')
    return undefined
  }
}

type ReadPending = () => readonly Proposal[]

// A PR number identifies a shortcut only when it names this exact pending
// decision in the whole queue, not merely in the current window.
function uniqueRequests(pending: readonly Proposal[]) {
  const byPr = new Map<number, Proposal | null>()
  for (const item of pending) byPr.set(item.pr, byPr.has(item.pr) ? null : item)
  return (p: Proposal) => {
    const item = byPr.get(p.pr)
    return (
      !!item &&
      item.tree === p.tree &&
      item.review === p.review &&
      item.sha === p.sha &&
      item.decisionId === p.decisionId
    )
  }
}

async function ask(
  ctx: ExtensionContext,
  proposals: Proposal[],
  fields: string[],
  pending: readonly Proposal[],
  readPending: ReadPending,
  signal?: AbortSignal,
): Promise<Array<Action | undefined>> {
  const answers = new Array<Action | undefined>(proposals.length).fill(undefined)
  if (!proposals.length || !ctx.hasUI || signal?.aborted) return answers
  const unique = uniqueRequests(pending)
  const shortcuts: number[] = []
  // Another request may have appeared while the user was answering the
  // batch, including while a different item's dossier was open.
  const finish = () => {
    if (!shortcuts.length) return answers
    const stillUnique = uniqueRequests(readPending())
    for (const i of shortcuts) {
      if (stillUnique(proposals[i])) continue
      answers[i] = undefined
      ctx.ui.notify(`PR #${proposals[i].pr} : file modifiée. Rouvrez la boîte pour vérifier le dossier.`, 'warning')
    }
    return answers
  }
  try {
    if (ctx.mode === 'tui') {
      for (const [i, p] of proposals.entries()) {
        const direct = unique(p) && (i === 0 || uniqueRequests(readPending())(p))
        const selected = await terminal(ctx.ui, p, !direct, signal)
        if (signal?.aborted) return answers.fill(undefined)
        if (selected === 'cancel') break
        answers[i] = selected?.action
        if (selected?.action && !selected.full) shortcuts.push(i)
      }
      return finish()
    }
    if (!ctx.ui.formDialog) return answers
    const direct = proposals.map((p) => hasCard(p.decision) && unique(p))
    const cards = proposals.map((p, i) => section(card(p, !unique(p)), fields[i], options(p, direct[i], true)))
    const result = await ctx.ui.formDialog(`<form>${cards.join('\n')}</form>`, { signal })
    if (signal?.aborted || !result || result.timedOut || !result.data) return answers
    const requested: number[] = []
    for (const [i, p] of proposals.entries()) {
      const value = result.data[fields[i]]
      if (value === 'details') requested.push(i)
      else if (direct[i]) {
        answers[i] = answer(value, p)
        if (answers[i]) shortcuts.push(i)
      }
    }
    if (!requested.length) return finish()
    const now = Date.now()
    const pages = requested.map((i) => {
      const p = proposals[i]
      return section(dossier(p, now), `detail${i}`, options(p, true, false))
    })
    const detail = await ctx.ui.formDialog(`<form>${pages.join('\n')}</form>`, { signal })
    if (signal?.aborted) return answers.fill(undefined)
    if (detail && !detail.timedOut && detail.data) {
      for (const i of requested) answers[i] = answer(detail.data[`detail${i}`], proposals[i])
    }
    return finish()
  } catch (error) {
    if (signal?.aborted || (error instanceof Error && error.name === 'AbortError')) return answers.fill(undefined)
    throw error
  }
}

export async function askOperator(
  ctx: ExtensionContext,
  proposal: Proposal,
  readPending: ReadPending,
  signal?: AbortSignal,
): Promise<Action | undefined> {
  if (!ctx.hasUI || signal?.aborted) return undefined
  return (await ask(ctx, [proposal], ['action'], readPending(), readPending, signal))[0]
}

export async function askInbox(
  ctx: ExtensionContext,
  proposals: Proposal[],
  pending: readonly Proposal[],
  readPending: ReadPending,
  signal?: AbortSignal,
): Promise<Array<Action | undefined>> {
  return ask(
    ctx,
    proposals,
    proposals.map((_, i) => `action${i}`),
    pending,
    readPending,
    signal,
  )
}
