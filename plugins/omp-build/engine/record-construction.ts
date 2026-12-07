import { diagnostic, equalScope, fail } from './record-diagnostics.ts'
import { recordFormatDiagnostic } from './record-format.ts'
import { type CanonicalRecord, recordSchema } from './record-schema.ts'
import type { Result } from './result.ts'
import { isInitialPullRequestReviewInventory } from './review-schema.ts'
import { currentUwTierSchema, storedUwTierSchema } from './uw-spec-schema.ts'
import { scopedRefsOf, workflowInputMeaning } from './workflow-record-references.ts'

export function parseRecord(value: unknown): Result<CanonicalRecord> {
  const format = recordFormatDiagnostic(value)
  if (format) return fail([format])
  const parsed = recordSchema.safeParse(value)
  if (!parsed.success)
    return fail([
      diagnostic(
        'malformed',
        'Record does not match the canonical schema',
        parsed.error.issues.map((issue) => ({ path: issue.path.join('.'), message: issue.message })),
      ),
    ])
  const meaning = workflowInputMeaning(parsed.data)
  return meaning === null ? { ok: true, value: parsed.data } : fail([meaning])
}

function containsHistoricalTier(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(containsHistoricalTier)
  if (value === null || typeof value !== 'object') return false
  for (const [key, child] of Object.entries(value)) {
    if (key === 'tier' && storedUwTierSchema.safeParse(child).success && !currentUwTierSchema.safeParse(child).success)
      return true
    if (containsHistoricalTier(child)) return true
  }
  return false
}

/** Reading retains historical bytes; publication accepts only current tier names. */
export function parseWritableRecord(value: unknown): Result<CanonicalRecord> {
  const parsed = parseRecord(value)
  if (!parsed.ok) return parsed
  return containsHistoricalTier(parsed.value)
    ? fail([diagnostic('malformed', 'New records must use S, M, L, or XL tiers')])
    : parsed
}
export type RecordDraft = {
  [K in CanonicalRecord['kind']]: Omit<Extract<CanonicalRecord, { kind: K }>, 'inputs'>
}[CanonicalRecord['kind']]

function reviewAttemptInputs(draft: Extract<RecordDraft, { kind: 'review-attempt' }>): string[] {
  if (draft.payload.stage !== 'initial') return [draft.payload.rootAttemptId]
  if (draft.payload.purpose === 'correction')
    return [
      draft.payload.requestId,
      ...scopedRefsOf(draft)
        .filter((ref) => equalScope(ref.scope, draft))
        .map((ref) => ref.recordId),
    ]
  if (isInitialPullRequestReviewInventory(draft.payload) && draft.payload.replacement !== undefined)
    return [
      draft.payload.replacement.rootAttemptId,
      draft.payload.replacement.dispositionId,
      draft.payload.replacement.grantId,
    ]
  return []
}

function derivedInputs(draft: RecordDraft): string[] {
  switch (draft.kind) {
    case 'review-attempt':
      return reviewAttemptInputs(draft)
    case 'contribution':
      return draft.payload.inventoryId === null ? [] : [draft.payload.inventoryId]
    case 'decision':
      return [draft.payload.originalContributionId, ...draft.payload.judgment.sourceContributionIds]
    case 'review':
      return [
        draft.payload.decisionId,
        ...draft.payload.inventoryIds,
        ...scopedRefsOf(draft)
          .filter((ref) => equalScope(ref.scope, draft))
          .map((ref) => ref.recordId),
      ]
    case 'fix-request':
      return [
        draft.payload.requestContributionId,
        ...(draft.payload.existingReviewId === null ? [] : [draft.payload.existingReviewId]),
        ...scopedRefsOf(draft)
          .filter((ref) => equalScope(ref.scope, draft))
          .map((ref) => ref.recordId),
      ]
    case 'correction-result':
      return [
        draft.payload.decisionId,
        ...(draft.payload.appliedContributionId == null ? [] : [draft.payload.appliedContributionId]),
        ...(draft.payload.criterionObservations ?? []).map((item) => item.sourceContributionId),
        ...scopedRefsOf(draft)
          .filter((ref) => equalScope(ref.scope, draft))
          .map((ref) => ref.recordId),
      ]
    case 'falsification-result':
      return [draft.payload.correctionResultId]
    case 'debt-receipt':
      return scopedRefsOf(draft)
        .filter((ref) => equalScope(ref.scope, draft))
        .map((ref) => ref.recordId)
    case 'fix-result':
      return [
        draft.payload.requestId,
        draft.payload.decisionId,
        ...draft.payload.correctionResultIds,
        ...draft.payload.falsificationResultIds,
        ...scopedRefsOf(draft)
          .filter((ref) => equalScope(ref.scope, draft))
          .map((ref) => ref.recordId),
        ...(draft.payload.criterionReceipt === undefined ? [] : [draft.payload.criterionReceipt.sourceContributionId]),
      ]
    case 'stop':
      return [draft.payload.reviewId]
    case 'epic-event':
      return []
    case 'review-interruption':
      return [
        draft.payload.rootAttemptId,
        ...scopedRefsOf(draft)
          .filter((ref) => equalScope(ref.scope, { repository: draft.repository, target: draft.target }))
          .map((ref) => ref.recordId),
      ]
    case 'review-replacement-grant':
      return [
        draft.payload.rootAttemptId,
        draft.payload.dispositionId,
        ...scopedRefsOf(draft)
          .filter((ref) => equalScope(ref.scope, { repository: draft.repository, target: draft.target }))
          .map((ref) => ref.recordId),
      ]
    case 'spec-identity':
    case 'framing-receipt':
    case 'mandate':
    case 'operator-control':
    case 'action-receipt':
    case 'workflow-binding':
    case 'cause-disposition':
    case 'cause-operation':
    case 'report-promotion':
    case 'fix-owner':
    case 'fix-recovery':
      return scopedRefsOf(draft)
        .filter((ref) => equalScope(ref.scope, { repository: draft.repository, target: draft.target }))
        .map((ref) => ref.recordId)
  }
}
export function buildRecord<K extends CanonicalRecord['kind']>(
  draft: Extract<RecordDraft, { kind: K }>,
  contextInputs?: readonly string[],
): Result<Extract<CanonicalRecord, { kind: K }>>
export function buildRecord(draft: RecordDraft, contextInputs: readonly string[] = []): Result<CanonicalRecord> {
  return parseWritableRecord({ ...draft, inputs: [...new Set([...derivedInputs(draft), ...contextInputs])] })
}
