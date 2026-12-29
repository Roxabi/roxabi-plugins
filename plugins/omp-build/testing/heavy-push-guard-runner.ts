// Bun runner: the shell parser is a Bun-only native addon, so Vitest (Node) cannot load it.
// Reads [{ command, cwd, env }] on stdin and prints the interceptor's verdict for each.
import type { ExtensionAPI } from '@oh-my-pi/pi-coding-agent'
import ompBuildExtension from '../omp/index'
import { createExtensionApiStub } from './extension-api-stub'

type Verdict = { block?: boolean; reason?: string } | undefined
type Handler = (event: { toolName: string; input: Record<string, unknown> }, ctx: { cwd: string }) => Promise<Verdict>

const handlers: Handler[] = []
ompBuildExtension(
  createExtensionApiStub({
    on: ((event: string, handler: unknown) => {
      if (event === 'tool_call') handlers.push(handler as Handler)
    }) as ExtensionAPI['on'],
  }),
)
const cases: { command: string; cwd: string; env: Record<string, string> }[] = await Bun.stdin.json()
const verdicts: (string | null)[] = []
for (const { command, cwd, env } of cases) {
  const previous = { ...process.env }
  Object.assign(process.env, env)
  const verdict = await handlers[0]?.({ toolName: 'bash', input: { command } }, { cwd })
  verdicts.push(verdict?.block ? (verdict.reason ?? '') : null)
  for (const name of Object.keys(env)) {
    if (previous[name] === undefined) delete process.env[name]
    else process.env[name] = previous[name]
  }
}
console.log(JSON.stringify(verdicts))
