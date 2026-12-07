import { canonicalValueDigest } from './action-input.ts'
import { sameInputRef } from './action-input-refs.ts'
import { authenticateHistoricalActionInputs } from './historical-action-inputs.ts'
import type { DecodedHistory } from './history-schema.ts'
import { diagnostic, sameRef } from './record-diagnostics.ts'
import type { CanonicalRecord } from './record-schema.ts'
import type { Diagnostic } from './record-values.ts'
import { accounted, negativeFor, same } from './review-context-authentication.ts'
import { isInitialPullRequestReviewInventory } from './review-schema.ts'
import { effectiveTier } from './uw-spec-schema.ts'

type Root = Extract<CanonicalRecord, { kind: 'review-attempt' }>
type Contribution = Extract<CanonicalRecord, { kind: 'contribution' }>

function successorOf(root: Root, successor: Root, negative: Contribution): boolean {
  if (!isInitialPullRequestReviewInventory(root.payload) || !isInitialPullRequestReviewInventory(successor.payload))
    return false
  const old = root.payload.inputSnapshot
  const fresh = successor.payload.inputSnapshot
  const { expandedContext: before, ...oldManifest } = old.manifest
  const { expandedContext: after, ...newManifest } = fresh.manifest
  const negativeRef = { kind: negative.kind, recordId: negative.recordId, scope: negative }
  const ref = after.filter(
    (item) =>
      item.source === 'record' &&
      sameRef(item.record, negativeRef) &&
      item.selector === '/payload' &&
      item.digest === canonicalValueDigest(negative.payload),
  )
  const additions = after.filter((item) => !before.some((prior) => sameInputRef(prior, item)))
  const priorSources = [
    ...old.manifest.acceptedSources,
    ...old.manifest.deliveryData,
    ...old.manifest.repositoryReferences,
    ...old.manifest.plugin.files,
    ...old.stageSources,
  ]
  const slots = (value: Root['payload']) => value.slots.map(({ action: _action, ...slot }) => slot)
  return (
    root.recordId !== successor.recordId &&
    successor.payload.rootAttemptId === successor.recordId &&
    successor.payload.replacement === undefined &&
    root.payload.candidateGitSHA === successor.payload.candidateGitSHA &&
    effectiveTier(root.payload.tier) === effectiveTier(successor.payload.tier) &&
    same(root.payload.allocation, successor.payload.allocation) &&
    same(root.payload.policy, successor.payload.policy) &&
    same(slots(root.payload), slots(successor.payload)) &&
    same(oldManifest, newManifest) &&
    same(old.stageSources, fresh.stageSources) &&
    old.fingerprint !== fresh.fingerprint &&
    ref.length === 1 &&
    ref.some((lineage) => additions.some((item) => sameInputRef(lineage, item))) &&
    before.every((item) => after.some((candidate) => sameInputRef(item, candidate))) &&
    additions.some(
      (item) =>
        (item.source !== 'record' || !sameRef(item.record, negativeRef)) &&
        !priorSources.some((prior) => sameInputRef(prior, item)),
    )
  )
}

/** Direct edges require the intervening roots to cite their own authenticated negatives. */
function directReviewContextSuccessors(
  history: DecodedHistory,
  roots: readonly Root[],
  contributions: readonly Contribution[],
  root: Root,
  negative: Contribution,
  histories: readonly DecodedHistory[] = [history],
): Root[] {
  const authenticated = roots.filter(
    (candidate) =>
      isInitialPullRequestReviewInventory(candidate.payload) &&
      accounted(history, candidate) &&
      authenticateHistoricalActionInputs(candidate.payload.inputSnapshot, histories).ok,
  )
  const edges = (from: Root): Root[] => {
    const negatives = contributions.filter((entry) => negativeFor(history, from, entry))
    return authenticated.filter((candidate) => negatives.some((entry) => successorOf(from, candidate, entry)))
  }
  const candidates = authenticated.filter((candidate) => successorOf(root, candidate, negative))
  const reaches = (from: Root, target: Root, seen: Set<string>): boolean => {
    if (seen.has(from.recordId)) return false
    seen.add(from.recordId)
    return edges(from).some((next) => next.recordId === target.recordId || reaches(next, target, seen))
  }
  return candidates.filter(
    (candidate) =>
      !candidates.some(
        (other) => other.recordId !== candidate.recordId && reaches(other, candidate, new Set([root.recordId])),
      ),
  )
}

export function reviewContextLineage(
  history: DecodedHistory,
  records: ReadonlyMap<string, CanonicalRecord>,
  histories: readonly DecodedHistory[] = [history],
): {
  superseded: Set<string>
  diagnostics: Diagnostic[]
} {
  const roots = [...records.values()].filter(
    (record): record is Root => record.kind === 'review-attempt' && isInitialPullRequestReviewInventory(record.payload),
  )
  const contributions = [...records.values()].filter((record): record is Contribution => record.kind === 'contribution')
  const superseded = new Set<string>()
  const diagnostics: Diagnostic[] = []
  for (const root of roots) {
    const negatives = contributions.filter((entry) => negativeFor(history, root, entry))
    if (negatives.length === 0) continue
    if (
      negatives.some(
        (entry) =>
          contributions.filter(
            (candidate) =>
              candidate.payload.inventoryId === root.recordId &&
              candidate.payload.host.slotId === entry.payload.host.slotId,
          ).length !== 1,
      )
    ) {
      diagnostics.push(
        diagnostic('duplicate-reference', `Review inventory ${root.recordId} has an ambiguous negative slot`),
      )
      continue
    }
    const successors = negatives.flatMap((entry) =>
      directReviewContextSuccessors(history, roots, contributions, root, entry, histories),
    )
    const finals = [...records.values()].filter(
      (record) => record.kind === 'review' && record.payload.inventoryIds.includes(root.recordId),
    )
    if (finals.length > 0)
      diagnostics.push(
        diagnostic(
          'incomplete',
          `Review inventory ${root.recordId} has a context-negative result and cannot produce a final review`,
        ),
      )
    if (successors.length > 1 || negatives.length > 1) {
      diagnostics.push(
        diagnostic('duplicate-reference', `Review inventory ${root.recordId} has ambiguous context-negative lineage`),
      )
    } else if (successors.length === 1) superseded.add(root.recordId)
  }
  return { superseded, diagnostics }
}
