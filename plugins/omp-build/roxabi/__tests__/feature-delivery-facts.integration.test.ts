import { expect, it } from 'vitest'
import type { Gh } from '../../adapters/github/types.ts'
import { roxabiWorkflowFixtures } from '../../testing/roxabi-presets.ts'
import { assembleChantier } from '../feature-delivery-facts.ts'
import { abandon, branch, scope, selectionWorld, specFor } from './uw-successor-selection-support.ts'

const fixtures = roxabiWorkflowFixtures()
const pull = { repository: 'acme/app', target: 'acme/app#70' }
const head = 'a'.repeat(40)
const mergeCommit = 'd'.repeat(40)

async function readyChantier(bound: boolean) {
  const own = specFor(scope, 'Preserve the accepted change.')
  const mandate = fixtures.featureMandate(scope, {
    ownSpec: own.ownSpec,
    branch,
    base: 'main',
    lineageHead: 'c'.repeat(40),
  })
  return selectionWorld({
    uw: scope,
    issues: { 41: { title: 'Continue delivery', body: own.body, labels: ['size:S'] } },
    records: [own.allocation, mandate],
    original: mandate,
    abandonment: abandon(mandate),
    cwd: '/work',
    mutate: (world) => {
      world.github.addPull(70)
      if (bound) world.seed(fixtures.workflowBinding(pull, mandate, branch, 'main'))
    },
  })
}

it.each([
  ['issue', 'OPEN', true],
  ['issue', 'MERGED', true],
  ['issue', 'CLOSED', true],
  ['pull-request', 'OPEN', true],
  ['pull-request', 'MERGED', true],
  ['pull-request', 'CLOSED', true],
  ['issue', 'OPEN', false],
] as const)('preserves %s delivery state %s (bound: %s)', async (status, state, bound) => {
  const world = await readyChantier(bound)
  const pr = world.github.pulls.get(70)
  if (pr === undefined) throw new Error('expected an existing fixture pull request')
  const gh: Gh = async (cwd, args) => {
    // The branch listing sees OPEN. A merge or close between listing and the native PR read must not be hidden.
    if (args[0] === 'pr' && args[1] === 'view' && args[2] === '70') {
      pr.state = state
      pr.mergeCommit = state === 'MERGED' ? mergeCommit : null
    }
    return world.github.gh(cwd, args)
  }
  const result = await assembleChantier(
    world.engine,
    { status, scope: status === 'issue' ? scope : pull },
    world.authority.history,
    world.original,
    world.before,
    { cwd: '/work', gh },
  )
  expect(result).toMatchObject({
    ok: true,
    delivery: {
      number: 70,
      scope: pull,
      issueScope: scope,
      branch,
      base: 'main',
      head,
      state,
      binding: bound
        ? {
            recordId: 'workflow-binding:acme/app#70:mandate-feature-1',
            payload: { mandate: { scope, kind: 'mandate', recordId: 'mandate-feature-1' } },
          }
        : null,
    },
  })
  expect(world.native.writes).toEqual([])
})

it.each(['unreadable', 'ambiguous', 'initially-closed'] as const)(
  'does not interpret %s discovery as an absent PR',
  async (scenario) => {
    const world = await readyChantier(true)
    if (scenario === 'ambiguous') world.github.addPull(71)
    const pr = world.github.pulls.get(70)
    if (pr === undefined) throw new Error('expected an existing fixture pull request')
    if (scenario === 'initially-closed') pr.state = 'CLOSED'
    const gh: Gh = async (cwd, args) => {
      if (scenario === 'unreadable' && args[0] === 'pr' && args[1] === 'view' && args[2] === '70')
        throw new Error('required native facts unavailable')
      return world.github.gh(cwd, args)
    }
    const result = await assembleChantier(
      world.engine,
      { status: 'issue', scope },
      world.authority.history,
      world.original,
      world.before,
      { cwd: '/work', gh },
    )
    const reason =
      scenario === 'initially-closed'
        ? 'pr-discovery-closed'
        : scenario === 'ambiguous'
          ? 'pr-discovery-ambiguous'
          : 'unreadable'
    expect(result).toMatchObject({ ok: false, reason })
    expect(world.native.writes).toEqual([])
  },
)
