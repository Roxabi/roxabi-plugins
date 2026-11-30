/**
 * Relation operands of `create` and `set`. Every token parses, and every related
 * issue resolves to its node id, before the command's first write: a bad or
 * unresolvable reference exits 1 and writes nothing.
 */

import { getNodeId } from '../../shared/adapters/github-adapter'
import { parseIssueRefList } from '../../shared/domain/parse-issue-ref'
import type { ParsedIssueRef } from '../../shared/domain/types'

export interface BoundRef {
  ref: ParsedIssueRef
  nodeId: string
}

function refuse(error: unknown): never {
  console.error(`Error: ${(error as Error).message}`)
  process.exit(1)
}

export function requireRefs(input: string, flag: string): ParsedIssueRef[] {
  try {
    return parseIssueRefList(input, flag)
  } catch (error) {
    refuse(error)
  }
}

export async function bindRefs(refs: ParsedIssueRef[], defaultRepo: string): Promise<BoundRef[]> {
  const bound: BoundRef[] = []
  for (const ref of refs) {
    try {
      bound.push({ ref, nodeId: await getNodeId(ref.number, ref.repo ?? defaultRepo) })
    } catch (error) {
      refuse(error)
    }
  }
  return bound
}
