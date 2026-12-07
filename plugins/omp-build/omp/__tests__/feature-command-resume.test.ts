import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import * as contracts from '../../dist/contracts.js'
import type { FeatureAuthority } from '../../roxabi/feature-continuation-admission.ts'
import * as admission from '../../roxabi/feature-continuation-admission.ts'
import * as observation from '../../roxabi/feature-continuation-observation.ts'
import * as selection from '../../roxabi/feature-continuation-selection.ts'
import * as checkout from '../../roxabi/feature-selection.ts'
import type { UwOperations } from '../../roxabi/uw-contract.ts'
import { INSTALL_ROOT } from '../install-root.ts'
import { installed } from './feature-command-host.ts'

const scope = { repository: 'acme/widgets', target: 'acme/widgets#12' }
const mandate = {
  ...scope,
  recordId: 'mandate-1',
  payload: { branch: 'feat/12-widgets', base: 'main', parent: null },
}
const source = {
  uw: { ...scope, target: 'acme/widgets#10' },
  version: 'parent-version',
  sourceAccepted: { recordId: 'parent-assessment' },
}
const own = { uw: scope, version: 'version-1', sourceAccepted: { recordId: 'mandate-1' } }
const spec = {
  version: own.version,
  criteria: [{ id: 'C1', statement: 'Keep the accepted criterion.' }],
  invariants: [{ id: 'I1', statement: 'Keep the accepted invariant.' }],
  exclusions: ['No changes to the renderer.'],
}
const inherited = (parent: typeof source) => ({
  invariants: [{ target: { spec: parent, id: 'I2' }, statement: 'Keep the inherited invariant.' }],
  exclusions: [{ ref: { spec: parent, index: 0 }, statement: 'No public API changes.' }],
})
const resolved = { own, versionVector: [own, source], spec, inherited: inherited(source) }

const observedBinding = { recordId: 'workflow-binding-1' }
const prHead = 'b'.repeat(40)
const liveWarning = 'The live issue body differs from the accepted snapshot.'
type PrState = 'OPEN' | 'MERGED' | 'CLOSED'
type ResumeObservation = {
  state?: PrState
  branch?: string
  unbound?: true
  reconciledBinding?: typeof observedBinding
  reconciledMandate?: typeof mandate
  acceptedTier?: 'F-lite' | 'F-full'
  sizeLabel?: 'size:M' | 'size:L'
  failure?: string
}

afterEach(() => {
  vi.restoreAllMocks()
})

function mockAcceptedSpec(
  cwd: string,
  acceptedTier?: ResumeObservation['acceptedTier'],
  sizeLabel?: ResumeObservation['sizeLabel'],
) {
  const authority = {
    context: { git: vi.fn(), cwd },
    scope,
    selection: { status: 'applicable', mandate },
    onPrincipal: false,
    identity: { ok: true, sessionTop: cwd },
  } as unknown as FeatureAuthority
  const current = {
    snapshot: {
      spec: { version: own.version },
      raw: { body: 'Accepted issue body.', bodySha256: 'a'.repeat(64) },
    },
    tier: sizeLabel?.slice(5) ?? 'S',
    children: [],
    inheritedOwnSpecRefs: [],
    coverage: null,
  }
  const issue = { body: 'An unaccepted edit to the criterion.' }
  vi.spyOn(admission, 'resolveFeatureAuthority').mockResolvedValue(authority)
  vi.spyOn(selection, 'selectFeatureMandate').mockResolvedValue({
    authority,
    issue,
    number: 12,
    mandate,
    acceptedSpec: acceptedTier === undefined ? current : { ...current, tier: acceptedTier },
  } as unknown as selection.SelectedFeature)
  vi.spyOn(checkout, 'requireMandateCheckout').mockResolvedValue(null)
  const resolveEffective = vi
    .spyOn(contracts, 'resolveSpecEffective')
    .mockReturnValue({ ok: true, value: resolved } as never)
  return { current, issue, resolveEffective }
}

function resumeWorld({
  state,
  branch = mandate.payload.branch,
  unbound,
  reconciledBinding = observedBinding,
  reconciledMandate = mandate,
  failure,
  acceptedTier,
  sizeLabel,
}: ResumeObservation = {}) {
  const exec = vi.fn()
  const host = installed({ uwOperations: () => ({}) as UwOperations }, exec)
  const accepted = mockAcceptedSpec(host.root.cwd, acceptedTier, sizeLabel)
  const pr = {
    number: 34,
    scope: { ...scope, target: 'acme/widgets#34' },
    branch,
    base: 'main',
    head: prHead,
    state,
    binding: unbound ? null : observedBinding,
  }
  vi.spyOn(contracts, 'selectWorkflowBinding').mockReturnValue(
    unbound
      ? { status: 'absent' }
      : ({ status: 'bound', binding: reconciledBinding, mandateRecord: reconciledMandate } as never),
  )
  const readPr = vi
    .spyOn(contracts, 'readNativePullRequestFacts')
    .mockRejectedValue(new Error('presentation cannot depend on another native read'))
  vi.spyOn(observation, 'assembleObservationBase').mockResolvedValue(
    failure === undefined
      ? ({
          facts: { currentSpec: accepted.current },
          evidence: {
            issue: { source: { scope }, operations: [] },
            causal: { histories: [], observation: { graph: {} } },
          },
          deliveryAdmission: { admission: { deliverable: { diagnostics: [] } } },
          delivery: state === undefined ? null : pr,
        } as unknown as observation.FeatureAdmissionObservation)
      : { kind: 'blocked', reason: failure },
  )
  const command = host.commands.get('feature')
  if (command === undefined) throw new Error('expected /feature to be registered')
  return { ...accepted, pr, readPr, exec, sent: host.sent, run: () => command.handler('#12', host.root) }
}

it('guides reentry from the bound open PR to guarded finish after a merge', async () => {
  const world = resumeWorld({ state: 'OPEN' })
  await world.run()
  expect(world.sent[0]).toContain(`\npr: 34\npr-state: OPEN\npr-head: ${prHead}\n`)
  expect(world.sent[0]).toContain(
    '\nnext: Observe the bound open PR and continue from its live head and current review/check facts.\n',
  )
  world.pr.state = 'MERGED'
  await world.run()
  expect(world.sent[1]).toContain(`\npr: 34\npr-state: MERGED\npr-head: ${prHead}\n`)
  expect(world.sent[1]).toContain('\nnext: Run guarded finish --pr 34; do not plan, implement, review or land again.\n')
  expect(world.readPr).not.toHaveBeenCalled()
  expect(world.exec).not.toHaveBeenCalled()
})

it.each([
  ['F-lite', 'size:M'],
  ['F-full', 'size:L'],
] as const)('resumes a leaf with historical %s and live %s', async (acceptedTier, sizeLabel) => {
  const world = resumeWorld({ state: 'OPEN', acceptedTier, sizeLabel })
  await world.run()
  expect(world.sent[0]).toContain('## Feature context')
  expect(world.sent[0]).toContain('\npr: 34\npr-state: OPEN\n')
  expect(world.sent[0]).not.toContain('material-spec')
})

it.each<[string, ResumeObservation]>([
  ['missing', {}],
  ['unbound open', { state: 'OPEN', unbound: true }],
  ['unbound merged', { state: 'MERGED', unbound: true }],
])('does not present a bound PR when delivery is %s', async (_label, input) => {
  const world = resumeWorld(input)
  await world.run()
  expect(world.sent[0]).toContain('## Feature context')
  expect(world.sent[0]).not.toMatch(/^pr(?:-state|-head)?:|^next: Run guarded finish/m)
  expect(world.readPr).not.toHaveBeenCalled()
  expect(world.exec).not.toHaveBeenCalled()
})

it.each<[string, ResumeObservation, string]>([
  ['closed', { state: 'CLOSED' }, 'pr-discovery-closed\nPR #34 closed without merging. Inspect it before resuming.'],
  [
    'wrong mandate',
    { state: 'MERGED', reconciledMandate: { ...mandate, recordId: 'other-mandate' } },
    'binding-mismatch',
  ],
  [
    'wrong issue',
    { state: 'MERGED', reconciledMandate: { ...mandate, target: 'acme/widgets#15' } },
    'binding-mismatch',
  ],
  ['changed binding', { state: 'MERGED', reconciledBinding: { recordId: 'workflow-binding-2' } }, 'binding-mismatch'],
  ['retargeted', { state: 'MERGED', branch: 'feat/retargeted' }, 'binding-mismatch'],
  ['unreadable', { failure: 'unreadable' }, 'unreadable'],
  ['ambiguous', { failure: 'ambiguous' }, 'ambiguous'],
])('stops without dispatch after observing %s delivery', async (_label, input, reason) => {
  const world = resumeWorld(input)
  await world.run()
  expect(world.sent).toEqual([`feature-stopped: ${reason}`])
  expect(world.readPr).not.toHaveBeenCalled()
  expect(world.exec).not.toHaveBeenCalled()
})

const recordedDigest = (text: string | undefined) => text?.match(/^spec: ([0-9a-f]{64})$/m)?.[1]
const deliveryId = (text: string) => text.match(/^delivery: ([a-f0-9-]{36})$/m)?.[1]

it('composes the admitted Spec and warns about edits to the live issue body', async () => {
  const world = resumeWorld()
  const dir = join(INSTALL_ROOT, 'skills', 'feature')
  const body = readFileSync(join(dir, 'SKILL.md'), 'utf8').split(/^---$/m)[2]?.trim()
  await world.run()
  expect(world.sent[0]?.replace(/^delivery: [a-f0-9-]{36}\n/m, '')).toEqual(
    [
      body,
      '',
      `[Skill directory: ${dir}]`,
      '',
      '## Feature context',
      'repository: acme/widgets',
      'issue: 12',
      'mandate: mandate-1',
      'branch: feat/12-widgets',
      'base: main',
      'worktree: /repo/feature',
      '',
      '## Accepted Spec',
      `spec: ${contracts.canonicalValueDigest(resolved)}`,
      liveWarning,
      '',
      '```json',
      JSON.stringify(
        {
          own,
          acceptedBodySha256: 'a'.repeat(64),
          criteria: spec.criteria,
          invariants: spec.invariants,
          exclusions: spec.exclusions,
          inherited: resolved.inherited,
        },
        null,
        2,
      ),
      '```',
    ].join('\n'),
  )
  world.issue.body = world.current.snapshot.raw.body
  await world.run()
  expect(world.sent[1]).not.toContain(liveWarning)
  expect(recordedDigest(world.sent[1])).toBe(recordedDigest(world.sent[0]))
  expect(world.sent.map(deliveryId)).not.toContain(undefined)
  expect(new Set(world.sent.map(deliveryId)).size).toBe(2)
})

it('refreshes the Spec digest when own or inherited versions change on reentry', async () => {
  const world = resumeWorld()
  await world.run()
  const originalDigest = recordedDigest(world.sent[0])
  expect(originalDigest).toMatch(/^[0-9a-f]{64}$/)
  const updatedParent = { ...source, version: 'parent-version-2' }
  world.resolveEffective.mockReturnValue({
    ok: true,
    value: { ...resolved, versionVector: [own, updatedParent], inherited: inherited(updatedParent) },
  } as never)
  await world.run()
  expect(recordedDigest(world.sent[1])).toMatch(/^[0-9a-f]{64}$/)
  expect(recordedDigest(world.sent[1])).not.toBe(originalDigest)

  const updatedOwn = { ...own, version: 'version-2' }
  world.current.snapshot.spec.version = updatedOwn.version
  world.resolveEffective.mockReturnValue({
    ok: true,
    value: {
      ...resolved,
      own: updatedOwn,
      versionVector: [updatedOwn, source],
      spec: { ...spec, version: updatedOwn.version },
    },
  } as never)
  await world.run()
  expect(recordedDigest(world.sent[2])).toMatch(/^[0-9a-f]{64}$/)
  expect(recordedDigest(world.sent[2])).not.toBe(originalDigest)
})

it('binds the digest to inherited versions even when they provide no clauses', async () => {
  const world = resumeWorld()
  const withoutClauses = { ...resolved, inherited: { invariants: [], exclusions: [] } }
  world.resolveEffective.mockReturnValue({ ok: true, value: withoutClauses } as never)
  await world.run()
  const updatedParent = { ...source, version: 'parent-version-2' }
  world.resolveEffective.mockReturnValue({
    ok: true,
    value: { ...withoutClauses, versionVector: [own, updatedParent] },
  } as never)
  await world.run()
  const [before, after] = world.sent.map((text) => text.replace(/^delivery: [a-f0-9-]{36}\n/m, ''))
  const prior = recordedDigest(before)
  const updated = recordedDigest(after)
  expect(prior).toMatch(/^[0-9a-f]{64}$/)
  expect(updated).toMatch(/^[0-9a-f]{64}$/)
  expect(updated).not.toBe(prior)
  expect(after).toBe(before?.replace(`spec: ${prior}`, `spec: ${updated}`))
})
