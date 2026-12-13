import { describe, expect, it, vi } from 'vitest'
import { compare } from './compare'
import { ReviewLoop } from './loop'
import type { Candidate, Compare, Decision, Entry, Finding, Journal, Match, ReviewEvent } from './types'

class MemoryJournal implements Journal {
  private entries: Entry[] = []

  lastId() {
    return this.entries.at(-1)?.id ?? 0
  }

  read() {
    return structuredClone(this.entries)
  }

  append(expectedLastId: number, tree: string, event: ReviewEvent) {
    if (expectedLastId !== this.lastId()) throw new Error('Stale journal')
    const entry = { id: expectedLastId + 1, at: expectedLastId + 1, tree, event: structuredClone(event) }
    this.entries.push(entry)
    return structuredClone(entry)
  }

  close() {}
}

const sha = (digit: string) => digit.repeat(40)
const candidate = (pr: number, digit: string, tier: Candidate['tier'] = 'L'): Candidate => ({
  stream: 'checkout',
  pr,
  sha: sha(digit),
  tier,
})
const finding = (invariant: string, surface: string, mechanism: string): Finding => ({ invariant, surface, mechanism })
const first = finding('One charge per purchase', 'checkout submission', 'duplicate insert')
const second = finding('Stock stays reserved', 'stock reservation', 'lost update')
const design: Decision = {
  invariant: 'One charge per purchase',
  assumption: 'Submission runs only once',
  choice: 'redesign',
  plan: 'Persist a unique purchase key before charging',
  changesScope: false,
}
const realCompare: Compare = (current, history) => compare(current, history, async () => [])

async function begin(loop: ReviewLoop, c: Candidate) {
  const status = await loop.run({ kind: 'begin', ...c }, realCompare)
  if (!('review' in status)) throw new Error('Expected an active review')
  return status.review
}

async function block(loop: ReviewLoop, review: number, digit: string, findings: Finding[], comparator = realCompare) {
  return loop.run({ kind: 'verdict', review, sha: sha(digit), verdict: 'block', findings }, comparator)
}

function answer(loop: ReviewLoop, review: number, action: 'confirm' | 'keep' | 'stop') {
  const state = loop.status()
  if (state.phase === 'idle') throw new Error('Expected review status')
  return loop.operator(review, action, state.decisionId)
}

describe('review loop', () => {
  it('finds multiple recurring findings across PRs even after an approval', async () => {
    const loop = new ReviewLoop(new MemoryJournal(), 'tree-a')
    const original = await begin(loop, candidate(1, 'a'))
    await block(loop, original, 'a', [first, second])
    const approved = await begin(loop, candidate(1, 'b'))
    await loop.run({ kind: 'verdict', review: approved, sha: sha('b'), verdict: 'approve', findings: [] }, realCompare)
    const next = await begin(loop, { ...candidate(2, 'c'), from: 1 })
    const result = await block(loop, next, 'c', [
      finding(first.invariant, 'new checkout', 'new mechanism'),
      finding('another invariant', second.surface, 'another mechanism'),
    ])
    expect(result.phase).toBe('diagnosis')
    if (!('matches' in result)) throw new Error('Expected review status')
    expect(result.matches).toMatchObject([
      { current: 0, review: original, previous: 0, axis: 'invariant', pr: 1, sha: sha('a'), finding: first },
      { current: 1, review: original, previous: 1, axis: 'surface', pr: 1, sha: sha('a'), finding: second },
    ])
    expect(result.stats).toMatchObject({ blocks: 2, recurrences: 1, crossPR: 1 })
  })

  it('rejects stale verdicts and duplicate reviews without consuming the active review', async () => {
    const loop = new ReviewLoop(new MemoryJournal(), 'tree-a')
    const review = await begin(loop, candidate(1, 'a'))
    await expect(block(loop, review, 'b', [first])).rejects.toThrow('pinned SHA')
    expect(loop.gate()).toMatchObject({ review, phase: 'reviewing', sha: sha('a') })
    await block(loop, review, 'a', [first])
    await expect(
      loop.run({ kind: 'verdict', review, sha: sha('a'), verdict: 'block', findings: [second] }, realCompare),
    ).rejects.toThrow('active review')
    await expect(begin(loop, candidate(1, 'a'))).rejects.toThrow('Already reviewed')
    expect(loop.status()).toMatchObject({ phase: 'correction', findings: [first] })
  })

  it('does not count the same SHA on parallel PRs as a recurrence', async () => {
    const journal = new MemoryJournal()
    const left = new ReviewLoop(journal, 'tree-a')
    const right = new ReviewLoop(journal, 'tree-b')
    const a = await begin(left, candidate(1, 'a'))
    const b = await begin(right, candidate(2, 'a'))
    await block(left, a, 'a', [first])
    const infer = vi.fn(async () => [])
    const result = await block(right, b, 'a', [first], infer)
    expect(infer).not.toHaveBeenCalled()
    expect(result).toMatchObject({ phase: 'correction', matches: [], stats: { recurrences: 0 } })
  })

  it.each([
    ['S', 1],
    ['M', 2],
    ['L', 3],
  ] as const)('grants one technical extension per %s PR, even across restarts', async (tier, limit) => {
    const journal = new MemoryJournal()
    const loop = new ReviewLoop(journal, 'tree-a')
    for (let n = 1; n <= limit; n++) {
      const digit = String(n)
      const review = await begin(loop, candidate(1, digit, tier))
      const result = await block(loop, review, digit, [first])
      expect(result).toMatchObject({ blocks: n, limit })
      if (n === 1 && n < limit) {
        expect(result.phase).toBe('correction')
        continue
      }
      expect(result.phase).toBe('diagnosis')
      expect(loop.gate()).toMatchObject({ review, phase: 'diagnosis' })
      expect(await loop.run({ kind: 'decision', review, decision: design }, realCompare)).toMatchObject({
        phase: 'correction',
        stats: { operatorConfirmed: 0 },
      })
      expect(loop.gate()).toBeUndefined()
    }
    const resumed = new ReviewLoop(journal, 'tree-b')
    for (const digit of ['d', 'e']) {
      const review = await begin(resumed, candidate(1, digit, tier))
      const blocked = await block(resumed, review, digit, [second])
      expect(blocked.phase).toBe('diagnosis')
      const plan: Decision = { ...design, invariant: second.invariant, plan: 'Reserve stock in the transaction' }
      const result = await resumed.run({ kind: 'decision', review, decision: plan }, realCompare)
      expect(result.phase).toBe('operator')
      expect(() => answer(resumed, review, 'keep')).toThrow()
      await expect(begin(resumed, candidate(2, 'f'))).rejects.toThrow('pending review')
      expect(answer(resumed, review, 'confirm')).toMatchObject({ phase: 'correction', verdict: 'block' })
    }
    const final = await begin(resumed, candidate(1, 'f', tier))
    expect(
      await resumed.run(
        { kind: 'verdict', review: final, sha: sha('f'), verdict: 'approve', findings: [] },
        realCompare,
      ),
    ).toMatchObject({ phase: 'approved', stats: { blocks: limit + 2, operatorConfirmed: 2 } })
  })

  it('keeps a rejected change out of the next correction and its delta review', async () => {
    const journal = new MemoryJournal()
    const loop = new ReviewLoop(journal, 'tree-a')
    const review = await begin(loop, candidate(1, 'a', 'S'))
    expect(await block(loop, review, 'a', [first])).toMatchObject({ phase: 'diagnosis', matches: [] })
    const changed = { kind: 'decision', review, decision: { ...design, changesScope: true } } as const
    expect((await loop.run(changed, realCompare)).phase).toBe('operator')
    expect(answer(loop, review, 'keep')).toMatchObject({ phase: 'diagnosis', decision: undefined })
    const resumed = new ReviewLoop(journal, 'tree-a')
    expect(() => answer(loop, review, 'confirm')).toThrow()
    await expect(resumed.run(changed, realCompare)).rejects.toThrow()
    expect(resumed.gate()).toMatchObject({ review, phase: 'diagnosis' })
    const alternative = { ...design, plan: 'Serialize submissions without changing the contract' }
    expect(await resumed.run({ kind: 'decision', review, decision: alternative }, realCompare)).toMatchObject({
      phase: 'correction',
      decision: alternative,
      stats: { operatorConfirmed: 0 },
    })
    await begin(resumed, candidate(1, 'b', 'S'))
    expect(resumed.status()).toMatchObject({ priorDecision: alternative })
  })

  it('requires approval of the replacement after keeping requirements beyond the limit', async () => {
    const journal = new MemoryJournal()
    const loop = new ReviewLoop(journal, 'tree-a')
    const initial = await begin(loop, candidate(1, 'a', 'S'))
    await block(loop, initial, 'a', [first])
    await loop.run({ kind: 'decision', review: initial, decision: design }, realCompare)
    const review = await begin(loop, candidate(1, 'b', 'S'))
    await block(loop, review, 'b', [first])
    const proposal = { ...design, changesScope: true, plan: 'Require callers to supply a unique token' }
    await loop.run({ kind: 'decision', review, decision: proposal }, realCompare)
    expect(answer(loop, review, 'keep').phase).toBe('diagnosis')
    const resumed = new ReviewLoop(journal, 'tree-a')
    const replacement = await resumed.run({ kind: 'decision', review, decision: design }, realCompare)
    expect(replacement).toMatchObject({ phase: 'operator', decision: design, blocks: 2, limit: 1 })
    expect(loop.gate()).toMatchObject({ phase: 'operator', review })
    expect(answer(loop, review, 'confirm')).toMatchObject({ phase: 'correction', decision: design })
  })

  it('arbitrates a new mandate after confirmation and rejects a late answer for the earlier plan', async () => {
    const journal = new MemoryJournal()
    const loop = new ReviewLoop(journal, 'tree-a')
    const review = await begin(loop, candidate(1, 'a', 'M'))
    await block(loop, review, 'a', [first])
    const proposal = { ...design, changesScope: true, plan: 'Require unique submission tokens' }
    const original = await loop.run({ kind: 'decision', review, decision: proposal }, realCompare)
    if (original.phase !== 'operator') throw new Error('Expected a pending proposal')
    expect(answer(loop, review, 'confirm').phase).toBe('correction')
    const other = new ReviewLoop(journal, 'tree-a')
    const revised = { ...proposal, plan: 'Require a token and a shared caller ledger' }
    const newPlan = await other.run({ kind: 'decision', review, decision: revised }, realCompare)
    expect(newPlan).toMatchObject({ phase: 'operator', decision: revised, blocks: 1, limit: 2 })
    expect(() => loop.operator(review, 'confirm', original.decisionId)).toThrow('proposal')
    expect(loop.gate()).toMatchObject({ phase: 'operator', review })
    expect(answer(loop, review, 'confirm')).toMatchObject({ phase: 'correction', decision: revised })
  })

  it('holds a new mandate even before the budget or a recurrence', async () => {
    const loop = new ReviewLoop(new MemoryJournal(), 'tree-a')
    const review = await begin(loop, candidate(1, 'a'))
    await block(loop, review, 'a', [first])
    const changed = { kind: 'decision', review, decision: { ...design, changesScope: true } } as const
    expect((await loop.run(changed, realCompare)).phase).toBe('operator')
    expect(loop.gate()).toMatchObject({ review })
    expect(answer(loop, review, 'stop')).toMatchObject({ phase: 'stopped', verdict: 'block' })
    await expect(loop.run(changed, realCompare)).rejects.toThrow()
  })

  it('requires operator confirmation when a recurrence decision changes scope', async () => {
    const loop = new ReviewLoop(new MemoryJournal(), 'tree-a')
    const a = await begin(loop, candidate(1, 'a'))
    await block(loop, a, 'a', [first])
    const b = await begin(loop, candidate(1, 'b'))
    await block(loop, b, 'b', [first])
    expect(() => answer(loop, b, 'confirm')).toThrow('No operator decision')
    const result = await loop.run(
      { kind: 'decision', review: b, decision: { ...design, changesScope: true } },
      realCompare,
    )
    expect(result).toMatchObject({ phase: 'operator', blocks: 2, limit: 3 })
    await expect(begin(loop, candidate(2, 'c'))).rejects.toThrow('pending review')
    expect(answer(loop, b, 'confirm')).toMatchObject({ phase: 'correction' })
  })

  it('persists a failed comparison and holds after reconstruction until retry succeeds', async () => {
    const journal = new MemoryJournal()
    const loop = new ReviewLoop(journal, 'tree-a')
    const a = await begin(loop, candidate(1, 'a'))
    await block(loop, a, 'a', [first])
    const b = await begin(loop, candidate(1, 'b'))
    const different = finding('No duplicate orders', 'submit order', 'replay creates a second order')
    const invalid: Compare = (current, history) => compare(current, history, async () => undefined)
    await expect(block(loop, b, 'b', [different], invalid)).rejects.toThrow('must be an array')
    const restored = new ReviewLoop(journal, 'tree-a')
    expect(restored.gate()).toMatchObject({ review: b, phase: 'comparing' })
    await expect(begin(restored, candidate(2, 'c'))).rejects.toThrow('pending review')
    const retry: Compare = (current, history) =>
      compare(current, history, async () => [
        { current: 0, review: a, previous: 0, axis: 'mechanism', reason: 'Both duplicate the purchase on replay' },
      ])
    const result = await restored.run({ kind: 'retry', review: b }, retry)
    expect(result).toMatchObject({
      phase: 'diagnosis',
      findings: [different],
      matches: [{ review: a, axis: 'mechanism' }],
    })
    expect(restored.gate()).toMatchObject({ review: b, phase: 'diagnosis' })
  })

  it('binds each PR to its stream and tier across worktrees while isolating active gates', async () => {
    const journal = new MemoryJournal()
    const left = new ReviewLoop(journal, 'tree-a')
    const right = new ReviewLoop(journal, 'tree-b')
    const a = await begin(left, candidate(1, 'a', 'M'))
    expect(right.gate()).toBeUndefined()
    await expect(begin(right, candidate(1, 'b', 'M'))).rejects.toThrow('pending review in another worktree')
    const b = await begin(right, candidate(2, 'c'))
    expect(left.gate()).toMatchObject({ review: a })
    expect(right.gate()).toMatchObject({ review: b })
    await expect(block(right, a, 'a', [first])).rejects.toThrow('active review')
    await left.run({ kind: 'verdict', review: a, sha: sha('a'), verdict: 'approve', findings: [] }, realCompare)
    await right.run({ kind: 'verdict', review: b, sha: sha('c'), verdict: 'approve', findings: [] }, realCompare)
    await expect(begin(right, { ...candidate(1, 'd', 'M'), stream: 'other' })).rejects.toThrow('workstream or budget')
    await expect(begin(right, candidate(1, 'd', 'L'))).rejects.toThrow('workstream or budget')
    const next = await begin(right, candidate(1, 'd', 'M'))
    expect(right.gate()).toMatchObject({ review: next, pr: 1 })
    expect(left.gate()).toBeUndefined()
  })

  it('rejects a stale design decision after another instance stops the diagnosis', async () => {
    const journal = new MemoryJournal()
    const loop = new ReviewLoop(journal, 'tree-a')
    const a = await begin(loop, candidate(1, 'a'))
    await block(loop, a, 'a', [first])
    const b = await begin(loop, candidate(1, 'b'))
    await block(loop, b, 'b', [first])
    const { promise, resolve } = Promise.withResolvers<Decision>()
    const pending = promise.then((decision) => loop.run({ kind: 'decision', review: b, decision }, realCompare))
    const other = new ReviewLoop(journal, 'tree-a')
    answer(other, b, 'stop')
    resolve(design)
    await expect(pending).rejects.toThrow('active review')
    expect(loop.status()).toMatchObject({ phase: 'stopped', operator: 'stop', decision: undefined })
  })

  it('rejects an asynchronous comparison after another instance stops the review', async () => {
    const journal = new MemoryJournal()
    const loop = new ReviewLoop(journal, 'tree-a')
    const a = await begin(loop, candidate(1, 'a'))
    await block(loop, a, 'a', [first])
    const b = await begin(loop, candidate(1, 'b'))
    const { promise, resolve } = Promise.withResolvers<Match[]>()
    const waiting: Compare = () => promise
    const pending = block(loop, b, 'b', [first], waiting)
    const other = new ReviewLoop(journal, 'tree-a')
    expect(answer(other, b, 'stop')).toMatchObject({ phase: 'stopped' })
    resolve([{ current: 0, review: a, previous: 0, axis: 'invariant', reason: 'same invariant' }])
    await expect(pending).rejects.toThrow('Stale journal')
    expect(new ReviewLoop(journal, 'tree-a').status()).toMatchObject({ phase: 'stopped', operator: 'stop' })
  })
})
