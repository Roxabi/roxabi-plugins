/**
 * Parse issue references — local (#123) or cross-repo (owner/repo#123).
 */

import { REPO_SLUG_RE } from './repo-slug'
import type { ParsedIssueRef } from './types'

const CROSS_REPO_RE = /^([^#]+)#(\d+)$/
const LOCAL_RE = /^#?(\d+)$/

/**
 * Parse a single issue reference string.
 *
 * Formats:
 *   - "123" or "#123" → local ref (number only)
 *   - "owner/repo#123" → cross-repo ref (number + repo)
 *
 * Returns undefined for invalid input.
 */
export function parseIssueRef(input: string): ParsedIssueRef | undefined {
  const trimmed = input.trim()

  // Cross-repo: owner/repo#123
  const crossMatch = trimmed.match(CROSS_REPO_RE)
  if (crossMatch && REPO_SLUG_RE.test(crossMatch[1])) {
    return { repo: crossMatch[1], number: Number(crossMatch[2]) }
  }

  // Local: #123 or 123
  const localMatch = trimmed.match(LOCAL_RE)
  if (localMatch) {
    return { number: Number(localMatch[1]) }
  }

  return undefined
}

/** Format a ParsedIssueRef as "repo#number" (cross-repo) or "#number" (local). */
export function formatRef(ref: ParsedIssueRef): string {
  return ref.repo ? `${ref.repo}#${ref.number}` : `#${ref.number}`
}

/**
 * Parse a comma-separated list of issue references given to `flag`.
 * Blank entries are ignored. Any other entry that is not a reference, or a list
 * with no reference at all, throws, so a command can refuse before writing.
 *
 * @example
 *   parseIssueRefList("100, #101, Roxabi/lyra#728", "--blocked-by")
 *   // → [{ number: 100 }, { number: 101 }, { number: 728, repo: "Roxabi/lyra" }]
 */
export function parseIssueRefList(input: string, flag: string): ParsedIssueRef[] {
  const refs: ParsedIssueRef[] = []
  for (const part of input.split(',')) {
    const trimmed = part.trim()
    if (!trimmed) continue
    const ref = parseIssueRef(trimmed)
    if (!ref) throw new Error(`Invalid issue reference "${trimmed}" for ${flag}`)
    refs.push(ref)
  }
  if (refs.length === 0) throw new Error(`${flag} did not resolve to an issue reference`)
  return refs
}
