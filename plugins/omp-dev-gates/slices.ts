type Slice = {
  id: string
  covers: string[]
  blockedBy: string[]
}

type JointCheck = {
  id: string
  criterion: string
  source: string | null
  rule: string | null
  method: string | null
  observes: string[]
  expected: string | null
  contrast: { rule: string; expected: string } | null
  unresolved: string[]
}

type PendingDecision = {
  id: string
  affects: string[]
  detail: string
}

type DeclaredRun = {
  run: string[]
  rows: { id: string; covers: string[] }[]
}

type SliceDraft = {
  criteria: string[]
  slices: Slice[]
  joint?: string[]
  viaChecks?: DeclaredRun
  ambiguousJoint?: string[]
  scenario?: {
    target: string | null
    inputs: string | null
    observations: { id: string; source: string | null }[]
  }
  jointChecks?: JointCheck[]
  decisions?: PendingDecision[]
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

// A proposed method cannot grant itself access to an observation.
function availableObservations(scenario: SliceDraft['scenario']) {
  if (!scenario?.target || !scenario.inputs) return
  const sources = new Map<string, string | null>()
  for (const { id, source } of scenario.observations) {
    if (sources.has(id)) throw new Error(`Duplicate observation: ${id}`)
    sources.set(id, source)
  }
  return sources
}

// Equal predictions cannot distinguish two rules. The planner still checks semantic differences.
function distinguishes(check: JointCheck, sources: ReadonlyMap<string, string | null>) {
  const { source, rule, method, expected, contrast, unresolved, observes } = check
  return (
    source &&
    rule &&
    method &&
    expected &&
    contrast &&
    contrast.expected !== expected &&
    !unresolved.length &&
    observes.every((id) => sources.get(id))
  )
}

// Project the run's references before considering whether its checks are good enough.
function* declaredCriteria({ run, rows }: DeclaredRun) {
  const byId = new Map<string, string[]>()
  for (const { id, covers } of rows) {
    if (byId.has(id)) throw new Error(`Duplicate check ID: ${id}`)
    byId.set(id, covers)
  }
  for (const id of run) {
    const covers = byId.get(id)
    if (!covers) throw new Error(`Unknown check in declared run: ${id}`)
    yield* covers
  }
}

// A proposal can become the next draft's declaration. The reverse requires fresh qualification.
function inspectJoint(criteria: ReadonlySet<string>, draft: SliceDraft) {
  const { joint, viaChecks, ambiguousJoint, scenario, jointChecks, decisions } = draft
  if (joint && viaChecks) throw new Error('Use joint or viaChecks for a declaration, not both')
  const declared = viaChecks ? declaredCriteria(viaChecks) : joint
  if ((declared && (jointChecks || scenario || decisions)) || (jointChecks && ambiguousJoint)) {
    throw new Error(
      'Use joint or viaChecks with optional ambiguousJoint, or scenario, jointChecks and decisions for a proposal',
    )
  }

  const coverage = { joint: [] as string[], ambiguousJoint: [] as string[], missingJoint: [] as string[] }
  const status = new Map<string, keyof typeof coverage>()
  if (jointChecks) {
    if (!decisions) throw new Error('Provide decisions alongside jointChecks, using [] when all choices are settled.')
    const sources = availableObservations(scenario)
    const checks: Record<string, 'planned' | 'incomplete'> = Object.create(null)
    const required = new Set<string>()
    for (const check of jointChecks) {
      const { id, criterion } = check
      if (!criteria.has(criterion)) throw new Error(`Unknown criterion in joint witness: ${criterion}`)
      if (Object.hasOwn(checks, id)) throw new Error(`Duplicate joint check: ${id}`)
      for (const observation of check.observes) required.add(observation)
      const planned = sources && distinguishes(check, sources)
      checks[id] = planned ? 'planned' : 'incomplete'
      // A missing check holds the criterion, not its independently testable siblings.
      if (!planned) status.set(criterion, 'missingJoint')
      else if (!status.has(criterion)) status.set(criterion, 'joint')
    }
    // A common check can be planned while the exact expectation still depends on a choice.
    if (decisions.length) {
      const ids = new Set<string>()
      for (const { id, affects } of decisions) {
        if (ids.has(id)) throw new Error(`Duplicate decision ID: ${id}`)
        ids.add(id)
        for (const criterion of affects) {
          if (!criteria.has(criterion)) throw new Error(`Unknown criterion in decision ${id}: ${criterion}`)
          status.set(criterion, 'missingJoint')
        }
      }
    }
    for (const criterion of criteria) coverage[status.get(criterion) ?? 'missingJoint'].push(criterion)
    const evidence = { execution: 'unknown' as const, required: [...required] }
    return { jointBasis: 'proposed' as const, scenario, checks, decisions, ...coverage, evidence }
  }

  if (!declared) {
    throw new Error(
      'Supply scenario, jointChecks and decisions for a proposal or joint for a draft (joint: [] if none declared)',
    )
  }
  for (const criterion of declared) {
    if (!criteria.has(criterion)) throw new Error(`Unknown criterion in joint witness: ${criterion}`)
    status.set(criterion, 'joint')
  }
  if (ambiguousJoint) {
    for (const criterion of ambiguousJoint) {
      if (!criteria.has(criterion)) throw new Error(`Unknown criterion in ambiguousJoint: ${criterion}`)
      if (status.get(criterion) === 'joint') throw new Error(`Both declared and ambiguous: ${criterion}`)
      status.set(criterion, 'ambiguousJoint')
    }
  }
  for (const criterion of criteria) coverage[status.get(criterion) ?? 'missingJoint'].push(criterion)
  return { jointBasis: 'declared' as const, ...coverage }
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
