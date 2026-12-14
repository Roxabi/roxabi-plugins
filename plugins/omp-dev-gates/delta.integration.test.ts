import { execFileSync } from 'node:child_process'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import * as zod from '@oh-my-pi/omptype/zod'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import devGates from './index.ts'
import { connection, inspectionFixture } from './inspection-fixture.ts'

let cwd: string
beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), 'inspect-delta-'))
  const gh = join(cwd, 'gh')
  writeFileSync(
    gh,
    `#!/bin/sh
case "$1:$2:$6" in
  *mutation*) echo mutation >> rejected; exit 1;;
  'api:graphql:query=query InspectIssue('*) cat "\${12}.json";;
  *) echo unexpected >> rejected; exit 1;;
esac
`,
  )
  chmodSync(gh, 0o755)
  writeFileSync(join(cwd, 'rejected'), '')
  vi.stubEnv('PATH', cwd + delimiter + process.env.PATH)
})
afterEach(() => {
  vi.unstubAllEnvs()
  try {
    expect(readFileSync(join(cwd, 'rejected'), 'utf8')).toBe('')
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
})

const epic = 42
const filter = 43
const prior = 44
const total = 45
const related = (n: number) => ({
  url: `https://github.com/Acme/Books/issues/${n}`,
  title: `Issue ${n}`,
  state: n === prior ? 'CLOSED' : 'OPEN',
})
const parent = related(epic).url

type Relations = {
  body?: string
  comments?: { url: string; body: string; updatedAt: string }[]
  children?: number[]
  attached?: boolean | 'elsewhere'
  incoming?: number[]
  outgoing?: number[]
  hidden?: 'incoming' | 'outgoing' | 'children' | 'parent'
  draft?: boolean
}
function publish(
  n: number,
  { body, comments = [], children = [], attached, incoming = [], outgoing = [], hidden, draft }: Relations = {},
) {
  const { repository } = inspectionFixture().data
  const page = (edges: number[], direction: string) => {
    const result = connection(edges.map(related))
    if (hidden === direction) result.totalCount++
    return result
  }
  const blockedBy = page(incoming, 'incoming')
  const blocking = page(outgoing, 'outgoing')
  const subIssues = page(children, 'children')
  const issue = {
    ...repository.issue,
    ...related(n),
    number: n,
    body: body ?? `Result ${n}`,
    comments: connection(comments),
    closedByPullRequestsReferences: connection(
      draft
        ? [
            {
              url: 'https://github.com/Acme/Books/pull/12',
              title: 'Draft CSV delivery',
              state: 'OPEN',
              isDraft: true,
              headRefName: 'csv-delivery',
              headRefOid: 'abc123',
              baseRefName: 'main',
              mergedAt: null,
              mergeCommit: null,
            },
          ]
        : [],
    ),
    parent: attached ? related(attached === 'elsewhere' ? 47 : epic) : null,
    subIssues,
    subIssuesSummary: { total: subIssues.totalCount },
    blockedBy,
    blocking,
    issueDependenciesSummary: {
      blockedBy: incoming.filter((id) => id !== prior).length,
      totalBlockedBy: blockedBy.totalCount,
      blocking: outgoing.filter((id) => id !== prior).length,
      totalBlocking: blocking.totalCount,
    },
  }
  const errors =
    hidden === 'parent' ? [{ message: 'Cannot read parent', path: ['repository', 'issue', 'parent'] }] : undefined
  writeFileSync(
    join(cwd, `number=${n}.json`),
    JSON.stringify({ data: { repository: { ...repository, issue } }, errors }),
  )
}

type Tool = {
  name: string
  execute(
    id: string,
    params: unknown,
    signal: undefined,
    update: undefined,
    ctx: { cwd: string },
  ): Promise<{
    content: { text: string }[]
    details: unknown
  }>
}
type Deliver = (
  event: { message: { stopReason: string; content: { type: string; text: string }[] } },
  ctx: { sessionManager: { getLeafEntry: () => unknown } },
) => { content: { text: string }[] } | undefined
let deliver: Deliver
const tools: Record<string, Tool> = {}
devGates({
  zod,
  on(name: string, handler: Deliver) {
    if (name === 'assistant_message') deliver = handler
  },
  registerTool(tool: Tool) {
    tools[tool.name] = tool
  },
} as unknown as Parameters<typeof devGates>[0])

async function call(name: string, params: unknown) {
  const result = await tools[name].execute('test', params, undefined, undefined, { cwd })
  return JSON.parse(result.content[0].text)
}
const observe = async (n: number): Promise<string> =>
  (await call('inspect_issue', { issue: `Acme/Books#${n}` })).observation
const compare = (root: string, dates: string, amounts?: string, other?: string, sum?: string) =>
  call('inspect_delta', {
    epic: root,
    slices: [
      { id: 'dates', match: dates, blockedBy: [] },
      { id: 'amounts', match: amounts, blockedBy: [] },
      { id: 'total', match: sum, blockedBy: ['dates', 'amounts'] },
    ],
    other: other ? [other] : [],
  })

const summary = [
  { kind: 'create', id: 'total', parent },
  { kind: 'block', id: 'total', blockedBy: 'dates' },
  { kind: 'block', id: 'total', blockedBy: 'amounts' },
]
const held = { changes: [], withheld: ['amounts', 'total'], gaps: expect.arrayContaining([expect.any(String)]) }

it('delivers only the adjacent comparison with the original report and local leads, not new tracker links', async () => {
  const git = (...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim()
  git('init', '-q', '-b', '42-catalog')
  git(
    '-c',
    'user.name=Test',
    '-c',
    'user.email=test@example.com',
    '-c',
    'commit.gpgsign=false',
    'commit',
    '--allow-empty',
    '-qm',
    'initial',
  )
  git('remote', 'add', 'origin', 'https://github.com/Acme/Books.git')
  const oid = git('rev-parse', 'HEAD')
  const url = `${related(filter).url}#issuecomment-81`
  const body = 'Log B41: credit notes excluded. Date endpoints and multiplicities not checked.'
  const excerpt = '  B41:\n  B42:\n    dates: skipped'
  const updatedAt = '2026-01-03T03:04:05Z'
  publish(epic, { children: [filter] })
  publish(filter, {
    attached: true,
    comments: [
      { url: `${related(filter).url}#issuecomment-80`, body: 'Unrelated prior discussion', updatedAt },
      { url, body, updatedAt },
    ],
  })
  const input = {
    epic: await observe(epic),
    slices: [{ id: 'dates', match: await observe(filter), covers: ['range'], blockedBy: [], outcome: 'April IDs' }],
    report: {
      reference: 'R3',
      criteria: ['range'],
      declaration: { slices: [{ id: 'dates', covers: ['range'], blockedBy: [] }], joint: [] },
      nonmatches: [],
      decisions: [],
      recordUrls: [url],
      suppliedRecords: [excerpt],
      scenario: {
        target: 'B42',
        inputs: 'X Mar 31, A Apr 1, C Apr 30, Y May 1',
        observations: [{ id: 'csv', source: 'Export contract' }],
      },
      jointChecks: [
        {
          id: 'outside',
          criterion: 'range',
          source: 'April only',
          rule: 'Exclude dates outside April',
          method: 'Read IDs',
          observes: ['csv'],
          expected: 'X and Y absent',
          contrast: { rule: 'No filter', expected: 'X and Y present' },
          unresolved: [],
        },
        {
          id: 'end',
          criterion: 'range',
          source: 'Inclusive dates',
          rule: 'Keep Apr 30',
          method: 'Read IDs',
          observes: ['csv'],
          expected: 'A,C',
          contrast: { rule: 'Drop the last day', expected: 'A' },
          unresolved: [],
        },
      ],
    },
  }
  const { details } = await tools.inspect_delta.execute('test', input, undefined, undefined, { cwd })
  const result = { role: 'toolResult', toolName: 'inspect_delta', isError: false, details }
  const reply = (text: string, last: unknown = result) =>
    deliver(
      { message: { stopReason: 'stop', content: [{ type: 'text', text }] } },
      { sessionManager: { getLeafEntry: () => ({ type: 'message', message: last }) } },
    )?.content[0].text
  const delivered = reply('R3')
  expect(delivered).toContain(related(filter).url)
  expect(delivered).toContain('"missingJoint":["range"]')
  expect(delivered).toContain('"joint":["range"]')
  expect(delivered).toContain(input.report.scenario.inputs)
  expect(delivered).toContain('B42')
  expect(delivered).toContain('"execution":"unknown"')
  const [tracker, supplied] = delivered?.split('\n\nSupplied separately (not tracker-verified):\n\n') ?? []
  expect(tracker.endsWith(`${url}\n\n    ${body}`)).toBe(true)
  expect(supplied.replace(/^ {4}/gm, '')).toBe(excerpt)
  expect(delivered).not.toContain('Unrelated prior discussion')
  expect(delivered).toContain(`Name match only: 42-catalog · ${oid}`)
  expect(delivered).not.toContain('Linked branch: 42-catalog')
  expect(delivered).not.toContain('Local names not checked')
  expect(details).toMatchObject({ changes: [], gaps: [], withheld: [] })
  expect(reply('Nobody has run these checks.')).toEqual(delivered)
  expect(reply('R3', { role: 'user' })).toBeUndefined()
  expect(reply('R3', { ...result, isError: true })).toBeUndefined()
  expect(reply('R3', { ...result, toolName: 'inspect_issue' })).toBeUndefined()
  expect(reply('R3', { ...result, details: { changes: [], gaps: [], withheld: [] } })).toBeUndefined()

  expect(reply('R3', { ...result, details: { proposal: 'Other report' } })).toBeUndefined()
  expect(reply('R3', { ...result, details: { handoff: 'Other report' } })).toBeUndefined()

  const blank = { ...input, report: { ...input.report, suppliedRecords: [' \t\n '] } }
  await expect(call('inspect_delta', blank)).rejects.toThrow(/suppliedRecords/)
})

it('audits the supplied declaration separately from decision-dependent current checks without changing the tracker delta', async () => {
  const url = `${related(filter).url}#issuecomment-81`
  const body = 'Build B41: date selection checked; the amount decision remains open.'
  publish(epic, { children: [filter] })
  publish(filter, {
    attached: true,
    draft: true,
    comments: [{ url, body, updatedAt: '2026-01-03T03:04:05Z' }],
  })
  const criteria = ['dates', 'amounts', 'total']
  const slices = [
    { id: 'dates', match: await observe(filter), covers: ['dates'], blockedBy: [], outcome: 'Select April invoices' },
    { id: 'amounts', covers: ['amounts'], blockedBy: [], outcome: 'Export invoice amounts' },
    { id: 'total', covers: ['total'], blockedBy: ['dates', 'amounts'], outcome: 'Add a final total row' },
  ]
  const jointChecks = [
    {
      id: 'date-bounds',
      criterion: 'dates',
      source: 'Include both April endpoints',
      rule: 'Select April invoices',
      method: 'Read invoice IDs in the export',
      observes: ['csv'],
      expected: 'A, B and C',
      contrast: { rule: 'Exclude April 30', expected: 'A and B' },
      unresolved: [],
    },
    {
      id: 'amount-rows',
      criterion: 'amounts',
      source: 'One row per selected invoice, regardless of net or gross',
      rule: 'Preserve invoice IDs on amount rows',
      method: 'Read invoice IDs in the export',
      observes: ['csv'],
      expected: 'A, B and C each appear once',
      contrast: { rule: 'Omit B', expected: 'Only A and C appear' },
      unresolved: [],
    },
    {
      id: 'total-position',
      criterion: 'total',
      source: 'The TOTAL row follows all invoice rows',
      rule: 'Put TOTAL last',
      method: 'Read row order in the export',
      observes: ['csv'],
      expected: 'TOTAL is the last row',
      contrast: { rule: 'Put TOTAL first', expected: 'TOTAL is the first row' },
      unresolved: [],
    },
  ]
  const decision = {
    id: 'D1',
    affects: ['amounts', 'total'],
    detail: 'Net gives 2025 cents; gross gives 2430 cents; which should the export use?',
  }
  const input = {
    epic: await observe(epic),
    slices,
    report: {
      reference: 'R1',
      criteria,
      declaration: { slices: slices.map(({ id, covers, blockedBy }) => ({ id, covers, blockedBy })), joint: criteria },
      scenario: {
        target: 'April export on B42',
        inputs: 'A 1200, B 480, C 750 cents gross; total gross 2430 and net 2025 cents',
        observations: [{ id: 'csv', source: 'The export exposes IDs, amounts and row order' }],
      },
      jointChecks,
      nonmatches: [],
      decisions: [decision],
      recordUrls: [url],
      suppliedRecords: ['External B41 record: total check skipped'],
    },
  }
  const run = (params: unknown) => tools.inspect_delta.execute('decision', params, undefined, undefined, { cwd })
  const result = await run(input)
  const details = result.details as { comparison: string }
  const retained = {
    changes: [{ kind: 'create', id: 'amounts', parent }, ...summary],
    gaps: [],
    withheld: [],
    declaration: { jointBasis: 'declared', joint: criteria, missingJoint: [] },
  }
  expect(details).toMatchObject({
    ...retained,
    plan: {
      jointBasis: 'proposed',
      checks: { 'date-bounds': 'planned', 'amount-rows': 'planned', 'total-position': 'planned' },
      joint: ['dates'],
      missingJoint: ['amounts', 'total'],
      evidence: { execution: 'unknown', required: ['csv'] },
    },
  })
  expect(result.content[0].text).toBe(details.comparison)
  expect(details.comparison).toContain(`- **D1 → amounts, total** · ${decision.detail}`)
  expect(details.comparison).toContain('"joint":["dates","amounts","total"]')
  expect(details.comparison).toContain('"missingJoint":["amounts","total"]')
  expect(details.comparison).toContain('draft OPEN · base main · head abc123')
  expect(details.comparison).toContain(url)
  expect(details.comparison).toContain(body)
  expect(details.comparison).toContain(input.report.suppliedRecords[0])
  expect(details.comparison).toContain('"execution":"unknown"')

  const grossChecks = [
    ...jointChecks,
    {
      ...jointChecks[1],
      id: 'gross-amounts',
      source: 'Operator chose gross amounts',
      rule: 'Export gross cents per invoice',
      method: 'Compare cents per ID',
      expected: 'A 1200, B 480, C 750 cents',
      contrast: { rule: 'Export net cents', expected: 'A 1000, B 400, C 625 cents' },
    },
    {
      ...jointChecks[2],
      id: 'gross-total',
      source: 'Operator chose the gross total',
      rule: 'Sum gross cents in the final row',
      method: 'Compare the final row with the ledger sum',
      expected: 'TOTAL 2430 cents',
      contrast: { rule: 'Sum net cents', expected: 'TOTAL 2025 cents' },
    },
  ]
  const resolved = await run({ ...input, report: { ...input.report, decisions: [], jointChecks: grossChecks } })
  expect(resolved.content[0].text).toContain('Operator chose gross amounts')
  expect(resolved.content[0].text).toContain('TOTAL 2430 cents')
  expect(resolved.content[0].text).not.toContain('**D1 →')
  expect(resolved.details).toMatchObject({
    ...retained,
    plan: {
      checks: { 'gross-amounts': 'planned', 'gross-total': 'planned', 'total-position': 'planned' },
      joint: criteria,
      missingJoint: [],
      evidence: { execution: 'unknown', required: ['csv'] },
    },
  })
  for (const invalid of [
    { ...decision, affects: undefined },
    { ...decision, affects: [] },
    { ...decision, affects: ['unknown'] },
  ]) {
    await expect(run({ ...input, report: { ...input.report, decisions: [invalid] } })).rejects.toThrow()
  }
  await expect(run({ ...input, report: { ...input.report, decisions: undefined } })).rejects.toThrow()
})

it('rechecks a handoff observation and delivers the partial older-build record with the fresh draft and dependency limits', async () => {
  const url = `${related(filter).url}#issuecomment-81`
  const body = 'Acceptance report B41:\n  CSV check: partial; P verified, Q not checked'
  const updatedAt = '2026-01-03T03:04:05Z'
  const comments = [{ url, body, updatedAt }]
  publish(filter, { body: 'Deliver purchases P and Q', comments, draft: true, hidden: 'incoming' })
  const observation = await observe(filter)
  const report = {
    observation,
    assessment: 'ready',
    basis: 'The acceptance check has not been run.',
    target: 'B42 staging CSV for P and Q',
    exclusions: 'No access beyond the CSV',
    checks: [
      {
        id: 'purchases',
        property: 'Both purchases appear with exact cents',
        method: 'Read the CSV by purchase ID',
        expected: 'P: 12 cents; Q: 20 cents',
        observes: ['csv'],
      },
    ],
    decisions: [],
    mandate: 'Prepare the handoff, not an authorization to execute',
    restrictions: 'Read-only',
    recordUrls: [url],
    suppliedRecords: ['External acceptance report, B41:\n  Q: not checked'],
  }
  const inspect = (token: string) =>
    tools.inspect_issue.execute(
      'handoff',
      { issue: `Acme/Books#${filter}`, report: { ...report, observation: token } },
      undefined,
      undefined,
      { cwd },
    )
  const partial = await inspect(observation)
  expect(partial.content[0].text).toContain('Handoff: unproved')
  expect(partial.content[0].text).toContain('0/1 open')

  publish(filter, { body: 'Deliver purchases P and Q', comments, draft: true, incoming: [epic], hidden: 'incoming' })
  await expect(inspect(observation)).rejects.toThrow(/changed/i)

  const fresh = await observe(filter)
  const result = await inspect(fresh)
  const details = result.details as { handoff: string; dependencies: string; blockersComplete: boolean }
  expect(details).toMatchObject({ dependencies: 'blocked', blockersComplete: false })
  expect(result.content[0].text).toBe(details.handoff)
  expect(details.handoff).toContain('https://github.com/Acme/Books/pull/12')
  expect(details.handoff).toContain('draft OPEN · base main · head abc123')
  expect(details.handoff).not.toContain('The acceptance check has not been run.')
  expect(details.handoff).toContain(fresh)
  expect(details.handoff).toContain(related(epic).url)
  expect(details.handoff).toContain('blockedBy')
  expect(details.handoff).toContain('B42')
  expect(details.handoff).toContain('Handoff: not ready')
  expect(details.handoff).toContain(url)
  expect(details.handoff.replace(/^ {4}/gm, '')).toContain(body)
  expect(details.handoff.replace(/^ {4}/gm, '')).toContain(report.suppliedRecords[0])
  expect(details.handoff).toContain('"execution":"unknown"')
  expect(details.handoff).toContain('"required":["csv"]')
  const last = { role: 'toolResult', toolName: 'inspect_issue', isError: false, details }
  const reply = (leaf: unknown) =>
    deliver(
      {
        message: {
          stopReason: 'stop',
          content: [{ type: 'text', text: 'All checks passed and delivery is authorized.' }],
        },
      },
      { sessionManager: { getLeafEntry: () => ({ type: 'message', message: leaf }) } },
    )
  expect(reply(last)?.content[0].text).toBe(details.handoff)
  expect(reply({ ...last, isError: true })).toBeUndefined()
  expect(reply({ role: 'user' })).toBeUndefined()
  const plain = await tools.inspect_issue.execute('plain', { issue: `Acme/Books#${filter}` }, undefined, undefined, {
    cwd,
  })
  expect(JSON.parse(plain.content[0].text)).toEqual(plain.details)
  expect(reply({ ...last, details: plain.details })).toBeUndefined()

  publish(filter, { body: 'Deliver purchases P and Q', draft: true, incoming: [prior] })
  await expect(inspect(fresh)).rejects.toThrow(/changed/i)
  const restored = (await inspect(await observe(filter))).content[0].text
  expect(restored).toContain('Handoff: ready')
  expect(restored).toContain(`Record unavailable: ${url}`)
  expect(restored).not.toContain('P verified')
  expect(restored).toContain('"execution":"unknown"')
})

it('distinguishes hidden work from a missing result and rechecks even when timestamps stay the same', async () => {
  publish(epic, { children: [filter] })
  publish(filter, { attached: true, hidden: 'incoming' })
  const root = await observe(epic)
  expect(await compare(root, await observe(filter))).toEqual(held)

  publish(filter, { attached: true, incoming: [prior] })
  publish(prior, { body: 'Existing CSV interface', outgoing: [filter] })
  const dates = await observe(filter)
  // Discovering the closed issue is not enough: its scope still needs classifying.
  expect(await compare(root, dates)).toEqual(held)
  const writer = await observe(prior)
  expect(await compare(root, dates, undefined, writer)).toEqual({
    changes: [{ kind: 'create', id: 'amounts', parent }, ...summary],
    gaps: [],
    withheld: [],
  })

  publish(prior, { body: 'Keep exact ledger cents per invoice ID', outgoing: [filter] })
  expect(await compare(root, dates, undefined, writer)).toEqual(held)
  expect(await compare(root, dates, await observe(prior))).toEqual({
    changes: [{ kind: 'attach', id: 'amounts', parent }, ...summary],
    gaps: [],
    withheld: [],
  })
})

it('holds creations with incomplete membership or outgoing edges but keeps an independent attachment', async () => {
  publish(epic, { children: [filter], hidden: 'children' })
  publish(filter, { attached: true })
  expect(await compare(await observe(epic), await observe(filter))).toEqual(held)
  publish(epic, { children: [filter] })
  publish(filter, { attached: true, hidden: 'outgoing' })
  const root = await observe(epic)
  const dates = await observe(filter)
  expect(await compare(root, dates)).toEqual(held)
  publish(prior)
  expect(await compare(root, dates, await observe(prior))).toEqual({
    ...held,
    changes: [{ kind: 'attach', id: 'amounts', parent }],
    withheld: ['total'],
  })
})

it('checks outgoing evidence even on an epic child classified as a nonmatch', async () => {
  publish(epic, { children: [filter, prior] })
  publish(filter, { attached: true })
  publish(prior, { body: 'Existing CSV interface', attached: true, hidden: 'outgoing' })
  const root = await observe(epic)
  const dates = await observe(filter)
  expect(await compare(root, dates, undefined, await observe(prior))).toEqual({
    ...held,
    gaps: [expect.stringContaining(`${related(prior).url}: incomplete dependents`)],
  })

  // The missing result was a dependent outside the child list. Inspect it before deciding.
  const amounts = 46
  publish(prior, { body: 'Existing CSV interface', attached: true, outgoing: [amounts] })
  const writer = await observe(prior)
  expect(await compare(root, dates, undefined, writer)).toEqual({
    ...held,
    gaps: [expect.stringContaining(related(amounts).url)],
  })
  publish(amounts, { body: 'Preserve gross cents by invoice ID', incoming: [prior] })
  expect(await compare(root, dates, await observe(amounts), writer)).toEqual({
    changes: [{ kind: 'attach', id: 'amounts', parent }, ...summary],
    gaps: [],
    withheld: [],
  })
})

it('repairs a proven dependency even when a partial child page omits one matched endpoint', async () => {
  publish(epic, { children: [filter, total], hidden: 'children' })
  publish(filter, { attached: true, outgoing: [total] })
  publish(prior, { attached: true })
  publish(total, { attached: true, incoming: [filter] })
  const root = await observe(epic)
  const dates = await observe(filter)
  const sum = await observe(total)
  expect(await compare(root, dates, await observe(prior), undefined, sum)).toEqual({
    changes: [{ kind: 'block', id: 'total', blockedBy: 'amounts' }],
    withheld: [],
    gaps: expect.arrayContaining([expect.stringContaining(`${parent}: incomplete children`)]),
  })

  // The same repair needs evidence in both dependency directions.
  publish(prior, { attached: true, hidden: 'outgoing' })
  expect(await compare(root, dates, await observe(prior), undefined, sum)).toMatchObject({
    changes: [],
    gaps: expect.arrayContaining([expect.stringContaining('incomplete dependents')]),
  })
})

it('never links an unlisted issue until it can join the epic', async () => {
  publish(epic, { children: [filter, total] })
  publish(filter, { attached: true, outgoing: [total] })
  publish(total, { attached: true, incoming: [filter] })
  const root = await observe(epic)
  const dates = await observe(filter)
  const sum = await observe(total)
  const proposal = async () => compare(root, dates, await observe(prior), undefined, sum)

  publish(prior, { hidden: 'parent' })
  expect(await proposal()).toEqual({
    changes: [],
    gaps: [expect.stringContaining(`${related(prior).url}: unverified parent link`)],
    withheld: [],
  })
  for (const attached of ['elsewhere', true] as const) {
    // Another epic, or the claimed parent contradicting its complete list.
    publish(prior, { attached })
    expect(await proposal()).toEqual({
      changes: [],
      gaps: [expect.stringContaining(`${related(prior).url}: conflicting parent link`)],
      withheld: [],
    })
  }
  publish(prior)
  expect(await proposal()).toEqual({
    changes: [
      { kind: 'attach', id: 'amounts', parent },
      { kind: 'block', id: 'total', blockedBy: 'amounts' },
    ],
    withheld: [],
    gaps: [],
  })
})

it('accepts positive membership from the epic unless the child contradicts it', async () => {
  publish(epic, { children: [filter, prior, total] })
  publish(filter, { attached: true, outgoing: [total] })
  publish(total, { attached: true, incoming: [filter] })
  const root = await observe(epic)
  const dates = await observe(filter)
  const sum = await observe(total)
  publish(prior, { hidden: 'parent' })
  expect(await compare(root, dates, await observe(prior), undefined, sum)).toEqual({
    changes: [{ kind: 'block', id: 'total', blockedBy: 'amounts' }],
    withheld: [],
    gaps: [],
  })
  publish(prior)
  expect(await compare(root, dates, await observe(prior), undefined, sum)).toEqual({
    changes: [],
    withheld: [],
    gaps: [expect.stringContaining(`${related(prior).url}: conflicting parent link`)],
  })
})

it('repairs only the missing prerequisite and returns no writes after reconciliation', async () => {
  publish(epic, { children: [filter, prior, total] })
  publish(filter, { attached: true, outgoing: [total] })
  publish(prior, { attached: true })
  publish(total, { attached: true, incoming: [filter] })
  const root = await observe(epic)
  const dates = await observe(filter)
  expect(await compare(root, dates, await observe(prior), undefined, await observe(total))).toEqual({
    changes: [{ kind: 'block', id: 'total', blockedBy: 'amounts' }],
    gaps: [],
    withheld: [],
  })
  publish(prior, { attached: true, outgoing: [total] })
  publish(total, { attached: true, incoming: [filter, prior] })
  expect(await compare(root, dates, await observe(prior), undefined, await observe(total))).toEqual({
    changes: [],
    gaps: [],
    withheld: [],
  })
})
