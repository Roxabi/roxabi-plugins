import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { FeatureAuthority } from '../../roxabi/feature-continuation-admission.ts'
import * as admission from '../../roxabi/feature-continuation-admission.ts'
import type { ContinueFeatureInput, FeatureWorkflow } from '../../roxabi/feature-contract'
import type { UwOperations } from '../../roxabi/uw-contract.ts'
import * as issues from '../../roxabi/uw-spec/index.ts'
import { INSTALL_ROOT } from '../install-root.ts'
import { installed } from './feature-command-host.ts'

afterEach(() => {
  vi.restoreAllMocks()
})

function workflow(impl: Partial<FeatureWorkflow> = {}): FeatureWorkflow {
  return { continueFeature: async () => ({ kind: 'blocked', reason: 'unconfigured' }), ...impl }
}

describe('installed /feature command', () => {
  it('returns session-cwd and /move on the principal and does not announce a batch', async () => {
    const calls: string[] = []
    const host = installed({
      principalCwd: () => true,
      featureWorkflow: workflow({
        continueFeature: async (input) => {
          calls.push(input.control)
          return { kind: 'session-cwd', path: input.cwd, instruction: `/move ${input.cwd}` }
        },
      }),
    })
    await host.commands.get('feature')?.handler('#12', host.root)
    expect(calls).toEqual(['select'])
    expect(host.sent).toHaveLength(1)
    expect(host.sent[0]).toContain('/move /repo/feature')
    expect(host.sent[0]).toContain('/repo/feature')
    expect(host.sent.join('\n')).not.toContain('OMP_BUILD_NATIVE_BATCH')
    expect(host.sent.join('\n')).not.toContain('disarmed')
  })

  it('stops a native parent before mandate or checkout work', async () => {
    const scope = { repository: 'acme/widgets', target: 'acme/widgets#12' }
    const child = { repository: scope.repository, target: 'acme/widgets#13' }
    const git = vi.fn()
    const readUw = vi.fn(async () => ({
      accepted: { status: 'absent' },
      admission: { aggregate: { status: 'none' } },
      graph: {
        status: 'complete',
        nodes: [
          { uw: scope, children: [child], labels: [] },
          { uw: child, children: [], labels: [] },
        ],
      },
    }))
    const host = installed({
      uwOperations: () => ({ readUw }) as unknown as UwOperations,
    })
    vi.spyOn(admission, 'resolveFeatureAuthority').mockResolvedValue({
      context: { git, cwd: host.root.cwd, engine: { resolveOwnSpecAuthority: () => ({ ok: false }) } },
      scope,
      target: { status: 'issue' },
      selection: { status: 'refused', reason: 'missing' },
    } as unknown as FeatureAuthority)
    vi.spyOn(issues, 'readSelectionIssueSpec').mockResolvedValue({ title: 'Parent', labels: [] } as never)
    await host.commands.get('feature')?.handler('#12', host.root)
    expect(readUw).toHaveBeenCalledOnce()
    expect(host.sent).toEqual(['Parent /feature delivery is suspended; resumes in slice 6 (#1031).'])
    expect(git).not.toHaveBeenCalled()
  })

  it.each([
    ['new #12', 'new'],
    ['material-decision #12', 'material-decision'],
  ])('routes %s without dispatching native work', async (args, control) => {
    const continueFeature = vi.fn(
      async (_input: ContinueFeatureInput) => ({ kind: 'blocked', reason: 'fixture-control' }) as const,
    )
    const host = installed({ featureWorkflow: workflow({ continueFeature }) })
    await host.commands.get('feature')?.handler(args, host.root)
    expect(continueFeature).toHaveBeenCalledOnce()
    expect(continueFeature.mock.calls[0]?.[0]).toMatchObject({ control })
    expect(host.sent).toEqual(['feature-stopped: fixture-control'])
  })

  it.each(['resume #12', 'resolve-interruption #12 --start start-12'])(
    'refuses %s before UW admission',
    async (args) => {
      const uwOperations = vi.fn(async () => {
        throw new Error('Unexpected UW operation creation')
      })
      const host = installed({ uwOperations })
      await host.commands.get('feature')?.handler(args, host.root)
      expect(uwOperations).not.toHaveBeenCalled()
      expect(host.sent).toEqual(['feature-stopped: feature-control-retired'])
    },
  )

  it('reports no matching Feature without aborting or creating UW operations', async () => {
    const uwOperations = vi.fn(async () => {
      throw new Error('Unexpected UW operation creation')
    })
    const exec = vi.fn()
    const host = installed({ uwOperations }, exec)
    const abort = vi.fn()
    const notify = vi.fn()
    const ctx = { ...host.root, isIdle: () => false, abort, ui: { notify } }
    await host.commands.get('feature')?.handler('pause #12', ctx)
    expect(abort).not.toHaveBeenCalled()
    expect(uwOperations).not.toHaveBeenCalled()
    expect(exec).not.toHaveBeenCalled()
    expect(notify).toHaveBeenCalledExactlyOnceWith('feature-not-running: 12', 'info')
    expect(host.sent).toEqual([])
  })

  it.each([
    [false, 'feature-stopped: abandon-unconfirmed'],
    [true, 'feature-abandoned'],
  ] as const)('reports abandonment with publication confirmed=%s', async (confirmed, message) => {
    const continueFeature = vi.fn(async (_input: ContinueFeatureInput) => ({ kind: 'abandoned', confirmed }) as const)
    const host = installed({ featureWorkflow: workflow({ continueFeature }) })
    await host.commands.get('feature')?.handler('abandon #12', host.root)
    expect(continueFeature).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ control: 'abandon', reference: '12' }),
    )
    expect(host.sent).toEqual([message])
  })

  it('rejects an argv material decision at the /uw UI boundary before creating operations', async () => {
    let created = false
    const host = installed({
      uwOperations: async () => {
        created = true
        throw new Error('operations should not be created')
      },
    })
    await host.commands.get('uw')?.handler('accept-material acme/widgets#12 accept', host.root)
    expect(created).toBe(false)
    expect(host.sent).toEqual(['uw-stopped: uw-reference-invalid'])
  })

  it.each([
    [{ kind: 'operator-decision', reason: 'needs-scope' }, 'operator-decision:needs-scope'],
    [{ kind: 'blocked', reason: 'branch-mismatch' }, 'branch-mismatch'],
  ] as const)('stops %j without launching framing or native work', async (result, reason) => {
    const host = installed({ featureWorkflow: { continueFeature: async () => result } })
    await host.commands.get('feature')?.handler('#12', host.root)
    expect(host.sent).toEqual([`feature-stopped: ${reason}`])
  })
})

describe('installed correction lane', () => {
  it('keeps the composed commands and unregisters the native review and correction entry points', () => {
    const host = installed({})

    expect(host.commands.has('fix')).toBe(false)
    expect(host.commands.has('dev-review')).toBe(true)
    expect(host.commands.has('dev-fix')).toBe(true)
    expect([...host.tools].sort()).toEqual(['omp_build_prepare_checkout'])
  })

  it('registers the framing submit tool beside prepare-checkout only when OMP_BUILD_FRAMING is the literal 1', () => {
    const host = installed({ env: { OMP_BUILD_FRAMING: '1' } })

    expect([...host.tools].sort()).toEqual(['omp_build_framing_submit', 'omp_build_prepare_checkout'])
    expect(host.commands.has('dev-review')).toBe(true)
    expect(host.commands.has('dev-fix')).toBe(true)
    expect(host.commands.has('uw')).toBe(true)
    expect(installed({ env: { OMP_BUILD_FRAMING: 'true' } }).tools.has('omp_build_framing_submit')).toBe(false)
  })

  it('specifies a publish-only composed resume bound to the same review and PR head', () => {
    const skill = readFileSync(join(INSTALL_ROOT, 'skills', 'dev-fix', 'SKILL.md'), 'utf8')
    const resume = skill.split('**Composed resume:**')[1]?.split('\n')[0]
    expect(resume).toContain('git merge-base --is-ancestor <HEAD> <tip>')
    expect(resume).toContain('`Review-Id` and `Review-Updated-At` commit trailers match `REVIEW` exactly')
    expect(resume).toContain('skip planning, editing and committing')
    const publish = skill.split('## 4. Publish')[1] ?? ''
    expect(publish).toMatch(
      /head still `HEAD`[\s\S]*latest review comment by a writer still `REVIEW` with the same `updated_at`[\s\S]*--tip <tip> --from <HEAD> --pr <PR>/,
    )
  })
})
