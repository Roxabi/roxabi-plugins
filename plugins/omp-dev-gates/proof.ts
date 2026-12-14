import type { inspectIssue } from './github.ts'
import type { inspectSlices } from './slices.ts'

export type Observation = Awaited<ReturnType<typeof inspectIssue>>
export type Proposal = Extract<ReturnType<typeof inspectSlices>, { jointBasis: 'proposed' }>
export type JointChecks = NonNullable<Parameters<typeof inspectSlices>[0]['jointChecks']>
type Sources = ReadonlyMap<string, Observation> | readonly Observation[]
type Records = { recordUrls?: string[]; suppliedRecords?: string[] }

export function references(lines: string[], source: Observation) {
  const { issue, blockerCounts, dependencies, childCount, size } = source
  const counts = blockerCounts ? ` (${blockerCounts.open}/${blockerCounts.total} open)` : ''
  lines.push(
    `- ${issue.url} · ${issue.state} · ${size ?? 'size unknown'} · ${issue.updatedAt}`,
    `  - Parent: ${source.parentKnown ? (source.parent?.url ?? 'none') : 'unknown'} · children: ${childCount ?? 'unknown'} · prerequisites: ${dependencies}${counts}`,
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
function recordBody(url: string, verified: Sources) {
  for (const { issue, comments } of verified.values()) {
    if (issue.url === url) return issue.body
    const comment = comments?.find((item) => item.url === url)
    if (comment) return comment.body
  }
}

function quote(lines: string[], source: string, body: string) {
  lines.push('', source, '', `    ${body.replaceAll('\n', '\n    ')}`)
}

export function evidence(lines: string[], plan: Proposal['evidence'], records: Records, verified?: Sources) {
  lines.push('', '### Evidence', '```json', JSON.stringify(plan), '```')
  if (verified && records.recordUrls) {
    for (const url of new Set(records.recordUrls)) {
      const body = recordBody(url, verified)
      if (body) quote(lines, url, body)
      else lines.push('', `Record unavailable: ${url}`)
    }
  }
  for (const record of records.suppliedRecords ?? [])
    quote(lines, 'Supplied separately (not tracker-verified):', record)
}

export function pendingDecisions(lines: string[], plan: Proposal) {
  if (!plan.decisions?.length) return
  lines.push('', '### Decisions')
  for (const { id, affects, detail } of plan.decisions) {
    lines.push(`- **${id} → ${affects.join(', ')}** · ${detail}`)
  }
}

export function proof(lines: string[], plan: Proposal, rows: JointChecks, records: Records, verified?: Sources) {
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
  for (const check of rows) {
    const { id, criterion, method, expected, observes, contrast, unresolved } = check
    const alternative = contrast ? `${contrast.rule} → ${contrast.expected}` : 'unknown'
    lines.push(
      `- **${id} → ${criterion} · ${checks[id]}** · ${method ?? 'method unknown'} (${observes.join(', ')})`,
      `  - ${check.source ?? 'Source unknown'} · ${check.rule ?? 'Rule unknown'}`,
      `  - Expected: ${expected ?? 'unknown'} · Contrast: ${alternative}`,
    )
    if (unresolved.length) lines.push(`  - Missing: ${unresolved.join('; ')}`)
  }
  evidence(lines, plan.evidence, records, verified)
}
