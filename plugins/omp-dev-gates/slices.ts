type Slice = {
  id: string
  covers: string[]
  blockedBy: string[]
}

type SliceDraft = {
  criteria: string[]
  slices: Slice[]
  joint: string[]
}

export function inspectSlices({ criteria, slices, joint }: SliceDraft) {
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
  const jointIds = new Set<string>()
  for (const criterion of joint) {
    if (!criterionIds.has(criterion)) throw new Error(`Unknown criterion in joint witness: ${criterion}`)
    jointIds.add(criterion)
  }

  return {
    initial,
    uncovered: criteria.filter((criterion) => !covered.has(criterion)),
    missingJoint: criteria.filter((criterion) => !jointIds.has(criterion)),
    untraced,
    cycle: checkBlockers(slicesById),
  }
}

// Keep walking after the first cycle: every reference must resolve, even in a disconnected component.
function checkBlockers(slices: Map<string, Slice>) {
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
