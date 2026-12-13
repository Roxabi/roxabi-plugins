import type { ExtensionAPI } from '@oh-my-pi/pi-coding-agent'
import { inspectIssue } from './github.ts'
import { inspectSlices } from './slices.ts'
import { resolveTarget } from './target.ts'

export default function devGates(pi: ExtensionAPI) {
  const parameters = pi.zod.object({ issue: pi.zod.string().trim().min(1) })
  pi.registerTool({
    name: 'inspect_issue',
    label: 'Inspect GitHub issue',
    description:
      'Read one GitHub issue, native children, blockers and dependents, linked work, cross-references and read limits. Inspect related URLs separately for scope and evidence. Pass OWNER/REPO#N, a GitHub issue URL or #N in a checkout. Facts only.',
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

  const id = pi.zod.string().trim().min(1)
  const sliceParameters = pi.zod.object({
    criteria: pi.zod.array(id).min(1),
    slices: pi.zod.array(
      pi.zod.object({
        id,
        covers: pi.zod.array(id),
        blockedBy: pi.zod.array(id),
      }),
    ),
    joint: pi.zod.array(id).optional(),
    jointChecks: pi.zod
      .array(
        pi.zod.object({
          criterion: id,
          source: id.nullable(),
          rule: id.nullable(),
          expected: id.nullable(),
          unresolved: pi.zod.array(id),
        }),
      )
      .optional(),
  })
  pi.registerTool({
    name: 'inspect_slices',
    label: 'Inspect active epic slices',
    description:
      'Inspect active-epic coverage and blockers. Supply exactly one: jointChecks for a proposed witness (source, rule, independent expectation, unresolved assumptions), or joint IDs to audit an existing declaration. Not proof of execution or approval.',
    approval: 'read',
    loadMode: 'essential',
    parameters: sliceParameters,
    async execute(_id, params) {
      const details = inspectSlices(sliceParameters.parse(params))
      return { content: [{ type: 'text', text: JSON.stringify(details) }], details }
    },
  })
}
