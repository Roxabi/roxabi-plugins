import type { ExtensionAPI } from '@oh-my-pi/pi-coding-agent'
import {
  evidence,
  type JointChecks,
  type Observation,
  type Proposal,
  pendingDecisions,
  proof,
  references,
} from './proof.ts'

// The planner supplies commitments and sources, never a second answer or an execution verdict.
export function planningReports(z: ExtensionAPI['zod']) {
  const id = z.string().trim().min(1)
  const suppliedRecords = z.array(z.string().regex(/\S/))
  const decisions = z.array(z.object({ id, affects: z.array(id).min(1), detail: id }))
  const epic = z.object({ id, outcome: id, prerequisites: id, invariants: id, exclusions: id, proof: id })
  const proposal = z.object({
    exclusions: id,
    decisions,
    suppliedRecords,
    reference: id.regex(/^\S+$/),
    responsibilities: id,
    risks: z.array(id).optional(),
    epics: z.array(epic).min(1).optional(),
  })
  const handoff = z.object({
    exclusions: id,
    decisions: z.array(id),
    suppliedRecords,
    observation: id,
    assessment: z.enum(['ready', 'not ready', 'unproved']),
    target: id,
    checks: z.array(z.object({ id, property: id, method: id, expected: id, observes: z.array(id).min(1) })),
    mandate: id,
    restrictions: id,
    recordUrls: z.array(id),
  })
  return { id, suppliedRecords, decisions, proposal, handoff }
}

type Reports = ReturnType<typeof planningReports>
type PlanReport = ReturnType<Reports['proposal']['parse']>
type Handoff = ReturnType<Reports['handoff']['parse']>
type Slice = { id: string; covers: string[]; blockedBy: string[]; outcome?: string }

function roadmap(lines: string[], epics: NonNullable<PlanReport['epics']>, plan: Proposal) {
  const active = epics[0]
  for (const epic of epics) {
    lines.push(
      `- **${epic.id}${epic === active ? ' · active' : ''}** · ${epic.outcome}`,
      `  - Prerequisites: ${epic.prerequisites} · Invariants: ${epic.invariants}`,
      `  - Exclusions: ${epic.exclusions} · Acceptance: ${epic.proof}`,
    )
  }
  lines.push(
    '',
    `### Proposed children of ${active.id}`,
    `No sibling prerequisite: ${plan.initial.join(', ') || 'none'}`,
  )
}

export function renderProposal(plan: Proposal, report: PlanReport, slices: Slice[], rows: JointChecks) {
  if (!slices.length) throw new Error('Provide at least one slice with its proposed outcome.')
  const lines = [`## Draft ${report.reference}`, '']
  if (report.epics) roadmap(lines, report.epics, plan)
  for (const slice of slices) {
    if (!slice.outcome) throw new Error(`Provide an outcome for slice ${slice.id}.`)
    const blocked = slice.blockedBy.length ? ` · blocked by ${slice.blockedBy.join(', ')}` : ''
    lines.push(`- **${slice.id}**${blocked} · ${slice.covers.join(', ')} · ${slice.outcome}`)
  }
  if (report.epics) lines.push('Native graph unknown. These are proposed links only.')
  lines.push(`**Proposed responsibilities:** ${report.responsibilities}`, `**Exclusions:** ${report.exclusions}`)
  pendingDecisions(lines, plan)
  for (const risk of report.risks ?? []) lines.push(`- Risk: ${risk}`)
  if (plan.untraced.length) lines.push(`Untraced: ${plan.untraced.join(', ')}`)
  if (plan.cycle) lines.push(`Cyclic prerequisites: ${plan.cycle.join(' → ')}`)
  proof(lines, plan, rows, report)
  if (report.epics && !plan.missingJoint.length && !plan.uncovered.length && !plan.untraced.length && !plan.cycle) {
    lines.push('', `Keep this exact draft ${report.reference} or revise it?`)
  }
  return lines.join('\n')
}

// A semantic assessment can withhold readiness, but cannot override missing or negative native facts.
function readiness(source: Observation, report: Handoff) {
  const { issue, childCount, size, dependencies } = source
  if (
    issue.state === 'CLOSED' ||
    size === 'XL' ||
    childCount ||
    dependencies === 'blocked' ||
    report.decisions.length ||
    report.assessment === 'not ready'
  )
    return 'not ready'
  if (!size || childCount === null || dependencies !== 'clear' || !report.checks.length) return 'unproved'
  return report.assessment
}

export function renderHandoff(source: Observation, report: Handoff) {
  if (source.observation !== report.observation) {
    throw new Error(`${source.issue.url} changed. Inspect it again before preparing the handoff.`)
  }
  const lines = [
    `**Handoff: ${readiness(source, report)} · Work evidence: ${source.workEvidence}**`,
    `Observation: ${source.observation}`,
    '',
    '### Inspected references',
    'Other work is unknown. Check for unlinked work before starting.',
  ]
  references(lines, source)
  if (source.mentionedPRs?.length || source.mentionedIssues?.length || source.localBranchHints?.length)
    lines.push('Verify the scope and owner of each lead.')
  if (source.linkedPRs?.some((pr) => pr.isDraft))
    lines.push('Check the existing draft head against the expected checks below. A draft does not prove integration.')
  if (source.linkedPRs?.some((pr) => pr.mergedAt)) lines.push('A merge shows integration, not deployment.')
  if (source.issue.state === 'CLOSED') lines.push('Closure alone proves neither integration nor deployment.')
  if (!report.checks.length) lines.push('Expected proof is missing. Establish the obligations before handoff.')
  if (report.decisions.length) {
    lines.push('', '### Decisions')
    for (const choice of report.decisions) lines.push(`- ${choice}`)
  }
  lines.push('', `### Expected checks · ${report.target}`, `Exclusions: ${report.exclusions}`)
  const required = new Set<string>()
  for (const { id, property, method, expected, observes } of report.checks) {
    lines.push(`- **${id} · ${property}**: ${method} (${observes.join(', ')}) → ${expected}`)
    for (const observation of observes) required.add(observation)
  }
  lines.push(
    '',
    '### Authority',
    `Mandate: ${report.mandate}`,
    `Restrictions: ${report.restrictions}`,
    'Readiness is not authorization. Inspection only.',
  )
  evidence(lines, { execution: 'unknown', required: [...required] }, report, [source])
  return lines.join('\n')
}
