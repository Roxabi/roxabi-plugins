import { afterEach, expect, it, vi } from 'vitest'
import * as github from '../../roxabi/feature-engine.ts'
import type { UwOperations } from '../../roxabi/uw-contract.ts'
import * as checkout from '../../roxabi/workflow-checkout.ts'
import { fixtureUwOperations } from '../../testing/action-input-fixtures.ts'
import { CWD, contextOf, installed, session } from '../../testing/feature-framing-runtime-fixture.ts'
import { normalizationHandoffFixture } from '../../testing/normalization-handoff-fixture.ts'

afterEach(() => vi.restoreAllMocks())

const scope = { repository: 'fixture/widgets', target: 'fixture/widgets#910' }

function observedNativeIssue() {
  const native = normalizationHandoffFixture()
  const git = vi.fn<checkout.GitRunner>(async (_cwd, args) => {
    if (args.join(' ') === 'rev-parse --show-toplevel') return { code: 0, stdout: CWD, stderr: '' }
    if (args.join(' ') === 'worktree list --porcelain') {
      return { code: 0, stdout: `worktree ${CWD}\nbranch refs/heads/main\n`, stderr: '' }
    }
    throw new Error(`unexpected-git: ${args.join(' ')}`)
  })
  vi.spyOn(checkout, 'defaultGit').mockReturnValue(git)
  vi.spyOn(github, 'defaultGh').mockReturnValue(native.gh)
  const operations = fixtureUwOperations()
  const effects = {
    write: vi.fn(operations.write),
    create: vi.fn(operations.create),
    acceptMaterial: vi.fn(operations.acceptMaterial),
  }
  const abandon = vi.fn<UwOperations['abandon']>(async (uw) => ({ status: 'abandoned', uw }))
  const uwOperations = vi.fn(() => ({
    ...operations,
    ...effects,
    readUw: native.read.readUw,
    abandon,
  }))
  return { ...native, git, uwOperations, effects, abandon, host: installed({ uwOperations }) }
}

const controls = ['new', 'material-decision'] as const
const invalidReferences = [
  'banane',
  '#0',
  'fixture/widgets#0',
  '#0910',
  '#9007199254740992',
  'fixture/widgets#9007199254740992',
]

it.each(controls.flatMap((control) => invalidReferences.map((reference) => ({ control, reference }))))(
  'refuses $control $reference before opening intake',
  async ({ control, reference }) => {
    const { host, calls, git, uwOperations } = observedNativeIssue()
    const ctx = contextOf(session())

    await host.command(`${control} ${reference}`, ctx)

    expect(host.messages).toEqual([expect.stringContaining(`feature-stopped: feature-${control}-reference-invalid:`)])
    expect(host.messages[0]).toContain(`use /feature ${control} #123 or /feature ${control} owner/repo#123`)
    expect(host.userMessages).toEqual([])
    expect(host.procedureReads()).toBe(0)
    expect(await host.admits('bash', ctx)).toBe(true)
    expect(uwOperations).not.toHaveBeenCalled()
    expect(git).not.toHaveBeenCalled()
    expect(calls).toEqual([])
  },
)

it.each([
  ['new #910', 'successor-mandate-missing'],
  ['material-decision fixture/widgets#910', 'material-decision-authority-unconfirmed'],
])('reports missing authority for %s on an unframed issue without preparing checkout', async (args, reason) => {
  const { host, git, rejected, effects, abandon } = observedNativeIssue()
  const state = session()

  await host.command(args, contextOf(state))

  expect(host.messages).toEqual([expect.stringContaining(`feature-stopped: ${reason}`)])
  expect(host.userMessages).toEqual([])
  expect(host.procedureReads()).toBe(0)
  expect(state.confirms).toBe(0)
  expect(git.mock.calls.map(([, argv]) => argv.join(' '))).toEqual([
    'rev-parse --show-toplevel',
    'worktree list --porcelain',
  ])
  expect(rejected).toEqual([])
  expect(abandon).not.toHaveBeenCalled()
  for (const effect of Object.values(effects)) expect(effect).not.toHaveBeenCalled()
})

it.each(['banane', '#banane', '  ship  the billing export '])(
  'still starts a free-text interview for %s',
  async (text) => {
    const { host, calls, git } = observedNativeIssue()

    await host.command(text, contextOf(session()))

    expect(host.userMessages).toEqual([{ content: text, options: { attribution: 'user' } }])
    expect(calls).toEqual([])
    expect(git).not.toHaveBeenCalled()
  },
)

it('still starts an issue interview when the unframed issue is selected normally', async () => {
  const { host, rejected } = observedNativeIssue()

  await host.command('#910', contextOf(session()))

  expect(host.userMessages).toEqual([
    { content: expect.stringContaining(`Frame ${scope.target}.`), options: { attribution: 'agent' } },
  ])
  expect(rejected).toEqual([])
})

it('preserves fail-closed abandon and revokes a native issue without framing or checkout', async () => {
  const { host, abandon, git, rejected } = observedNativeIssue()
  const ctx = contextOf(session())

  await host.command('abandon banane', ctx)
  expect(abandon).not.toHaveBeenCalled()
  await host.command('abandon #910', ctx)

  expect(host.messages).toEqual(['feature-stopped: abandon-uncertain', 'feature-abandoned'])
  expect(abandon).toHaveBeenCalledExactlyOnceWith(scope, undefined)
  expect(host.userMessages).toEqual([])
  expect(host.procedureReads()).toBe(0)
  expect(git).not.toHaveBeenCalled()
  expect(rejected).toEqual([])
})
