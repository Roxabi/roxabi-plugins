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
}
function publish(
  n: number,
  { body, comments = [], children = [], attached, incoming = [], outgoing = [], hidden }: Relations = {},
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

  const blank = { ...input, report: { ...input.report, suppliedRecords: [' \t\n '] } }
  await expect(call('inspect_delta', blank)).rejects.toThrow(/suppliedRecords/)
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
