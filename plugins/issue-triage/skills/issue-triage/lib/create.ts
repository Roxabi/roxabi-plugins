/**
 * Create a new GitHub issue with optional labels, parent, children, and dependencies.
 * Issues-only mode: size/priority/status/lane are set via labels only (no ProjectV2 board).
 */

import { detectGitHubRepo } from '../../shared/adapters/config-helpers'
import {
  addBlockedBy,
  addSubIssue,
  createGitHubIssue,
  getNodeId,
  resolveIssueTypeId,
  updateIssueIssueType,
} from '../../shared/adapters/github-adapter'
import { readFlagFile, requireFlagValue } from '../../shared/domain/cli-args'
import { EXTENDED_ISSUE_TYPES, ISSUE_TYPE_NAMES } from '../../shared/domain/issue-types'
import { formatRef } from '../../shared/domain/parse-issue-ref'
import type { ParsedIssueRef } from '../../shared/domain/types'
import { type LabelFlags, resolveLabelFlags, writeLabels } from './label-flags'
import { type BoundRef, bindRefs, requireRefs } from './relation-refs'

interface CreateOptions {
  title: string
  body?: string
  labels?: string
  size?: string
  priority?: string
  status?: string
  lane?: string
  type?: string
  /** Relation flags may repeat: every occurrence is kept, then parsed and bound before the POST. */
  parent: string[]
  blockedBy: string[]
  blocks: string[]
  addChild: string[]
}

interface Relations {
  parent?: BoundRef
  children: BoundRef[]
  blockedBy: BoundRef[]
  blocks: BoundRef[]
}

function parseArgs(args: string[]): CreateOptions {
  const opts: CreateOptions = { title: '', parent: [], blockedBy: [], blocks: [], addChild: [] }

  let i = 0
  while (i < args.length) {
    const arg = args[i]
    switch (arg) {
      case '--title':
        opts.title = requireFlagValue(args, ++i, '--title')
        break
      case '--body':
        opts.body = requireFlagValue(args, ++i, '--body', true)
        break
      case '--title-file':
        opts.title = readFlagFile(args, ++i, '--title-file').trim()
        break
      case '--body-file':
        opts.body = readFlagFile(args, ++i, '--body-file')
        break
      case '--label':
        opts.labels = requireFlagValue(args, ++i, '--label', true)
        break
      case '--size':
        opts.size = requireFlagValue(args, ++i, '--size')
        break
      case '--priority':
        opts.priority = requireFlagValue(args, ++i, '--priority')
        break
      case '--status':
        opts.status = requireFlagValue(args, ++i, '--status')
        break
      case '--lane':
        opts.lane = requireFlagValue(args, ++i, '--lane')
        break
      case '--type':
        opts.type = requireFlagValue(args, ++i, '--type')
        break
      case '--parent':
        opts.parent.push(requireFlagValue(args, ++i, '--parent'))
        break
      case '--blocked-by':
        opts.blockedBy.push(requireFlagValue(args, ++i, '--blocked-by'))
        break
      case '--blocks':
        opts.blocks.push(requireFlagValue(args, ++i, '--blocks'))
        break
      case '--add-child':
        opts.addChild.push(requireFlagValue(args, ++i, '--add-child'))
        break
      default:
        console.error(`Error: Unknown option '${arg}'`)
        process.exit(1)
    }
    i++
  }

  return opts
}

const VALID_TYPES: string[] = [...ISSUE_TYPE_NAMES, ...EXTENDED_ISSUE_TYPES]

/** Canonicalise the type flag, rejecting an unknown one before any write. */
function resolveType(input: string): string {
  const canonical = input.toLowerCase()
  if (!VALID_TYPES.includes(canonical)) {
    console.error(`Error: Invalid type. Valid: ${VALID_TYPES.join(', ')}`)
    process.exit(1)
  }
  return canonical
}

/** Resolve the org's id for a canonical type; an unknown or unreachable org type refuses the command. */
async function resolveOrgTypeId(canonical: string, repo: string): Promise<string> {
  const org = repo.split('/')[0]
  try {
    return await resolveIssueTypeId(org, canonical)
  } catch (error) {
    console.error(`Error: ${(error as Error).message}`)
    process.exit(1)
  }
}

async function applyType(issueNumber: number, nodeId: string, canonical: string, typeId: string): Promise<void> {
  await updateIssueIssueType(nodeId, typeId)
  console.log(`Type=${canonical} #${issueNumber}`)
}

function refuse(message: string): never {
  console.error(`Error: ${message}`)
  process.exit(1)
}

/** Every occurrence of a repeatable relation flag, each parsed strictly. */
function flagRefs(values: string[], flag: string): ParsedIssueRef[] {
  return values.flatMap((value) => requireRefs(value, flag))
}

/** One edge per issue: a reference repeated within a relation, in any spelling, is applied once. */
function unique(bound: BoundRef[]): BoundRef[] {
  return bound.filter((entry, i) => bound.findIndex((other) => other.nodeId === entry.nodeId) === i)
}

/** One issue on both sides of a relation pair is a cycle: refuse it before the issue exists. */
function refuseOverlap(a: BoundRef[], b: BoundRef[], flags: string): void {
  const both = a.find((entry) => b.some((other) => other.nodeId === entry.nodeId))
  if (both) refuse(`${formatRef(both.ref)} is given to both ${flags}`)
}

/**
 * Parse every relation flag and resolve every related issue before the issue
 * exists: a malformed, empty, unresolvable or contradictory request creates nothing.
 */
async function resolveRelations(opts: CreateOptions, repo: string): Promise<Relations> {
  const parentRefs = flagRefs(opts.parent, '--parent')
  if (parentRefs.length > 1) refuse('--parent takes exactly one issue reference')
  const childRefs = flagRefs(opts.addChild, '--add-child')
  const blockedByRefs = flagRefs(opts.blockedBy, '--blocked-by')
  const blocksRefs = flagRefs(opts.blocks, '--blocks')
  const parents = await bindRefs(parentRefs, repo)
  const children = unique(await bindRefs(childRefs, repo))
  const blockedBy = unique(await bindRefs(blockedByRefs, repo))
  const blocks = unique(await bindRefs(blocksRefs, repo))
  refuseOverlap(parents, children, '--parent and --add-child')
  refuseOverlap(blockedBy, blocks, '--blocked-by and --blocks')
  return { parent: parents[0], children, blockedBy, blocks }
}

async function applyRelationships(nodeId: string, issueNumber: number, relations: Relations): Promise<void> {
  if (relations.parent) {
    await addSubIssue(relations.parent.nodeId, nodeId)
    console.log(`Parent=${formatRef(relations.parent.ref)} #${issueNumber}`)
  }

  for (const child of relations.children) {
    await addSubIssue(nodeId, child.nodeId)
    console.log(`Child=${formatRef(child.ref)} #${issueNumber}`)
  }

  for (const blocker of relations.blockedBy) {
    await addBlockedBy(nodeId, blocker.nodeId)
    console.log(`BlockedBy=${formatRef(blocker.ref)} #${issueNumber}`)
  }

  for (const blocked of relations.blocks) {
    await addBlockedBy(blocked.nodeId, nodeId)
    console.log(`Blocks=${formatRef(blocked.ref)} #${issueNumber}`)
  }
}

export async function createIssue(args: string[]): Promise<void> {
  const opts = parseArgs(args)

  if (!opts.title) {
    console.error('Error: --title is required')
    process.exit(1)
  }

  // Canonicalise every flag ahead of createGitHubIssue: a rejected value must
  // not leave a created, half-triaged issue behind (#525). The static list
  // rejects a typo without network; the org lookup (#626) refuses a type the
  // org does not carry, and every relation is parsed and bound, before the
  // first write.
  const type = opts.type ? resolveType(opts.type) : undefined
  const flags: LabelFlags = resolveLabelFlags({
    priority: opts.priority,
    size: opts.size,
    lane: opts.lane,
    status: opts.status,
  })
  const repo = detectGitHubRepo()
  const typeId = type ? await resolveOrgTypeId(type, repo) : undefined
  const relations = await resolveRelations(opts, repo)

  const labels = opts.labels
    ?.split(',')
    .map((l) => l.trim())
    .filter(Boolean)
  const result = await createGitHubIssue(repo, opts.title, opts.body, labels)
  const issueNumber = result.number
  console.log(`Created #${issueNumber}: ${opts.title}`)

  const nodeId = await getNodeId(issueNumber, repo)

  if (type && typeId) await applyType(issueNumber, nodeId, type, typeId)

  // Labels only (issues-only mode). A label the repo does not carry must not
  // cancel the relationship writes queued behind it — collect, then fail last.
  const unwritten = await writeLabels(issueNumber, flags, repo)

  // `finally`: a throw from the relationship writes must not swallow the
  // report of a label that never landed.
  try {
    await applyRelationships(nodeId, issueNumber, relations)
  } finally {
    if (unwritten.length > 0) {
      console.error(`Error: label not written for ${unwritten.join(', ')} on #${issueNumber}`)
    }
  }

  if (unwritten.length > 0) process.exit(1)
}
