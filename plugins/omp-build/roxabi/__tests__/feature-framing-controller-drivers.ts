import type { ContextEvent } from '@oh-my-pi/pi-coding-agent'
import { expect } from 'vitest'
import type { FramingSourceRequest } from '../feature-framing-contract.ts'
import { ARGS, questionEntry, userEntry, type World } from './feature-framing-controller-world.ts'

let sequence = 0
export async function supplyToken(w: World, ctx = w.ctx()): Promise<string> {
  const projected = await w.controller.project({ type: 'context', messages: [] } as unknown as ContextEvent, ctx)
  const last = projected?.messages?.at(-1)
  const content = last && 'content' in last ? String(last.content) : ''
  const match = /^Supply token: (\S+)$/m.exec(content)
  if (!match?.[1]) throw new Error('framing projection is missing')
  return match[1]
}

export async function submit(w: World, form: unknown, toolCallId = `call-${++sequence}`) {
  return w.controller.submit(
    { supplyToken: await supplyToken(w), formJson: JSON.stringify(form) },
    { ctx: w.ctx(), toolCallId, signal: new AbortController().signal },
  )
}

export const codes = (result: { diagnostics: readonly { code: string }[] }) =>
  result.diagnostics.map((item) => item.code)

export async function begun(w: World, source: FramingSourceRequest = { kind: 'free-text', acceptedArgs: ARGS }) {
  const lease = w.controller.begin(source, w.ctx())
  await w.controller.start(lease)
  return lease
}

export async function answeredQuestion(w: World, entry: string) {
  const call = `call-${entry}`
  expect((await submit(w, { kind: 'question', question: `Question ${entry}?` }, call)).status).toBe('waiting')
  w.entries.push(questionEntry(`q-${entry}`, call), userEntry(`u-${entry}`, `Answer ${entry}`))
  return { questionEntryId: `q-${entry}`, answerEntryId: `u-${entry}`, decision: `Decision ${entry}` }
}

export const EMPTY_LEAF_GRILLING = { kind: 'grilling', shape: 'leaf', unresolved: [], decisions: [], terms: [] }
export const RETRY_ONCE = 'Retry failed exports once'

export async function resolveExportRetryDecision(w: World, proposal: unknown, assertUnwritten: () => void) {
  const question = 'How many times should a failed export be retried?'
  const unresolved = await submit(w, { ...EMPTY_LEAF_GRILLING, unresolved: [question] })
  expect(unresolved.status).toBe('waiting')
  expect(codes(unresolved)).toEqual(['framing-decisions-unresolved'])
  expect((await submit(w, EMPTY_LEAF_GRILLING)).status).not.toBe('accepted')
  expect((await submit(w, proposal)).status).not.toBe('accepted')
  assertUnwritten()

  const call = 'call-export-retry'
  expect((await submit(w, { kind: 'question', question }, call)).status).toBe('waiting')
  const decision = { questionEntryId: 'q-retry', answerEntryId: 'u-retry', decision: RETRY_ONCE }
  const synthetic = { ...decision, answerEntryId: 'synthetic-retry' }
  w.entries.push(
    questionEntry(decision.questionEntryId, call),
    userEntry(synthetic.answerEntryId, 'Once', { synthetic: true }),
  )
  const waiting = await submit(w, { ...EMPTY_LEAF_GRILLING, decisions: [synthetic] })
  expect(waiting.status).toBe('waiting')
  expect(codes(waiting)).toEqual(['framing-answer-pending'])
  w.runtime.idle = true
  await w.controller.act(w.ctx())
  expect(w.runtime.confirms).toBe(0)
  assertUnwritten()
  w.runtime.idle = false

  w.entries.push(userEntry(decision.answerEntryId, 'Retry failed exports once, then stop.'))
  const missing = await submit(w, EMPTY_LEAF_GRILLING)
  expect(missing.status).toBe('refused')
  expect(codes(missing)).toEqual(['framing-stage-decision-missing'])
  const invalid = await submit(w, { ...EMPTY_LEAF_GRILLING, decisions: [synthetic] })
  expect(invalid.status).toBe('refused')
  expect(codes(invalid)).toEqual(['framing-material-entry-shape'])
  assertUnwritten()
  return decision
}

export async function restageAfterExportQuestion(w: World, proposal: object, assertUnwritten: () => void) {
  const call = 'call-export-outcome'
  const question = 'Should the recorded export outcome include terminal failures?'
  const decision = {
    questionEntryId: 'q-export-outcome',
    answerEntryId: 'u-export-outcome',
    decision: 'Record success and terminal failure.',
  }
  w.runtime.idle = false
  expect((await submit(w, { kind: 'question', question }, call)).status).toBe('waiting')
  w.entries.push(questionEntry(decision.questionEntryId, call))
  const unanswered = await submit(w, proposal)
  expect(unanswered.status).toBe('waiting')
  expect(codes(unanswered)).toEqual(['framing-answer-pending'])
  assertUnwritten()

  w.entries.push(userEntry(decision.answerEntryId, 'Yes, record the terminal failure too.'))
  expect((await submit(w, proposal)).status).toBe('refused')
  expect(codes(await submit(w, { ...proposal, decisions: [decision] }))).toEqual(['framing-proposal-staged'])
  const staged = w.controller.view()?.phase
  expect(staged?.kind).toBe('proposal-ready')
  assertUnwritten()

  w.runtime.idle = true
  w.runtime.choices.push('defer')
  await w.controller.act(w.ctx())
  expect(w.runtime.confirms).toBe(2)
  expect(w.controller.view()?.phase).toEqual(staged)
  assertUnwritten()
}

export async function leafInterview(w: World) {
  await begun(w)
  const decision = await answeredQuestion(w, 'grill')
  const grilling = await submit(w, {
    ...EMPTY_LEAF_GRILLING,
    decisions: [decision],
    terms: [{ term: 'queue', meaning: 'FIFO request buffer' }],
  })
  expect(grilling.status).toBe('accepted')
}

const sections = { origin: 'Origin', context: 'Context', change: 'Change' }
export function leafProposal(
  vocabulary: unknown[] = [
    {
      term: 'queue',
      invariant: { kind: 'new', draftKey: 'queue-term' },
      criterion: { kind: 'new', draftKey: 'glossary' },
    },
  ],
) {
  return {
    kind: 'proposal',
    decisions: [],
    modules: [],
    vocabulary,
    aggregate: {
      kind: 'uw',
      root: 'root',
      edges: [],
      coverage: [],
      foundations: [],
      members: [
        {
          kind: 'uw',
          slot: { kind: 'new', key: 'root' },
          title: 'Request queue',
          draft: {
            criteria: [{ kind: 'new', draftKey: 'glossary', statement: 'The glossary defines queue' }],
            invariants: [{ kind: 'new', draftKey: 'queue-term', statement: 'A queue is a FIFO request buffer' }],
            exclusions: [],
            openQuestions: [],
            sections,
          },
          factors: { files: 1, risk: 1, architecture: 1, unknowns: 1, domains: 1 },
          tierOverride: null,
          labels: { add: [], remove: [] },
          merges: [],
          normalization: [
            {
              origin: null,
              decision: {
                kind: 'new',
                target: { kind: 'new', draftKey: 'glossary' },
                reason: 'Operator chose the term',
              },
            },
            {
              origin: null,
              decision: {
                kind: 'new',
                target: { kind: 'new', draftKey: 'queue-term' },
                reason: 'Operator chose the term',
              },
            },
            ...(['origin', 'context', 'change'] as const).map((section) => ({
              origin: null,
              decision: {
                kind: 'new',
                target: { kind: 'section', section, range: { start: 0, end: sections[section].length } },
                reason: 'Interview context',
              },
            })),
          ],
        },
      ],
    },
  }
}
