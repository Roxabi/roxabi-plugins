import * as zod from '@oh-my-pi/omptype/zod'
import { describe, expect, it } from 'vitest'
import devGates from './index.ts'

type Tool = {
  name: string
  execute(id: string, params: unknown): Promise<{ details: unknown; content: { text: string }[] }>
}

type Content = { type: string; text?: string }[]
type Deliver = (
  event: { message: { stopReason: string; content: Content } },
  ctx: { sessionManager: { getLeafEntry: () => unknown } },
) => { content: { text?: string }[] } | undefined

const tools: Record<string, Tool> = {}
let deliver: Deliver
devGates({
  zod,
  on(name: string, handler: Deliver) {
    if (name === 'assistant_message') deliver = handler
  },
  registerTool(tool: Tool) {
    tools[tool.name] = tool
  },
} as unknown as Parameters<typeof devGates>[0])

async function inspect(draft: unknown) {
  const result = await tools.inspect_slices.execute('test', draft)
  expect(JSON.parse(result.content[0].text)).toEqual(result.details)
  return result.details
}

function purchasePlan() {
  return {
    criteria: ['daily-measure'],
    slices: [{ id: 'S1', covers: ['daily-measure'], blockedBy: [], outcome: 'A staging CSV with a daily measure' }],
    scenario: {
      target: 'B42 staging CSV',
      inputs: 'Purchases P: 12 cents and Q: 20 cents',
      observations: [{ id: 'csv', source: 'Staging CSV only' }],
    },
    jointChecks: [
      {
        id: 'daily-value',
        criterion: 'daily-measure',
        source: null,
        rule: null,
        method: 'Read the daily value in the CSV',
        observes: ['csv'],
        expected: null,
        contrast: { rule: 'Mean', expected: '16 cents' },
        unresolved: ['Choose sum or mean: sum 32 cents; mean 16 cents'],
      },
    ],
    decisions: [
      {
        id: 'D1',
        affects: ['daily-measure'],
        detail: 'Sum yields 32 cents; mean yields 16 cents; which measure should be used?',
      },
    ],
    report: {
      reference: 'R1',
      suppliedRecords: [],
      responsibilities: 'The operator chooses the daily measure',
      exclusions: 'No access to other outputs',
    },
  }
}

it('delivers the checked single outcome instead of a contradictory completion only for an adjacent report', async () => {
  const plan = purchasePlan()
  const result = await tools.inspect_slices.execute('report', {
    ...plan,
    report: { ...plan.report, outcome: 'The plan has not been run.', basis: 'Everything passed.' },
  })
  const details = result.details as { proposal: string }
  expect(result.content[0].text).toBe(details.proposal)
  expect(details.proposal).not.toContain('The plan has not been run.')
  expect(details.proposal).not.toContain('Everything passed.')
  expect(details.proposal).toContain('P: 12 cents and Q: 20 cents')
  expect(details.proposal).toContain('32 cents')
  expect(details.proposal).toContain('16 cents')
  expect(details.proposal).toContain('"execution":"unknown"')
  expect(details.proposal).toContain('"required":["csv"]')
  const leaf = { role: 'toolResult', toolName: 'inspect_slices', isError: false, details }
  const reply = (
    last: unknown,
    stopReason = 'stop',
    content: Content = [
      { type: 'text', text: 'No acceptance report exists, so nothing has been executed or confirmed yet.' },
      { type: 'text', text: 'All checks are still unexecuted.' },
    ],
  ) =>
    deliver(
      { message: { stopReason, content } },
      { sessionManager: { getLeafEntry: () => ({ type: 'message', message: last }) } },
    )
  const delivered = reply(leaf)
    ?.content.map((part) => part.text)
    .join('')
  expect(delivered).toBe(details.proposal)
  expect(delivered).toContain('S1')
  expect(delivered).toContain('A staging CSV with a daily measure')
  await expect(tools.inspect_slices.execute('empty', { ...plan, slices: [] })).rejects.toThrow(/slice/)
  await expect(
    tools.inspect_slices.execute('missing', { ...plan, slices: [{ ...plan.slices[0], outcome: undefined }] }),
  ).rejects.toThrow(/outcome.*S1/)
  await expect(
    tools.inspect_slices.execute('declaration', {
      criteria: plan.criteria,
      slices: plan.slices,
      joint: ['daily-measure'],
      report: plan.report,
    }),
  ).rejects.toThrow(/proposal/)
  expect(reply({ role: 'user' })).toBeUndefined()
  expect(reply({ ...leaf, isError: true })).toBeUndefined()
  expect(reply({ ...leaf, toolName: 'inspect_issue' })).toBeUndefined()
  expect(reply({ ...leaf, toolName: 'inspect_delta' })).toBeUndefined()
  expect(reply(leaf, 'toolUse')).toBeUndefined()
  expect(reply(leaf, 'stop', [{ type: 'toolCall' }])).toBeUndefined()
  const plainResult = await tools.inspect_slices.execute('plain', { ...plan, report: undefined })
  expect(JSON.parse(plainResult.content[0].text)).toEqual(plainResult.details)
  expect(reply({ ...leaf, details: plainResult.details })).toBeUndefined()
})

it('retains the criterion and an explicit older-build skip when the daily measure is revised', async () => {
  const plan = purchasePlan()
  const record = 'Acceptance report, B41:\n  daily CSV check: skipped'
  const first = await tools.inspect_slices.execute('first', {
    ...plan,
    report: { ...plan.report, suppliedRecords: [record] },
  })
  const firstText = first.content[0].text
  expect(firstText.replace(/^ {4}/gm, '')).toContain(record)
  expect(firstText).toContain('"execution":"unknown"')
  expect(firstText).toContain('B42')

  const revised = await tools.inspect_slices.execute('revision', {
    ...plan,
    slices: [{ ...plan.slices[0], outcome: 'A staging CSV with the daily sum on its last row' }],
    jointChecks: [
      {
        ...plan.jointChecks[0],
        source: 'Operator chose the sum for the daily measure',
        rule: 'Sum purchases by day',
        expected: '32 cents',
        unresolved: [],
      },
    ],
    decisions: [],
    report: {
      ...plan.report,
      reference: 'R2',
      suppliedRecords: [record],
    },
  })
  const details = revised.details as { proposal: string }
  expect(revised.content[0].text).toBe(details.proposal)
  expect(details.proposal).toContain('daily-measure')
  expect(details.proposal).toContain('S1')
  expect(details.proposal).toContain('A staging CSV with the daily sum on its last row')
  expect(details.proposal).not.toContain('A staging CSV with a daily measure')
  expect(details.proposal).toContain('Operator chose the sum for the daily measure')
  expect(details.proposal).not.toContain('**D1 →')
  expect(details.proposal).toContain('32 cents')
  expect(details.proposal.replace(/^ {4}/gm, '')).toContain(record)
  expect(details.proposal).toContain('"execution":"unknown"')
  expect(details.proposal).toContain('"required":["csv"]')
})

it('delivers roadmap slices, their blocker rationale and active epic before later work', async () => {
  const plan = purchasePlan()
  const result = await tools.inspect_slices.execute('roadmap', {
    ...plan,
    criteria: ['input', 'daily-measure'],
    slices: [
      {
        id: 'Input',
        covers: ['input'],
        blockedBy: [],
        outcome: 'M: select P and Q from the CSV; check selection by purchase ID',
      },
      {
        id: 'Daily',
        covers: ['daily-measure'],
        blockedBy: ['Input'],
        outcome: 'M: calculate the daily value after Input supplies the selected purchases',
      },
    ],
    report: {
      ...plan.report,
      reference: 'R3',
      epics: [
        {
          id: 'E1',
          outcome: 'Deliver the staging CSV',
          prerequisites: 'CSV access',
          invariants: 'Keep exact cents',
          exclusions: 'Other outputs',
          proof: 'Read purchase IDs and values',
        },
        {
          id: 'E2',
          outcome: 'Extend reporting',
          prerequisites: 'E1',
          invariants: 'Keep exact cents',
          exclusions: 'Not part of E1',
          proof: 'Inspect the extended report',
        },
      ],
    },
  })
  const details = result.details as { proposal: string }
  const text = result.content[0].text
  expect(text).toBe(details.proposal)
  expect(text).toContain('Deliver the staging CSV')
  expect(text).toContain('Extend reporting')
  expect(text.indexOf('Deliver the staging CSV')).toBeLessThan(text.indexOf('Extend reporting'))
  expect(text).toContain('select P and Q')
  expect(text).toContain('after Input supplies the selected purchases')
  expect(text).toContain('daily-value')
  expect(text).toContain('"execution":"unknown"')
  const delivered = deliver(
    { message: { stopReason: 'stop', content: [{ type: 'text', text: 'All work is complete.' }] } },
    {
      sessionManager: {
        getLeafEntry: () => ({
          type: 'message',
          message: { role: 'toolResult', toolName: 'inspect_slices', isError: false, details },
        }),
      },
    },
  )
  expect(delivered?.content[0].text).toBe(text)
})

it('delivers a decision note without turning conditional predictions into observed results', async () => {
  const plan = purchasePlan()
  const result = await tools.inspect_slices.execute('decision', {
    ...plan,
    decisions: [
      {
        id: 'D1',
        affects: ['daily-measure'],
        detail: 'Sum yields 32 cents; mean yields 16 cents; neither has been chosen',
      },
    ],
    report: {
      ...plan.report,
      reference: 'D1',
    },
  })
  const details = result.details as { proposal: string }
  expect(result.content[0].text).toBe(details.proposal)
  expect(details.proposal).toContain('A staging CSV with a daily measure')
  expect(details.proposal).toContain(
    '- **D1 → daily-measure** · Sum yields 32 cents; mean yields 16 cents; neither has been chosen',
  )
  expect(details.proposal).toContain('"execution":"unknown"')
  expect(
    deliver(
      { message: { stopReason: 'stop', content: [{ type: 'text', text: 'The mean was verified.' }] } },
      {
        sessionManager: {
          getLeafEntry: () => ({
            type: 'message',
            message: { role: 'toolResult', toolName: 'inspect_slices', isError: false, details },
          }),
        },
      },
    )?.content[0].text,
  ).toBe(details.proposal)
})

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

  const scenario = {
    target: 'Invoice selection and weekly summary',
    inputs:
      'Sunday invoices of 100 and 50 cents, Monday invoice of 20 cents, an invoice outside the selected period, and an unsent draft with no scheduled delivery',
    observations: [
      { id: 'weekly-totals', source: 'The summary exposes totals by week' },
      { id: 'selected-ids', source: 'The selection exposes invoice IDs' },
      { id: 'line-amounts', source: 'The draft exposes selected line amounts' },
      { id: 'delivery-state', source: 'The draft exposes its state and delivery schedule' },
    ],
  }
  const weekly = {
    id: 'weekly-sum',
    criterion: 'summary',
    source: 'Finance: sum selected cents per UTC week starting Monday',
    rule: 'Add selected amounts by Monday week, including two Sunday sales and one on Monday',
    expected: 'Sunday: 150 cents; Monday: 20 cents',
    method: 'Compare the weekly totals against independently calculated sums',
    observes: ['weekly-totals'],
    contrast: { rule: 'Combine all selected amounts into one week', expected: 'Sunday: 170 cents; Monday: 0 cents' },
    unresolved: [],
  }
  const plan = {
    criteria: ['summary'],
    slices: [{ id: 'Weekly', covers: ['summary'], blockedBy: [] }],
  }
  const proposed = (...jointChecks: unknown[]) => inspect({ ...plan, scenario, jointChecks, decisions: [] })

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
    for (const field of ['source', 'rule', 'expected', 'method']) {
      expect(await proposed({ ...weekly, [field]: null })).toMatchObject({
        joint: [],
        ambiguousJoint: [],
        missingJoint: ['summary'],
      })
      await expect(proposed({ ...weekly, [field]: '  ' })).rejects.toThrow()
    }
    expect(await proposed({ ...weekly, contrast: null })).toMatchObject({
      joint: [],
      ambiguousJoint: [],
      missingJoint: ['summary'],
    })
    expect(await proposed({ ...weekly, contrast: { ...weekly.contrast, expected: weekly.expected } })).toMatchObject({
      joint: [],
      ambiguousJoint: [],
      missingJoint: ['summary'],
    })
    await expect(proposed({ ...weekly, method: undefined })).rejects.toThrow()
    await expect(proposed({ ...weekly, contrast: undefined })).rejects.toThrow()
    await expect(proposed({ ...weekly, observes: undefined })).rejects.toThrow()
    await expect(proposed({ ...weekly, observes: [] })).rejects.toThrow()
    await expect(proposed({ ...weekly, unresolved: undefined })).rejects.toThrow()
  })

  it('rejects unknown, duplicate or mixed joint checks instead of masking a gap', async () => {
    await expect(proposed({ ...weekly, criterion: 'archive' })).rejects.toThrow(/joint.*archive/)
    await expect(proposed({ ...weekly, rule: null }, weekly)).rejects.toThrow(/Duplicate.*weekly-sum/)
    await expect(inspect({ ...plan, joint: ['summary'], jointChecks: [], decisions: [] })).rejects.toThrow(
      /(?=.*joint\b)(?=.*jointChecks)/i,
    )
    await expect(inspect({ ...plan, joint: ['summary'], scenario })).rejects.toThrow()
    await expect(
      inspect({
        ...plan,
        scenario: { ...scenario, observations: [...scenario.observations, scenario.observations[0]] },
        jointChecks: [weekly],
        decisions: [],
      }),
    ).rejects.toThrow(/duplicate.*observation/i)
    await expect(inspect(plan)).rejects.toThrow(/joint:\s*\[\]/)
  })

  it('requires a target and inputs before a proposal can cover a criterion', async () => {
    const gap = { jointBasis: 'proposed', joint: [], ambiguousJoint: [], missingJoint: ['summary'] }
    expect(await inspect({ ...plan, jointChecks: [weekly], decisions: [] })).toMatchObject(gap)
    for (const field of ['target', 'inputs']) {
      const incomplete = { ...scenario, [field]: null }
      expect(await inspect({ ...plan, scenario: incomplete, jointChecks: [weekly], decisions: [] })).toMatchObject(gap)
    }
    await expect(
      inspect({ ...plan, scenario: { ...scenario, observations: undefined }, jointChecks: [weekly], decisions: [] }),
    ).rejects.toThrow()
    expect(await proposed(weekly)).toMatchObject({ joint: ['summary'], missingJoint: [] })
  })

  it('qualifies output counts on unique inputs without treating a complete plan as a run', async () => {
    const draft = {
      criteria: ['once'],
      slices: [{ id: 'Export', covers: ['once'], blockedBy: [] }],
      scenario: {
        target: 'Export delivered to accounting',
        inputs: 'Selected IDs A, B and C, one source record each',
        observations: [
          { id: 'rows', source: 'The delivered CSV includes the ID on each row' },
          { id: 'trace', source: null },
        ],
      },
    }
    const counts = {
      id: 'count-by-id',
      criterion: 'once',
      source: 'One output row per selected ID',
      rule: 'Emit each selected ID once',
      method: 'Count rows by ID in the delivered file',
      observes: ['rows'],
      expected: 'A:1 B:1 C:1',
      unresolved: [],
    }
    const compare = (rule: string, expected: string) =>
      inspect({ ...draft, jointChecks: [{ ...counts, contrast: { rule, expected } }], decisions: [] })

    expect(await compare('Emit every source record', counts.expected)).toMatchObject({
      joint: [],
      missingJoint: ['once'],
      evidence: { execution: 'unknown', required: ['rows'] },
    })
    expect(await compare('Emit the first row twice', 'A:2 B:1 C:1')).toMatchObject({
      joint: ['once'],
      missingJoint: [],
      evidence: { execution: 'unknown', required: ['rows'] },
    })
  })

  it('keeps date membership planned while the exclusion reason under the same criterion lacks a source', async () => {
    const dates = {
      id: 'bounds',
      criterion: 'selection',
      source: 'Include both April endpoints',
      rule: 'Select all April invoices',
      method: 'Read IDs in the export',
      observes: ['csv'],
      expected: 'A,B,C',
      contrast: { rule: 'Exclude April 30', expected: 'A,B' },
      unresolved: [],
    }
    const reason = {
      id: 'reason',
      criterion: 'selection',
      source: 'Exclude credit notes by document type',
      rule: 'Exclude N by type',
      method: 'Compare the recorded reason for excluding N',
      observes: ['decision'],
      expected: 'credit note',
      contrast: { rule: 'Exclude N by sign', expected: 'negative amount' },
      unresolved: [],
    }
    const selection = (source: string | null, jointChecks: [typeof dates, typeof reason]) =>
      inspect({
        criteria: ['selection'],
        slices: [{ id: 'Export', covers: ['selection'], blockedBy: [] }],
        scenario: {
          target: 'April export',
          inputs: 'Invoices A Apr 1, B Apr 16, C Apr 30; credit note N Apr 8 is the sole negative amount',
          observations: [
            { id: 'csv', source: 'The delivered CSV includes invoice IDs' },
            { id: 'decision', source },
          ],
        },
        jointChecks,
        decisions: [],
      })

    const partial = {
      checks: { bounds: 'planned', reason: 'incomplete' },
      joint: [],
      missingJoint: ['selection'],
    }
    expect(await selection(null, [dates, reason])).toMatchObject(partial)
    expect(await selection(null, [reason, dates])).toMatchObject(partial)
    expect(await selection('The same export exposes its selection trace', [dates, reason])).toMatchObject({
      checks: { bounds: 'planned', reason: 'planned' },
      joint: ['selection'],
      missingJoint: [],
      evidence: { execution: 'unknown', required: ['csv', 'decision'] },
    })
  })

  it('requires a distinguishing contrast before crediting a classification proposal', async () => {
    const criteria = ['selection', 'retention']
    const slices = [
      { id: 'Selection', covers: ['selection'], blockedBy: [] },
      { id: 'Retention', covers: ['retention'], blockedBy: [] },
    ]
    const originalScenario = {
      target: 'Invoice selection and draft retention',
      inputs: 'Sale A +100 cents, credit note B -50 cents, and an unsent, unscheduled draft',
      observations: [
        { id: 'selected-ids', source: 'The selection exposes invoice IDs' },
        { id: 'delivery-state', source: 'The draft exposes its state and delivery schedule' },
      ],
    }
    const selection = {
      id: 'by-type',
      criterion: 'selection',
      source: 'Select sales by document type',
      rule: 'Select documents whose type is sale',
      expected: 'A',
      method: 'Compare selected IDs to the independently classified documents',
      observes: ['selected-ids'],
      contrast: { rule: 'Select documents with a positive amount', expected: 'A' },
      unresolved: [],
    }
    const retention = {
      id: 'unscheduled',
      criterion: 'retention',
      source: 'Delivery policy',
      rule: 'Retain the draft without scheduling or sending',
      expected: 'The draft remains unsent and unscheduled',
      method: 'Inspect the draft state and delivery schedule',
      observes: ['delivery-state'],
      contrast: { rule: 'Schedule the draft for sending', expected: 'The draft is scheduled' },
      unresolved: [],
    }
    const declared = { criteria, slices, joint: ['selection', 'retention'] }
    expect(await inspect(declared)).toMatchObject({
      jointBasis: 'declared',
      joint: criteria,
      ambiguousJoint: [],
      missingJoint: [],
    })
    expect(
      await inspect({
        criteria,
        slices,
        scenario: originalScenario,
        jointChecks: [selection, retention],
        decisions: [],
      }),
    ).toMatchObject({
      jointBasis: 'proposed',
      joint: ['retention'],
      ambiguousJoint: [],
      missingJoint: ['selection'],
    })

    const traceCheck = {
      ...selection,
      expected: 'A selected because it is a sale',
      method: 'Compare selected IDs and predicate trace to the independently classified documents',
      observes: ['selected-ids', 'predicate-trace'],
      contrast: {
        rule: 'Select documents with a positive amount',
        expected: 'A selected because its amount is positive',
      },
    }
    const traceGap = {
      jointBasis: 'proposed',
      joint: ['retention'],
      ambiguousJoint: [],
      missingJoint: ['selection'],
      evidence: { execution: 'unknown', required: ['selected-ids', 'predicate-trace', 'delivery-state'] },
    }
    expect(
      await inspect({
        criteria,
        slices,
        scenario: originalScenario,
        jointChecks: [traceCheck, retention],
        decisions: [],
      }),
    ).toMatchObject(traceGap)
    const traceUnknown = {
      ...originalScenario,
      observations: [...originalScenario.observations, { id: 'predicate-trace', source: null }],
    }
    const partial = (await inspect({
      criteria,
      slices,
      scenario: traceUnknown,
      jointChecks: [traceCheck, retention],
      decisions: [],
    })) as { scenario: typeof traceUnknown }
    expect(partial).toMatchObject(traceGap)
    const traceAvailable = {
      ...partial.scenario,
      observations: [
        ...originalScenario.observations,
        { id: 'predicate-trace', source: 'The selection exposes the predicate used for each selected invoice' },
      ],
    }
    expect(
      await inspect({
        criteria,
        slices,
        scenario: traceAvailable,
        jointChecks: [traceCheck, retention],
        decisions: [],
      }),
    ).toMatchObject({ ...traceGap, joint: criteria, missingJoint: [] })

    const distinguishingScenario = {
      ...originalScenario,
      inputs: 'Sale A +100 cents, credit note B -50 cents, sale C -10 cents, and an unsent, unscheduled draft',
    }
    const distinguished = {
      ...selection,
      expected: 'A, C',
      contrast: { ...selection.contrast, expected: 'A' },
    }
    expect(
      await inspect({
        criteria,
        slices,
        scenario: distinguishingScenario,
        jointChecks: [distinguished, retention],
        decisions: [],
      }),
    ).toMatchObject({
      jointBasis: 'proposed',
      joint: criteria,
      ambiguousJoint: [],
      missingJoint: [],
    })
    expect(await inspect(declared)).toMatchObject({ jointBasis: 'declared', joint: criteria, missingJoint: [] })
  })

  it('withholds only decision-dependent criteria while keeping common checks and observation gaps', async () => {
    const criteria = ['date-filter', 'amount-fidelity', 'summary', 'trace']
    const draft = {
      criteria,
      slices: [{ id: 'Export', covers: criteria, blockedBy: [], outcome: 'Invoices and their weekly totals' }],
      scenario: { ...scenario, observations: [...scenario.observations, { id: 'trace', source: null }] },
      jointChecks: [
        {
          ...weekly,
          id: 'dates',
          criterion: 'date-filter',
          source: 'Include invoices in the selected period',
          rule: 'Exclude the invoice outside the selected period',
          method: 'Read selected invoice IDs',
          expected: 'The outside invoice is absent',
          contrast: { rule: 'Include the outside invoice', expected: 'The outside invoice is present' },
          observes: ['selected-ids'],
        },
        {
          ...weekly,
          id: 'amounts',
          criterion: 'amount-fidelity',
          source: 'Preserve invoice cents',
          rule: 'Match each row to its ledger entry',
          method: 'Compare each row by ID',
          expected: 'Sunday: 100 and 50; Monday: 20',
          contrast: { rule: 'Swap the two Sunday amounts', expected: 'Sunday: 50 and 100; Monday: 20' },
          observes: ['line-amounts'],
        },
        weekly,
        { ...weekly, id: 'trace-check', criterion: 'trace', observes: ['trace'] },
      ],
    }
    const d1 = {
      id: 'D1',
      affects: ['amount-fidelity', 'summary', 'trace'],
      detail: 'Deferred: keep ledger cents or apply the proposed discount before grouping?',
    }
    const d2 = { id: 'D2', affects: ['summary'], detail: 'Keep Monday weeks or switch to Sunday?' }
    const report = {
      reference: 'R1',
      suppliedRecords: [],
      responsibilities: 'Give Finance invoice amounts and weekly totals',
      exclusions: 'No delivery',
    }
    const checks = { dates: 'planned', amounts: 'planned', 'weekly-sum': 'planned', 'trace-check': 'incomplete' }
    for (const withReport of [false, true]) {
      const run = async (decisions: unknown) => {
        const input = { ...draft, decisions, ...(withReport ? { report } : {}) }
        return (await tools.inspect_slices.execute('decision-coverage', input)).details as { proposal: string }
      }

      const open = await run([d1, d2])
      expect(open).toMatchObject({
        decisions: [d1, d2],
        checks,
        joint: ['date-filter'],
        missingJoint: ['amount-fidelity', 'summary', 'trace'],
        evidence: { execution: 'unknown', required: ['selected-ids', 'line-amounts', 'weekly-totals', 'trace'] },
      })
      if (withReport) {
        expect(open.proposal).toContain(`- **D1 → amount-fidelity, summary, trace** · ${d1.detail}`)
        expect(open.proposal).toContain(`- **D2 → summary** · ${d2.detail}`)
      }

      expect(await run([d2])).toMatchObject({
        decisions: [d2],
        checks,
        joint: ['date-filter', 'amount-fidelity'],
        missingJoint: ['summary', 'trace'],
      })
      expect(await run([])).toMatchObject({
        decisions: [],
        checks,
        joint: ['date-filter', 'amount-fidelity', 'summary'],
        missingJoint: ['trace'],
      })

      for (const decision of [
        { ...d1, affects: undefined },
        { ...d1, affects: [] },
        { ...d1, affects: ['unknown'] },
        { ...d1, id: ' ' },
      ]) {
        await expect(run([decision])).rejects.toThrow(/decision/i)
      }
      await expect(run([d1, d1])).rejects.toThrow(/duplicate.*D1/i)
      await expect(inspect({ ...draft, ...(withReport ? { report } : {}) })).rejects.toThrow(/decisions/)
    }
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
      id: 'period',
      criterion: 'date-filter',
      source: 'Invoice selection dates',
      rule: 'Select invoices in the requested period',
      expected: 'An invoice outside the period is excluded',
      method: 'Compare selected IDs to the requested date range',
      observes: ['selected-ids'],
      contrast: { rule: 'Include invoices outside the period', expected: 'The outside invoice is included' },
    }
    const amount = {
      ...weekly,
      id: 'cents',
      criterion: 'amount-fidelity',
      source: 'Invoice line amounts in cents',
      rule: 'Preserve each selected amount',
      expected: 'A line of 100 cents remains 100 cents',
      method: 'Compare each selected line to its original amount',
      observes: ['line-amounts'],
      contrast: { rule: 'Change the line amount', expected: 'The 100-cent line becomes 101 cents' },
    }
    const conditional = { ...weekly, unresolved: ['Which measure?'] }
    const partial = (await inspect({
      criteria,
      slices,
      scenario,
      jointChecks: [conditional, amount, date],
      decisions: [],
    })) as { joint: string[] }
    expect(partial).toMatchObject({
      jointBasis: 'proposed',
      joint: ['date-filter', 'amount-fidelity'],
      ambiguousJoint: [],
      missingJoint: ['summary'],
      evidence: { execution: 'unknown', required: ['weekly-totals', 'line-amounts', 'selected-ids'] },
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

    const settled = (await inspect({
      criteria,
      slices,
      scenario,
      jointChecks: [weekly, amount, date],
      decisions: [],
    })) as { joint: string[] }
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
      id: 'unsent',
      criterion: 'no-send',
      source: 'Delivery policy',
      rule: 'Retain the draft without scheduling or sending',
      expected: 'The draft remains unsent and unscheduled',
      method: 'Inspect the draft state and delivery schedule',
      observes: ['delivery-state'],
      contrast: { rule: 'Schedule the draft for sending', expected: 'The draft is scheduled' },
    }
    expect(
      await inspect({
        criteria: changedCriteria,
        slices: changedSlices,
        scenario,
        jointChecks: [noSend, weekly, { ...amount, unresolved: ['Which amount?'] }, date],
        decisions: [],
      }),
    ).toMatchObject({
      jointBasis: 'proposed',
      joint: ['date-filter', 'summary', 'no-send'],
      ambiguousJoint: [],
      missingJoint: ['amount-fidelity'],
    })
    expect(
      await inspect({
        criteria: changedCriteria,
        slices: changedSlices,
        scenario,
        jointChecks: [noSend, weekly, amount, date],
        decisions: [],
      }),
    ).toMatchObject({
      jointBasis: 'proposed',
      joint: changedCriteria,
      ambiguousJoint: [],
      missingJoint: [],
    })
  })

  it('audits all and only the cited check rows before assessing their methods', async () => {
    const { criteria, slices } = invoiceDraft()
    const rows = [
      { id: 'selection', covers: ['date-filter'] },
      { id: 'per-id', covers: ['amount-fidelity'] },
      { id: 'total', covers: ['summary'] },
      { id: 'layout', covers: ['summary'] },
    ]
    const audit = (run: string[]) => inspect({ criteria, slices, viaChecks: { run, rows } })
    const run = ['selection', 'per-id', 'total', 'layout']
    expect(await audit(run)).toMatchObject({ jointBasis: 'declared', joint: criteria, missingJoint: [] })
    expect(await audit(['total', 'layout'])).toMatchObject({
      joint: ['summary'],
      missingJoint: ['date-filter', 'amount-fidelity'],
    })
    await expect(audit(['unknown'])).rejects.toThrow(/unknown check/i)
    await expect(inspect({ criteria, slices, joint: [], viaChecks: { run, rows } })).rejects.toThrow(/viaChecks/)
    rows.push({ id: 'selection', covers: ['summary'] })
    await expect(audit(run)).rejects.toThrow(/duplicate.*selection/i)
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
    await expect(
      inspect({ ...plan, scenario, jointChecks: [weekly], decisions: [], ambiguousJoint: ['summary'] }),
    ).rejects.toThrow(/ambiguousJoint/)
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
