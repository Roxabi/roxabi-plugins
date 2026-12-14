import type { ExtensionAPI } from '@oh-my-pi/pi-coding-agent'
import { inspectDelta } from './delta.ts'
import { inspectIssue } from './github.ts'
import { inspectSlices } from './slices.ts'
import { resolveTarget } from './target.ts'

export default function devGates(pi: ExtensionAPI) {
  const parameters = pi.zod.object({ issue: pi.zod.string().trim().min(1) })
  pi.registerTool({
    name: 'inspect_issue',
    label: 'Inspect GitHub issue',
    description:
      'Read one GitHub issue, native children, blockers and dependents, linked work, references and limits. Pass OWNER/REPO#N, a GitHub issue URL or #N in a checkout. For epic changes, pass the returned observation to inspect_delta.',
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
  const slice = { id, blockedBy: pi.zod.array(id) }
  const sliceParameters = pi.zod.object({
    criteria: pi.zod.array(id).min(1),
    slices: pi.zod.array(pi.zod.object({ ...slice, covers: pi.zod.array(id) })),
    joint: pi.zod.array(id).optional(),
    ambiguousJoint: pi.zod.array(id).optional(),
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
      'Check an epic plan, not tracker changes. Draft: pass joint (criterion IDs traced from one run, [] if none) and optionally ambiguousJoint (uncertain IDs). Proposal: pass only jointChecks for coverage (source, rule, expectation, unresolved facts). Returned joint IDs describe a plan, not execution.',
    approval: 'read',
    loadMode: 'essential',
    parameters: sliceParameters,
    async execute(_id, params) {
      const details = inspectSlices(sliceParameters.parse(params))
      return { content: [{ type: 'text', text: JSON.stringify(details) }], details }
    },
  })

  const deltaParameters = pi.zod.object({
    epic: id,
    slices: pi.zod.array(pi.zod.object({ ...slice, match: id.optional() })).min(1),
    other: pi.zod.array(id).optional(),
    unresolved: pi.zod.array(id).optional(),
  })
  pi.registerTool({
    name: 'inspect_delta',
    label: 'Check proposed epic changes',
    description:
      'Before proposing tracker changes, recheck native evidence. Use exact inspect_issue observation strings for epic, each matched slice.match and other (verified nonmatches). Omit match for a missing result. blockedBy uses slice IDs. Report only returned changes; gaps are not proposed writes.',
    approval: 'read',
    loadMode: 'essential',
    parameters: deltaParameters,
    async execute(_id, params, signal, _update, ctx) {
      const details = await inspectDelta(deltaParameters.parse(params), ctx.cwd, signal)
      return { content: [{ type: 'text', text: JSON.stringify(details) }], details }
    },
  })
}
