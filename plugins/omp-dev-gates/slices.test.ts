import * as zod from '@oh-my-pi/omptype/zod'
import { describe, expect, it } from 'vitest'
import devGates from './index.ts'

type Tool = {
  name: string
  execute(id: string, params: unknown): Promise<{ details: unknown; content: { text: string }[] }>
}

const tools: Record<string, Tool> = {}
devGates({
  zod,
  registerTool(tool: Tool) {
    tools[tool.name] = tool
  },
} as unknown as Parameters<typeof devGates>[0])

async function inspect(draft: unknown) {
  const result = await tools.inspect_slices.execute('test', draft)
  expect(JSON.parse(result.content[0].text)).toEqual(result.details)
  return result.details
}

function invoiceDraft() {
  return {
    criteria: ['date-filter', 'amount-fidelity', 'summary'],
    slices: [
      { id: 'Date', covers: ['date-filter'], blockedBy: [] },
      { id: 'Amount', covers: ['amount-fidelity'], blockedBy: [] },
      { id: 'Summary', covers: ['summary'], blockedBy: ['Date', 'Amount'] },
    ],
    joint: ['date-filter', 'amount-fidelity', 'summary'],
  }
}

describe('inspect_slices', () => {
  it('identifies the independent inputs to the summary', async () => {
    expect(await inspect(invoiceDraft())).toEqual({
      initial: ['Date', 'Amount'],
      uncovered: [],
      joint: ['date-filter', 'amount-fidelity', 'summary'],
      ambiguousJoint: [],
      missingJoint: [],
      jointBasis: 'declared',
      untraced: [],
      cycle: null,
    })
  })

  it('keeps slice coverage separate from the joint check across revisions', async () => {
    const draft = invoiceDraft()
    draft.slices[0].covers = []
    expect(await inspect(draft)).toMatchObject({
      uncovered: ['date-filter'],
      untraced: ['Date'],
      missingJoint: [],
    })
    draft.slices[0].covers = ['date-filter']
    draft.joint.shift()
    expect(await inspect(draft)).toMatchObject({
      uncovered: [],
      untraced: [],
      joint: ['amount-fidelity', 'summary'],
      ambiguousJoint: [],
      missingJoint: ['date-filter'],
    })
  })

  it('reports all parent criteria as uncovered after the last slice is removed', async () => {
    const criteria = ['date-filter', 'amount-fidelity']
    expect(await inspect({ criteria, slices: [], joint: criteria })).toEqual({
      initial: [],
      uncovered: criteria,
      joint: criteria,
      ambiguousJoint: [],
      missingJoint: [],
      jointBasis: 'declared',
      untraced: [],
      cycle: null,
    })
  })

  const weekly = {
    criterion: 'summary',
    source: 'Finance: sum selected cents per UTC week starting Monday',
    rule: 'Add selected amounts by Monday week, including two Sunday sales and one on Monday',
    expected: 'Sunday: 100 + 50 in one week; Monday: 20 in the next, not 170 combined',
    unresolved: [],
  }
  const plan = {
    criteria: ['summary'],
    slices: [{ id: 'Weekly', covers: ['summary'], blockedBy: [] }],
  }
  const proposed = (...jointChecks: unknown[]) => inspect({ ...plan, jointChecks })

  it('does not count a conditional total as a joint check even with a complete-looking example', async () => {
    const gap = { uncovered: [], jointBasis: 'proposed', joint: [], ambiguousJoint: [], missingJoint: ['summary'] }
    const measure = { ...weekly, source: 'Weekly figure, Monday UTC', unresolved: ['Which measure?'] }
    const calendar = { ...weekly, source: 'Sum each week', unresolved: ['Which week boundary?'] }
    expect(await proposed(measure)).toMatchObject(gap)
    expect(await proposed(calendar)).toMatchObject(gap)
    expect(await proposed(weekly)).toMatchObject({
      jointBasis: 'proposed',
      joint: ['summary'],
      ambiguousJoint: [],
      missingJoint: [],
    })
    expect(await proposed()).toMatchObject(gap)
  })

  it('keeps unsourced or incomplete expectations out of the joint witness', async () => {
    for (const field of ['source', 'rule', 'expected']) {
      expect(await proposed({ ...weekly, [field]: null })).toMatchObject({
        joint: [],
        ambiguousJoint: [],
        missingJoint: ['summary'],
      })
      await expect(proposed({ ...weekly, [field]: '  ' })).rejects.toThrow()
    }
    await expect(proposed({ ...weekly, unresolved: undefined })).rejects.toThrow()
  })

  it('rejects unknown, duplicate or mixed joint checks instead of masking a gap', async () => {
    await expect(proposed({ ...weekly, criterion: 'archive' })).rejects.toThrow(/joint.*archive/)
    await expect(proposed({ ...weekly, rule: null }, weekly)).rejects.toThrow(/Duplicate.*summary/)
    await expect(inspect({ ...plan, joint: ['summary'], jointChecks: [] })).rejects.toThrow(
      /(?=.*joint\b)(?=.*jointChecks)/i,
    )
    await expect(inspect(plan)).rejects.toThrow(/joint:\s*\[\]/)
  })

  it('carries qualified proposals into fresh declarations and reassesses new obligations', async () => {
    const criteria = ['date-filter', 'amount-fidelity', 'summary']
    const slices = [
      { id: 'Date', covers: ['date-filter'], blockedBy: [] },
      { id: 'Amount', covers: ['amount-fidelity'], blockedBy: [] },
      { id: 'Summary', covers: ['summary'], blockedBy: ['Date', 'Amount'] },
    ]
    const date = {
      ...weekly,
      criterion: 'date-filter',
      source: 'Invoice selection dates',
      rule: 'Select invoices in the requested period',
      expected: 'An invoice outside the period is excluded',
    }
    const amount = {
      ...weekly,
      criterion: 'amount-fidelity',
      source: 'Invoice line amounts in cents',
      rule: 'Preserve each selected amount',
      expected: 'A line of 125 cents remains 125 cents',
    }
    const conditional = { ...weekly, unresolved: ['Which measure?'] }
    const partial = (await inspect({ criteria, slices, jointChecks: [conditional, amount, date] })) as {
      joint: string[]
    }
    expect(partial).toMatchObject({
      jointBasis: 'proposed',
      joint: ['date-filter', 'amount-fidelity'],
      ambiguousJoint: [],
      missingJoint: ['summary'],
    })

    const changedCriteria = [...criteria, 'no-send']
    const changedSlices = [...slices, { id: 'Delivery', covers: ['no-send'], blockedBy: [] }]
    expect(await inspect({ criteria: changedCriteria, slices: changedSlices, joint: partial.joint })).toMatchObject({
      initial: ['Date', 'Amount', 'Delivery'],
      uncovered: [],
      jointBasis: 'declared',
      joint: ['date-filter', 'amount-fidelity'],
      ambiguousJoint: [],
      missingJoint: ['summary', 'no-send'],
      untraced: [],
      cycle: null,
    })

    const settled = (await inspect({ criteria, slices, jointChecks: [weekly, amount, date] })) as { joint: string[] }
    expect(settled).toMatchObject({
      jointBasis: 'proposed',
      joint: criteria,
      ambiguousJoint: [],
      missingJoint: [],
    })
    expect(await inspect({ criteria: changedCriteria, slices: changedSlices, joint: settled.joint })).toMatchObject({
      jointBasis: 'declared',
      joint: criteria,
      ambiguousJoint: [],
      missingJoint: ['no-send'],
    })

    const noSend = {
      ...weekly,
      criterion: 'no-send',
      source: 'Delivery policy',
      rule: 'Retain the draft without scheduling or sending',
      expected: 'The draft remains unsent and unscheduled',
    }
    expect(
      await inspect({
        criteria: changedCriteria,
        slices: changedSlices,
        jointChecks: [noSend, weekly, { ...amount, unresolved: ['Which amount?'] }, date],
      }),
    ).toMatchObject({
      jointBasis: 'proposed',
      joint: ['date-filter', 'summary', 'no-send'],
      ambiguousJoint: [],
      missingJoint: ['amount-fidelity'],
    })
    expect(
      await inspect({ criteria: changedCriteria, slices: changedSlices, jointChecks: [noSend, weekly, amount, date] }),
    ).toMatchObject({
      jointBasis: 'proposed',
      joint: changedCriteria,
      ambiguousJoint: [],
      missingJoint: [],
    })
  })

  it('distinguishes ambiguous declarations from absent checks without crediting them as covered', async () => {
    const criteria = ['date-filter', 'amount-fidelity', 'summary', 'no-send']
    const slices = [
      { id: 'Date', covers: ['date-filter'], blockedBy: [] },
      { id: 'Amount', covers: ['amount-fidelity'], blockedBy: [] },
      { id: 'Summary', covers: ['summary'], blockedBy: ['Date', 'Amount'] },
    ]
    expect(
      await inspect({ criteria, slices, joint: ['summary', 'date-filter'], ambiguousJoint: ['amount-fidelity'] }),
    ).toMatchObject({
      initial: ['Date', 'Amount'],
      uncovered: ['no-send'],
      jointBasis: 'declared',
      joint: ['date-filter', 'summary'],
      ambiguousJoint: ['amount-fidelity'],
      missingJoint: ['no-send'],
      untraced: [],
      cycle: null,
    })
    expect(await inspect({ criteria, slices, joint: [], ambiguousJoint: [] })).toMatchObject({
      joint: [],
      ambiguousJoint: [],
      missingJoint: criteria,
    })
  })

  it('rejects invalid or conflicting ambiguous declarations', async () => {
    await expect(inspect({ ...plan, jointChecks: [weekly], ambiguousJoint: ['summary'] })).rejects.toThrow(
      /ambiguousJoint/,
    )
    await expect(inspect({ ...plan, ambiguousJoint: ['summary'] })).rejects.toThrow()
    await expect(inspect({ ...plan, joint: [], ambiguousJoint: ['archive'] })).rejects.toThrow(/archive/)
    await expect(inspect({ ...plan, joint: ['summary'], ambiguousJoint: ['summary'] })).rejects.toThrow(/summary/)
  })

  it('reports the cycle even with one root and recomputes after repair', async () => {
    const draft = invoiceDraft()
    draft.slices[0].blockedBy = ['Summary']
    expect(await inspect(draft)).toMatchObject({ initial: ['Amount'], cycle: ['Date', 'Summary', 'Date'] })
    draft.slices[0].blockedBy = []
    expect(await inspect(draft)).toMatchObject({ initial: ['Date', 'Amount'], cycle: null })
  })

  it('distinguishes a blocker from a parent or a criterion', async () => {
    const draft = invoiceDraft()
    draft.slices[2].blockedBy = ['Export']
    await expect(inspect(draft)).rejects.toThrow(/blocker.*Export/)
    draft.slices[2].blockedBy = ['Summary']
    expect(await inspect(draft)).toMatchObject({ cycle: ['Summary', 'Summary'] })
  })

  it('rejects references outside the parent contract and ambiguous IDs', async () => {
    const draft = invoiceDraft()
    draft.joint.push('archive')
    await expect(inspect(draft)).rejects.toThrow(/joint.*archive/)
    draft.joint.pop()
    draft.slices[1].covers = ['archive']
    await expect(inspect(draft)).rejects.toThrow(/Amount.*archive/)
    draft.slices[1].covers = ['amount-fidelity']
    draft.slices.push({ id: ' Date ', covers: [], blockedBy: [] })
    await expect(inspect(draft)).rejects.toThrow(/Duplicate slice.*Date/)
    draft.slices.pop()
    draft.criteria.push('date-filter')
    await expect(inspect(draft)).rejects.toThrow(/Duplicate criterion.*date-filter/)
  })

  it('requires an explicit list of blockers, including for independent work', async () => {
    await expect(inspect({ criteria: ['C'], slices: [{ id: 'A', covers: ['C'] }], joint: ['C'] })).rejects.toThrow()
  })
})
