import { createExtensionApiStub } from '../../testing/extension-api-stub'
import { consultableAgentRoot, consultableProtocolOptions } from '../../testing/protocol-retention.unit.ts'
import ompBuildExtension from '../index'
import type { OmpBuildExtensionOptions } from '../omp-commands'

function featureCommandRoot() {
  const root = {
    ...consultableAgentRoot(),
    cwd: '/repo/feature',
    model: { contextWindow: 128_000 },
    isIdle: () => true,
  }
  root.localProtocolOptions = consultableProtocolOptions()
  Object.assign(root.sessionManager, {
    getArtifactsDir: root.localProtocolOptions.getArtifactsDir,
    getCwd: () => root.cwd,
  })
  return root
}

export function installed(
  options: OmpBuildExtensionOptions,
  exec?: (
    command: string,
    args: string[],
    options?: { cwd?: string; signal?: AbortSignal },
  ) => Promise<{ code: number; killed: boolean; stdout: string; stderr: string }>,
) {
  const root = featureCommandRoot()
  type Command = { handler: (args: string, ctx: typeof root) => Promise<void> }
  const sent: string[] = []
  const commands = new Map<string, Command>()
  const tools = new Set<string>()
  const pi = createExtensionApiStub({
    registerCommand: (name, command) => {
      commands.set(name, command as Command)
    },
    registerTool: (tool) => {
      tools.add(tool.name)
    },
    sendUserMessage: async (content) => {
      sent.push(String(content))
    },
    sendMessage: (message) => {
      sent.push(typeof message === 'string' ? message : String(message?.content ?? message))
    },
    ...(exec === undefined ? {} : { exec }),
  })
  // Framing is opt-in from the environment; tests never inherit an ambient OMP_BUILD_FRAMING.
  ompBuildExtension(pi, { principalCwd: () => false, env: {}, ...options })
  return { root, sent, commands, tools }
}
