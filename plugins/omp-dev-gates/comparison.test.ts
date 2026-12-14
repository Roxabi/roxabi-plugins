import { describe, expect, it } from 'vitest'
import { renderComparison } from './comparison.ts'
import { inspectSlices } from './slices.ts'

function comparison(suppliedRecords: string[] = [], recordUrls: string[] = []) {
  const scenario = {
    target: 'April export on build cedar-2',
    inputs: 'A Apr 1: 1200 cents\nB Apr 16: 480 cents\nC Apr 30: 750 cents\nTotal: 2430 cents',
    observations: [
      { id: 'csv', source: 'The export contract exposes invoice IDs and amounts' },
      { id: 'reason', source: null },
    ],
  }
  const jointChecks = [
    {
      id: 'bounds',
      criterion: 'selection',
      source: 'Include both April boundaries',
      rule: 'Include both boundary invoices',
      method: 'Compare boundary IDs in the CSV',
      observes: ['csv'],
      expected: 'A and C',
      contrast: { rule: 'Omit the last day', expected: 'A without C' },
      unresolved: [],
    },
    {
      id: 'reason-check',
      criterion: 'selection',
      source: 'Exclude credit notes by type',
      rule: 'Exclude N by document type',
      method: 'Compare the exclusion reason in the trace',
      observes: ['reason'],
      expected: 'N excluded by type',
      contrast: { rule: 'Exclude N by sign', expected: 'N excluded by sign' },
      unresolved: ['Selection trace is unavailable'],
    },
  ]
  const slices = [{ id: 'Export', covers: ['selection'], blockedBy: [], outcome: 'Deliver the April export' }]
  const decisions = [
    {
      id: 'D2',
      affects: ['selection'],
      detail: 'Include the last day or exclude it? The choice changes whether C appears.',
    },
  ]
  const plan = inspectSlices({ criteria: ['selection'], slices, scenario, jointChecks, decisions })
  if (plan.jointBasis !== 'proposed') throw new Error('Expected a proposed plan')
  const input = {
    epic: 'fictional/ledger#42@missing',
    slices,
    report: {
      reference: 'comparison cedar',
      nonmatches: [{ issue: 'Acme/Books#44', distinctScope: 'Writer interface only' }],
      recordUrls,
      suppliedRecords,
      jointChecks,
    },
  }
  const delta = { changes: [], withheld: ['Export'], gaps: ['Epic observation unavailable'] }
  return { text: renderComparison(input, plan, delta, new Map(), null), scenario, jointChecks }
}

describe('renderComparison', () => {
  it('preserves the case and independently qualified checks when the reason is hidden', () => {
    const { text, scenario, jointChecks } = comparison()

    expect(text).toContain(`\n${scenario.inputs}\n`)
    expect(text).toContain(scenario.target)
    expect(text).toContain(scenario.observations[0].source)
    for (const check of jointChecks) {
      expect(text).toContain(check.method)
      expect(text).toContain(check.expected)
      expect(text).toContain(check.contrast.expected)
    }
    expect(text).toMatch(/"bounds"\s*:\s*"planned"/)
    expect(text).toMatch(/"reason-check"\s*:\s*"incomplete"/)
    expect(text).toContain('Selection trace is unavailable')
    expect(text).toContain('Epic observation unavailable')
    expect(text).toContain('Export')
    expect(text).toContain('Writer interface only')
    expect(text).toContain(
      '- **D2 → selection** · Include the last day or exclude it? The choice changes whether C appears.',
    )
  })

  it('keeps a sourced skip on its named build while execution on the new target remains unknown', () => {
    const record = 'Run report maple, build cedar-1: selection trace check explicitly skipped.'
    const { text } = comparison([record])
    expect(text).toContain(record)
    expect(text).toContain('not tracker-verified')
    expect(text).toContain('April export on build cedar-2')
    expect(text.match(/"execution"\s*:\s*"unknown"/g)).toHaveLength(1)
  })

  it('does not credit a selected comment when its issue could not be refreshed', () => {
    const url = 'https://github.com/Acme/Books/issues/42#issuecomment-81'
    const { text } = comparison([], [url])
    expect(text).toContain(`Record unavailable: ${url}`)
    expect(text).toContain('"execution":"unknown"')
    expect(text).toContain('Selection trace is unavailable')
  })

  it('does not turn a missing report into a claim that checks did not run', () => {
    const { text } = comparison()
    expect(text.match(/"execution"\s*:\s*"unknown"/g)).toHaveLength(1)
    expect(text).not.toMatch(
      /\b(?:not run|never run|not executed|never executed|nothing (?:was |has been )?(?:run|checked))\b/i,
    )
  })
})
