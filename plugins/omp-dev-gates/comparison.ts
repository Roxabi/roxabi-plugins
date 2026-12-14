import type { inspectDelta } from './delta.ts'
import { type Observation, type Proposal, proof, references } from './proof.ts'
import type { inspectSlices } from './slices.ts'

type Delta = Awaited<ReturnType<typeof inspectDelta>>['delta']
type ComparisonInput = {
  epic: string
  slices: { id: string; match?: string; blockedBy: string[]; covers: string[]; outcome: string }[]
  other?: string[]
  report: {
    reference: string
    nonmatches: { issue: string; distinctScope: string }[]
    decisions: string[]
    recordUrls: string[]
    suppliedRecords?: string[]
    jointChecks: NonNullable<Parameters<typeof inspectSlices>[0]['jointChecks']>
  }
}

export function renderComparison(
  input: ComparisonInput,
  plan: Proposal,
  delta: Delta,
  verified: ReadonlyMap<string, Observation>,
  declaration: ReturnType<typeof inspectSlices> | null,
): string {
  const { report, slices } = input
  const lines = [
    `## ${report.reference} · ${input.epic.split('@')[0]} · Read-only proposal`,
    '',
    '### Proposed changes',
  ]
  if (!delta.changes.length) {
    lines.push(delta.withheld.length || delta.gaps.length ? 'No change established yet.' : 'No tracker changes.')
  }
  for (const change of delta.changes) {
    if (change.kind === 'block') lines.push(`- Mark ${change.id} blocked by ${change.blockedBy}`)
    else lines.push(`- ${change.kind === 'attach' ? 'Attach' : 'Create'} ${change.id} under ${change.parent}`)
  }
  if (delta.withheld.length) lines.push(`- Withheld (unknown): ${delta.withheld.join(', ')}`)
  for (const gap of delta.gaps) lines.push(`- Tracker gap: ${gap}`)
  if (declaration) lines.push('', '### Draft audit', '```json', JSON.stringify(declaration), '```')
  lines.push('', '### Decisions')
  if (!report.decisions.length) lines.push('No open decisions.')
  for (const row of report.decisions) lines.push(`- ${row}`)
  lines.push('', '### Keep / resume', `No sibling prerequisite: ${plan.initial.join(', ') || 'none'}`)
  for (const slice of slices) {
    const match = slice.match ? ` · ${slice.match.split('@')[0]}` : ''
    const blocked = slice.blockedBy.length ? ` · blocked by ${slice.blockedBy.join(', ')}` : ''
    lines.push(`- **${slice.id}**${match}${blocked} · ${slice.covers.join(', ')} · ${slice.outcome}`)
  }
  for (const other of report.nonmatches) lines.push(`- Outside scope: ${other.issue} · ${other.distinctScope}`)
  if (plan.untraced.length) lines.push(`Untraced: ${plan.untraced.join(', ')}`)
  lines.push('', '### Inspected references', 'Other work is unknown. Check for unlinked work before starting.')
  for (const source of verified.values()) references(lines, source)
  proof(lines, plan, report.jointChecks, report, verified)
  return lines.join('\n')
}
