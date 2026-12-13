import type { ExtensionAPI } from '@oh-my-pi/pi-coding-agent'
import { inspectIssue } from './github.ts'
import { resolveTarget } from './target.ts'

export default function devGates(pi: ExtensionAPI) {
  const parameters = pi.zod.object({ issue: pi.zod.string().trim().min(1) })
  pi.registerTool({
    name: 'inspect_issue',
    label: 'Inspect GitHub issue',
    description:
      'Read one GitHub issue, native dependencies, linked work and observation limits. Pass OWNER/REPO#N, a GitHub issue URL or #N in a checkout. Returns facts, not permission to act.',
    approval: 'read',
    loadMode: 'essential',
    parameters,
    async execute(_id, params, signal, _update, ctx) {
      const { issue } = parameters.parse(params)
      const target = await resolveTarget(issue, ctx.cwd, signal)
      const details = await inspectIssue(target, ctx.cwd, signal)
      return { content: [{ type: 'text', text: JSON.stringify(details) }], details }
    },
  })
}
