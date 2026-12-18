import type { ExtensionContext } from '@oh-my-pi/pi-coding-agent'
import type { DecisionRecord } from './decisions.ts'
import { dossier, htmlRows, plain, type Row } from './dialog.ts'

const outcomes: Record<DecisionRecord['outcome'], string> = {
  pending: 'En attente',
  confirmed: 'Proposition acceptée',
  kept: 'Mandat initial gardé, plan à revoir',
  stopped: 'Arrêtée sans approbation',
  revised: 'Révision demandée',
  analyzed: 'Analyse demandée',
  withdrawn: 'Retirée par la session',
  replaced: 'Remplacée par une nouvelle décision',
}
const responders = {
  operator: 'Vous (décision humaine)',
  coordinator: 'Orchestrateur (autonome, sans intervention humaine)',
  independent: 'Arbitre indépendant (autonome, sans intervention humaine)',
}
const motives = {
  operator: 'Commentaire :',
  coordinator: 'Justification de l’orchestrateur :',
  independent: 'Justification de l’arbitre :',
}
const unanswered: Partial<Record<DecisionRecord['outcome'], string>> = {
  withdrawn: 'Personne : dossier retiré par la session',
  replaced: 'Personne : dossier remplacé par une nouvelle décision',
}

export type HistoryView = { title: string; empty: string; sort?: boolean }
const fullHistory: HistoryView = {
  title: 'Historique des décisions',
  empty: 'Aucune décision dans l’historique.',
  sort: true,
}

// A decision the session or the operator never answered is not autonomous: it is judged by the
// outcome, never by a missing responder.
export const autonomous = (record: DecisionRecord) =>
  record.outcome === 'confirmed' && (record.responder === 'coordinator' || record.responder === 'independent')

function date(at: number) {
  return new Date(at).toLocaleString('fr-FR')
}

function when(record: DecisionRecord) {
  return record.answeredAt ?? record.at
}

function project(tree: string) {
  const parts = tree.split('/').filter(Boolean)
  const managed = parts.lastIndexOf('wt')
  return plain(managed >= 0 && parts.length > managed + 2 ? parts[managed + 1] : (parts.at(-1) ?? tree))
}

// The live inbox flags a returned delegation; closed journal records never carry it.
export type Listed = DecisionRecord & { reactivationRequired?: boolean }

// Risk-only and capped delegates cannot confirm. The live inbox returns
// unreachable delegations to the operator before filtering.
export function awaitsOperator(
  item: Pick<Listed, 'authority' | 'reactivationRequired' | 'reviewRiskOnly' | 'delegatedCapReached' | 'delegationId'>,
) {
  return item.reactivationRequired === true || item.authority === 'operator'
}

function line(record: Listed) {
  const d = record.decision
  const goal = plain('brief' in d ? d.brief.goal : d.plan)
  const short = goal.length > 60 ? `${goal.slice(0, 59)}…` : goal
  const status = record.reactivationRequired ? 'Délégation à réactiver' : outcomes[record.outcome]
  const by = autonomous(record)
    ? ` · ${record.responder === 'independent' ? 'Arbitre indépendant' : 'Orchestrateur'}`
    : ''
  return `${record.reference ?? 'Sans numéro'} · ${project(record.tree)} · PR #${record.pr} · ${status}${by} · ${date(when(record))} · ${short}`
}

export function closedRows(record: DecisionRecord): Row[] {
  const rows: Row[] = [{ heading: 'Réponse' }, ['Statut :', outcomes[record.outcome]]]
  const by = record.responder ? responders[record.responder] : unanswered[record.outcome]
  if (by) rows.push(['Décidé par :', by])
  if (record.answeredAt !== undefined) rows.push(['Date de réponse :', date(record.answeredAt)])
  const motive = record.responder ? motives[record.responder] : motives.operator
  if (record.feedback) rows.push([motive, record.feedback])
  else if (record.responder && record.responder !== 'operator') rows.push([motive, 'Aucune justification enregistrée'])
  const d = record.decision
  if ('assessment' in d && d.assessment) {
    rows.push({ heading: 'Alternative' })
    rows.push(['Alternative écartée :', d.assessment.alternative])
    rows.push(['Simplification :', d.assessment.simplification])
  }
  return rows
}

export async function showHistory(
  ctx: ExtensionContext,
  records: Listed[],
  open: (record: DecisionRecord) => Promise<void>,
  signal?: AbortSignal,
  view: HistoryView = fullHistory,
): Promise<void> {
  if (!ctx.hasUI || signal?.aborted) return
  if (!records.length) {
    ctx.ui.notify(view.empty, 'info')
    return
  }
  const newestFirst = !view.sort || records.every((record, i) => i === 0 || when(records[i - 1]) >= when(record))
  const sorted = newestFirst ? records : [...records].sort((a, b) => when(b) - when(a))
  const labels = new Map<string, Listed>()
  for (const record of sorted) {
    const label = line(record)
    // Two unnumbered proposals can have identical titles, timestamps and PR numbers.
    labels.set(labels.has(label) ? `Ligne ${labels.size + 1} · ${label}` : label, record)
  }
  const picked = await ctx.ui.select(view.title, [...labels.keys()], { signal })
  const record = picked === undefined || signal?.aborted ? undefined : labels.get(picked)
  if (record) await open(record)
}

export async function showClosed(ctx: ExtensionContext, record: DecisionRecord, signal?: AbortSignal): Promise<void> {
  if (!ctx.hasUI || signal?.aborted) return
  const [title, ...body] = dossier(record, Date.now(), closedRows(record))
  if (ctx.mode === 'tui') {
    const { chooseInTerminal } = await import('./terminal.ts')
    const rows = body.map((row): Row => {
      if (typeof row === 'string') return plain(row)
      if ('heading' in row) return row
      return [plain(row[0]), plain(row[1])]
    })
    await chooseInTerminal(ctx.ui, plain(String(title)), rows, [['close', 'Fermer']], signal, '', false)
    return
  }
  if (ctx.ui.formDialog) {
    await ctx.ui.formDialog(`<form><p>${htmlRows([title, ...body]).join('<br>')}</p></form>`, { signal })
    return
  }
  ctx.ui.notify(
    [title, ...body]
      .map((row) => (typeof row === 'string' ? row : 'heading' in row ? row.heading : row.join(' ')))
      .map(plain)
      .join('\n'),
    'info',
  )
}
