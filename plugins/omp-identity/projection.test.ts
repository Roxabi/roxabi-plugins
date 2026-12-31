import { describe, expect, it, vi } from 'vitest'
import { acceptDecisionProjection, projectDecisionCards } from './state.ts'

vi.mock('bun:sqlite', () => ({ Database: class {} }))

const card = (n: number, extra: Record<string, unknown> = {}) => ({
  reference: `D${String(n).padStart(3, '0')}`,
  pr: n,
  goal: `Goal ${n}`,
  at: n,
  binding: n.toString(16).padStart(32, '0'),
  project: 'app',
  delegated: false,
  ...extra,
})
const reply = (cards: unknown[], extra: Record<string, unknown> = {}) => ({
  version: 1,
  ids: [],
  cards,
  missing: 0,
  ...extra,
})

describe('acceptDecisionProjection', () => {
  it('orders operator, coordinator then autonomous cards and caps at 16 within 16 KiB', () => {
    const cards = [
      card(1, { delegated: true, responder: 'independent' }),
      card(2, { delegated: true }),
      card(3),
      ...Array.from({ length: 30 }, (_, i) => card(10 + i, { goal: 'é'.repeat(300), project: 'p'.repeat(255) })),
    ]
    const accepted = acceptDecisionProjection(reply(cards))
    expect(accepted?.cards).toHaveLength(16)
    expect(accepted?.cards.slice(0, 2).map((c) => c.reference)).toEqual(['D003', 'D010'])
    expect(Buffer.byteLength(JSON.stringify(accepted))).toBeLessThan(16 * 1024)
    const small = acceptDecisionProjection(reply(cards.slice(0, 3)))
    expect(small?.cards.map((c) => [c.reference, c.responder])).toEqual([
      ['D003', undefined],
      ['D002', undefined],
      ['D001', 'independent'],
    ])
  })

  it('drops cards that could mislead and rejects a malformed reply', () => {
    const bad = [
      card(1, { responder: 'coordinator' }), // autonomous but not delegated
      card(2, { responder: 'operator', delegated: true }),
      card(3, { binding: 'z' }),
      card(4, { project: '/home/me/app' }),
      card(5, { reference: 'D5' }),
      card(6),
      card(6),
      { ...card(7), goal: 'a\nb\u0000c' },
    ]
    const accepted = acceptDecisionProjection(reply(bad, { ids: ['abcdef012345:1:2', 'abcdef012345:1:2'], missing: 2 }))
    expect(accepted?.cards.map((c) => c.reference)).toEqual(['D006', 'D007'])
    expect(accepted?.cards[1].goal).toBe('a b c')
    expect(accepted).toMatchObject({ ids: ['abcdef012345:1:2'], missing: 2 })
    for (const value of [
      undefined,
      reply([], { version: 2 }),
      reply([], { ids: ['nope'] }),
      reply([], { missing: -1 }),
      reply([], { cards: 'x' }),
    ])
      expect(acceptDecisionProjection(value)).toBeUndefined()
  })
})

describe('projectDecisionCards', () => {
  const bus = (answer?: (request: { result?: unknown; repos: unknown; tree?: string; sessionId?: string }) => void) => {
    const emit = vi.fn((_channel: string, request: never) => answer?.(request))
    return { emit, hasListeners: vi.fn(() => answer !== undefined) }
  }

  it('is unanswered without a listener, or with an invalid reply', () => {
    expect(projectDecisionCards(bus(), 'omp-review-loop', ['/a/repo/.git'], undefined, 's')).toBeUndefined()
    expect(projectDecisionCards(bus(), 'omp-review-loop', [], undefined, 's')).toEqual({
      ids: [],
      cards: [],
      missing: 0,
    })
    expect(
      projectDecisionCards(
        bus((r) => (r.result = { version: 1 })),
        'omp-review-loop',
        ['/a/repo/.git'],
        undefined,
        's',
      ),
    ).toBeUndefined()
  })

  it('sends only names, tree and session, and returns the revalidated reply', () => {
    const b = bus((r) => {
      r.result = reply([card(9, { delegated: true, responder: 'coordinator' })])
    })
    const projected = projectDecisionCards(b, 'omp-review-loop', ['/a/repo/.git', '/a/repo/.git'], '/tree', 'session')
    expect(b.emit).toHaveBeenCalledOnce()
    expect(b.emit.mock.calls[0][0]).toBe('omp-review-loop:projection')
    expect(b.emit.mock.calls[0][1]).toMatchObject({
      version: 1,
      repos: [{ repo: '/a/repo/.git', project: 'repo' }],
      tree: '/tree',
      sessionId: 'session',
    })
    expect(projected?.cards).toEqual([card(9, { delegated: true, responder: 'coordinator' })])
  })
})
