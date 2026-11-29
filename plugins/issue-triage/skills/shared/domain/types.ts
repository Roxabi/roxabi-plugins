/** Parsed issue reference — local (#123) or cross-repo (owner/repo#123). */
export interface ParsedIssueRef {
  number: number
  /** Undefined for local refs (use default repo). */
  repo?: string
}
