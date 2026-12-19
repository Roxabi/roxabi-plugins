import type { ExtensionContext } from '@oh-my-pi/pi-coding-agent'
import { changesMandate, type Finding, type StoredDecision } from './types.ts'

export type Proposal = {
  pr: number
  tier: string
  blocks: number
  limit: number
  delegatedConfirms?: number
  delegatedConfirmLimit?: number
  delegatedCapReached?: boolean
  decision: StoredDecision
  tree?: string
  sha?: string
  review?: number
  at?: number
  authority?: 'operator' | 'coordinator'
  delegationId?: number
  reactivationRequired?: boolean
  arbitrationCount?: number
  arbitrationChain?: boolean
  previousArbitration?: { review: number; decisionId: number; plan: string }
  stream?: string
  budget?: 'strict' | 'bounded'
  findings?: Finding[]
  decisionId?: number
  reference?: string
  previousReference?: string
}

type Action = 'confirm' | 'keep' | 'stop'
type Reply = { action: Action; feedback?: string; revision?: true }
type UI = ExtensionContext['ui']
export const maxNote = 600

export function plain(value: string) {
  return value.replace(/[\p{Cc}\u2028\u2029]/gu, ' ')
}

export function escapeHtml(value: string) {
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

function reason({
  decision,
  authority,
  delegationId,
  reactivationRequired,
  blocks,
  limit,
  budget,
  delegatedCapReached,
  delegatedConfirms,
  delegatedConfirmLimit,
}: Proposal) {
  if (delegatedCapReached)
    return `À vous de décider · Plafond de confirmations déléguées atteint (${delegatedConfirms}/${delegatedConfirmLimit})`
  if (reactivationRequired)
    return changesMandate(decision)
      ? 'À vous de décider · Risque supplémentaire · Délégation de révision à réactiver'
      : 'Délégation à réactiver · Vous pouvez toujours décider'
  if (changesMandate(decision))
    return `À vous de décider · ${'impact' in decision ? impacts[decision.impact.kind] : 'Changement de mandat'}`
  if (authority === 'coordinator')
    return delegationId === undefined
      ? 'Orchestrateur d’origine habilité · Dernière correction technique'
      : 'Arbitrage technique délégué à l’orchestrateur · Vous pouvez toujours décider'
  if (blocks > limit) {
    if (budget === 'strict') return 'À vous de décider · Budget strict épuisé'
    if (budget === 'bounded' && blocks > limit + 1) return 'À vous de décider · Dernière prolongation épuisée'
    return 'À vous de décider · Aucune prolongation déléguée'
  }
  return 'À vous de décider · Correction technique'
}

export function identity(p: Proposal) {
  return `PR #${p.pr}${p.reference ? ` · ${p.reference}` : ''}`
}

export function project(tree: string) {
  const parts = tree.split('/').filter(Boolean)
  const managed = parts.lastIndexOf('wt')
  return plain(managed >= 0 && parts.length > managed + 2 ? parts[managed + 1] : (parts.at(-1) ?? tree))
}

export type Row = string | [label: string, value: string] | { heading: string }

function blockCount(p: Proposal) {
  return `${p.blocks} blocage${p.blocks === 1 ? '' : 's'}, seuil ${p.limit}`
}

function summary(p: Proposal): Row[] {
  const d = p.decision
  const where = p.tree && p.reference ? project(p.tree) : (p.tree ?? p.stream)
  const rows: Row[] = [`${identity(p)}${where ? ` · ${where}` : ''}`, reason(p)]
  if ('brief' in d) {
    const { recommendation, tradeoff, risk, severity, likelihood } = d.brief
    if (recommendation) rows.push(['Recommandation :', recommendation])
    rows.push(['Problème :', d.impact.before])
    if (changesMandate(d)) rows.push(['Si vous acceptez :', d.impact.after])
    if (tradeoff) rows.push(['Contrepartie :', tradeoff])
    rows.push(['Risque :', `${risk} · Gravité ${grades[severity ?? 'unknown']} · Probabilité ${grades[likelihood]}`])
  } else {
    rows.push('Dossier ancien sans recommandation ni risque renseigné. Consultez le plan avant de décider.')
  }
  if (p.arbitrationChain)
    rows.push(
      `Arbitrages en chaîne · ${p.arbitrationCount}${p.previousReference ? ` · après ${p.previousReference}` : ''}`,
    )
  rows.push('Cette décision ne valide ni ne fusionne la PR.')
  return rows
}

export function dossier(p: Proposal, now: number, closed: Row[] = []) {
  const d = p.decision
  // Missing fields affect whether the evidence is expanded, not where the controls go.
  const expanded = !('brief' in d && d.brief.recommendation && d.brief.tradeoff)
  const rows: Row[] = closed.length
    ? [`${identity(p)} · Dossier clos`, blockCount(p), ...closed]
    : [`${identity(p)} · ${expanded ? 'Dossier complet' : 'Détails'}`, blockCount(p)]
  const add = (label: string, value?: string) => {
    if (value) rows.push([`${label} :`, value])
  }
  rows.push({ heading: 'Décision' })
  if ('brief' in d) {
    add('Objectif', d.brief.goal)
    if (closed.length) {
      add('Problème', d.impact.before)
      add('Recommandation', d.brief.recommendation)
      add('Contrepartie', d.brief.tradeoff)
    }
    if (closed.length || !changesMandate(d)) add('Attendu', d.impact.after)
    add('Mandat', impacts[d.impact.kind])
    add('Débloque', d.unblocks)
  }
  add(choices[d.choice], d.plan)
  if ('assessment' in d && d.assessment) {
    add('Simplification', d.assessment.simplification)
    add('Alternative écartée', d.assessment.alternative)
    add('Progrès observé', d.assessment.progress)
  }
  if (p.arbitrationChain) {
    if (closed.length) rows.push(`Arbitrages en chaîne · ${p.arbitrationCount}`)
    add(p.previousReference ? `Plan précédent (${p.previousReference})` : 'Plan précédent', p.previousArbitration?.plan)
    rows.push('La répétition seule ne prouve pas un défaut de conception.')
  }
  rows.push({ heading: 'Risques' })
  if ('brief' in d) {
    if (closed.length) {
      add('Risque', d.brief.risk)
      add('Gravité', grades[d.brief.severity ?? 'unknown'])
      add('Probabilité', grades[d.brief.likelihood])
    }
    add('Éléments observés', d.brief.basis)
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
      add('Chemins appelants', d.designReview.callers)
      add('Indices de mauvaise conception', d.designReview.codeSmell)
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
  add('Répertoire', p.tree)
  add('Niveau de revue', p.tier)
  add('Flux', p.stream)
  add('SHA', p.sha)
  if (p.review !== undefined) add('Revue', String(p.review))
  if (p.at !== undefined && !closed.length)
    add('En attente depuis', `${Math.max(0, Math.floor((now - p.at) / 60_000))} min`)
  if (closed.length) rows.push(`${identity(p)} · Cette décision ne valide ni ne fusionne la PR.`)
  return { expanded, details: rows }
}

type Option = [key: Action | 'pending' | 'revise', label: string, compact?: string]

function options(p: Proposal) {
  const change = changesMandate(p.decision)
  const choices: Option[] = [
    ['pending', 'Laisser en attente'],
    ['confirm', change ? 'Accepter ce changement de mandat' : 'Autoriser une correction de plus'],
  ]
  if (change) choices.push(['keep', 'Garder les exigences initiales et revoir le plan', 'Garder le mandat initial'])
  choices.push(
    ['revise', 'Demander une révision avec un commentaire', 'Demander une révision…'],
    ['stop', 'Arrêter sans approuver'],
  )
  return choices
}

function answer(ui: UI, p: Proposal, key: unknown, note: unknown): Reply | undefined {
  if (key !== 'confirm' && key !== 'stop' && key !== 'revise' && key !== 'keep') return
  if (key === 'keep' && !changesMandate(p.decision)) return
  const feedback = typeof note === 'string' ? note.trim() : ''
  if (
    (note !== undefined && typeof note !== 'string') ||
    feedback.length > maxNote ||
    (key === 'revise' && !feedback)
  ) {
    const reason =
      !feedback && key === 'revise' ? 'Note requise pour la révision' : `Note invalide (${maxNote} caractères maximum)`
    ui.notify(`${identity(p)} : ${reason}. Demande laissée en attente.`, 'warning')
    return
  }
  if (key === 'revise') return { action: 'keep', feedback, revision: true }
  return feedback ? { action: key, feedback } : { action: key }
}

function noteField(name: string, label: string, draft = '', required = false) {
  const value = draft.split('\n').map(escapeHtml).join('\n')
  return `<label>${label} (${maxNote} caractères maximum, sans données sensibles)<br>
<textarea name="${name}" rows="3" maxlength="${maxNote}"${required ? ' required' : ''}>${value}</textarea></label>`
}

export function htmlRows(rows: Row[]) {
  return rows.map((row, i) => {
    if (typeof row !== 'string') {
      if ('heading' in row) return `<strong>${escapeHtml(row.heading)}</strong>`
      return `<strong>${escapeHtml(row[0])}</strong> ${escapeHtml(row[1])}`
    }
    return i < 2 || i === rows.length - 1 ? `<strong>${escapeHtml(row)}</strong>` : escapeHtml(row)
  })
}

function section(p: Proposal, suffix: string, now: number) {
  const { expanded, details } = dossier(p, now)
  const question = htmlRows(summary(p))
  const radios = options(p).map(
    ([key, label]) =>
      `<label><input type="radio" name="action${suffix}" value="${key}"${key === 'pending' ? ' checked' : ''}> ${label}</label>`,
  )
  const label = `${escapeHtml(identity(p))} · Note facultative, requise pour demander une révision`
  // Plain form hosts flatten <details>, so keep the controls before the evidence.
  const evidence = expanded
    ? `<p>${htmlRows(details).join('<br>')}</p>`
    : `<details><summary>${escapeHtml(String(details[0]))}</summary><p>${htmlRows(details.slice(1)).join('<br>')}</p></details>`
  return `<fieldset><p>${question.join('<br>')}</p>${radios.join('<br>')}<p>${noteField(`feedback${suffix}`, label)}</p>${evidence}</fieldset>`
}

export function terminalRows([title, ...body]: Row[]) {
  const rows = body.map((row): Row => {
    if (typeof row === 'string') return plain(row)
    if ('heading' in row) return row
    return [plain(row[0]), plain(row[1])]
  })
  return [plain(String(title)), rows] as const
}

async function terminal(ui: UI, p: Proposal, signal?: AbortSignal) {
  // The standalone inbox monitor loads this module without the OMP host's pi-tui runtime.
  const { chooseInTerminal } = await import('./terminal.ts')
  const { expanded, details } = dossier(p, Date.now())
  const overview = summary(p)
  if (expanded) overview.push(...details.slice(1))
  const [title, rows] = terminalRows(overview)
  const choices = options(p)
  const evidence = expanded ? undefined : terminalRows(details)
  let draft = ''
  let mode: 'decision' | 'resume' = 'decision'
  while (!signal?.aborted) {
    const selection = await chooseInTerminal(ui, title, rows, choices, signal, draft, mode, evidence)
    if (!selection || signal?.aborted) return 'cancel'
    mode = 'resume'
    const { key, feedback = '' } = selection
    const revise = key === 'revise'
    if (key !== 'note' && !(revise && !feedback.trim())) return answer(ui, p, key, feedback)
    if (!ui.formDialog) return
    const heading = escapeHtml(`${identity(p)} · ${p.tree ?? p.stream ?? ''}`)
    const label = revise ? 'Que doit revoir la session sans autoriser ce plan ?' : 'Note facultative pour la décision'
    const result = await ui.formDialog(
      `<form><p><strong>${heading}</strong></p>${noteField('feedback', label, feedback, revise)}</form>`,
      { signal },
    )
    if (signal?.aborted) return 'cancel'
    if (!result || result.timedOut) {
      if (revise) return
      continue
    }
    const note = result.data?.feedback
    if (revise) return answer(ui, p, key, note)
    if (typeof note === 'string' && note.trim().length <= maxNote) draft = note.trim()
    else ui.notify(`Note non modifiée : ${maxNote} caractères maximum.`, 'warning')
  }
}

async function ask(
  ctx: ExtensionContext,
  proposals: Proposal[],
  batch: boolean,
  signal?: AbortSignal,
): Promise<Array<Reply | undefined>> {
  const answers = new Array<Reply | undefined>(proposals.length).fill(undefined)
  if (!proposals.length || !ctx.hasUI || signal?.aborted) return answers
  try {
    if (ctx.mode === 'tui') {
      for (const [i, p] of proposals.entries()) {
        const reply = await terminal(ctx.ui, p, signal)
        if (signal?.aborted) return answers.fill(undefined)
        if (reply === 'cancel') break
        answers[i] = reply
      }
      return answers
    }
    if (!ctx.ui.formDialog) return answers
    const now = Date.now()
    const suffix = (index: number) => (batch ? String(index) : '')
    const fields = proposals.map((p, i) => section(p, suffix(i), now))
    const result = await ctx.ui.formDialog(`<form>${fields.join('\n')}</form>`, { signal })
    if (signal?.aborted || !result || result.timedOut || !result.data) return answers
    for (const [i, p] of proposals.entries()) {
      const field = suffix(i)
      answers[i] = answer(ctx.ui, p, result.data[`action${field}`], result.data[`feedback${field}`])
    }
    return answers
  } catch (error) {
    if (signal?.aborted || (error instanceof Error && error.name === 'AbortError')) return answers.fill(undefined)
    throw error
  }
}

export async function askOperator(ctx: ExtensionContext, proposal: Proposal, signal?: AbortSignal) {
  return (await ask(ctx, [proposal], false, signal))[0]
}

export function askInbox(ctx: ExtensionContext, proposals: Proposal[], signal?: AbortSignal) {
  return ask(ctx, proposals, true, signal)
}

export const declineResponse = 'Ne pas enregistrer'
export const acceptResponse = 'Enregistrer cette réponse'

const responseActions = {
  confirm: 'Autoriser une correction de plus',
  revise: 'Demander une révision',
  stop: 'Arrêter sans approuver',
}
const responseEffects = {
  confirm: 'La session reprend la correction. Aucune approbation ni fusion.',
  revise: 'La session doit revoir le plan dans le mandat initial. Aucune correction n’est autorisée.',
  stop: 'La revue s’arrête sans approbation.',
}

export type ResponseBrief = {
  reference: string
  pr: number
  tree: string
  sha: string
  review: number
  action: keyof typeof responseActions
  plan: string
  feedback?: string
  reason?: string
}

function responseRows(brief: ResponseBrief) {
  // Keep short prose inline. Quotes share the same line boundaries in both hosts.
  const lines = (text: string) => text.split(/\r\n?|[\n\u2028\u2029]/u).map(plain)
  const field = (text: string) => {
    const parts = lines(text)
    return parts.length === 1 ? parts[0] : parts
  }
  const rows: [string, string | string[]][] = [
    ['Action :', responseActions[brief.action]],
    ['Cible :', `PR #${brief.pr} · ${plain(brief.tree)} · ${brief.sha.slice(0, 12)} · revue ${brief.review}`],
    ['Changement proposé :', field(brief.plan)],
    ['Conséquence :', responseEffects[brief.action]],
  ]
  if (brief.reason) rows.push(['Motif proposé, non enregistré :', field(brief.reason)])
  if (brief.feedback) rows.push(['Note :', lines(brief.feedback)])
  return rows
}

// Compact native choice. The first option is the non-approving default. Nothing here submits on a timer.
export async function confirmResponse(
  ctx: ExtensionContext,
  brief: ResponseBrief,
  signal?: AbortSignal,
): Promise<boolean> {
  if (signal?.aborted || !ctx.hasUI) return false
  const title = `Enregistrer ${brief.reference} ?`
  const rows = responseRows(brief)
  if (ctx.mode === 'tui') {
    if (!ctx.ui.custom) return false
    const preview = rows.flatMap<Row | { line: number; text: string }>(([label, value]) =>
      typeof value === 'string'
        ? [[label, value]]
        : [{ heading: `${label} ligne + retrait en colonnes` }, ...value.map((text, i) => ({ line: i + 1, text }))],
    )
    // Same boundary as ask(): the inbox monitor loads this module without the TUI runtime.
    const { chooseInTerminal } = await import('./terminal.ts')
    const selection = await chooseInTerminal(
      ctx.ui,
      title,
      preview,
      [
        ['hold', declineResponse],
        ['record', acceptResponse],
      ],
      signal,
      '',
      'read-only',
    )
    return selection?.key === 'record' && !signal?.aborted
  }
  if (ctx.mode !== 'rpc' || !ctx.ui.formDialog) return false
  const preview = rows.map(([label, value]) =>
    typeof value === 'string'
      ? `<strong>${label}</strong> ${escapeHtml(value)}<br>`
      : `<pre><strong>${label}</strong>\n${value.map(escapeHtml).join('\n')}</pre>`,
  )
  const result = await ctx.ui.formDialog(
    `<form><strong>${escapeHtml(title)}</strong><br>${preview.join('')}<fieldset>` +
      `<label><input type="radio" name="answer" value="hold" checked> ${declineResponse}</label>` +
      `<label><input type="radio" name="answer" value="record"> ${acceptResponse}</label></fieldset></form>`,
    { signal },
  )
  return !signal?.aborted && !!result && !result.timedOut && result.data?.answer === 'record'
}
