import type { ContextEvent } from '@oh-my-pi/pi-coding-agent'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { dispose } from '../../skills/feature/testing/goal/goal-scenario-sandbox.ts'
import { answeredQuestion, begun, EMPTY_LEAF_GRILLING, submit } from './feature-framing-controller-drivers.ts'
import { questionEntry, userEntry, type World, world } from './feature-framing-controller-world.ts'

afterEach(() => {
  vi.unstubAllEnvs()
  dispose()
})

const COMMON = ['answer-only', 'material', 'question', 'select-existing', 'wayfinder-offer']

type FormSchema = { properties: Record<string, { const?: string }> }

/** The ephemeral procedure's `Form:` lines, keyed by the kind each schema declares. */
async function forms(w: World): Promise<Map<string, FormSchema>> {
  const projected = await w.controller.project({ type: 'context', messages: [] } as unknown as ContextEvent, w.ctx())
  const message = projected?.messages?.at(-1)
  if (message?.role !== 'custom' || typeof message.content !== 'string') throw new Error('missing form guidance')
  const result = new Map<string, FormSchema>()
  for (const line of message.content.split('\n')) {
    if (!line.startsWith('Form: ')) continue
    const schema = JSON.parse(line.slice('Form: '.length)) as FormSchema
    const kind = schema.properties.kind?.const
    if (!kind) throw new Error('form schema does not identify its kind')
    result.set(kind, schema)
  }
  return result
}

/** Asserts the projection is the common kinds plus exactly the expected staged kinds. */
async function expectKinds(w: World, staged: string[]) {
  const projected = await forms(w)
  expect([...projected.keys()].sort()).toEqual([...COMMON, ...staged].sort())
  return projected
}

describe('progressive framing projection', () => {
  test('a Parent sees only the current stage form while stages advance, and reprojection within a stage is stable', async () => {
    const w = world()
    await begun(w)
    const first = await expectKinds(w, ['grilling'])
    expect([...(await forms(w))]).toEqual([...first])

    const grill = await answeredQuestion(w, 'grill')
    await submit(w, { ...EMPTY_LEAF_GRILLING, shape: 'parent', decisions: [grill] })
    await expectKinds(w, ['terminology'])

    const domain = await answeredQuestion(w, 'domain')
    expect((await submit(w, { kind: 'terminology', unresolved: [], decisions: [domain], terms: [] })).status).toBe(
      'accepted',
    )
    await expectKinds(w, ['module-design'])

    const design = await answeredQuestion(w, 'design')
    expect((await submit(w, { kind: 'module-design', unresolved: [], decisions: [design], modules: [] })).status).toBe(
      'accepted',
    )
    const last = await expectKinds(w, ['proposal'])
    const aggregate = last.get('proposal')?.properties.aggregate
    expect(aggregate).toMatchObject({ type: 'object', properties: { kind: { enum: ['uw', 'wayfinder'] } } })
  })

  test('a Leaf jumps from grilling straight to the proposal form', async () => {
    const w = world()
    await begun(w)
    const grill = await answeredQuestion(w, 'grill')
    expect((await submit(w, { ...EMPTY_LEAF_GRILLING, decisions: [grill] })).status).toBe('accepted')
    await expectKinds(w, ['proposal'])
  })

  test('a registered Wayfinder offer exposes the proposal early without hiding the current stage', async () => {
    const w = world()
    await begun(w)
    await expectKinds(w, ['grilling'])
    expect(
      (await submit(w, { kind: 'wayfinder-offer', question: 'Map the queue as a Wayfinder?' }, 'call-wf')).status,
    ).toBe('waiting')
    await expectKinds(w, ['grilling', 'proposal'])

    w.entries.push(questionEntry('q-wf', 'call-wf'), userEntry('u-wf', 'Yes, map it.'))
    await expectKinds(w, ['grilling', 'proposal'])
  })
})
