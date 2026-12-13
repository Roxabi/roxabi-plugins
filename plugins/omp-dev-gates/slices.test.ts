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
      missingJoint: [],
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
    expect(await inspect(draft)).toMatchObject({ uncovered: [], untraced: [], missingJoint: ['date-filter'] })
  })

  it('reports all parent criteria as uncovered after the last slice is removed', async () => {
    const criteria = ['date-filter', 'amount-fidelity']
    expect(await inspect({ criteria, slices: [], joint: criteria })).toEqual({
      initial: [],
      uncovered: criteria,
      missingJoint: [],
      untraced: [],
      cycle: null,
    })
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
