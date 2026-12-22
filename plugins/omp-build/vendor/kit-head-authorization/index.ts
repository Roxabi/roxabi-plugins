// Copyright (c) UnkillableCompanies
// SPDX-License-Identifier: MIT
export type Policy = {
  repositoryId: number
  operatorIds: number[]
  appId: number
  botUserId: number
}
export type Scope = {
  repositoryId: number
  pullRequestId: number
  pullRequest: number
  headSha: string
  baseRef: string
  baseSha: string
  authorId: number
}
export type AuthorizationRecord = {
  version: number
  kind: string
  operationId: string
  repositoryId: number
  pullRequestId: number
  pullRequest: number
  headSha: string
  baseRef: string
  baseSha: string
  lane: string
  source: string
  previous: number | null
  evidence: string
}
export type Comment = {
  id: number
  node_id: string
  body: string
  created_at?: string
  user: { id: number; type: string }
  performed_via_github_app: { id: number } | null
}
type StreamEntry = { comment: Comment; issuer: 'operator' | 'machine' }
export type Proof = {
  id: number
  nodeId: string
  repositoryId: number
  pullRequestId: number
  lastEditedAt: string | null
}
export type Receipt = {
  id: number
  operationId: string | null
  body: string
  record: AuthorizationRecord | null
}
type Projection =
  | {
      allowed: true
      receipt: Receipt & { record: AuthorizationRecord }
      reason: null
      previous: number
    }
  | { allowed: false; receipt: Receipt | null; reason: string; previous: number | null }

const PREFIX = '<!-- kit-head-authorization:v1 -->\n'
const keys = [
  'version',
  'kind',
  'operationId',
  'repositoryId',
  'pullRequestId',
  'pullRequest',
  'headSha',
  'baseRef',
  'baseSha',
  'lane',
  'source',
  'previous',
  'evidence',
]
const positive = (n: unknown): n is number =>
  typeof n === 'number' && Number.isSafeInteger(n) && n > 0
const bounded = (s: unknown): s is string =>
  typeof s === 'string' && s.length > 0 && s.length <= 1024
const sha = (s: unknown): s is string => typeof s === 'string' && /^[0-9a-f]{40}$/.test(s)
function valid(value: unknown): value is AuthorizationRecord {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const r = value as Record<string, unknown>
  return (
    Object.keys(r).length === keys.length &&
    keys.every((k, i) => Object.keys(r)[i] === k) &&
    r.version === 1 &&
    bounded(r.operationId) &&
    positive(r.repositoryId) &&
    positive(r.pullRequestId) &&
    positive(r.pullRequest) &&
    sha(r.headSha) &&
    bounded(r.baseRef) &&
    sha(r.baseSha) &&
    (r.previous === null || positive(r.previous)) &&
    bounded(r.evidence) &&
    ((r.kind === 'withdraw' && r.lane === 'all' && r.source === 'revoke') ||
      (r.kind === 'grant' &&
        ((r.lane === 'reviewed' && (r.source === 'native' || r.source === 'manual')) ||
          (r.lane === 'dependabot' && r.source === 'dependabot'))))
  )
}
function render(record: AuthorizationRecord) {
  if (!valid(record)) throw new Error('invalid authorization record')
  return PREFIX + JSON.stringify(record)
}
function decode(body: string): AuthorizationRecord | null {
  if (typeof body !== 'string' || !body.startsWith(PREFIX)) return null
  try {
    const record: unknown = JSON.parse(body.slice(PREFIX.length))
    return valid(record) && render(record) === body ? record : null
  } catch {
    return null
  }
}
function classifyIssuer(comment: Comment, policy: Policy): 'operator' | 'machine' | null {
  const id = comment?.user?.id
  const app = comment?.performed_via_github_app?.id
  if (
    positive(id) &&
    policy.operatorIds.includes(id) &&
    comment.performed_via_github_app === null &&
    comment.user.type === 'User'
  )
    return 'operator'
  if (id === policy.botUserId && app === policy.appId && comment.user.type === 'Bot')
    return 'machine'
  return null
}
function validateIssuerIdentity(comment: Comment) {
  if (
    typeof comment.body === 'string' &&
    comment.body.startsWith(PREFIX) &&
    (!positive(comment.user?.id) ||
      typeof comment.user?.type !== 'string' ||
      !Object.hasOwn(comment, 'performed_via_github_app') ||
      (comment.performed_via_github_app !== null &&
        !positive(comment.performed_via_github_app?.id)))
  ) {
    throw new Error('incomplete protocol issuer identity')
  }
}
function authenticatedStream(comments: Comment[], policy: Policy) {
  if (!Array.isArray(comments)) throw new Error('incomplete authorization stream')
  let last = 0
  const stream = []
  for (const comment of comments) {
    if (!positive(comment.id) || comment.id <= last) throw new Error('invalid comment ordering')
    last = comment.id
    validateIssuerIdentity(comment)
    const issuer = classifyIssuer(comment, policy)
    if (issuer && typeof comment.body !== 'string') throw new Error('unreadable trusted comment')
    if (issuer && comment.body.startsWith(PREFIX)) stream.push({ comment, issuer })
  }
  return stream
}

// Conditional App withdrawals target a predecessor, not all later grants.
// Historical and explicit stops retain their original semantics.
function conditionalWithdrawal(record: AuthorizationRecord | null, issuer: StreamEntry['issuer']) {
  return (
    issuer === 'machine' &&
    record?.kind === 'withdraw' &&
    /^(?:merge-revoke:event|deps-revoke:publication):[1-9][0-9]*$/.test(record.operationId)
  )
}
function conditionalWithdrawalStart(stream: StreamEntry[]) {
  let start = stream.length
  while (start > 0) {
    const { comment, issuer } = stream[start - 1]
    if (!conditionalWithdrawal(decode(comment.body), issuer)) break
    start--
  }
  return start
}
function authorizationProofTargets(comments: Comment[], policy: Policy) {
  const stream = authenticatedStream(comments, policy)
  return stream
    .slice(Math.max(0, conditionalWithdrawalStart(stream) - 2))
    .map(({ comment }) => comment)
}
function toReceipt(comment: Comment, record: AuthorizationRecord | null) {
  return { id: comment.id, operationId: record?.operationId ?? null, body: comment.body, record }
}
function duplicateOperation(stream: StreamEntry[], index: number, operationId: string) {
  for (let i = 0; i < index; i++) {
    if (decode(stream[i].comment.body)?.operationId === operationId) return true
  }
  return false
}
function wrongPullRequest(record: AuthorizationRecord, scope: Scope) {
  return (
    record.repositoryId !== scope.repositoryId ||
    record.pullRequestId !== scope.pullRequestId ||
    record.pullRequest !== scope.pullRequest
  )
}
function validateContext(policy: Policy, scope: Scope) {
  if (
    !(
      policy &&
      positive(policy.repositoryId) &&
      positive(policy.appId) &&
      positive(policy.botUserId) &&
      Array.isArray(policy.operatorIds) &&
      policy.operatorIds.length &&
      policy.operatorIds.every(positive)
    ) ||
    new Set(policy.operatorIds).size !== policy.operatorIds.length
  )
    throw new Error('invalid authorization policy')
  if (
    !scope ||
    scope.repositoryId !== policy.repositoryId ||
    !positive(scope.pullRequestId) ||
    !positive(scope.pullRequest) ||
    !positive(scope.authorId) ||
    !sha(scope.headSha) ||
    !sha(scope.baseSha) ||
    !bounded(scope.baseRef)
  )
    throw new Error('invalid authorization scope')
}
function scopeMismatch(record: AuthorizationRecord, scope: Scope) {
  return (
    wrongPullRequest(record, scope) ||
    record.headSha !== scope.headSha ||
    record.baseRef !== scope.baseRef
  )
}
function issuerMismatch(record: AuthorizationRecord, issuer: 'operator' | 'machine', scope: Scope) {
  return (
    (record.lane === 'reviewed' && issuer !== 'operator') ||
    (record.lane === 'dependabot' &&
      (issuer !== 'machine' || scope.authorId !== 49699333 || record.baseSha !== scope.baseSha))
  )
}
function selectAuthorization(
  stream: StreamEntry[],
  scope: Scope,
  proof: (c: Comment, requireUnedited: boolean) => unknown,
) {
  const start = conditionalWithdrawalStart(stream)
  let index = start - 1
  for (let i = start; i < stream.length; i++) {
    const { comment } = stream[i]
    const record = decode(comment.body)
    if (!record) return { index: i, reason: 'malformed authorization' }
    if (duplicateOperation(stream, i, record.operationId))
      return { index: i, reason: 'duplicate operation ID' }
    if (!proof(comment, true))
      return { index: i, reason: 'unproven authorization association or edit' }
    if (wrongPullRequest(record, scope)) return { index: i, reason: 'authorization scope mismatch' }
    if (record.previous === (stream[index]?.comment.id ?? null)) index = i
    else if (
      !stream.some(({ comment: prior }) => prior.id < comment.id && prior.id === record.previous)
    )
      return { index: i, reason: 'predecessor conflict' }
  }
  return { index, reason: null }
}

function project({
  comments,
  policy,
  scope,
  proofs,
}: {
  comments: Comment[]
  policy: Policy
  scope: Scope
  proofs: Record<number, Proof>
}): Projection {
  validateContext(policy, scope)
  const stream = authenticatedStream(comments, policy)
  const previous = stream.at(-1)?.comment.id ?? null
  if (previous === null)
    return { allowed: false, receipt: null, reason: 'no authorization', previous }
  const proof = (c: Comment, requireUnedited: boolean) => {
    const p = proofs?.[c.id]
    return (
      p &&
      typeof c.node_id === 'string' &&
      c.node_id.length > 0 &&
      p.id === c.id &&
      p.nodeId === c.node_id &&
      p.repositoryId === scope.repositoryId &&
      p.pullRequestId === scope.pullRequestId &&
      (p.lastEditedAt === null || typeof p.lastEditedAt === 'string') &&
      (!requireUnedited || p.lastEditedAt === null)
    )
  }
  const { index, reason } = selectAuthorization(stream, scope, proof)
  if (index < 0) return { allowed: false, receipt: null, reason: 'no authorization', previous }
  const { comment, issuer } = stream[index]
  const record = decode(comment.body)
  const receipt = toReceipt(comment, record)
  const hold = (reason: string): Projection => ({ allowed: false, receipt, reason, previous })
  if (reason) return hold(reason)
  if (!record) return hold('malformed authorization')
  if (duplicateOperation(stream, index, record.operationId)) return hold('duplicate operation ID')
  if (!proof(comment, true)) return hold('unproven authorization association or edit')
  if (scopeMismatch(record, scope)) return hold('authorization scope mismatch')
  if (record.kind === 'withdraw') return hold('withdrawn')
  if (issuerMismatch(record, issuer, scope)) return hold('issuer or baseline mismatch')
  // Grant publication still compares against the physical stream tip, even if
  // a later conditional withdrawal does not replace the selected grant.
  const predecessor = stream[index - 1]
  if (record.previous !== (predecessor?.comment.id ?? null)) return hold('predecessor conflict')
  if (predecessor && !proof(predecessor.comment, false)) return hold('predecessor unproven')
  return { allowed: true, receipt: { ...receipt, record }, reason: null, previous }
}

export { authorizationProofTargets, classifyIssuer, decode, PREFIX, project, render }
