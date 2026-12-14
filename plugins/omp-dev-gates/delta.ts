import { IssueReadError, inspectIssue } from './github.ts'
import { checkBlockers } from './slices.ts'
import { parseReference } from './target.ts'

type Observation = Awaited<ReturnType<typeof inspectIssue>>
type Slice = { id: string; match?: string; blockedBy: string[] }
type Comparison = { epic: string; slices: Slice[]; other?: string[]; unresolved?: string[] }
type Change =
  | { kind: 'create' | 'attach'; id: string; parent: string }
  | { kind: 'block'; id: string; blockedBy: string }

// The caller classifies scope, not the completeness of the read. Keep no session cache.
async function refresh(token: string, cwd: string, signal?: AbortSignal) {
  const [ref, digest] = token.split('@')
  const { repo, number, resolvedBy } = parseReference(ref)
  if (!repo || !digest) throw new Error('Use the observation returned by inspect_issue, not an issue number.')
  const current = await inspectIssue({ repo, number, resolvedBy, localBranchHints: null }, cwd, signal)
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

export async function inspectDelta(plan: Comparison, cwd: string, signal?: AbortSignal) {
  const { epic, slices, other = [], unresolved = [] } = plan
  const byId = new Map<string, Slice>()
  const observations = [epic]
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
  for (const token of [...observations, ...other]) {
    try {
      const current = await refresh(token, cwd, signal)
      const key = current.issue.url.toLowerCase()
      if (classified.has(key)) throw new Error(`Classify ${current.issue.url} only once`)
      classified.add(key)
      verified.set(token, current)
    } catch (error) {
      if (!(error instanceof IssueReadError) || signal?.aborted) throw error
      gaps.add(error.message)
    }
  }

  // An unidentified neighbour can cover any unmatched result, including one
  // independent of its own slice in the intended (not yet observed) graph.
  for (const token of observations) {
    const source = verified.get(token)
    if (source) checkCandidates(source, classified, gaps)
  }
  const changes: Change[] = []
  const root = verified.get(epic)
  const available = new Set<string>()
  if (root) {
    const parent = root.issue.url
    const children = new Set(root.children?.map(({ url }) => url?.toLowerCase()))
    for (const { id, match } of slices) {
      if (!match) continue
      const issue = verified.get(match)
      if (!issue) continue
      const url = issue.issue.url
      const listed = children.has(url.toLowerCase())
      const belongs = issue.parent?.url?.toLowerCase() === parent.toLowerCase()
      if (!issue.parentKnown || (!listed && !root.childrenComplete)) {
        gaps.add(`${url}: unverified parent link to ${parent}`)
      } else if (listed !== belongs || (issue.parent && !belongs)) {
        gaps.add(`${url}: conflicting parent link to ${parent}`)
      } else {
        available.add(id)
        if (!listed) changes.push({ kind: 'attach', id, parent })
      }
    }
  }

  const withheld: string[] = []
  for (const { id, match } of slices) {
    if (match) continue
    if (!root || gaps.size) withheld.push(id)
    else {
      available.add(id)
      changes.push({ kind: 'create', id, parent: root.issue.url })
    }
  }

  // A known repair between existing endpoints does not need proof of absence
  // for another slice. A link to a withheld creation has no such endpoints.
  for (const { id, match, blockedBy } of slices) {
    if (!available.has(id)) continue
    const issue = match && verified.get(match)
    for (const prerequisite of new Set(blockedBy)) {
      if (!available.has(prerequisite)) continue
      const source = byId.get(prerequisite)?.match
      const blocker = source && verified.get(source)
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
  return { changes, withheld, gaps: [...gaps] }
}
