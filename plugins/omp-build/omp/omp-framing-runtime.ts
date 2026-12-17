import { fileURLToPath } from 'node:url'
import type { ExtensionContext } from '@oh-my-pi/pi-coding-agent'
import { ompBuildFramingSubmitParametersJsonSchema } from '../dist/contracts.js'
import { defaultGh } from '../roxabi/feature-engine.ts'
import {
  type FeatureFramingControllerHost,
  FRAMING_SUBMIT_TOOL,
  type FramingController,
  type FramingOperator,
  type FramingSourceRequest,
} from '../roxabi/feature-framing-contract.ts'
import { createFeatureFramingController } from '../roxabi/feature-framing-controller.ts'
import type { TrustedHostPluginPin } from '../roxabi/plugin-pin-contract.ts'
import { createFramingProcedurePorts } from '../roxabi/uw-input-readers.ts'
import { defaultGit } from '../roxabi/workflow-checkout.ts'
import { resolveFeatureUw } from './host-uw-operations.ts'
import type { OmpBuildExtensionApi } from './omp-controller.ts'
import {
  claimFeatureFramingOwner,
  currentFeatureFraming,
  featureOperationInstanceId,
  featureUwOperationOrigin,
} from './omp-feature-composition.ts'
import { rootContext } from './omp-feature-session.ts'
import { createOperatorConfirmation, reopenOperatorConfirmation } from './omp-operator-confirmation.ts'
import { notifyOperator } from './omp-operator-confirmation-presenter.ts'
import type { UwOperationsFactory } from './omp-uw-command.ts'

/** Registered provenance of the one framing submit tool; the read-only admission gate requires it. */
export const FRAMING_SUBMIT_SOURCE_PATH = fileURLToPath(import.meta.url)
/** The sole genuine human surface for confirming a proposal or attesting a completed `/move`. */
export const FRAMING_SHORTCUT = 'ctrl+alt+u'
const FRAMING_STATUS = 'omp-build-framing'

export type FramingRuntimeOptions = {
  uwOperations?: UwOperationsFactory
  /** Trusted host composition and tests only; defaults are the installed GitHub, git and pin readers. */
  framing?: Partial<Pick<FeatureFramingControllerHost, 'gh' | 'git' | 'procedurePorts'>>
}

/**
 * The command operation that classified the source. `originalArgs` is the exact SDK command text for a
 * `/feature` entry; a post-framing continuation has none and keeps the classified source.
 */
export type FramingCommandBinding = Readonly<{
  ctx: ExtensionContext
  operator: FramingOperator
  originalArgs: string | null
  pluginPin?: TrustedHostPluginPin
}>

/** The one switch for framing: the literal `1`, read once when the extension is constructed. */
export const FRAMING_ENV = 'OMP_BUILD_FRAMING'
export const framingEnabledIn = (env: Readonly<Record<string, string | undefined>>): boolean => env[FRAMING_ENV] === '1'
/** The stop shown when a source classifies into framing while the switch is off. */
export const FRAMING_DISABLED_MESSAGE = `feature-stopped: framing-disabled: framing is off in this OMP session. Restart OMP with ${FRAMING_ENV}=1 to frame this source.`

export type FeatureFramingRuntime = Readonly<{
  /** Captured at construction; when false no framing tool, controller or context projection exists. */
  enabled: boolean
  /** Root's `FeatureCommandHost.startFraming` for one bound command operation. */
  start(
    binding: FramingCommandBinding,
    source: FramingSourceRequest,
    onHandoff: (isCurrent: () => boolean) => void,
  ): Promise<void>
}>

/** The bound operation must still own the slot, from the same root session and agent it captured. */
function currentBinding(pi: OmpBuildExtensionApi, binding: FramingCommandBinding): boolean {
  const { ctx, operator } = binding
  if (!rootContext(ctx)) return false
  const origin = featureUwOperationOrigin(pi, operator)
  return origin !== null && origin.agentId === ctx.agent.id && origin.sessionId === ctx.sessionManager.getSessionId()
}

/**
 * Framing off: the submit tool, controller and context projection are never installed. The shared shortcut
 * still reopens held non-framing confirmations.
 */
function installDisabledFramingRuntime(pi: OmpBuildExtensionApi): FeatureFramingRuntime {
  pi.registerShortcut(FRAMING_SHORTCUT, {
    description: 'Reopen a held omp-build confirmation',
    handler: async (ctx) => {
      if (!rootContext(ctx) || !ctx.hasUI || ctx.mode !== 'tui') return
      if (reopenOperatorConfirmation(ctx) !== 'none') return
      notifyOperator(ctx, "Ctrl+Alt+U : aucune confirmation disponible ici. Le raccourci n'a rien approuvé.")
    },
  })
  return Object.freeze({
    enabled: false,
    async start() {
      throw new Error('framing-disabled')
    },
  })
}

/**
 * One framing controller per extension instance, bound to the one owner slot. Registers the read-only
 * submit tool, the context projection and the human shortcut; returns Root's `startFraming` port.
 */
export function installFeatureFramingRuntime(
  pi: OmpBuildExtensionApi,
  options: FramingRuntimeOptions,
  continueFeature: FeatureFramingControllerHost['continueFeature'],
  enabled: boolean,
): FeatureFramingRuntime {
  if (!enabled) return installDisabledFramingRuntime(pi)
  let statusContext: ExtensionContext | null = null
  const gh = options.framing?.gh ?? defaultGh()
  const git = options.framing?.git ?? defaultGit()
  const procedurePorts: FeatureFramingControllerHost['procedurePorts'] =
    options.framing?.procedurePorts ?? (({ cwd, pluginPin }) => createFramingProcedurePorts({ cwd, gh, pluginPin }))
  const controller: FramingController = createFeatureFramingController({
    owner: {
      extensionInstanceId: featureOperationInstanceId(pi),
      claim: (revoke) => claimFeatureFramingOwner(pi, controller, revoke),
    },
    sendUserMessage: (content, sendOptions) => pi.sendUserMessage(content, sendOptions),
    status: (message, instructions) => {
      const ui = statusContext?.ui
      ui?.setStatus?.(FRAMING_STATUS, message)
      const phase = controller.view()?.phase.kind
      if (instructions || (phase !== 'proposal-ready' && phase !== 'awaiting-human-move')) {
        ui?.setWidget?.(FRAMING_STATUS, instructions)
      }
    },
    procedurePorts,
    operator: (ctx) => createOperatorConfirmation(ctx, { escape: 'defer' }),
    uw: ({ ctx, operator }) => resolveFeatureUw(ctx, operator, options.uwOperations),
    gh,
    git,
    continueFeature,
  })
  const governed = (ctx: ExtensionContext): boolean =>
    rootContext(ctx) && currentFeatureFraming(pi) === controller && controller.governs(ctx)

  pi.registerTool({
    name: FRAMING_SUBMIT_TOOL,
    label: 'Submit framing form',
    description:
      'Submit one read-only form for the active omp-build framing interview, with the supply token from the latest framing procedure. It never writes, confirms, moves or delivers; only the operator confirms a staged proposal.',
    parameters: ompBuildFramingSubmitParametersJsonSchema,
    approval: 'read',
    // Top-level: the read-only gate denies `write`, so an `xd://` device mount would be unreachable.
    loadMode: 'essential',
    sourcePath: FRAMING_SUBMIT_SOURCE_PATH,
    async execute(toolCallId, params, signal, _onUpdate, ctx) {
      if (signal === undefined || !governed(ctx))
        throw new Error('framing-submit-unavailable: no framing interview is governed by this root session')
      const result = await controller.submit(params, { ctx, toolCallId, signal })
      return { content: [{ type: 'text', text: JSON.stringify(result) }] }
    },
  })

  pi.on('context', async (event, ctx) => {
    if (!governed(ctx)) return undefined
    return controller.project(event, ctx)
  })

  pi.registerShortcut(FRAMING_SHORTCUT, {
    description: 'Reopen a held omp-build confirmation, or review the staged framing proposal',
    handler: async (ctx) => {
      if (!rootContext(ctx) || !ctx.hasUI || ctx.mode !== 'tui') return
      const feedback = reopenOperatorConfirmation(ctx)
      if (feedback !== 'none') {
        if (feedback !== 'applying-after-stop') return
        const view = controller.view()
        if (view === null || view.revoked || !governed(ctx)) return
      }
      statusContext = ctx
      notifyOperator(
        ctx,
        controller.view() === null
          ? "Ctrl+Alt+U : aucune confirmation disponible ici. Le raccourci n'a rien approuvé."
          : 'Ctrl+Alt+U reçu. Vérification du cadrage en cours ; aucune approbation automatique.',
      )
      await controller.act(ctx)
    },
  })

  return Object.freeze({
    enabled: true,
    async start(
      binding: FramingCommandBinding,
      source: FramingSourceRequest,
      onHandoff: (isCurrent: () => boolean) => void,
    ) {
      // A stale or late callback from a replaced command never begins framing.
      if (!currentBinding(pi, binding)) return
      const accepted: FramingSourceRequest =
        source.kind === 'free-text' && binding.originalArgs !== null
          ? { kind: 'free-text', acceptedArgs: binding.originalArgs }
          : source
      statusContext = binding.ctx
      const lease = controller.begin(accepted, binding.ctx, binding.pluginPin)
      onHandoff(
        () =>
          currentFeatureFraming(pi) === controller &&
          controller.view()?.generation === lease.generation &&
          controller.governs(binding.ctx),
      )
      await controller.start(lease)
    },
  })
}
