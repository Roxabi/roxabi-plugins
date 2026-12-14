import type { ExtensionAPI } from '@oh-my-pi/pi-coding-agent'
import { renderComparison } from './comparison.ts'
import { inspectDelta } from './delta.ts'
import { inspectIssue } from './github.ts'
import { inspectSlices } from './slices.ts'
import { resolveTarget } from './target.ts'

// Only the report form opts into direct delivery, and only for the adjacent final reply.
// Any intervening message (including a new request or tool result) breaks the association.
function registerComparisonReply(pi: ExtensionAPI) {
  pi.on('assistant_message', ({ message }, ctx) => {
    if (message.stopReason !== 'stop') return
    const leaf = ctx.sessionManager.getLeafEntry()
    if (leaf?.type !== 'message') return
    const result = leaf.message
    if (result.role !== 'toolResult' || result.toolName !== 'inspect_delta' || result.isError) return
    const data = result.details
    if (!data || typeof data !== 'object' || !('comparison' in data) || typeof data.comparison !== 'string') return
    if (message.content.some((part) => part.type === 'toolCall')) return
    const comparison = data.comparison
    const first = message.content.find((part) => part.type === 'text')
    return {
      content: message.content.map((part) =>
        part.type === 'text' ? { ...part, text: part === first ? comparison : '' } : part,
      ),
    }
  })
}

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
  const criteria = pi.zod.array(id).min(1)
  const scenario = pi.zod.object({
    target: id.nullable(),
    inputs: id.nullable(),
    observations: pi.zod.array(pi.zod.object({ id, source: id.nullable() })),
  })
  const jointChecks = pi.zod.array(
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
  const draftFields = {
    slices: pi.zod.array(pi.zod.object({ ...slice, covers: pi.zod.array(id) })),
    joint: pi.zod.array(id).optional(),
    viaChecks: pi.zod
      .object({
        run: pi.zod.array(id),
        rows: pi.zod.array(pi.zod.object({ id, covers: pi.zod.array(id).min(1) })),
      })
      .optional(),
    ambiguousJoint: pi.zod.array(id).optional(),
  }
  const sliceParameters = pi.zod.object({
    criteria,
    ...draftFields,
    scenario: scenario.optional(),
    jointChecks: jointChecks.optional(),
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

  registerComparisonReply(pi)
  const deltaParameters = pi.zod.object({
    epic: id,
    slices: pi.zod
      .array(
        pi.zod.object({ ...slice, match: id.optional(), covers: pi.zod.array(id).optional(), outcome: id.optional() }),
      )
      .min(1),
    other: pi.zod.array(id).optional(),
    unresolved: pi.zod.array(id).optional(),
    report: pi.zod
      .object({
        reference: id,
        criteria,
        declaration: pi.zod.object(draftFields).nullable(),
        scenario,
        jointChecks,
        nonmatches: pi.zod.array(pi.zod.object({ issue: id, distinctScope: id })),
        decisions: pi.zod.array(id),
        recordUrls: pi.zod.array(id),
        suppliedRecords: pi.zod.array(pi.zod.string().regex(/\S/)).optional(),
      })
      .optional(),
  })
  pi.registerTool({
    name: 'inspect_delta',
    label: 'Check proposed epic changes',
    description:
      'Recheck inspect_issue observations for epic, slice.match and other nonmatches. Omit match for new work. Only unresolved tracker candidates can hold creations, not local names. Omit report for data only. For direct delivery as the next final answer, include report and each slice’s covers and outcome. Select exact inspect_issue comment or issue URLs in recordUrls for verbatim run evidence. Only separately provided primary records go in suppliedRecords.',
    approval: 'read',
    loadMode: 'essential',
    parameters: deltaParameters,
    async execute(_id, params, signal, _update, ctx) {
      const input = deltaParameters.parse(params)
      const { report, slices } = input
      if (!report) {
        const { delta } = await inspectDelta(input, ctx.cwd, signal)
        return { content: [{ type: 'text', text: JSON.stringify(delta) }], details: delta }
      }

      if (!slices.every((s): s is typeof s & { covers: string[]; outcome: string } => !!s.covers && !!s.outcome)) {
        throw new Error('Provide covers and outcome on every comparison slice.')
      }
      const declaration = report.declaration && inspectSlices({ criteria: report.criteria, ...report.declaration })
      const plan = inspectSlices({
        criteria: report.criteria,
        scenario: report.scenario,
        jointChecks: report.jointChecks,
        slices,
      })
      if (plan.jointBasis !== 'proposed') throw new Error('A comparison requires a proposed proof.')
      const { delta, verified } = await inspectDelta(input, ctx.cwd, signal, { includeLocal: true })
      const comparison = renderComparison({ ...input, slices, report }, plan, delta, verified, declaration)
      return {
        content: [
          { type: 'text', text: comparison },
          {
            type: 'text',
            text: 'If observations need correction, refresh and recompute. Otherwise finish with the proposal reference alone. OMP delivers the comparison above as the final reply.',
          },
        ],
        details: { ...delta, declaration, plan, comparison },
      }
    },
  })
}
