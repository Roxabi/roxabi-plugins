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
const responders = { operator: 'Vous', coordinator: 'Orchestrateur', independent: 'Arbitre indépendant' }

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

function line(record: DecisionRecord) {
  const d = record.decision
  const goal = plain('brief' in d ? d.brief.goal : d.plan)
  const short = goal.length > 60 ? `${goal.slice(0, 59)}…` : goal
  return `${record.reference ?? 'Sans numéro'} · ${project(record.tree)} · PR #${record.pr} · ${outcomes[record.outcome]} · ${date(when(record))} · ${short}`
}

export function closedRows(record: DecisionRecord): Row[] {
  const rows: Row[] = [{ heading: 'Réponse' }, ['Statut :', outcomes[record.outcome]]]
  if (record.responder) rows.push(['Réponse de :', responders[record.responder]])
  if (record.answeredAt !== undefined) rows.push(['Date de réponse :', date(record.answeredAt)])
  if (record.feedback) rows.push(['Commentaire :', record.feedback])
  return rows
}

export async function showHistory(
  ctx: ExtensionContext,
  records: DecisionRecord[],
  open: (record: DecisionRecord) => Promise<void>,
  signal?: AbortSignal,
): Promise<void> {
  if (!ctx.hasUI || signal?.aborted) return
  if (!records.length) {
    ctx.ui.notify('Aucune décision dans l’historique.', 'info')
    return
  }
  const newestFirst = records.every((record, i) => i === 0 || when(records[i - 1]) >= when(record))
  const sorted = newestFirst ? records : [...records].sort((a, b) => when(b) - when(a))
  const labels = new Map<string, DecisionRecord>()
  for (const record of sorted) {
    const label = line(record)
    // Two unnumbered proposals can have identical titles, timestamps and PR numbers.
    labels.set(labels.has(label) ? `Ligne ${labels.size + 1} · ${label}` : label, record)
  }
  const picked = await ctx.ui.select('Historique des décisions', [...labels.keys()], { signal })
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
