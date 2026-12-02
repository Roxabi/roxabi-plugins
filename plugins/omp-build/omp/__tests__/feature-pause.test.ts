import type { ExtensionCommandContext, ExtensionContext } from '@oh-my-pi/pi-coding-agent'
import { afterEach, expect, it, vi } from 'vitest'
import type { PreparedMaterialAcceptance } from '../../engine/workflow-spec-assessment.ts'
import * as continuationAdmission from '../../roxabi/feature-continuation-admission.ts'
import { fixtureUwOperations } from '../../testing/action-input-fixtures.ts'
import { createExtensionApiStub } from '../../testing/extension-api-stub.ts'
import { manualOperatorDialog, operatorRootContext } from '../../testing/operator-dialog-ui.ts'
import { consultableProtocolOptions } from '../../testing/protocol-retention.unit.ts'
import ompBuildExtension from '../index.ts'
import * as admission from '../omp-feature-admission.ts'

const uw = { repository: 'acme/widgets', target: 'acme/widgets#54' }
const approval: PreparedMaterialAcceptance = {
  digest: '8e6e37f6c1d14723bc8d8e4b5565d928',
  proposal: {
    format: 'omp-build-material-acceptance/2',
    operationId: 'accept-material-54',
    uw,
    mandate: { scope: uw, recordId: 'mandate-54', kind: 'mandate' },
    predecessor: { scope: uw, recordId: 'predecessor-54', kind: 'operator-control' },
    assessment: { scope: uw, recordId: 'assessment-54', kind: 'action-receipt' },
    classification: 'material',
    exactInputs: {} as PreparedMaterialAcceptance['proposal']['exactInputs'],
  },
}

function installed() {
  const dialog = manualOperatorDialog()
  const stop = new AbortController()
  const reports: string[] = []
  let idle = true
  let sessionId = 'feature-session'
  const origin = operatorRootContext('/repo/feature', consultableProtocolOptions())
  const ctx = {
    ...origin,
    hasUI: true,
    mode: 'tui',
    ui: { ...dialog.ui, notify: (message: string) => reports.push(message) },
    sessionManager: { ...origin.sessionManager, getSessionId: () => sessionId },
    isIdle: () => idle,
    abort: vi.fn(() => {
      stop.abort()
      idle = true
    }),
  } as unknown as ExtensionCommandContext
  const commands = new Map<string, (args: string, ctx: ExtensionCommandContext) => Promise<void>>()
  const events = new Map<string, Array<(event: never, ctx: ExtensionContext) => unknown>>()
  const sent: string[] = []
  const applied = vi.fn()
  const pi = createExtensionApiStub({
    on: (name, listener) => {
      const listeners = events.get(name) ?? []
      listeners.push(listener as never)
      events.set(name, listeners)
    },
    registerCommand: (name, command) => {
      commands.set(name, command.handler)
    },
    sendUserMessage: async (message) => {
      sent.push(String(message))
    },
    sendMessage: (message) => {
      reports.push(typeof message === 'string' ? message : String(message.content))
    },
  })
  ompBuildExtension(pi, {
    principalCwd: () => false,
    uwOperations: ({ operator }) => ({
      ...fixtureUwOperations(),
      acceptMaterial: async () => {
        const result = await operator.executeConfirmed(approval, async () => {
          applied()
          return { status: 'accepted', value: {} as never } as const
        })
        return result.status === 'confirmed' ? result.value : { status: 'refused', diagnostics: result.diagnostics }
      },
    }),
  })
  const emit = async (name: string, fields: Record<string, unknown> = {}) => {
    for (const listener of events.get(name) ?? []) await listener({ type: name, ...fields } as never, ctx)
  }
  const deliver = async (text: string) => {
    const message = { role: 'user', content: [{ type: 'text', text }], timestamp: 1 }
    await emit('message_start', { message })
    return message
  }
  return {
    applied,
    ctx,
    dialog,
    deliver,
    emit,
    reports,
    stop,
    invoke: (name: string, args: string) => {
      const command = commands.get(name)
      if (!command) throw new Error(`missing command: ${name}`)
      return command(args, ctx)
    },
    start: async (text = 'Unrelated turn') => {
      idle = false
      await emit('agent_start')
      return deliver(text)
    },
    dispatched: () => {
      const text = sent.at(-1)
      if (text === undefined) throw new Error('feature not dispatched')
      return text
    },
    changeSession: () => {
      sessionId = 'other-session'
    },
  }
}

function readyFeature(delivery: { pr?: number } = { pr: 54 }) {
  const scope = { repository: 'acme/widgets', target: 'acme/widgets#12' }
  const version = 'a'.repeat(64)
  const own: admission.FeatureReady['acceptedSpec']['own'] = {
    uw: scope,
    version,
    sourceAccepted: { scope, recordId: 'mandate-12', kind: 'mandate' },
  }
  return vi.spyOn(admission, 'admitFeature').mockResolvedValue({
    kind: 'ready',
    repository: 'acme/widgets',
    issue: 12,
    ...(delivery.pr === undefined ? {} : { pr: { number: delivery.pr, head: 'a'.repeat(40), state: 'OPEN' as const } }),
    mandate: 'mandate-12',
    base: 'main',
    branch: 'feat/12',
    worktree: '/repo/feature',
    acceptedSpec: {
      format: 'omp-build-spec-effective/2',
      resolution: 'resolved',
      own,
      versionVector: [own],
      spec: {
        format: 'omp-build-spec-content/1',
        version,
        criteria: [],
        invariants: [],
        exclusions: [],
        openQuestions: [],
        sections: { origin: '', context: '', change: '' },
      },
      inherited: { invariants: [], exclusions: [] },
    },
    acceptedBodySha256: version,
    liveIssueBodyDiffers: false,
  })
}

function boundPull(repository = 'acme/widgets', issue = 12, mandate = `mandate-${issue}`) {
  const scope = { repository, target: `${repository}#${issue}` }
  return { scope, mandate: { scope, recordId: mandate, kind: 'mandate' as const } }
}

afterEach(() => vi.restoreAllMocks())

it('leaves an unrelated pending /uw confirmation usable after /feature pause #999', async () => {
  const host = installed()
  const completion = host.invoke('uw', 'accept-material acme/widgets#54')
  const dialog = await host.dialog.nextMount()
  await host.invoke('feature', 'pause #999')
  expect(host.ctx.abort).not.toHaveBeenCalled()
  expect(host.reports).toContain('feature-not-running: 999')
  dialog.handleInput?.('c')
  await completion
  expect(host.applied).toHaveBeenCalledOnce()
})

it('does not abort an unrelated busy root even after the matching Feature was queued', async () => {
  const resolve = vi.spyOn(continuationAdmission, 'resolveFeatureRevocation')
  const admit = readyFeature()
  const host = installed()
  await host.start()
  await host.invoke('feature', '#12')
  expect(host.dispatched()).toContain('issue: 12')
  await host.invoke('feature', 'pause #12')
  expect(host.ctx.abort).not.toHaveBeenCalled()
  expect(resolve).not.toHaveBeenCalled()
  expect(admit).toHaveBeenCalledOnce()
  expect(host.reports.at(-1)).toBe('feature-not-running: 12')
  await host.deliver(host.dispatched())
  await host.invoke('feature', 'pause #12')
  expect(host.ctx.abort).toHaveBeenCalledOnce()
  expect(host.reports.at(-1)).toBe('feature-paused: session only')
})

it('pauses a delivered Feature by its issue without looking up a binding', async () => {
  readyFeature()
  const resolve = vi
    .spyOn(continuationAdmission, 'resolveFeatureRevocation')
    .mockResolvedValue({ kind: 'blocked', reason: 'binding-missing' })
  const host = installed()
  await host.invoke('feature', '#12')
  await host.start(host.dispatched())
  await host.invoke('feature', 'pause #999')
  await host.invoke('feature', 'pause other/widgets#12')
  expect(host.ctx.abort).not.toHaveBeenCalled()
  await host.invoke('feature', 'pause acme/widgets#12')
  expect(host.ctx.abort).toHaveBeenCalledOnce()
  expect(resolve).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ reference: '999' }))
  expect(host.reports.slice(-3)).toEqual([
    'feature-not-running: 999',
    'feature-not-running: other/widgets#12',
    'feature-paused: session only',
  ])
})

it.each([
  { ref: '#54', reference: '54', delivery: {}, when: 'opened after delivery started' },
  { ref: 'acme/widgets#54', reference: 'acme/widgets#54', delivery: {}, when: 'opened after delivery started' },
  { ref: '#54', reference: '54', delivery: { pr: 54 }, when: 'known at delivery' },
])('pauses by $ref when a PR $when is bound to the running mandate', async ({ ref, reference, delivery }) => {
  readyFeature(delivery)
  const host = installed()
  await host.invoke('feature', '#12')
  await host.start(host.dispatched())
  const resolve = vi.spyOn(continuationAdmission, 'resolveFeatureRevocation').mockResolvedValue(boundPull())

  await host.invoke('feature', `pause ${ref}`)

  expect(resolve).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ cwd: '/repo/feature', reference }))
  expect(host.ctx.abort).toHaveBeenCalledOnce()
  expect(host.reports.at(-1)).toBe('feature-paused: session only')
})

it.each([
  ['acme/widgets', 13],
  ['other/widgets', 12],
])('does not pause when the PR known at delivery is now bound to %s#%i', async (repository, issue) => {
  readyFeature()
  const host = installed()
  await host.invoke('feature', '#12')
  await host.start(host.dispatched())
  const resolve = vi
    .spyOn(continuationAdmission, 'resolveFeatureRevocation')
    .mockResolvedValue(boundPull(repository, issue))

  await host.invoke('feature', 'pause #54')

  expect(resolve).toHaveBeenCalledOnce()
  expect(host.ctx.abort).not.toHaveBeenCalled()
  expect(host.reports.at(-1)).toBe('feature-not-running: 54')
})

it.each([
  { binding: 'bound to another mandate', delivery: {}, recordId: 'other-mandate' },
  { binding: 'rebound to the successor mandate', delivery: { pr: 54 }, recordId: 'successor-mandate' },
])('does not pause by PR $binding on the same issue', async ({ delivery, recordId }) => {
  readyFeature(delivery)
  const resolve = vi.spyOn(continuationAdmission, 'resolveFeatureRevocation').mockResolvedValue(boundPull())
  const host = installed()
  await host.invoke('feature', '#12')
  await host.start(host.dispatched())
  resolve.mockResolvedValue(boundPull('acme/widgets', 12, recordId))

  await host.invoke('feature', 'pause #54')

  expect(resolve).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ reference: '54' }))
  expect(host.ctx.abort).not.toHaveBeenCalled()
  expect(host.reports.at(-1)).toBe('feature-not-running: 54')

  await host.invoke('feature', 'pause #12')
  expect(host.ctx.abort).toHaveBeenCalledOnce()
  expect(host.reports.at(-1)).toBe('feature-paused: session only')
})

it.each(['replacement run of the same UW', 'session change'])(
  'does not abort after a %s during PR lookup',
  async (change) => {
    readyFeature({})
    const host = installed()
    await host.invoke('feature', '#12')
    const message = await host.start(host.dispatched())
    const entered = Promise.withResolvers<void>()
    const binding = boundPull()
    const pending = Promise.withResolvers<typeof binding>()
    vi.spyOn(continuationAdmission, 'resolveFeatureRevocation').mockImplementation(() => {
      entered.resolve()
      return pending.promise
    })

    const pausing = host.invoke('feature', 'pause #54')
    await entered.promise
    if (change === 'session change') {
      host.changeSession()
    } else {
      await host.emit('agent_end', { messages: [message] })
      await host.invoke('feature', '#12')
      await host.start(host.dispatched())
    }
    pending.resolve(binding)
    await pausing

    expect(host.ctx.abort).not.toHaveBeenCalled()
    expect(host.reports.at(-1)).toBe('feature-not-running: 54')
  },
)

it('keeps a standalone UW confirmation when pausing a Feature cancels an earlier root stop callback', async () => {
  readyFeature()
  const host = installed()
  await host.invoke('feature', '#12')
  await host.start(host.dispatched())
  const completion = host.invoke('uw', 'accept-material acme/widgets#54')
  const dialog = await host.dialog.nextMount()
  await host.emit('session_stop', { signal: host.stop.signal, messages: [] })
  await host.invoke('feature', 'pause #12')
  expect(host.ctx.abort).toHaveBeenCalledOnce()
  dialog.handleInput?.('c')
  await completion
  expect(host.applied).toHaveBeenCalledOnce()
})

it('does not reuse ownership after the Feature ends or in another session', async () => {
  readyFeature()
  const resolve = vi.spyOn(continuationAdmission, 'resolveFeatureRevocation')
  const host = installed()
  await host.invoke('feature', '#12')
  const message = await host.start(host.dispatched())
  await host.emit('agent_end', { messages: [message] })
  await host.invoke('feature', 'pause #999')
  await host.invoke('feature', '#12')
  await host.start(host.dispatched())
  host.changeSession()
  await host.invoke('feature', 'pause #999')
  expect(host.ctx.abort).not.toHaveBeenCalled()
  expect(resolve).not.toHaveBeenCalled()
  expect(host.reports.filter((report) => report.startsWith('feature-'))).toEqual([
    'feature-not-running: 999',
    'feature-not-running: 999',
  ])
})
