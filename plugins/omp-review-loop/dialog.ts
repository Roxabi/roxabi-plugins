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
type Reply = { action: Action; feedback?: string }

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

export type Row = string | [label: string, value: string] | { heading: string }

function hasCard(d: StoredDecision): d is Decision {
  return 'brief' in d && !!d.brief.recommendation && !!d.brief.tradeoff && !!d.brief.severity
}

function card(p: Proposal, collision: boolean) {
  const d = p.decision
  const brief = 'brief' in d ? d.brief : undefined
  const checkout = p.tree?.split('/').at(-1)
  const owner = !changesMandate(d) && p.authority === 'coordinator' ? 'Orchestrateur habilité' : 'Opérateur'
  const lines: Row[] = [`${identity(p)} · ${owner}${checkout ? ` · ${checkout}` : ''}`]
  if (collision && p.tree) lines.push(['Répertoire :', p.tree])
  lines.push(['Objectif :', brief?.goal ?? d.invariant])
  if (hasCard(d)) {
    lines.push(['Recommandation :', d.brief.recommendation], ['Contrepartie :', d.brief.tradeoff])
  } else {
    // Older records provide the intended outcome, not a separately worded recommendation.
    // For the oldest shape only the original plan describes the proposed change.
    lines.push(
      'impact' in d
        ? ['Recommandation · résultat visé :', d.brief.recommendation ?? d.impact.after]
        : ['Recommandation · plan initial :', d.plan],
    )
    if (brief?.tradeoff) lines.push(['Contrepartie :', brief.tradeoff])
  }
  lines.push(['Problème :', 'impact' in d ? d.impact.before : (p.findings?.[0]?.mechanism ?? d.assumption)])
  if (brief) lines.push(['Risque :', brief.risk])
  lines.push(
    `Gravité : ${grades[brief?.severity ?? 'unknown']} · Probabilité : ${grades[brief?.likelihood ?? 'unknown']} · Cause : ${causes[brief?.cause ?? 'unknown']}`,
  )
  if (brief) lines.push(['Niveau :', brief.level])
  if ('designReview' in d && d.designReview)
    lines.push(['Probabilité d’un défaut de conception :', grades[d.designReview.likelihood]])
  if (!hasCard(d)) lines.push('Demande antérieure : ouvrez le dossier pour examiner le plan original et décider.')
  if (collision) lines.push('Numéro de PR partagé : vérifiez le dossier et le dépôt.')
  lines.push(`${reason(p)} · ${blockCount(p)} · Sans fusion`)
  return lines
}

function blockCount(p: Proposal) {
  return `${p.blocks} blocage${p.blocks === 1 ? '' : 's'}, seuil ${p.limit}`
}

function dossier(p: Proposal, now: number) {
  const d = p.decision
  const rows: Row[] = [`${identity(p)} · Dossier complet`, `${reason(p)} · ${blockCount(p)}`]
  const add = (label: string, value?: string) => {
    if (value) rows.push([`${label} :`, value])
  }
  add('Répertoire', p.tree)
  rows.push({ heading: 'Décision' })
  if ('brief' in d) {
    add('Objectif', d.brief.goal)
    add('Problème', d.impact.before)
    add('Attendu', d.impact.after)
    add('Recommandation', d.brief.recommendation)
    add('Contrepartie', d.brief.tradeoff)
    add('Mandat', impacts[d.impact.kind])
    add('Débloque', d.unblocks)
  }
  add(choices[d.choice], d.plan)
  rows.push({ heading: 'Risques' })
  if ('brief' in d) {
    add('Risque', d.brief.risk)
    add('Gravité', grades[d.brief.severity ?? 'unknown'])
    add('Probabilité', `${grades[d.brief.likelihood]} · ${d.brief.basis}`)
    add('Justification et risque résiduel', d.impact.why)
  } else {
    rows.push('Risque non renseigné · Probabilité et cause inconnues')
  }
  rows.push({ heading: 'Diagnostic technique' })
  if ('brief' in d) {
    const b = d.brief
    add('Cause', `${causes[b.cause]} · ${b.evidence}`)
    if (d.designReview) {
      add('Limite de l’approche précédente', d.designReview.failedApproach)
      add('Probabilité d’un défaut de conception', `${grades[d.designReview.likelihood]} · ${d.designReview.basis}`)
    }
    add('Niveau de correction', b.level)
    add('Critère', d.impact.criterion)
    add('Vérification', b.check)
  } else {
    for (const finding of p.findings ?? []) {
      add('Opération', finding.surface)
      add('Mécanisme', finding.mechanism)
      add('Critère du blocage', finding.invariant)
    }
  }
  add('Exigence', d.invariant)
  add('Hypothèse en défaut', d.assumption)
  rows.push({ heading: 'Traçabilité' })
  add('Niveau de revue', p.tier)
  add('Flux', p.stream)
  add('SHA', p.sha)
  if (p.review !== undefined) add('Revue', String(p.review))
  if (p.at !== undefined) add('En attente depuis', `${Math.max(0, Math.floor((now - p.at) / 60_000))} min`)
  rows.push(`${identity(p)} · Cette décision ne valide ni ne fusionne la PR.`)
  return rows
}

type Option = [key: Action | 'pending' | 'details' | 'revise' | 'back', label: string, compact?: string]

function options(p: Proposal, canDecide: boolean, details: boolean) {
  const choices: Option[] = [['pending', 'Laisser en attente']]
  if (canDecide) {
    const change = changesMandate(p.decision)
    choices.push(['confirm', change ? 'Accepter ce changement de mandat' : 'Autoriser une correction de plus'])
    if (change) choices.push(['keep', 'Garder les exigences initiales et revoir le plan', 'Garder le mandat initial'])
    choices.push(
      ['revise', 'Demander une révision avec un commentaire', 'Demander une révision…'],
      ['stop', 'Arrêter sans approuver'],
    )
  }
  if (details) choices.push(['details', 'Voir le dossier complet et décider', 'Dossier complet'])
  return choices
}

async function answer(
  ui: ExtensionContext['ui'],
  value: unknown,
  p: Proposal,
  signal?: AbortSignal,
): Promise<Reply | undefined> {
  if (value === 'confirm' || value === 'stop' || (value === 'keep' && changesMandate(p.decision)))
    return { action: value }
  if (value !== 'revise' || !ui.formDialog || signal?.aborted) return
  const title = escapeHtml(`${identity(p)} · ${p.tree ?? p.stream ?? ''}`)
  const result = await ui.formDialog(
    `<form><p><strong>${title}</strong><br>Demander une révision dans le mandat initial, sans autoriser ce plan.</p>
<label>Que doit revoir la session ? (600 caractères maximum, sans données sensibles)
<textarea name="feedback" rows="4" maxlength="600" required></textarea></label></form>`,
    { signal },
  )
  if (!result || result.timedOut || signal?.aborted) return
  const text = result.data.feedback
  if (typeof text !== 'string' || !text.trim() || text.trim().length > 600) {
    ui.notify('Commentaire vide ou trop long : demande laissée en attente.', 'warning')
    return
  }
  return { action: 'keep', feedback: text.trim() }
}

function section(rows: Row[], name: string, choices: Option[]) {
  const question = rows.map((row, i) => {
    if (typeof row !== 'string') {
      if ('heading' in row) return `<strong>${escapeHtml(row.heading)}</strong>`
      return `<strong>${escapeHtml(row[0])}</strong> ${escapeHtml(row[1])}`
    }
    return i < 2 || i === rows.length - 1 ? `<strong>${escapeHtml(row)}</strong>` : escapeHtml(row)
  })
  const radios = choices.map(
    ([key, label]) => `<label><input type="radio" name="${name}" value="${key}"> ${label}</label>`,
  )
  return `<fieldset><p>${question.join('<br>')}</p>\n${radios.join('\n')}</fieldset>`
}

async function terminal(
  ui: ExtensionContext['ui'],
  p: Proposal,
  collision: boolean,
  readPending: ReadPending,
  signal?: AbortSignal,
) {
  const { chooseInTerminal } = await import('./terminal.ts')
  let full = false
  while (true) {
    const [title, ...rows] = full ? dossier(p, Date.now()) : card(p, collision)
    const choices = options(p, full || (hasCard(p.decision) && !collision), !full)
    if (full) choices.push(['back', 'Retour au résumé'])
    const key = await chooseInTerminal(
      ui,
      plain(String(title)),
      rows.map((row): Row => {
        if (typeof row === 'string') return plain(row)
        if ('heading' in row) return { heading: plain(row.heading) }
        return [plain(row[0]), plain(row[1])]
      }),
      choices,
      full ? 'dossier' : 'card',
      signal,
    )
    if (signal?.aborted || key === undefined) return 'cancel'
    if (!choices.some(([choice]) => choice === key)) return
    if (key === 'details') {
      full = true
      continue
    }
    if (key === 'back') {
      collision = !uniqueRequests(readPending())(p)
      full = false
      continue
    }
    return { reply: await answer(ui, key, p, signal), full }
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
): Promise<Array<Reply | undefined>> {
  const answers = new Array<Reply | undefined>(proposals.length).fill(undefined)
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
        const selected = await terminal(ctx.ui, p, !direct, readPending, signal)
        if (signal?.aborted) return answers.fill(undefined)
        if (selected === 'cancel') break
        answers[i] = selected?.reply
        if (selected?.reply && !selected.full) shortcuts.push(i)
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
        answers[i] = await answer(ctx.ui, value, p, signal)
        if (signal?.aborted) return answers.fill(undefined)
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
      for (const i of requested) {
        answers[i] = await answer(ctx.ui, detail.data[`detail${i}`], proposals[i], signal)
        if (signal?.aborted) return answers.fill(undefined)
      }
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
): Promise<Reply | undefined> {
  if (!ctx.hasUI || signal?.aborted) return undefined
  return (await ask(ctx, [proposal], ['action'], readPending(), readPending, signal))[0]
}

export async function askInbox(
  ctx: ExtensionContext,
  proposals: Proposal[],
  pending: readonly Proposal[],
  readPending: ReadPending,
  signal?: AbortSignal,
): Promise<Array<Reply | undefined>> {
  return ask(
    ctx,
    proposals,
    proposals.map((_, i) => `action${i}`),
    pending,
    readPending,
    signal,
  )
}
