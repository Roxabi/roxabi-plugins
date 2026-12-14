import type { ExtensionAPI } from '@oh-my-pi/pi-coding-agent'
import { renderComparison } from './comparison.ts'
import { inspectDelta } from './delta.ts'
import { inspectIssue } from './github.ts'
import { planningReports, renderHandoff, renderProposal } from './planning.ts'
import { inspectSlices } from './slices.ts'
import { resolveTarget } from './target.ts'

// Only an explicit report opts in. The session leaf binds delivery to the adjacent
// completion; no state survives a new request, an error or another tool result.
function registerReportReply(pi: ExtensionAPI) {
  pi.on('assistant_message', ({ message }, ctx) => {
    if (message.stopReason !== 'stop' || message.content.some((part) => part.type === 'toolCall')) return
    const leaf = ctx.sessionManager.getLeafEntry()
    if (leaf?.type !== 'message') return
    const result = leaf.message
    if (result.role !== 'toolResult' || result.isError) return
    const data = result.details
    if (!data || typeof data !== 'object') return
    let text: unknown
    if (result.toolName === 'inspect_delta' && 'comparison' in data) text = data.comparison
    if (result.toolName === 'inspect_slices' && 'proposal' in data) text = data.proposal
    if (result.toolName === 'inspect_issue' && 'handoff' in data) text = data.handoff
    if (typeof text !== 'string' || !text) return
    return { content: [...message.content.filter((part) => part.type !== 'text'), { type: 'text', text }] }
  })
}

function deliver(text: string, details: object) {
  return {
    content: [
      { type: 'text' as const, text },
      {
        type: 'text' as const,
        text: 'If observations need correction, refresh and recompute. Otherwise finish with the reference alone. OMP delivers the report above as the final reply.',
      },
    ],
    details,
  }
}

export default function devGates(pi: ExtensionAPI) {
  const { id, suppliedRecords, decisions, handoff, proposal } = planningReports(pi.zod)
  const parameters = pi.zod.object({ issue: id, report: handoff.optional() })
  pi.registerTool({
    name: 'inspect_issue',
    label: 'Inspect GitHub issue',
    description:
      'Read issue facts by OWNER/REPO#N, issue URL or #N in a checkout. workEvidence classifies references, not all work. Omit report for facts. For a design-loop handoff call again with report and the exact observation; the refreshed handoff becomes the next final reply. For epic changes pass observation to inspect_delta instead.',
    approval: 'read',
    loadMode: 'essential',
    parameters,
    async execute(_id, params, signal, _update, ctx) {
      const { issue, report } = parameters.parse(params)
      const target = await resolveTarget(issue, ctx.cwd, signal)
      const details = await inspectIssue(target, ctx.cwd, signal)
      if (report) {
        const text = renderHandoff(details, report)
        return deliver(text, { ...details, handoff: text })
      }
      return { content: [{ type: 'text', text: JSON.stringify(details) }], details }
    },
  })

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
    slices: pi.zod.array(pi.zod.object({ ...slice, covers: pi.zod.array(id), outcome: id.optional() })),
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
    decisions: decisions.optional(),
    report: proposal.optional(),
  })
  pi.registerTool({
    name: 'inspect_slices',
    label: 'Inspect active epic slices',
    description:
      'For every proposed plan or revision send scenario, jointChecks and top-level decisions, even for data only. Link each open or deferred choice to every affected criterion; use [] when settled. Separate output checks from reasons. Give each property its own check ID, observations and contrasting predictions. For direct delivery as the next final answer add report and an outcome on every slice, even a single S1. For roadmaps add report.epics. Audit a declaration with viaChecks or joint, optionally ambiguousJoint, instead of a proposal.',
    approval: 'read',
    loadMode: 'essential',
    parameters: sliceParameters,
    async execute(_id, params) {
      const input = sliceParameters.parse(params)
      const details = inspectSlices(input)
      if (input.report) {
        if (details.jointBasis !== 'proposed' || !input.scenario || !input.jointChecks) {
          throw new Error('Provide scenario and jointChecks for a proposal report, not a declaration.')
        }
        const text = renderProposal(details, input.report, input.slices, input.jointChecks)
        return deliver(text, { ...details, proposal: text })
      }
      return { content: [{ type: 'text', text: JSON.stringify(details) }], details }
    },
  })

  registerReportReply(pi)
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
        decisions,
        recordUrls: pi.zod.array(id),
        suppliedRecords: suppliedRecords.optional(),
      })
      .optional(),
  })
  pi.registerTool({
    name: 'inspect_delta',
    label: 'Check proposed epic changes',
    description:
      'Recheck inspect_issue observations for epic, slice.match and other nonmatches. Omit match for new work. Only unresolved tracker candidates can hold creations, not local names. Omit report for data only. For direct delivery include report and each slice’s covers and outcome. Link each open or deferred decision to affected current criteria, not the draft audit. Select exact inspect_issue comment or issue URLs in recordUrls for verbatim run evidence. Only separately provided primary records go in suppliedRecords.',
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
        decisions: report.decisions,
        slices,
      })
      if (plan.jointBasis !== 'proposed') throw new Error('A comparison requires a proposed proof.')
      const { delta, verified } = await inspectDelta(input, ctx.cwd, signal, { includeLocal: true })
      const comparison = renderComparison({ ...input, slices, report }, plan, delta, verified, declaration)
      return deliver(comparison, { ...delta, declaration, plan, comparison })
    },
  })
}
