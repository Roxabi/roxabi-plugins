import { describe, expect, it } from 'vitest'
import { delegationTargets, pendingReviews, proposalHistory, ReviewLoop } from './loop'
import type { Candidate, Compare, Decision, Entry, Journal, ReviewEvent } from './types'

class Store implements Journal {
  entries: Entry[] = []

  lastId() {
    return this.entries.at(-1)?.id ?? 0
  }

  read() {
    return structuredClone(this.entries)
  }

  append(expectedLastId: number, tree: string, event: ReviewEvent) {
    if (this.lastId() !== expectedLastId) throw new Error('Journal has changed')
    const entry: Entry = { id: this.lastId() + 1, at: this.lastId() + 1, tree, event }
    this.entries.push(entry)
    return structuredClone(entry)
  }

  close() {}
}

function stamp(store: Store, checkout: string): Journal {
  return {
    lastId: () => store.lastId(),
    read: () => store.read(),
    append(expectedLastId, tree, event) {
      const entry = store.append(expectedLastId, tree, event)
      entry.checkout = checkout
      store.entries[store.entries.length - 1] = entry
      return structuredClone(entry)
    },
    close() {},
  }
}

const sha = (digit: string) => digit.repeat(40)
const compare: Compare = async () => []
const first = { invariant: 'One charge per purchase', surface: 'checkout submission', mechanism: 'duplicate insert' }
const design: Decision = {
  kind: 'technical',
  problem: 'A retry can charge the same purchase twice',
  action: 'Persist a unique purchase key before charging',
  cost: 'Requires a storage constraint and does not resolve past duplicates',
  check: 'Retry the same purchase and verify one charge',
}
const scope = (action: string): Decision => ({ ...design, kind: 'scope', action })
const launch = { pid: 7, session: 'launch', owner: 'owner' }
const grant = { id: 100, target: { pid: 42, session: 's', owner: 'owner' }, autonomy: 5 }

function candidate(pr: number, digit: string, tier: Candidate['tier'] = 'S'): Candidate {
  return { stream: 'checkout', pr, sha: sha(digit), tier }
}

function open(journal: Journal, tree: string, checkout?: string, resolve = () => grant) {
  return new ReviewLoop(journal, tree, checkout ? resolve : undefined, undefined, checkout)
}

async function begin(loop: ReviewLoop, c: Candidate) {
  const status = await loop.run({ kind: 'begin', ...c }, compare)
  if (!('review' in status)) throw new Error('Expected an active review')
  return status.review
}

async function block(loop: ReviewLoop, review: number, digit: string) {
  await loop.run({ kind: 'verdict', review, sha: sha(digit), verdict: 'block', findings: [first] }, compare)
}

describe('checkout authority', () => {
  it('does not operate a review that only reuses the path', async () => {
    const store = new Store()
    const left = open(stamp(store, 'aaa:.git'), '/repo', 'aaa:.git')
    const right = open(stamp(store, 'bbb:.git'), '/repo', 'bbb:.git')
    const review = await begin(left, {
      ...candidate(1, 'a'),
      budget: 'bounded',
      launch,
      autonomy: { id: 5, standalone: false },
    })
    expect(left.status()).toMatchObject({ delegationId: grant.id })
    expect(right.gate()).toBeUndefined()
    expect(new ReviewLoop(stamp(store, 'aaa:.git'), '/repo').gate()).toBeUndefined()
    await expect(
      right.run({ kind: 'verdict', review, sha: sha('a'), verdict: 'approve', findings: [] }, compare),
    ).rejects.toThrow(/active review/)
    expect(() => right.exclude(1, review, grant.id)).toThrow(/Delegation target/)
    await expect(begin(right, candidate(1, 'b'))).rejects.toThrow(/pending review/)
    expect(left.gate()).toMatchObject({ review })
  })

  it('shares holds, budgets and receipts across clones without inheriting a grant', async () => {
    const store = new Store()
    const left = open(stamp(store, 'aaa:.git'), '/repo', 'aaa:.git')
    const right = open(stamp(store, 'bbb:.git'), '/other', 'bbb:.git')
    const review = await begin(left, {
      ...candidate(1, 'a'),
      budget: 'bounded',
      launch,
      autonomy: { id: 5, standalone: false },
    })
    await expect(begin(right, { ...candidate(1, 'b'), budget: 'strict' })).rejects.toThrow(/pending review/)
    await block(left, review, 'a')
    const proposed = await left.run({ kind: 'decision', review, decision: design }, compare)
    if (proposed.phase !== 'correction' || proposed.decisionId === undefined) throw new Error('Expected a receipt')
    await expect(begin(right, { ...candidate(1, 'b'), budget: 'strict' })).rejects.toThrow(/budget/)
    const split = await begin(right, { ...candidate(2, 'c'), from: 1, appliedDecision: proposed.decisionId })
    await right.run({ kind: 'verdict', review: split, sha: sha('c'), verdict: 'approve', findings: [] }, compare)
    const continued = await begin(right, { ...candidate(1, 'b'), appliedDecision: proposed.decisionId })
    expect(right.status()).toMatchObject({ review: continued, budget: 'bounded', delegationId: undefined })
    expect(delegationTargets(store.read(), () => grant).find((row) => row.pr === 1)).toMatchObject({
      review: continued,
      launch: undefined,
      delegationId: undefined,
      checkout: 'bbb:.git',
    })
  })

  it('keeps a same-clone worktree on the frozen launch while isolating its gate', async () => {
    const store = new Store()
    const left = open(stamp(store, 'aaa:.git'), '/repo', 'aaa:.git')
    const right = open(stamp(store, 'aaa:.git/worktrees/right'), '/right', 'aaa:.git/worktrees/right')
    const review = await begin(left, {
      ...candidate(1, 'a'),
      budget: 'bounded',
      launch,
      autonomy: { id: 5, standalone: false },
    })
    expect(right.gate()).toBeUndefined()
    await expect(begin(right, candidate(1, 'b'))).rejects.toThrow(/pending review/)
    await left.run({ kind: 'verdict', review, sha: sha('a'), verdict: 'approve', findings: [] }, compare)
    const continued = await begin(right, candidate(1, 'b'))
    expect(right.status()).toMatchObject({ review: continued, budget: 'bounded' })
    expect(delegationTargets(store.read(), () => grant)[0]).toMatchObject({
      launch,
      delegationId: grant.id,
      checkout: 'aaa:.git/worktrees/right',
    })
  })

  it.each(['/old', '/new'])('retains a moved checkout and accepts the owner’s withdrawal from %s', async (tree) => {
    const store = new Store()
    const journal = stamp(store, 'aaa:.git')
    const opened = open(journal, '/old', 'aaa:.git')
    const review = await begin(opened, candidate(1, 'a'))
    await block(opened, review, 'a')
    const proposed = await opened.run({ kind: 'decision', review, decision: scope('Move the charge rule') }, compare)
    if (proposed.phase !== 'operator' || proposed.decisionId === undefined) throw new Error('Expected a proposal')
    const moved = open(journal, '/new', 'aaa:.git')
    const key = { sha: sha('a'), review, decisionId: proposed.decisionId }
    expect(moved.status()).toMatchObject({ phase: 'operator', tree: '/new', review })
    expect(moved.gate()).toMatchObject({ review })
    expect(pendingReviews(store.read())[0]).toMatchObject({ checkout: 'aaa:.git', tree: '/old', review })
    expect(pendingReviews(store.read())[0]).not.toHaveProperty('repository')
    expect(store.entries.filter((entry) => entry.event.kind !== 'begin').every((entry) => entry.tree === '/old')).toBe(
      true,
    )
    expect(() => moved.withdraw({ ...key, tree: '/elsewhere' }, () => true)).toThrow(/matching/)
    expect(moved.withdraw({ ...key, tree }, () => true)).toMatchObject({ phase: 'diagnosis' })
    expect(store.entries.at(-1)).toMatchObject({ tree: '/old', event: { kind: 'withdraw' } })

    const again = open(journal, '/new', 'aaa:.git')
    const replacement = await again.run({ kind: 'decision', review, decision: design }, compare)
    expect(replacement.phase).toBe('correction')
    expect(store.entries.at(-1)?.tree).toBe('/old')
    const fresh = await begin(again, candidate(2, 'b'))
    expect(again.gate()).toMatchObject({ review: fresh })
    expect(store.entries.at(-1)).toMatchObject({ tree: '/new', checkout: 'aaa:.git' })
  })

  it('does not let another clone inherit an exclusion as a grant', async () => {
    const store = new Store()
    const left = open(stamp(store, 'aaa:.git'), '/repo', 'aaa:.git')
    const right = open(stamp(store, 'bbb:.git'), '/other', 'bbb:.git')
    const review = await begin(left, {
      ...candidate(1, 'a'),
      budget: 'bounded',
      launch,
      autonomy: { id: 5, standalone: false },
    })
    await block(left, review, 'a')
    await left.run({ kind: 'decision', review, decision: design }, compare)
    left.exclude(1, review, grant.id)
    const continued = await begin(right, candidate(1, 'b'))
    await block(right, continued, 'b')
    expect(await right.run({ kind: 'decision', review: continued, decision: design }, compare)).toMatchObject({
      phase: 'operator',
      authority: 'operator',
      exitGate: true,
      delegationId: undefined,
    })
  })
})

describe('repository partitions', () => {
  function row(id: number, repository: string | undefined, event: ReviewEvent): Entry {
    return { id, at: id, tree: '/repo', event, ...(repository !== undefined && { repository }) }
  }

  it('keeps equal PR numbers, budgets and history order in separate repositories', () => {
    const entries = [
      row(1, 'github:1', { kind: 'begin', stream: 'checkout', pr: 1, sha: sha('a'), tier: 'S', budget: 'bounded' }),
      row(2, 'github:2', { kind: 'begin', stream: 'checkout', pr: 1, sha: sha('b'), tier: 'S', budget: 'strict' }),
      row(3, 'github:2', { kind: 'verdict', review: 2, verdict: 'block', findings: [first] }),
      row(4, 'github:2', { kind: 'compared', review: 2, matches: [] }),
      row(5, 'github:2', { kind: 'decision', review: 2, decision: scope('Ledger for the other repository') }),
      row(6, 'github:1', { kind: 'verdict', review: 1, verdict: 'block', findings: [first] }),
      row(7, 'github:1', { kind: 'compared', review: 1, matches: [] }),
      row(8, 'github:1', { kind: 'decision', review: 1, decision: scope('Ledger for this repository') }),
    ]
    expect(pendingReviews(entries)).toMatchObject([
      { review: 1, pr: 1, budget: 'bounded', blocks: 1, repository: 'github:1', decisionId: 8 },
      { review: 2, pr: 1, budget: 'strict', blocks: 1, repository: 'github:2', decisionId: 5 },
    ])
    expect(proposalHistory(entries).map((item) => item.decisionId)).toEqual([5, 8])
    expect(delegationTargets(entries)).toMatchObject([
      { pr: 1, review: 1, repository: 'github:1' },
      { pr: 1, review: 2, repository: 'github:2' },
    ])
    expect(pendingReviews(entries.filter((entry) => entry.repository === undefined))).toEqual([])
  })

  it('omits repository on an untagged journal', () => {
    const entries = [
      row(1, undefined, { kind: 'begin', stream: 'checkout', pr: 1, sha: sha('a'), tier: 'S' }),
      row(2, undefined, { kind: 'verdict', review: 1, verdict: 'block', findings: [first] }),
      row(3, undefined, { kind: 'compared', review: 1, matches: [] }),
      row(4, undefined, { kind: 'decision', review: 1, decision: scope('Move the charge rule') }),
    ]
    expect(pendingReviews(entries)[0]).not.toHaveProperty('repository')
    expect(pendingReviews(entries)[0]).not.toHaveProperty('checkout')
    expect(proposalHistory(entries)[0]).not.toHaveProperty('repository')
    expect(delegationTargets(entries)[0]).not.toHaveProperty('repository')
  })
})
