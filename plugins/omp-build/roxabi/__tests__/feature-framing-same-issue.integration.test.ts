import { afterEach, expect, it, vi } from 'vitest'
import type { Gh } from '../../adapters/github/types.ts'
import { admitFeature as continueFeature } from '../../omp/omp-feature-admission.ts'
import { dispose } from '../../skills/feature/testing/goal/goal-scenario-sandbox.ts'
import { installed, numberOf } from '../../testing/framing-runtime-fixture.ts'
import { operatorDialogUi } from '../../testing/operator-dialog-ui.ts'
import { createInput } from '../../testing/uw-operations-fixture.ts'
import type { UwRead } from '../uw-contract.ts'
import {
  begun,
  codes,
  EMPTY_LEAF_GRILLING,
  RETRY_ONCE,
  resolveExportRetryDecision,
  restageAfterExportQuestion,
  submit,
} from './feature-framing-controller-drivers.ts'
import { type World, world, writtenBoundary } from './feature-framing-controller-world.ts'

afterEach(() => {
  vi.unstubAllEnvs()
  dispose()
})

type Mode = 'accept' | 'decline' | 'stale' | 'ambiguous'
const CHOICES: Record<Mode, World['runtime']['choices']> = {
  accept: ['defer', 'confirm'],
  decline: ['refuse'],
  stale: ['confirm'],
  ambiguous: ['defer'],
}

function assertPublishedProposal(written: UwRead, digest: string) {
  expect(written.admission.aggregate).toMatchObject({ status: 'complete' })
  if (written.parsed.status !== 'conformant' || !written.identity.ok)
    throw new Error(`Expected rewritten specification and ledger: ${JSON.stringify(written.admission)}`)
  const intent = written.histories
    .flatMap((history) => history.operations)
    .find(
      (operation) => operation.record?.kind === 'framing-receipt' && operation.record.payload.phase === 'intent',
    )?.record
  expect(intent).toMatchObject({
    kind: 'framing-receipt',
    payload: { root: written.uw, proposalDigest: digest },
  })
  expect(written.parsed.snapshot.spec.criteria).toEqual([
    { id: 'C1', statement: 'Keep export' },
    { id: 'C2', statement: RETRY_ONCE },
    { id: 'C4', statement: 'Record export outcome' },
  ])
  expect(written.identity.value.retired.has('C3')).toBe(true)
  expect(written.identity.value.allocations.has('C4')).toBe(true)
}

function assertSourceDisplay(mode: Mode, summary: string[], details: string[], target: string, originalRetry: string) {
  if (mode === 'stale') {
    expect(summary).toEqual([])
    expect(details).toEqual([])
    return
  }
  const shown = summary.join('\n').replace(/\s+/g, '')
  const audit = details.join('\n').replace(/\s+/g, '')
  for (const fact of [target, 'Export requests', 'Keep export', RETRY_ONCE, 'Record export outcome'])
    expect(shown).toContain(fact.replace(/\s+/g, ''))
  for (const fact of [originalRetry, 'Remove obsolete format', 'Conservé', 'Reformulé', 'Retiré', 'Ajouté']) {
    const text = fact.replace(/\s+/g, '')
    expect(shown).not.toContain(text)
    expect(audit).toContain(text)
  }
}

async function conversion(mode: Mode) {
  const boundary = writtenBoundary()
  const creator = await installed(boundary.native)
  const initial = createInput()
  const title = 'Export requests: record outcomes and leave the obsolete format unchanged'
  const originalRetry = mode === 'ambiguous' ? 'Retry export' : 'On failure, retry the export once'
  const criteria = [
    { kind: 'new' as const, draftKey: 'keep', statement: 'Keep export' },
    { kind: 'new' as const, draftKey: 'retry', statement: 'Retry export' },
    { kind: 'new' as const, draftKey: 'obsolete', statement: 'Remove obsolete format' },
  ]
  const created = await creator.operations.create({
    ...initial,
    repository: 'acme/app',
    title,
    draft: { ...initial.draft, criteria },
    normalization: criteria.map((criterion) => ({
      kind: 'new' as const,
      target: { kind: 'new' as const, draftKey: criterion.draftKey },
      reason: 'Initial request',
    })),
    writes: {
      labels: { add: [], remove: [] },
      relations: { addChildren: [], removeChildren: [], addBlockers: [], removeBlockers: [] },
    },
  })
  if (created.status !== 'created') throw new Error(`Cannot create source issue: ${JSON.stringify(created)}`)
  const root = created.value.uw
  const number = numberOf(root)
  const nativeBody = `# Acceptance Criteria\n- C1: Keep export\n- C2: ${originalRetry}\n- C3: Remove obsolete format`
  await boundary.native.gh('/fixture', [
    'api',
    '--method',
    'PATCH',
    `repos/acme/app/issues/${number}`,
    '--raw-field',
    `body=${nativeBody}`,
  ])
  const source = await creator.operations.readUw(root)
  expect(source.parsed.status).not.toBe('conformant')
  if (!source.identity.ok) throw new Error('The real source ledger must be readable')
  expect(source.identity.value.allocations.has('C1')).toBe(true)
  expect(source.identity.value.allocations.has('C2')).toBe(true)
  expect(source.identity.value.allocations.has('C3')).toBe(true)
  const gh: Gh = async (cwd, args) => {
    if (args[0] === 'repo' && args[1] === 'view') return JSON.stringify({ nameWithOwner: 'acme/app' })
    return boundary.native.gh(cwd, args)
  }
  const selection = await continueFeature({
    cwd: boundary.principal,
    reference: root.target,
    control: 'select',
    principal: true,
    gh,
    git: boundary.git,
    uw: creator.operations,
  })
  expect(selection).toEqual({ kind: 'framing', source: { kind: 'issue', uw: root } })
  if (selection.kind !== 'framing') throw new Error('Expected selected issue to enter framing')
  const [kept, reworded, removed] = source.parsed.analysis.criterionSources
  if (!kept || !reworded || !removed) throw new Error('Expected three source obligation spans')
  const sectionText = { origin: 'Origin', context: 'Context', change: 'Change' }
  const nativeOrigin = { kind: 'native' as const, member: 'root' }
  const decisions = [
    {
      origin: nativeOrigin,
      decision: { kind: 'kept' as const, source: kept.span, target: { kind: 'existing' as const, id: 'C1' as const } },
    },
    {
      origin: nativeOrigin,
      decision: {
        kind: 'reworded' as const,
        source: reworded.span,
        target: { kind: 'existing' as const, id: 'C2' as const },
        reason: 'Bound the retry behavior',
      },
    },
    {
      origin: nativeOrigin,
      decision: { kind: 'removed' as const, source: removed.span, reason: 'The obsolete format is out of scope' },
    },
    {
      origin: null,
      decision: {
        kind: 'new' as const,
        target: { kind: 'new' as const, draftKey: 'audit' },
        reason: 'Audit the new delivery behavior',
      },
    },
    ...(['origin', 'context', 'change'] as const).map((section) => ({
      origin: null,
      decision: {
        kind: 'new' as const,
        target: { kind: 'section' as const, section, range: { start: 0, end: sectionText[section].length } },
        reason: 'Interview context',
      },
    })),
  ]
  const issue = boundary.native.issues.get(number)
  if (!issue) throw new Error('Missing selected native issue')
  const beforeCommit = boundary.native.writes.length
  const w = world({ written: boundary })
  const assertUnwritten = (body = nativeBody) => {
    expect(boundary.native.writes.slice(beforeCommit)).toEqual([])
    expect(issue.body).toBe(body)
    expect(w.continued).toEqual([])
  }
  await begun(w, selection.source)
  const proposal = {
    kind: 'proposal',
    decisions: [],
    modules: [],
    vocabulary: [],
    aggregate: {
      kind: 'uw',
      root: 'root',
      edges: [],
      coverage: [],
      foundations: [],
      members: [
        {
          kind: 'uw',
          slot: { kind: 'selected', key: 'root' },
          title,
          draft: {
            criteria: [
              { kind: 'existing', id: 'C1', statement: 'Keep export' },
              { kind: 'existing', id: 'C2', statement: RETRY_ONCE },
              { kind: 'new', draftKey: 'audit', statement: 'Record export outcome' },
            ],
            invariants: [],
            exclusions: [],
            openQuestions: [],
            sections: sectionText,
          },
          factors: { files: 1, risk: 1, architecture: 1, unknowns: 1, domains: 1 },
          tierOverride: null,
          labels: { add: [], remove: [] },
          merges: [],
          normalization: decisions,
        },
      ],
    },
  }
  const interview = mode === 'ambiguous' ? [await resolveExportRetryDecision(w, proposal, assertUnwritten)] : []
  expect((await submit(w, { ...EMPTY_LEAF_GRILLING, decisions: interview })).status).toBe('accepted')
  expect(codes(await submit(w, { ...proposal, decisions: interview }))).toEqual(['framing-proposal-staged'])
  const ready = w.controller.view()?.phase
  if (ready?.kind !== 'proposal-ready') throw new Error('Expected the exact proposal to be ready')
  expect(w.runtime.confirms).toBe(0)
  assertUnwritten()

  if (mode === 'stale') issue.body += '\nA concurrent edit after proposal staging'
  const beforeActionBody = issue.body
  const display: string[] = []
  const details: string[] = []
  w.runtime.choices.push(...CHOICES[mode])
  const context = w.ctx()
  const capturing = {
    ...context,
    ui: {
      ...context.ui,
      ...operatorDialogUi(
        async () => {
          w.runtime.confirms += 1
          const choice = w.runtime.choices.shift()
          if (!choice) throw new Error('Unexpected extra operator prompt')
          return choice
        },
        (text) => display.push(text),
        (text) => details.push(text),
      ),
    },
  }
  w.runtime.idle = true
  await w.controller.act(capturing)
  assertSourceDisplay(mode, display, details, root.target, originalRetry)
  assertUnwritten(beforeActionBody)
  if (mode === 'stale') expect(w.statuses.at(-1)).toContain('framing-source-changed')
  else if (mode === 'decline') {
    expect(w.statuses.at(-1)).toContain('operator-confirmation-declined')
    await restageAfterExportQuestion(w, proposal, assertUnwritten)
  } else expect(w.controller.view()?.phase).toEqual(ready)
  if (mode !== 'accept') {
    expect(boundary.native.count('create')).toBe(1)
    return
  }
  await w.controller.act(w.ctx())
  expect(w.runtime.confirms).toBe(2)
  const pending = w.controller.view()?.pendingMove
  if (!pending) throw new Error(`Expected same-issue handoff: ${w.statuses.at(-1)}`)
  expect(pending.root).toEqual(root)
  expect(boundary.native.count('create')).toBe(1)
  expect(
    boundary.native.writes.slice(beforeCommit).some((write) => write.kind === 'patch' && write.issue === number),
  ).toBe(true)
  const written = await creator.operations.readUw(root)
  assertPublishedProposal(written, ready.digest)
  expect(written.accepted.status).toBe('absent')
  w.location.cwd = pending.destination
  w.runtime.answers.push(true)
  await w.controller.act(w.ctx())
  expect(w.continued).toEqual([
    expect.objectContaining({ reference: root.target, cwd: pending.destination, control: 'continue' }),
  ])
  expect((await creator.operations.readUw(root)).accepted.status).toBe('accepted')
  expect(boundary.native.count('create')).toBe(1)
}

it.each<{ mode: Mode; name: string }>([
  { mode: 'accept', name: 'a complete selected Leaf needs no question and publishes the exact proposal after defer' },
  { mode: 'decline', name: 'a declined questionless Leaf needs fresh cited evidence to restage after a new question' },
  { mode: 'stale', name: 'changing the selected issue invalidates a staged Leaf before confirmation' },
  { mode: 'ambiguous', name: 'an ambiguous selected Leaf needs genuine cited evidence before staging and deferring' },
])('$name', ({ mode }) => conversion(mode))
