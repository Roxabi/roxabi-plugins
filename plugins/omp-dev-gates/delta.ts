import { IssueReadError, inspectIssue } from './github.ts'
import { checkBlockers } from './slices.ts'
import { parseReference, resolveTarget } from './target.ts'

type Observation = Awaited<ReturnType<typeof inspectIssue>>
type Slice = { id: string; match?: string; blockedBy: string[] }
type Comparison = { epic: string; slices: Slice[]; other?: string[]; unresolved?: string[] }
type Change =
  | { kind: 'create' | 'attach'; id: string; parent: string }
  | { kind: 'block'; id: string; blockedBy: string }

// The caller classifies scope, not the completeness of the read. Keep no session cache.
async function refresh(token: string, cwd: string, includeLocal: boolean, signal?: AbortSignal) {
  const [ref, digest] = token.split('@')
  const { repo, number, resolvedBy } = parseReference(ref)
  if (!repo || !digest) throw new Error('Use the observation returned by inspect_issue, not an issue number.')
  const target = includeLocal
    ? await resolveTarget(ref, cwd, signal)
    : { repo, number, resolvedBy, localBranchHints: null }
  const current = await inspectIssue(target, cwd, signal)
  if (current.observation !== token) throw new IssueReadError(`${ref} changed. Inspect it again and rematch its scope.`)
  return current
}

function checkCandidates(source: Observation, classified: Set<string>, gaps: Set<string>) {
  const url = source.issue.url
  const check = (relation: string, complete: boolean, candidates: { url: string }[] | null) => {
    if (!complete) gaps.add(`${url}: incomplete ${relation}`)
    for (const candidate of candidates ?? []) {
      if (!candidate.url) gaps.add(`${url}: unidentified ${relation} candidate`)
      else if (!classified.has(candidate.url.toLowerCase())) gaps.add(`Inspect and classify ${candidate.url}`)
    }
  }
  check('children', source.childrenComplete, source.children)
  check('blockers', source.blockersComplete, source.blockers)
  check('dependents', source.dependentsComplete, source.dependents)
  check('mentions', source.mentionsComplete, source.mentionedIssues)
}

// Either side can prove membership. Absence needs both sides, since the
// unlisted issue could already belong to this epic or to a different one.
function membership(root: Observation, issue: Observation, listed: boolean) {
  if (!issue.parentKnown) return listed ? 'member' : 'unverified'
  if (issue.parent) {
    if (issue.parent.url.toLowerCase() !== root.issue.url.toLowerCase()) return 'conflicting'
    return listed || !root.childrenComplete ? 'member' : 'conflicting'
  }
  if (listed) return 'conflicting'
  return root.childrenComplete ? 'attach' : 'unverified'
}

export async function inspectDelta(plan: Comparison, cwd: string, signal?: AbortSignal, { includeLocal = false } = {}) {
  const { epic, slices, other = [], unresolved = [] } = plan
  const byId = new Map<string, Slice>()
  const observations = [epic, ...other]
  for (const slice of slices) {
    if (byId.has(slice.id)) throw new Error(`Duplicate slice: ${slice.id}`)
    byId.set(slice.id, slice)
    if (slice.match) observations.push(slice.match)
  }
  const cycle = checkBlockers(byId)
  if (cycle) throw new Error(`Cyclic prerequisites: ${cycle.join(' -> ')}`)

  const gaps = new Set(unresolved)
  const verified = new Map<string, Observation>()
  const classified = new Set<string>()
  for (const token of observations) {
    try {
      const current = await refresh(token, cwd, includeLocal, signal)
      const key = current.issue.url.toLowerCase()
      if (classified.has(key)) throw new Error(`Classify ${current.issue.url} only once`)
      classified.add(key)
      verified.set(token, current)
    } catch (error) {
      if (!(error instanceof IssueReadError) || signal?.aborted) throw error
      gaps.add(error.message)
    }
  }

  // A nonmatch can still reveal a match through its links. Check each inspected
  // source, independently of whether it is an endpoint in the intended graph.
  for (const source of verified.values()) checkCandidates(source, classified, gaps)

  const changes: Change[] = []
  const root = verified.get(epic)
  // Only siblings in the resulting plan can be linked. A null endpoint is
  // created by this plan, so it has no existing dependencies to compare.
  const endpoints = new Map<string, Observation | null>()
  if (root) {
    const parent = root.issue.url
    const children = new Set(root.children?.map(({ url }) => url?.toLowerCase()))
    for (const { id, match } of slices) {
      if (!match) continue
      const issue = verified.get(match)
      if (!issue) continue
      const url = issue.issue.url
      const relation = membership(root, issue, children.has(url.toLowerCase()))
      if (relation === 'unverified' || relation === 'conflicting') {
        gaps.add(`${url}: ${relation} parent link to ${parent}`)
        continue
      }
      if (relation === 'attach') changes.push({ kind: 'attach', id, parent })
      endpoints.set(id, issue)
    }
  }

  const withheld: string[] = []
  for (const { id, match } of slices) {
    if (match) continue
    if (!root || gaps.size) withheld.push(id)
    else {
      endpoints.set(id, null)
      changes.push({ kind: 'create', id, parent: root.issue.url })
    }
  }

  // A known repair between existing endpoints does not need proof of absence
  // for another slice. A link to a withheld creation has no such endpoints.
  for (const { id, blockedBy } of slices) {
    const issue = endpoints.get(id)
    if (issue === undefined) continue
    for (const prerequisite of new Set(blockedBy)) {
      const blocker = endpoints.get(prerequisite)
      if (blocker === undefined) continue
      if (issue && blocker) {
        const incoming = issue.blockers?.some(({ url }) => url?.toLowerCase() === blocker.issue.url.toLowerCase())
        const outgoing = blocker.dependents?.some(({ url }) => url?.toLowerCase() === issue.issue.url.toLowerCase())
        if (incoming && outgoing) continue
        if (incoming || outgoing || !issue.blockersComplete || !blocker.dependentsComplete) {
          gaps.add(`Verify ${issue.issue.url} blocked by ${blocker.issue.url} on both endpoints`)
          continue
        }
      }
      changes.push({ kind: 'block', id, blockedBy: prerequisite })
    }
  }
  return { delta: { changes, withheld, gaps: [...gaps] }, verified }
}
