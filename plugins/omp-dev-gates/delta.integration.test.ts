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
  children?: number[]
  attached?: boolean
  incoming?: number[]
  outgoing?: number[]
  hidden?: 'incoming' | 'outgoing' | 'children'
}
function publish(n: number, { body, children = [], attached, incoming = [], outgoing = [], hidden }: Relations = {}) {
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
    parent: attached ? related(epic) : null,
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
  writeFileSync(join(cwd, `number=${n}.json`), JSON.stringify({ data: { repository: { ...repository, issue } } }))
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
  }>
}
const tools: Record<string, Tool> = {}
devGates({
  zod,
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
