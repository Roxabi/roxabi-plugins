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
      'Read GitHub issue facts, not execution history or readiness. workEvidence classifies references only: linked, lead or unknown. Unlinked work and unreported runs are outside this lookup. Pass OWNER/REPO#N, a GitHub issue URL or #N in a checkout. For epic changes, pass observation to inspect_delta.',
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
    viaChecks: pi.zod
      .object({
        run: pi.zod.array(id),
        rows: pi.zod.array(pi.zod.object({ id, covers: pi.zod.array(id).min(1) })),
      })
      .optional(),
    ambiguousJoint: pi.zod.array(id).optional(),
    scenario: pi.zod
      .object({
        target: id.nullable(),
        inputs: id.nullable(),
        observations: pi.zod.array(pi.zod.object({ id, source: id.nullable() })),
      })
      .optional(),
    jointChecks: pi.zod
      .array(
        pi.zod.object({
          id,
          criterion: id,
          source: id.nullable(),
          rule: id.nullable(),
          method: id.nullable(),
          observes: pi.zod.array(id).min(1),
          expected: id.nullable(),
          contrast: pi.zod.object({ rule: id, expected: id }).nullable(),
          unresolved: pi.zod.array(id),
        }),
      )
      .optional(),
  })
  pi.registerTool({
    name: 'inspect_slices',
    label: 'Inspect active epic slices',
    description:
      'Audit a draft literally: viaChecks (run of check IDs and rows mapping them to criteria) or joint (criterion IDs, [] if none), optionally ambiguousJoint. Proposal: scenario (target, inputs, observations with source or null) and jointChecks. Give each independent property a unique check id, its criterion, only its own observations, method and contrasting predictions. Separate output checks from checks of reasons. Returns checks by ID, criterion coverage and required evidence, not run history.',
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
      // Follow-ups reuse this tool even when the skill was read on an earlier turn.
      const opening = [
        `**[reference] · [target] · Proposed changes: ${details.changes.length} · Withheld slices: ${details.withheld.length}**`,
        '**Plan** [copy checks, joint, missingJoint and uncovered from the proposal as JSON]',
        '**Evidence for [target]** [copy the proposed evidence JSON]',
      ].join('\n')
      return {
        content: [
          { type: 'text', text: JSON.stringify(details) },
          {
            type: 'text',
            text: `Start with these fields, without intervening prose:\n${opening}\nList primary reports by source, build and check. A skip applies only to its recorded build. Go straight to changes. The Plan JSON answers what remains open; explain gaps only beside incomplete checks or decisions. A linked PR needs a next proof, not a verdict about past runs.`,
          },
        ],
        details,
      }
    },
  })
}
