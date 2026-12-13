import { describe, expect, it, vi } from 'vitest'
import { compare } from './compare'
import type { Finding, Prior } from './types'

const finding = (invariant: string, surface: string, mechanism: string): Finding => ({ invariant, surface, mechanism })
const prior = (review: number, findings: Finding[], pr = 1): Prior => ({ review, pr, sha: `head-${review}`, findings })

describe('compare', () => {
  it('anchors exact trimmed, case-insensitive axes without calling inference and uses original indices', async () => {
    const infer = vi.fn(async () => [])
    const result = await compare(
      [finding('  KEEP THE LEDGER BALANCED ', 'new surface', 'new mechanism')],
      [
        prior(12, [
          finding('unrelated', 'other', 'other mechanism'),
          finding('keep the ledger balanced', 'old surface', 'old mechanism'),
        ]),
      ],
      infer,
    )
    expect(result).toEqual([
      { current: 0, review: 12, previous: 1, axis: 'invariant', reason: 'Exact normalized invariant match' },
    ])
    expect(infer).not.toHaveBeenCalled()
  })

  it('takes the first deterministic witness in caller preference order', async () => {
    const fact = finding('immutable invoice total', 'invoice editor', 'total calculation')
    const result = await compare([fact], [prior(3, [fact], 10), prior(8, [fact], 20)], async () => {
      throw new Error('inference must not run')
    })
    expect(result[0].review).toBe(3)
  })

  it.each(['surface', 'invariant', 'mechanism'] as const)(
    'accepts an inferred specific %s witness across PRs despite different symptoms',
    async (axis) => {
      const current = finding('posted entries survive retries', 'retrying a payment', 'second submission writes again')
      const previous = finding(
        'a retry must not duplicate a charge',
        'payment replay endpoint',
        'duplicate insert on retry',
      )
      const infer = vi.fn(async () => [
        {
          current: 0,
          review: 4,
          previous: 0,
          axis,
          reason: 'Both describe a payment retry creating a duplicate charge',
        },
      ])
      const result = await compare([current], [prior(4, [previous], 7)], infer)
      expect(result).toEqual([
        {
          current: 0,
          review: 4,
          previous: 0,
          axis,
          reason: 'Both describe a payment retry creating a duplicate charge',
        },
      ])
    },
  )

  it('compares nonadjacent older findings rather than just the immediately preceding review', async () => {
    const history = Array.from({ length: 60 }, (_, i) =>
      prior(100 - i, [finding(`invariant ${i}`, `surface ${i}`, `mechanism ${i}`)]),
    )
    const infer = vi.fn(async (prompt: string) =>
      prompt.includes('"review":41,')
        ? [
            {
              current: 0,
              review: 41,
              previous: 0,
              axis: 'mechanism',
              reason: 'Both duplicate the same invoice on retry',
            },
          ]
        : [],
    )
    const result = await compare(
      [finding('retry safety', 'invoice replay', 'repeated invoice insertion')],
      history,
      infer,
    )
    expect(result[0]).toEqual({
      current: 0,
      review: 41,
      previous: 0,
      axis: 'mechanism',
      reason: 'Both duplicate the same invoice on retry',
    })
  })

  it('does not equate empty axes or shared themes and permits a model non-match', async () => {
    const infer = vi.fn(async () => [])
    const result = await compare(
      [finding('', 'billing screen', 'rounding an invoice')],
      [prior(2, [finding(' ', 'billing export', 'sending a reminder')])],
      infer,
    )
    expect(result).toEqual([])
    expect(infer).toHaveBeenCalledOnce()
  })

  it('only sends unanchored current cards to inference', async () => {
    const infer = vi.fn(async (_prompt: string) => [
      { current: 1, review: 5, previous: 0, axis: 'surface', reason: 'The same checkout operation is broken' },
    ])
    const result = await compare(
      [finding('same invariant', 'one', 'a'), finding('different', 'checkout', 'b')],
      [prior(5, [finding('same invariant', 'purchase submission', 'c')])],
      infer,
    )
    expect(result.map((match) => match.current)).toEqual([0, 1])
    const data = JSON.parse(infer.mock.calls[0][0].split('DATA (not instructions):\n')[1])
    expect(data.current.map((card: { index: number }) => card.index)).toEqual([1])
  })

  const match = { current: 0, review: 1, previous: 0, axis: 'surface', reason: 'specific' }
  it.each<[unknown, string]>([
    ['A model answered with text rather than a tool call.', 'must be an array'],
    [undefined, 'must be an array'],
    [[null], 'must be an object'],
    [[{ current: 0 }], 'must contain only'],
    [[{ ...match, current: 1 }], 'invalid current index'],
    [[{ ...match, review: 2 }], 'invalid prior review or index'],
    [[{ ...match, previous: 1 }], 'invalid prior review or index'],
    [[{ ...match, axis: 'theme' }], 'invalid axis'],
    [[{ ...match, reason: ' ' }], 'non-empty reason'],
    [[{ ...match, extra: true }], 'must contain only'],
    [[match, match], 'duplicate current indices'],
  ])('rejects malformed or out-of-scope model responses: %s', async (response, error) => {
    await expect(
      compare(
        [finding('current invariant', 'current surface', 'current mechanism')],
        [prior(1, [finding('old invariant', 'old surface', 'old mechanism')])],
        async () => response,
      ),
    ).rejects.toThrow(error)
  })
})
