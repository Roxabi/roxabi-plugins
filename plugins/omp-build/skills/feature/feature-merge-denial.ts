import { isRecord } from '../../roxabi/feature-engine.ts'

export function mergeDenial(error: unknown): 'waiting' | 'refused' | null {
  if (!isRecord(error) || error.code !== 1 || error.signal != null || typeof error.stderr !== 'string') return null
  // execFile's message includes the command line. Only allowlisted GitHub mutation responses on stderr are evidence.
  const response = /^GraphQL: ([^\r\n]+) \(mergePullRequest\)$/.exec(error.stderr.trim())?.[1]
  if (!response) return null
  if (/^Required status check "[^"\r\n]+" is (?:expected|pending|failing)\.$/.test(response)) return 'waiting'
  if (
    /^(?:Base|Head) branch was modified\. Review and try the merge again\.$/.test(response) ||
    /^Pull request is not mergeable\.?$/i.test(response) ||
    response === 'Resource not accessible by integration'
  )
    return 'refused'
  return null
}
