import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import type { Target } from './target.ts'

// Native closing links include drafts and historical PRs. Timeline mentions are weaker evidence.
const query = `query InspectIssue($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    nameWithOwner
    issue(number: $number) {
      number url title body updatedAt state
      labels(first: 100) { totalCount pageInfo { hasNextPage } nodes { name } }
      parent { url title state }
      subIssuesSummary { total }
      subIssues(first: 100) { totalCount pageInfo { hasNextPage } nodes { url title state } }
      issueDependenciesSummary { blockedBy totalBlockedBy blocking totalBlocking }
      blockedBy(first: 100) { totalCount pageInfo { hasNextPage } nodes { url title state } }
      blocking(first: 100) { totalCount pageInfo { hasNextPage } nodes { url title state } }
      closedByPullRequestsReferences(first: 100, includeClosedPrs: true) {
        totalCount pageInfo { hasNextPage } nodes { ...Work }
      }
      timelineItems(first: 100, itemTypes: [CROSS_REFERENCED_EVENT]) {
        totalCount pageInfo { hasNextPage }
        nodes { ... on CrossReferencedEvent { source { __typename ...Work ... on Issue { url title state } } } }
      }
      linkedBranches(first: 100) {
        totalCount pageInfo { hasNextPage } nodes { ref { name repository { nameWithOwner } target { oid } } }
      }
      comments(first: 20) { totalCount pageInfo { hasNextPage } nodes { url body updatedAt } }
    }
  }
}
fragment Work on PullRequest {
  url title state isDraft headRefName headRefOid baseRefName mergedAt mergeCommit { oid }
}`

type Related = { url: string; title: string; state: 'OPEN' | 'CLOSED' }
type Pull = {
  url: string
  title: string
  state: 'OPEN' | 'CLOSED' | 'MERGED'
  isDraft: boolean
  headRefName: string
  headRefOid: string
  baseRefName: string
  mergedAt: string | null
  mergeCommit: { oid: string } | null
}
type Page<T> = { totalCount: number; pageInfo: { hasNextPage: boolean }; nodes: (T | null)[] }
type Issue = Related & {
  number: number
  body: string
  updatedAt: string
  labels: Page<{ name: string }>
  parent: Related | null
  subIssuesSummary: { total: number }
  subIssues: Page<Related>
  issueDependenciesSummary: { blockedBy: number; totalBlockedBy: number; blocking: number; totalBlocking: number }
  blockedBy: Page<Related>
  blocking: Page<Related>
  closedByPullRequestsReferences: Page<Pull>
  timelineItems: Page<{ source: ({ __typename: 'PullRequest' } & Pull) | ({ __typename: 'Issue' } & Related) }>
  linkedBranches: Page<{ ref: { name: string; repository: { nameWithOwner: string }; target: { oid: string } } }>
  comments: Page<{ url: string; body: string; updatedAt: string }>
}
type Response = {
  data?: { repository?: { nameWithOwner: string; issue: Issue | null } }
  errors?: { path?: (string | number)[]; message: string }[]
}

export class IssueReadError extends Error {}

async function readIssue({ repo, number }: Target, cwd: string, signal?: AbortSignal): Promise<Response> {
  const [owner, name] = repo.split('/')
  const args = ['api', 'graphql', '--hostname', 'github.com', '-f', `query=${query}`]
  args.push('-f', `owner=${owner}`, '-f', `name=${name}`, '-F', `number=${number}`)
  const { promise, resolve } = Promise.withResolvers<{ failed: boolean; output: string }>()
  execFile('gh', args, { cwd, signal, encoding: 'utf8', timeout: 30_000, maxBuffer: 4 * 1024 * 1024 }, (err, output) =>
    resolve({ failed: !!err, output }),
  )
  const { failed, output } = await promise
  signal?.throwIfAborted()
  // gh exits nonzero even when GraphQL returned useful data alongside field errors.
  const result: Response | null = output ? JSON.parse(output) : null
  if (!result || (failed && !result.errors?.length)) {
    throw new IssueReadError(
      `Could not read ${repo}#${number} on github.com. Check gh, access and the issue reference.`,
    )
  }
  return result
}

export async function inspectIssue(target: Target, cwd: string, signal?: AbortSignal) {
  const { data, errors = [] } = await readIssue(target, cwd, signal)
  const repository = data?.repository
  const issue = repository?.issue
  const expected = `https://github.com/${target.repo}/issues/${target.number}`
  if (
    repository?.nameWithOwner?.toLowerCase() !== target.repo.toLowerCase() ||
    issue?.number !== target.number ||
    issue.url?.toLowerCase() !== expected.toLowerCase()
  ) {
    throw new IssueReadError(`Could not verify issue ${expected}. Check the repository, issue number and read access.`)
  }

  const limits = errors.map(({ path, message }) => `${path?.join('.') ?? 'GitHub'}: ${message}`)
  const failed = (field: string) => errors.some(({ path }) => !path?.[2] || path[2] === field)
  function readPage<T>(field: string, page: Page<T>) {
    if (!Array.isArray(page?.nodes)) {
      limits.push(`${field}: unreadable`)
      return null
    }
    const nodes = page.nodes.filter((node) => node != null)
    if (
      failed(field) ||
      page.pageInfo?.hasNextPage !== false ||
      nodes.length !== page.totalCount ||
      nodes.length !== page.nodes.length
    ) {
      limits.push(`${field}: incomplete (${nodes.length} visible of ${page.totalCount ?? 'unknown'})`)
      return { nodes, complete: false }
    }
    return { nodes, complete: true }
  }

  const labelPage = readPage('labels', issue.labels)
  const labels = labelPage?.nodes.map((label) => label.name) ?? null
  const sizes = labels?.filter((name) => /^size:/i.test(name))
  const size = labelPage?.complete && sizes?.length === 1 ? (/^size:(S|M|L|XL)$/.exec(sizes[0])?.[1] ?? null) : null
  if (!size) limits.push('size: need one observed size:S, size:M, size:L or size:XL label')
  const childCount = issue.subIssuesSummary?.total ?? null
  if (childCount === null) limits.push('subIssuesSummary: child count unavailable')
  const children = readPage('subIssues', issue.subIssues)
  const childrenComplete =
    children?.complete === true && !failed('subIssuesSummary') && children.nodes.length === childCount
  if (children?.complete && !childrenComplete) {
    limits.push('subIssues: complete list could not be verified against native child count')
  }
  const parentKnown = issue.parent !== undefined && !failed('parent')
  if (!parentKnown) limits.push('parent: relation unavailable')

  const summary = issue.issueDependenciesSummary
  const readDependencies = (field: 'blockedBy' | 'blocking', total: number) => {
    const page = readPage(field, issue[field])
    if (!page) return { nodes: null, complete: false, open: 0 }
    let open = 0
    let complete = page.complete && !failed('issueDependenciesSummary') && page.nodes.length === total
    for (const item of page.nodes) {
      if (item.state === 'OPEN') open++
      else if (item.state !== 'CLOSED') complete = false
      if (!item.url) complete = false
    }
    if (open !== summary?.[field]) complete = false
    if (page.complete && !complete) {
      limits.push(`${field}: complete list could not be verified against native open and total counts`)
    }
    return { nodes: page.nodes, complete, open }
  }

  const incoming = readDependencies('blockedBy', summary?.totalBlockedBy)
  const outgoing = readDependencies('blocking', summary?.totalBlocking)
  // One open blocker establishes a block. Outgoing edges identify work, not prerequisites.
  const dependencies = incoming.open || summary?.blockedBy > 0 ? 'blocked' : incoming.complete ? 'clear' : 'unknown'

  const linkedPRs = readPage('closedByPullRequestsReferences', issue.closedByPullRequestsReferences)?.nodes ?? null
  const timeline = readPage('timelineItems', issue.timelineItems)
  const linked = new Set(linkedPRs?.map((pr) => pr.url))
  const mentionedPRs: Pull[] = []
  const mentionedIssues: Related[] = []
  if (timeline) {
    for (const { source } of timeline.nodes) {
      if (!source) limits.push('timelineItems: missing cross-reference source')
      else if (source.__typename === 'Issue') mentionedIssues.push(source)
      else if (!linked.has(source.url)) mentionedPRs.push(source)
    }
  }
  const branches = readPage('linkedBranches', issue.linkedBranches)
  const linkedBranches = branches?.nodes.map(({ ref }) => ref) ?? null
  if (linkedBranches?.some((ref) => !ref)) limits.push('linkedBranches: unavailable ref')
  // Positive references survive partial reads. Even complete pages cannot rule out unlinked work.
  const hasLink = linkedPRs?.length || linkedBranches?.some(Boolean)
  const hasLead = mentionedPRs.length || target.localBranchHints?.length
  const comments = readPage('comments', issue.comments)?.nodes ?? null
  const { url, title, body, updatedAt, state } = issue
  // Bind the semantic match to the native read, including partial edges and PR heads.
  // A parent's updatedAt alone does not capture those changes.
  const digest = createHash('sha256')
    .update(JSON.stringify([issue, errors]))
    .digest('hex')
    .slice(0, 16)
  return {
    ...target,
    repo: repository.nameWithOwner,
    observation: `${repository.nameWithOwner}#${issue.number}@${digest}`,
    issue: { url, title, body, updatedAt, state },
    labels,
    size,
    parent: issue.parent ?? null,
    parentKnown,
    childCount,
    children: children?.nodes ?? null,
    childrenComplete,
    blockers: incoming.nodes,
    blockersComplete: incoming.complete,
    dependents: outgoing.nodes,
    dependentsComplete: outgoing.complete,
    blockerCounts: summary ? { open: summary.blockedBy, total: summary.totalBlockedBy } : null,
    dependencies,
    workEvidence: hasLink ? 'linked' : hasLead ? 'lead' : 'unknown',
    linkedPRs,
    mentionedPRs: timeline ? mentionedPRs : null,
    mentionedIssues: timeline ? mentionedIssues : null,
    mentionsComplete: timeline?.complete === true && timeline.nodes.every(({ source }) => !!source),
    linkedBranches,
    comments,
    limits,
  }
}
