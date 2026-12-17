import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { bindHostPluginPin } from './host-plugin-pin.ts'
import { hostUwFactory } from './host-uw-operations.ts'
import { INSTALL_ROOT } from './install-root'
import type { OmpBuildExtensionApi } from './omp-controller'
import { continueFramedFeature, type FeatureCommandOptions, runFeatureCommand } from './omp-feature-command.ts'
import { installFeatureUwOperationLifecycle } from './omp-feature-composition.ts'
import { type FramingRuntimeOptions, framingEnabledIn, installFeatureFramingRuntime } from './omp-framing-runtime.ts'
import { registerSkillCommand } from './omp-skill-command-runtime.ts'
import { SKILL_COMMANDS } from './omp-skill-commands.ts'
import { registerUwCommand } from './omp-uw-command.ts'
import { registerPrepareCheckoutTool } from './prepare-checkout-tool.ts'
import { registerToolingPinCommand } from './tooling-pin-command.ts'

export type OmpBuildExtensionOptions = FeatureCommandOptions & {
  exists?: (path: string) => boolean
  installRoot?: string
  framing?: FramingRuntimeOptions['framing']
  /** Environment captured once at construction; defaults to `process.env`. */
  env?: Readonly<Record<string, string | undefined>>
}

/** Returns whether framing is enabled, as captured from the environment once for this extension instance. */
export function registerOmpCommandsAndTools(pi: OmpBuildExtensionApi, options: OmpBuildExtensionOptions): boolean {
  bindHostPluginPin(pi, options.pluginPin)
  const installRoot = options.installRoot ?? INSTALL_ROOT
  const skillsDir = join(installRoot, 'skills')
  const exists = options.exists ?? existsSync
  installFeatureUwOperationLifecycle(pi)
  // The controller calls `continueFeature` only after a later human attestation.
  const framing = installFeatureFramingRuntime(
    pi,
    options,
    (input) => continueFramedFeature(features, input),
    framingEnabledIn(options.env ?? process.env),
  )
  const framingEnabled = framing.enabled
  const features = { pi, options, framing, installRoot, skillsDir, exists }
  registerPrepareCheckoutTool(pi)
  registerUwCommand(pi, options.uwOperations ?? hostUwFactory())
  registerToolingPinCommand(pi)

  for (const { name, skill = name, description, requires } of SKILL_COMMANDS) {
    if (name === 'feature') {
      pi.registerCommand(name, {
        description,
        handler: (args, ctx) => runFeatureCommand(args, ctx, features),
      })
      continue
    }
    registerSkillCommand(pi, name, skill, description, requires, installRoot, skillsDir, exists)
  }
  return framingEnabled
}
