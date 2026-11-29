/**
 * Update an existing issue: labels, dependencies, parent/child, and body.
 * Replaces set.sh.
 *
 * Every flag is canonicalised, and every lookup that can reject the command is
 * resolved, before the first GitHub mutation. The body PATCH is the last write.
 * A rejected PATCH does not roll back label or relation writes that already landed.
 */

import { detectGitHubRepo } from '../../shared/adapters/config-helpers'
import {
  addBlockedBy,
  addSubIssue,
  getNodeId,
  getParentRef,
  removeBlockedBy,
  removeSubIssue,
  resolveIssueTypeId,
  updateIssueBody,
  updateIssueIssueType,
} from '../../shared/adapters/github-adapter'
import { readFlagFile, requireFlagValue } from '../../shared/domain/cli-args'
import { EXTENDED_ISSUE_TYPES, ISSUE_TYPE_NAMES } from '../../shared/domain/issue-types'
import { formatRef, parseIssueRef } from '../../shared/domain/parse-issue-ref'
import type { ParsedIssueRef } from '../../shared/domain/types'
import { resolveLabelFlags, writeLabels } from './label-flags'

interface SetOptions {
  issueNumber: number
  subjectRepo?: string
  size?: string
  priority?: string
  status?: string
  lane?: string
  type?: string
  blockedBy?: string
  blocks?: string
  rmBlockedBy?: string
  rmBlocks?: string
  parent?: string
  addChild?: string
  rmParent: boolean
  rmChild?: string
  body?: string
  bodySet: boolean
  clearBody: boolean
}

interface BoundRef {
  ref: ParsedIssueRef
  nodeId: string
}

interface ResolvedWrites {
  subjectRepo: string
  subjectNodeId?: string
  typeId?: string
  blockedBy: BoundRef[]
  blocks: BoundRef[]
  rmBlockedBy: BoundRef[]
  rmBlocks: BoundRef[]
  parent?: BoundRef
  children: BoundRef[]
  rmChildren: BoundRef[]
  removedParent?: BoundRef
}

function fail(message: string): never {
  console.error(message)
  process.exit(1)
}

/** Consumes a flag's operands after `args[i]` and returns the index of the last token it read. */
type FlagHandler = (args: string[], i: number, opts: SetOptions) => number

type ValueField =
  | 'size'
  | 'priority'
  | 'status'
  | 'lane'
  | 'type'
  | 'blockedBy'
  | 'blocks'
  | 'rmBlockedBy'
  | 'rmBlocks'
  | 'parent'
  | 'addChild'
  | 'rmChild'

function valueFlag(flag: string, field: ValueField): [string, FlagHandler] {
  return [
    flag,
    (args, i, opts) => {
      opts[field] = requireFlagValue(args, i + 1, flag)
      return i + 1
    },
  ]
}

/**
 * Every `set` flag, registered once. Parsing dispatches on this map, and the
 * body guards refuse exactly its keys as body text or a body path, so a new
 * flag cannot be swallowed as an operand.
 */
const SET_FLAGS: ReadonlyMap<string, FlagHandler> = new Map<string, FlagHandler>([
  valueFlag('--size', 'size'),
  valueFlag('--priority', 'priority'),
  valueFlag('--status', 'status'),
  valueFlag('--lane', 'lane'),
  valueFlag('--type', 'type'),
  valueFlag('--blocked-by', 'blockedBy'),
  valueFlag('--blocks', 'blocks'),
  valueFlag('--rm-blocked-by', 'rmBlockedBy'),
  valueFlag('--rm-blocks', 'rmBlocks'),
  valueFlag('--parent', 'parent'),
  valueFlag('--add-child', 'addChild'),
  [
    '--rm-parent',
    (_args, i, opts) => {
      opts.rmParent = true
      return i
    },
  ],
  valueFlag('--rm-child', 'rmChild'),
  [
    '--body',
    (args, i, opts) => {
      const value = requireFlagValue(args, i + 1, '--body')
      if (SET_FLAGS.has(value)) {
        fail(`Error: --body value looks like a flag (${value}); pass body text via --body-file`)
      }
      opts.body = value
      opts.bodySet = true
      return i + 1
    },
  ],
  [
    '--body-file',
    (args, i, opts) => {
      const path = args[i + 1]
      if (path !== undefined && SET_FLAGS.has(path)) {
        fail(`Error: --body-file value looks like a flag (${path})`)
      }
      opts.body = readFlagFile(args, i + 1, '--body-file')
      opts.bodySet = true
      return i + 1
    },
  ],
  [
    '--clear-body',
    (_args, i, opts) => {
      opts.clearBody = true
      return i
    },
  ],
])

function parseArgs(args: string[]): SetOptions {
  const opts: SetOptions = { issueNumber: 0, rmParent: false, bodySet: false, clearBody: false }

  let i = 0
  while (i < args.length) {
    const arg = args[i]
    const handler = SET_FLAGS.get(arg)
    if (handler) {
      i = handler(args, i, opts)
    } else if (!opts.issueNumber) {
      if (/^\d+$/.test(arg)) {
        opts.issueNumber = Number(arg)
      } else {
        const ref = parseIssueRef(arg)
        if (ref) {
          opts.issueNumber = ref.number
          opts.subjectRepo = ref.repo
        }
      }
    }
    i++
  }

  return opts
}

function subjectStr(issueNumber: number, repo?: string): string {
  return repo ? `${repo}#${issueNumber}` : `#${issueNumber}`
}

function refuseBody(opts: SetOptions): void {
  if (opts.clearBody && opts.bodySet) {
    fail('Error: --clear-body cannot be combined with --body or --body-file')
  }
  if (opts.clearBody) {
    opts.body = ''
    return
  }
  if (opts.bodySet && (opts.body ?? '').trim() === '') {
    fail('Error: refusing an empty or whitespace-only body; use --clear-body to clear')
  }
}

const VALID_TYPES: string[] = [...ISSUE_TYPE_NAMES, ...EXTENDED_ISSUE_TYPES]

/** Canonicalise the type flag, rejecting an unknown one before any write. */
function resolveType(input: string): string {
  const canonical = input.toLowerCase()
  if (!VALID_TYPES.includes(canonical)) {
    fail(`Error: Invalid type. Valid: ${VALID_TYPES.join(', ')}`)
  }
  return canonical
}

/**
 * Parse every relation token here. Shared `parseIssueRefs` warn-and-skips, which
 * would let a body PATCH land after a bad ref. `create` keeps that skip.
 */
function requireRefs(input: string, flag: string): ParsedIssueRef[] {
  const refs: ParsedIssueRef[] = []
  for (const part of input.split(',')) {
    const trimmed = part.trim()
    if (!trimmed) continue
    const ref = parseIssueRef(trimmed)
    if (!ref) fail(`Error: Invalid issue reference "${trimmed}" for ${flag}`)
    refs.push(ref)
  }
  if (refs.length === 0) fail(`Error: ${flag} did not resolve to an issue reference`)
  return refs
}

async function lookup<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work()
  } catch (error) {
    fail(`Error: ${(error as Error).message}`)
  }
}

async function bindRefs(refs: ParsedIssueRef[], defaultRepo: string): Promise<BoundRef[]> {
  const bound: BoundRef[] = []
  for (const ref of refs) {
    bound.push({ ref, nodeId: await lookup(() => getNodeId(ref.number, ref.repo ?? defaultRepo)) })
  }
  return bound
}

async function resolveWrites(issueNumber: number, opts: SetOptions, type: string | undefined): Promise<ResolvedWrites> {
  const blockedBy = opts.blockedBy ? requireRefs(opts.blockedBy, '--blocked-by') : []
  const blocks = opts.blocks ? requireRefs(opts.blocks, '--blocks') : []
  const rmBlockedBy = opts.rmBlockedBy ? requireRefs(opts.rmBlockedBy, '--rm-blocked-by') : []
  const rmBlocks = opts.rmBlocks ? requireRefs(opts.rmBlocks, '--rm-blocks') : []
  const parent = opts.parent ? requireRefs(opts.parent, '--parent')[0] : undefined
  const children = opts.addChild ? requireRefs(opts.addChild, '--add-child') : []
  const rmChildren = opts.rmChild ? requireRefs(opts.rmChild, '--rm-child') : []
  const refs = [...blockedBy, ...blocks, ...rmBlockedBy, ...rmBlocks, ...children, ...rmChildren]
  if (parent) refs.push(parent)
  const defaultRepo =
    !opts.subjectRepo || refs.some((ref) => !ref.repo) ? await lookup(async () => detectGitHubRepo()) : opts.subjectRepo
  const subjectRepo = opts.subjectRepo ?? defaultRepo

  const typeId = type ? await lookup(() => resolveIssueTypeId(subjectRepo.split('/')[0], type)) : undefined

  let parentRef: ParsedIssueRef | null = null
  if (opts.rmParent) {
    parentRef = await lookup(() => getParentRef(issueNumber, subjectRepo))
  }

  const needsSubject = Boolean(
    type ||
      blockedBy.length ||
      blocks.length ||
      rmBlockedBy.length ||
      rmBlocks.length ||
      parent ||
      children.length ||
      rmChildren.length ||
      parentRef,
  )
  const subjectNodeId = needsSubject ? await lookup(() => getNodeId(issueNumber, subjectRepo)) : undefined

  const removedParent =
    parentRef && subjectNodeId
      ? {
          ref: parentRef,
          nodeId: await lookup(() => getNodeId(parentRef.number, parentRef.repo)),
        }
      : undefined

  return {
    subjectRepo,
    subjectNodeId,
    typeId,
    blockedBy: await bindRefs(blockedBy, defaultRepo),
    blocks: await bindRefs(blocks, defaultRepo),
    rmBlockedBy: await bindRefs(rmBlockedBy, defaultRepo),
    rmBlocks: await bindRefs(rmBlocks, defaultRepo),
    parent: parent ? (await bindRefs([parent], defaultRepo))[0] : undefined,
    children: await bindRefs(children, defaultRepo),
    rmChildren: await bindRefs(rmChildren, defaultRepo),
    removedParent,
  }
}

async function applyType(subject: string, canonical: string, resolved: ResolvedWrites): Promise<void> {
  if (!resolved.subjectNodeId || !resolved.typeId) fail('Error: internal: type was not resolved')
  await updateIssueIssueType(resolved.subjectNodeId, resolved.typeId)
  console.log(`Type=${canonical} ${subject}`)
}

async function applyDependencies(issueNumber: number, opts: SetOptions, resolved: ResolvedWrites): Promise<void> {
  const subjStr = subjectStr(issueNumber, opts.subjectRepo)
  const subjectNodeId = resolved.subjectNodeId
  if (opts.blockedBy) {
    if (!subjectNodeId) fail('Error: internal: subject node id was not resolved')
    for (const bound of resolved.blockedBy) {
      await addBlockedBy(subjectNodeId, bound.nodeId)
      console.log(`BlockedBy=${formatRef(bound.ref)} ${subjStr}`)
    }
  }
  if (opts.blocks) {
    if (!subjectNodeId) fail('Error: internal: subject node id was not resolved')
    for (const bound of resolved.blocks) {
      await addBlockedBy(bound.nodeId, subjectNodeId)
      console.log(`Blocks=${formatRef(bound.ref)} ${subjStr}`)
    }
  }
  if (opts.rmBlockedBy) {
    if (!subjectNodeId) fail('Error: internal: subject node id was not resolved')
    for (const bound of resolved.rmBlockedBy) {
      await removeBlockedBy(subjectNodeId, bound.nodeId)
      console.log(`RemovedBlockedBy=${formatRef(bound.ref)} ${subjStr}`)
    }
  }
  if (opts.rmBlocks) {
    if (!subjectNodeId) fail('Error: internal: subject node id was not resolved')
    for (const bound of resolved.rmBlocks) {
      await removeBlockedBy(bound.nodeId, subjectNodeId)
      console.log(`RemovedBlocks=${formatRef(bound.ref)} ${subjStr}`)
    }
  }
}

async function applyParentChild(issueNumber: number, opts: SetOptions, resolved: ResolvedWrites): Promise<void> {
  const subjStr = subjectStr(issueNumber, opts.subjectRepo)
  const subjectNodeId = resolved.subjectNodeId

  if (opts.parent && resolved.parent) {
    if (!subjectNodeId) fail('Error: internal: subject node id was not resolved')
    await addSubIssue(resolved.parent.nodeId, subjectNodeId)
    console.log(`Parent=${formatRef(resolved.parent.ref)} ${subjStr}`)
  }

  if (opts.addChild) {
    if (!subjectNodeId) fail('Error: internal: subject node id was not resolved')
    for (const child of resolved.children) {
      await addSubIssue(subjectNodeId, child.nodeId)
      console.log(`Child=${formatRef(child.ref)} ${subjStr}`)
    }
  }

  if (opts.rmParent) {
    if (resolved.removedParent && subjectNodeId) {
      await removeSubIssue(resolved.removedParent.nodeId, subjectNodeId)
      console.log(`RemovedParent=${formatRef(resolved.removedParent.ref)} ${subjStr}`)
    } else {
      console.log(`No parent found for ${subjStr}`)
    }
  }

  if (opts.rmChild) {
    if (!subjectNodeId) fail('Error: internal: subject node id was not resolved')
    for (const child of resolved.rmChildren) {
      await removeSubIssue(subjectNodeId, child.nodeId)
      console.log(`RemovedChild=${formatRef(child.ref)} ${subjStr}`)
    }
  }
}

export async function setIssue(args: string[]): Promise<void> {
  const opts = parseArgs(args)

  if (!opts.issueNumber) fail('Error: Issue number required')

  refuseBody(opts)

  const hasAction =
    opts.size ||
    opts.priority ||
    opts.status ||
    opts.lane ||
    opts.type ||
    opts.blockedBy ||
    opts.blocks ||
    opts.rmBlockedBy ||
    opts.rmBlocks ||
    opts.parent ||
    opts.addChild ||
    opts.rmParent ||
    opts.rmChild ||
    opts.bodySet ||
    opts.clearBody

  if (!hasAction) {
    fail(
      'Error: Specify --size, --priority, --lane, --type, --blocked-by, --blocks, --rm-blocked-by, --rm-blocks, --parent, --add-child, --rm-parent, --rm-child, --body, --body-file, and/or --clear-body',
    )
  }

  if (opts.status) fail('Error: --status is not supported in the issues-only model (open/closed).')

  if (opts.rmParent && opts.subjectRepo) {
    fail(
      `Error: --rm-parent is not supported for cross-repo subjects (${subjectStr(opts.issueNumber, opts.subjectRepo)}) — use direct GraphQL`,
    )
  }

  // Local spelling first. A rejected value must not reach a lookup or a write.
  const type = opts.type ? resolveType(opts.type) : undefined
  const labels = resolveLabelFlags({ priority: opts.priority, size: opts.size, lane: opts.lane })
  const subject = subjectStr(opts.issueNumber, opts.subjectRepo)

  // Type and labels are written only for a bare number, in the resolved repository.
  // A qualified subject asking for them is refused before any lookup or write:
  // skipping them would report success for a tier or type that never changed.
  if (opts.subjectRepo && (type || opts.size || opts.priority || opts.lane)) {
    fail(
      `Error: --type, --size, --priority and --lane are not supported for a qualified subject (${subject}) — run set with the bare number and GITHUB_REPO=${opts.subjectRepo}`,
    )
  }

  // Remote lookups that can reject. No mutation has run.
  const resolved = await resolveWrites(opts.issueNumber, opts, type)

  if (type) await applyType(subject, type, resolved)
  const unwritten = await writeLabels(opts.issueNumber, labels, resolved.subjectRepo)

  try {
    await applyDependencies(opts.issueNumber, opts, resolved)
    await applyParentChild(opts.issueNumber, opts, resolved)
  } finally {
    if (unwritten.length > 0) {
      console.error(`Error: label not written for ${unwritten.join(', ')} on ${subject}`)
    }
  }

  if (unwritten.length > 0) process.exit(1)

  if (opts.bodySet || opts.clearBody) {
    try {
      await updateIssueBody(opts.issueNumber, opts.body ?? '', resolved.subjectRepo)
    } catch (error) {
      fail(`Error: ${(error as Error).message}`)
    }
    console.log(`Body ${subjectStr(opts.issueNumber, opts.subjectRepo)}`)
  }
}
