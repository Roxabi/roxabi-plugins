type Slice = {
  id: string
  covers: string[]
  blockedBy: string[]
}

type JointCheck = {
  criterion: string
  source: string | null
  rule: string | null
  expected: string | null
  unresolved: string[]
}

type SliceDraft = {
  criteria: string[]
  slices: Slice[]
  joint?: string[]
  ambiguousJoint?: string[]
  jointChecks?: JointCheck[]
}

export function inspectSlices(draft: SliceDraft) {
  const { criteria, slices } = draft
  const criterionIds = new Set<string>()
  for (const criterion of criteria) {
    if (criterionIds.has(criterion)) throw new Error(`Duplicate criterion: ${criterion}`)
    criterionIds.add(criterion)
  }

  const slicesById = new Map<string, Slice>()
  for (const slice of slices) {
    if (slicesById.has(slice.id)) throw new Error(`Duplicate slice: ${slice.id}`)
    slicesById.set(slice.id, slice)
  }

  const initial: string[] = []
  const untraced: string[] = []
  const covered = new Set<string>()
  for (const slice of slices) {
    if (!slice.blockedBy.length) initial.push(slice.id)
    if (!slice.covers.length) untraced.push(slice.id)
    for (const criterion of slice.covers) {
      if (!criterionIds.has(criterion)) throw new Error(`Unknown criterion in slice ${slice.id}: ${criterion}`)
      covered.add(criterion)
    }
  }

  return {
    initial,
    uncovered: criteria.filter((criterion) => !covered.has(criterion)),
    ...inspectJoint(criterionIds, draft),
    untraced,
    cycle: checkBlockers(slicesById),
  }
}

// A proposal can become the next draft's declaration. The reverse requires fresh qualification.
function inspectJoint(criteria: ReadonlySet<string>, { joint, ambiguousJoint, jointChecks }: SliceDraft) {
  const entries = jointChecks ?? joint
  if (!entries) throw new Error('Supply jointChecks for a proposal or joint for a draft (joint: [] if none declared)')
  if (jointChecks && (joint || ambiguousJoint)) {
    throw new Error('Supply jointChecks alone for a proposal, not with joint or ambiguousJoint')
  }

  const coverage = { joint: [] as string[], ambiguousJoint: [] as string[], missingJoint: [] as string[] }
  const status = new Map<string, keyof typeof coverage>()
  for (const check of entries) {
    const criterion = typeof check === 'string' ? check : check.criterion
    if (!criteria.has(criterion)) throw new Error(`Unknown criterion in joint witness: ${criterion}`)
    if (typeof check === 'string') {
      status.set(criterion, 'joint')
    } else {
      if (status.has(criterion)) throw new Error(`Duplicate joint check: ${criterion}`)
      const { source, rule, expected, unresolved } = check
      status.set(criterion, source && rule && expected && !unresolved.length ? 'joint' : 'missingJoint')
    }
  }
  if (ambiguousJoint) {
    for (const criterion of ambiguousJoint) {
      if (!criteria.has(criterion)) throw new Error(`Unknown criterion in ambiguousJoint: ${criterion}`)
      if (status.get(criterion) === 'joint') throw new Error(`Both declared and ambiguous: ${criterion}`)
      status.set(criterion, 'ambiguousJoint')
    }
  }
  for (const criterion of criteria) coverage[status.get(criterion) ?? 'missingJoint'].push(criterion)
  return { jointBasis: jointChecks ? 'proposed' : 'declared', ...coverage }
}

// Keep walking after the first cycle: every reference must resolve, even in a disconnected component.
export function checkBlockers(slices: ReadonlyMap<string, Pick<Slice, 'id' | 'blockedBy'>>) {
  const done = new Set<string>()
  const active = new Map<string, number>()
  let cycle: string[] | null = null
  for (const slice of slices.values()) {
    if (done.has(slice.id)) continue
    const stack = [{ slice, next: 0 }]
    active.set(slice.id, 0)
    while (stack.length > 0) {
      const frame = stack[stack.length - 1]
      const { id, blockedBy } = frame.slice
      if (frame.next === blockedBy.length) {
        active.delete(id)
        done.add(id)
        stack.pop()
        continue
      }
      const blocker = blockedBy[frame.next++]
      const prerequisite = slices.get(blocker)
      if (!prerequisite) throw new Error(`Unknown blocker in slice ${id}: ${blocker}`)
      const start = active.get(blocker)
      if (start !== undefined) {
        if (!cycle) {
          cycle = []
          for (let i = start; i < stack.length; i++) cycle.push(stack[i].slice.id)
          cycle.push(blocker)
        }
      } else if (!done.has(blocker)) {
        active.set(blocker, stack.length)
        stack.push({ slice: prerequisite, next: 0 })
      }
    }
  }
  return cycle
}
