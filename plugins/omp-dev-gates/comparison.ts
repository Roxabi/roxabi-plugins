import type { inspectDelta } from './delta.ts'
import type { inspectIssue } from './github.ts'
import type { inspectSlices } from './slices.ts'

type Observation = Awaited<ReturnType<typeof inspectIssue>>
type Proposal = Extract<ReturnType<typeof inspectSlices>, { jointBasis: 'proposed' }>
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

function references(lines: string[], source: Observation) {
  const { issue, blockerCounts, dependencies, childCount, size } = source
  const counts = blockerCounts ? ` (${blockerCounts.open}/${blockerCounts.total} open)` : ''
  lines.push(
    `- ${issue.url} · ${issue.state} · ${size ?? 'size unknown'} · ${issue.updatedAt}`,
    `  - Parent: ${source.parentKnown ? (source.parent?.url ?? 'none') : 'unknown'} · children: ${childCount} · prerequisites: ${dependencies}${counts}`,
  )
  for (const [label, issues] of [
    ['Blocked by', source.blockers],
    ['Blocks', source.dependents],
    ['Mention', source.mentionedIssues],
  ] as const) {
    for (const item of issues ?? []) lines.push(`  - ${label}: ${item.url} · ${item.state}`)
  }
  for (const [label, prs] of [
    ['Linked PR', source.linkedPRs],
    ['Mentioned PR', source.mentionedPRs],
  ] as const) {
    for (const pr of prs ?? []) {
      const merge = pr.mergeCommit ? ` · merge ${pr.mergeCommit.oid}` : ''
      lines.push(
        `  - ${label}: ${pr.url} · ${pr.isDraft ? 'draft ' : ''}${pr.state} · base ${pr.baseRefName} · head ${pr.headRefOid}${merge}`,
      )
    }
  }
  for (const branch of source.linkedBranches ?? []) {
    if (branch)
      lines.push(`  - Linked branch: ${branch.repository.nameWithOwner}:${branch.name} · ${branch.target.oid}`)
  }
  if (!source.linkedPRs?.length && !source.linkedBranches?.some(Boolean)) lines.push('  - No native link visible.')
  for (const hint of source.localBranchHints ?? []) lines.push(`  - Name match only: ${hint.name} · ${hint.oid}`)
  if (!source.localBranchHints?.length) {
    lines.push(source.localBranchHints ? '  - No numbered local name matched.' : '  - Local names not checked.')
  }
  for (const limit of source.limits) lines.push(`  - Read limit: ${limit}`)
}

// Only a refreshed observation can supply tracker text. A stale selection is not evidence.
function recordBody(url: string, verified: ReadonlyMap<string, Observation>) {
  for (const { issue, comments } of verified.values()) {
    if (issue.url === url) return issue.body
    const comment = comments?.find((item) => item.url === url)
    if (comment) return comment.body
  }
}

function quote(lines: string[], source: string, body: string) {
  lines.push('', source, '', `    ${body.replaceAll('\n', '\n    ')}`)
}

function proof(
  lines: string[],
  { report }: ComparisonInput,
  plan: Proposal,
  verified: ReadonlyMap<string, Observation>,
) {
  const { scenario, checks, joint, missingJoint, uncovered } = plan
  lines.push(
    '',
    '### Integrated proof',
    scenario?.target ?? 'Target unknown',
    '',
    '```text',
    scenario?.inputs ?? 'Inputs unknown',
    '```',
    '',
    '```json',
    JSON.stringify({ checks, joint, missingJoint, uncovered }),
    '```',
    '',
  )
  for (const observation of scenario?.observations ?? []) {
    lines.push(`- ${observation.id}: ${observation.source ?? 'unconfirmed'}`)
  }
  lines.push('')
  for (const check of report.jointChecks) {
    const { id, criterion, method, expected, observes, contrast, unresolved } = check
    const alternative = contrast ? `${contrast.rule} → ${contrast.expected}` : 'unknown'
    lines.push(
      `- **${id} → ${criterion} · ${checks[id]}** · ${method ?? 'method unknown'} (${observes.join(', ')})`,
      `  - ${check.source ?? 'Source unknown'} · ${check.rule ?? 'Rule unknown'}`,
      `  - Expected: ${expected ?? 'unknown'} · Contrast: ${alternative}`,
    )
    if (unresolved.length) lines.push(`  - Missing: ${unresolved.join('; ')}`)
  }
  lines.push('', '### Evidence', '```json', JSON.stringify(plan.evidence), '```')
  for (const url of new Set(report.recordUrls)) {
    const body = recordBody(url, verified)
    if (body) quote(lines, url, body)
    else lines.push('', `Record unavailable: ${url}`)
  }
  for (const record of report.suppliedRecords ?? []) quote(lines, 'Supplied separately (not tracker-verified):', record)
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
  proof(lines, input, plan, verified)
  return lines.join('\n')
}
