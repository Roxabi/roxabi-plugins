import { describe, expect, it } from 'vitest'
import { deriveProgress, type Fact, inherit, type StepBack } from './progress.ts'

const review = (id: string, ...answers: string[]): Fact => ({ type: 'review', review: id, answers })
const refused = (id: string, ...answers: string[]): Fact[] => [
  review(id, ...answers),
  { type: 'verdict', review: id, verdict: 'refused' },
]
const approved = (id: string, ...answers: string[]): Fact[] => [
  review(id, ...answers),
  { type: 'verdict', review: id, verdict: 'approved' },
]
const done = (id: string, stepBack: StepBack): Fact => ({ type: 'step-back', review: id, stepBack })

/** A first refusal, then three failed corrections, each step back completed except the last opinion. */
const cycle: Fact[] = [
  ...refused('r0'),
  ...refused('r1', 'r0'),
  done('r1', 'diagnosis'),
  ...refused('r2', 'r1'),
  done('r2', 'assessment'),
  ...refused('r3', 'r2'),
]

describe('one chain', () => {
  it('requires nothing after a first refusal, then a diagnosis, an assessment and an opinion', () => {
    expect(deriveProgress(cycle.slice(0, 2)).get('r0')).toEqual({ verdict: 'refused', n: 0, due: [] })
    expect(deriveProgress(cycle.slice(0, 4)).get('r1')).toEqual({ verdict: 'refused', n: 1, due: ['diagnosis'] })
    expect(deriveProgress(cycle.slice(0, 7)).get('r2')).toEqual({ verdict: 'refused', n: 2, due: ['assessment'] })
    expect(deriveProgress(cycle).get('r3')).toEqual({ verdict: 'refused', n: 3, due: ['opinion'] })
  })

  it('restarts the cycle once the opinion is answered', () => {
    const progress = deriveProgress([...cycle, done('r3', 'opinion'), ...refused('r4', 'r3')])
    expect(progress.get('r3')).toEqual({ verdict: 'refused', n: 0, due: [] })
    expect(progress.get('r4')).toEqual({ verdict: 'refused', n: 1, due: ['diagnosis'] })
  })

  it('makes the answer to an early opinion due, and changes nothing else until it comes', () => {
    const facts: Fact[] = [...cycle.slice(0, 4), { type: 'opinion', review: 'r1' }]
    expect(deriveProgress(facts).get('r1')).toEqual({ verdict: 'refused', n: 1, due: ['diagnosis', 'opinion'] })
    expect(deriveProgress([...facts, done('r1', 'opinion')]).get('r1')).toMatchObject({ n: 0, due: ['diagnosis'] })
  })

  it('keeps the count and the opinion due while it is unanswered', () => {
    expect(deriveProgress([...cycle, ...refused('r4', 'r3')]).get('r4')).toEqual({
      verdict: 'refused',
      n: 4,
      due: ['diagnosis', 'opinion'],
    })
  })

  it('restarts on an early opinion, including one answered while the correction is under review', () => {
    const early = [...cycle.slice(0, 8), done('r2', 'opinion')]
    expect(deriveProgress([...early, ...refused('r3', 'r2')]).get('r3')).toMatchObject({ n: 1, due: ['diagnosis'] })

    const during: Fact[] = [...cycle.slice(0, 8), review('r3', 'r2'), done('r2', 'opinion')]
    expect(deriveProgress(during).get('r3')).toEqual({ verdict: 'pending', n: 0, due: [] })
    during.push({ type: 'verdict', review: 'r3', verdict: 'refused' })
    expect(deriveProgress(during).get('r3')).toMatchObject({ n: 1, due: ['diagnosis'] })
  })

  it('closes the chain on approval: a later refusal starts from zero', () => {
    const progress = deriveProgress([...cycle.slice(0, 8), ...approved('ok', 'r2'), ...refused('later')])
    expect(progress.get('ok')).toEqual({ verdict: 'approved', n: 0, due: [] })
    expect(progress.get('later')).toEqual({ verdict: 'refused', n: 0, due: [] })
  })

  it('completes only the step back that was given', () => {
    const facts = [...cycle.slice(0, 7), done('r2', 'diagnosis')]
    expect(deriveProgress(facts).get('r2')).toMatchObject({ n: 2, due: ['assessment'] })
  })
})

describe('several corrections', () => {
  // Both answer r1 (n = 1). Only `left` fails again, so the branches differ.
  const parallel: Fact[] = [
    ...cycle.slice(0, 5),
    ...refused('left', 'r1'),
    ...refused('left2', 'left'),
    ...refused('right', 'r1'),
  ]

  it('counts parallel corrections of one refusal separately', () => {
    const progress = deriveProgress(parallel)
    expect(progress.get('left2')).toMatchObject({ n: 3, due: ['assessment', 'opinion'] })
    expect(progress.get('right')).toMatchObject({ n: 2, due: ['assessment'] })
  })

  it('joins them at the highest value, plus one only if refused, in either order', () => {
    const facts = [...refused('a'), ...refused('b'), ...refused('b1', 'b'), done('b1', 'diagnosis')]
    for (const answers of [
      ['a', 'b1'],
      ['b1', 'a'],
    ]) {
      expect(deriveProgress([...facts, review('join', ...answers)]).get('join')).toMatchObject({ n: 1, due: [] })
      expect(deriveProgress([...facts, ...refused('join', ...answers)]).get('join')).toMatchObject({
        n: 2,
        due: ['assessment'],
      })
    }
  })

  it('keeps the step backs still due on either parent', () => {
    const facts = [...refused('a'), ...refused('a1', 'a'), ...cycle]
    expect(inherit(deriveProgress(facts), ['r3', 'a1'])).toEqual({ n: 3, due: ['diagnosis', 'opinion'] })
    expect(deriveProgress([...facts, ...refused('join', 'r3', 'a1')]).get('join')).toMatchObject({
      n: 4,
      due: ['diagnosis', 'opinion'],
    })
  })

  it('keeps an inherited step back due after an early opinion on the join', () => {
    const facts = [...refused('a'), ...refused('a1', 'a'), ...refused('b'), ...refused('join', 'a1', 'b')]
    expect(deriveProgress([...facts, done('join', 'opinion')]).get('join')).toEqual({
      verdict: 'refused',
      n: 0,
      due: ['diagnosis', 'assessment'],
    })
  })
})

describe('a replacement PR after five refusals', () => {
  it('requires a strategic assessment when every earlier step back was completed', () => {
    const facts = [
      ...cycle,
      done('r3', 'opinion'),
      ...refused('r4', 'r3'),
      done('r4', 'diagnosis'),
      ...refused('replacement', 'r4'),
    ]
    expect(deriveProgress(facts).get('replacement')).toEqual({ verdict: 'refused', n: 2, due: ['assessment'] })
  })

  it('requires a new one when only the opinion is missing from the history', () => {
    const facts = [...cycle, ...refused('r4', 'r3'), ...refused('replacement', 'r4')]
    expect(deriveProgress(facts).get('replacement')?.due).toEqual(['diagnosis', 'assessment', 'opinion'])
    const diagnosed = [...cycle, ...refused('r4', 'r3'), done('r4', 'diagnosis'), ...refused('replacement', 'r4')]
    expect(deriveProgress(diagnosed).get('replacement')?.due).toEqual(['assessment', 'opinion'])
  })

  it('still requires it when the history holds no step back', () => {
    const facts = [
      ...refused('r0'),
      ...refused('r1', 'r0'),
      ...refused('r2', 'r1'),
      ...refused('r3', 'r2'),
      ...refused('r4', 'r3'),
      ...refused('replacement', 'r4'),
    ]
    expect(deriveProgress(facts).get('replacement')?.due).toEqual(['diagnosis', 'assessment', 'opinion'])
  })
})

describe('facts that do not name one refusal', () => {
  it.each<[string, Fact[], string]>([
    ['an unknown parent', [review('x', 'missing')], 'Review missing is not a recorded refusal'],
    ['one unknown parent among several', [...refused('a'), review('x', 'a', 'missing')], 'Review missing is not'],
    ['a parent refused only later', [review('x', 'a'), ...refused('a')], 'Review a is not a recorded refusal'],
    ['a parent still pending', [review('a'), review('x', 'a')], 'Review a is not a recorded refusal'],
    ['an approved parent', [...approved('a'), review('x', 'a')], 'Review a is not a recorded refusal'],
    ['a review answering itself', [review('x', 'x')], 'Review x is not a recorded refusal'],
    ['two reviews with one name', [...refused('a'), review('a')], 'Review a is recorded twice'],
    ['a second verdict', [...refused('a'), ...approved('a').slice(1)], 'Review a is not awaiting a verdict'],
    ['a step back on no refusal', [review('a'), done('a', 'opinion')], 'Review a is not a recorded refusal'],
  ])('rejects %s', (_name, facts, message) => {
    expect(() => deriveProgress(facts)).toThrow(message)
  })
})
