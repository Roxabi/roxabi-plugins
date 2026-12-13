export type Axis = 'invariant' | 'surface' | 'mechanism'
export type Finding = Record<Axis, string>
export type Prior = { review: number; pr: number; sha: string; findings: Finding[] }
export type Match = { current: number; review: number; previous: number; axis: Axis; reason: string }
export type Compare = (current: Finding[], history: Prior[]) => Promise<Match[]>

export type Candidate = { stream: string; pr: number; sha: string; tier: 'S' | 'M' | 'L'; from?: number }
export type Decision = {
  invariant: string
  assumption: string
  choice: 'redesign' | 'remove' | 'split'
  plan: string
  changesScope: boolean
}
export type ReviewEvent =
  | ({ kind: 'begin' } & Candidate)
  | { kind: 'verdict'; review: number; verdict: 'approve' | 'block'; findings: Finding[] }
  | { kind: 'compared'; review: number; matches: Match[] }
  | { kind: 'decision'; review: number; decision: Decision }
  | { kind: 'operator'; review: number; action: 'confirm' | 'keep' | 'stop' }
  | { kind: 'guard'; review: number; tool: string }

export type Entry = { id: number; at: number; tree: string; event: ReviewEvent }
export type Journal = {
  lastId(): number
  read(): Entry[]
  append(expectedLastId: number, tree: string, event: ReviewEvent): Entry
  close(): void
}
