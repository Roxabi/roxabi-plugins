import { Database } from 'bun:sqlite'
import { execFileSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import {
  closeSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, parse, resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'

export type Claim = {
  repo?: string
  slug?: string
  role?: string
  pid?: number
  proc_start?: string
  session_id?: string
  instance_id?: string
  tern_pane?: string | number
  run_dir?: string
  wip_limit?: number
  claimed_at?: string
}

export type DecisionCard = {
  reference: string
  pr: number
  goal: string
  at: number
  binding: string
  project: string
  delegated: boolean
  // Present only on a proposal already confirmed by an autonomous responder; always with `delegated: true`.
  responder?: 'coordinator' | 'independent'
}

export type PaneState = {
  schema: 1
  pane: string
  pid: number
  procStart?: string
  sessionId?: string
  repo?: string
  repoKey?: string
  branch?: string
  issue?: number
  pr?: number
  role: 'orchestrator' | 'bound' | 'solo'
  orchestratorPid?: number
  orchestratorPane?: string
  orchestratorProcStart?: string
  orchestratorSessionId?: string
  orchestratorAlive?: boolean
  budget?: 'strict' | 'bounded'
  subject?: string
  dispatchState?: string
  wipActive?: number | null
  wipDone?: number
  wipPanes?: string[]
  wipDonePanes?: string[]
  wipLimit?: number | null
  pendingDecisions?: number
  pendingDecisionIds?: string[]
  quietReview?: true
  decisions?: DecisionCard[]
  openToken?: string
  unnumberedDecisions?: number
  updatedAt: number
}

type Env = NodeJS.ProcessEnv
const positive = (value: unknown): number | undefined => {
  const n = typeof value === 'string' && !/^[1-9]\d*$/.test(value) ? NaN : Number(value)
  return Number.isSafeInteger(n) && n > 0 ? n : undefined
}

export function paneDirectory(env: Env = process.env): string | undefined {
  if (env.OMP_IDENTITY_DIR) return env.OMP_IDENTITY_DIR
  if (env.XDG_RUNTIME_DIR) return `${env.XDG_RUNTIME_DIR}/omp-panes`
  if (env.XDG_STATE_HOME) return `${env.XDG_STATE_HOME}/omp-identity/panes`
  if (env.HOME) return `${env.HOME}/.local/state/omp-identity/panes`
  return undefined
}

export function registryPath(env: Env = process.env) {
  return env.OMP_ORCHESTRATORS_REGISTRY || join(env.XDG_RUNTIME_DIR || '/tmp', 'omp-orchestrators.json')
}

export function processStart(pid: number): string | undefined {
  if (process.platform !== 'linux') return undefined
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
    const start = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19]
    return start && /^\d+$/.test(start) ? start : undefined
  } catch {
    return undefined
  }
}

export function processAlive(pid: number, start?: string): boolean {
  if (!positive(pid)) return false
  try {
    process.kill(pid, 0)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EPERM') return false
  }
  const actual = processStart(pid)
  return !start || (actual !== undefined && actual === String(start))
}

export function repoNameFromCommonDir(commonDir: string): string {
  const cleaned = commonDir.replace(/\/+$/, '')
  const name = basename(cleaned)
  return name === '.git' ? basename(dirname(cleaned)) : name.endsWith('.git') ? name.slice(0, -4) : name
}

export function extractIssueFromBranch(branch: string): number | undefined {
  const match =
    /(?:^(?:feat|fix|chore|perf|refactor|docs|test|ci|build|style|revert|hotfix|bugfix|issue|pr)\/|^(?:issue|pr)-|^#)([1-9]\d{0,5})(?:$|[-/])/.exec(
      branch,
    )
  return match ? Number(match[1]) : undefined
}

export function readOrchestratorRegistry(path: string): Claim[] {
  try {
    const data: unknown = JSON.parse(readFileSync(path, 'utf8'))
    if (!Array.isArray(data)) return []
    return data.filter((entry): entry is Claim => Boolean(entry) && typeof entry === 'object' && !Array.isArray(entry))
  } catch {
    return []
  }
}

const MAX_WIP_PANES = 64

export type WipSummary = {
  active: number
  done: number
  panes: string[]
  donePanes: string[]
}

function defaultTernInspect(): unknown {
  return JSON.parse(
    execFileSync('tern', ['inspect', '--json'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }),
  )
}

function liveInspectPanes(data: unknown): Set<number> | null {
  if (!data || typeof data !== 'object' || !('panes' in data) || !Array.isArray(data.panes)) return null
  const panes = new Set<number>()
  for (const entry of data.panes) {
    if (!entry || typeof entry !== 'object' || !('pane' in entry)) continue
    if ('exited' in entry && entry.exited !== undefined && entry.exited !== null) continue
    const id = positive(entry.pane)
    if (id !== undefined) panes.add(id)
  }
  return panes
}

function readBlockDispatchMark(runDir: string, blockName: string): string | undefined {
  if (!/^[A-Za-z0-9._-]+$/.test(blockName)) return undefined
  try {
    const stateDir = join(runDir, 'state')
    const dirStat = lstatSync(stateDir)
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return undefined
    const filePath = join(stateDir, blockName)
    if (!regular(filePath)) return undefined
    const raw = readFileSync(filePath, 'utf8').trim()
    const token = raw.split(/\s+/)[0]?.toLowerCase()
    return token && token.length <= 32 && /^[a-z0-9_-]+$/.test(token) ? token : undefined
  } catch {
    return undefined
  }
}

export function readBoundDispatchState(runDir: string | undefined, pane: string | undefined): string | undefined {
  if (!runDir || !pane || !validPane(pane)) return undefined
  try {
    const tsvPath = join(runDir, 'blocks.tsv')
    if (!regular(tsvPath)) return undefined
    const lines = readFileSync(tsvPath, 'utf8').split(/\r?\n/)
    let matchedName: string | undefined
    for (const line of lines) {
      const [name, block] = line.split('\t')
      if (!name || name.startsWith('#') || !positive(block)) continue
      if (String(Number(block)) === pane) matchedName = name
    }
    return matchedName ? readBlockDispatchMark(runDir, matchedName) : undefined
  } catch {
    return undefined
  }
}

export function countClaimsWip(
  claims: Claim[],
  inspect: () => unknown = defaultTernInspect,
  repoOf: (cwd: string) => string | undefined = (cwd) => detectGitIdentity(cwd)?.repoKey,
): WipSummary | null {
  const tracked = claims.filter((claim): claim is Claim & { run_dir: string; repo: string } =>
    Boolean(claim.run_dir && claim.repo),
  )
  if (tracked.length === 0) return null
  try {
    const livePanes = liveInspectPanes(inspect())
    if (!livePanes) return null
    const repoCache = new Map<string, string | undefined>()
    const resolveRepo = (cwd: string) => {
      if (!repoCache.has(cwd)) repoCache.set(cwd, repoOf(cwd))
      return repoCache.get(cwd)
    }
    const openPanes = new Set<string>()
    const donePanes = new Set<string>()
    let readableRuns = 0
    for (const claim of tracked) {
      let lines: string[]
      try {
        lines = readFileSync(join(claim.run_dir, 'blocks.tsv'), 'utf8').split(/\r?\n/)
        readableRuns++
      } catch {
        continue
      }
      for (const line of lines) {
        const [name, block, , cwd] = line.split('\t')
        if (!name || name.startsWith('#') || !cwd || !positive(block)) continue
        const blockNum = Number(block)
        if (!livePanes.has(blockNum) || resolveRepo(cwd) !== claim.repo) continue
        const paneStr = String(blockNum)
        openPanes.add(paneStr)
        if (readBlockDispatchMark(claim.run_dir, name) === 'done') donePanes.add(paneStr)
      }
    }
    if (readableRuns === 0) return null
    const panes = [...openPanes].sort().slice(0, MAX_WIP_PANES)
    const done = [...donePanes].sort().slice(0, MAX_WIP_PANES)
    return { active: openPanes.size, done: donePanes.size, panes, donePanes: done }
  } catch {
    return null
  }
}

export function countActiveWip(
  runDir: string,
  repoKey: string,
  inspect: () => unknown = defaultTernInspect,
  repoOf: (cwd: string) => string | undefined = (cwd) => detectGitIdentity(cwd)?.repoKey,
): number | null {
  const summary = countClaimsWip([{ run_dir: runDir, repo: repoKey }], inspect, repoOf)
  return summary ? summary.active : null
}

export function isNestedPaneProcess(pane: string, env: Env = process.env, pid = process.pid): boolean {
  if (!validPane(pane)) return false
  const owner = env.OMP_IDENTITY_PANE_OWNER
  if (!owner) return false
  const match = /^([1-9]\d*):([1-9]\d*):(\d+)$/.exec(owner)
  if (!match) return false
  const [, ownerPane, ownerPidRaw, ownerStart] = match
  const ownerPid = Number(ownerPidRaw)
  return ownerPane === pane && ownerPid !== pid && processAlive(ownerPid, ownerStart)
}

export function detectReviewLoopPr(
  repoKey: string,
  tree: string,
  headSha?: string,
  env: Env = process.env,
): number | undefined {
  const path = join(
    env.OMP_REVIEW_LOOP_DIR || join(homedir(), '.local', 'state', 'omp-review-loop'),
    `${createHash('sha256').update(repoKey).digest('hex')}.sqlite`,
  )
  if (!existsSync(path)) return undefined
  let db: Database | undefined
  try {
    db = new Database(path, { readonly: true })
    db.run('PRAGMA busy_timeout = 500')
    const rows = db
      .query<{ id: number; payload: string }, [string]>(
        'SELECT id, payload FROM entries WHERE tree = ? ORDER BY id DESC',
      )
      .all(tree)
    const stopped = new Set<number>()
    const approvedSha = new Map<number, string | undefined>()
    for (const row of rows) {
      const event = JSON.parse(row.payload)
      if ((event.kind === 'operator' || event.kind === 'coordinator') && event.action === 'stop') {
        stopped.add(event.review)
      } else if (event.kind === 'verdict' && event.verdict === 'approve') {
        approvedSha.set(event.review, typeof event.sha === 'string' ? event.sha : undefined)
      } else if (event.kind === 'begin') {
        if (stopped.has(row.id)) return undefined
        if (approvedSha.has(row.id)) {
          const sha = approvedSha.get(row.id) ?? (typeof event.sha === 'string' ? event.sha : undefined)
          return headSha && sha === headSha ? positive(event.pr) : undefined
        }
        return positive(event.pr)
      }
    }
  } catch {
    return undefined
  } finally {
    db?.close()
  }
}

type ReviewDispatcher = { pid: number; session: string; owner?: string }
type ReviewGrant = { id: number; target?: ReviewDispatcher; autonomy?: number }
type ReviewMandate = { id: number; event: number; target?: ReviewDispatcher }
type FrozenAutonomy = { id: number; standalone: boolean }

// The session mandate is the only delegated authority. Legacy delegate-blocks and revoke-blocks rows grant nothing.
function readReviewOrchestrators(dir: string) {
  const mandates = new Map<string, ReviewMandate>()
  const offline = new Set<string>()
  const file = join(dir, 'orchestrators.sqlite')
  if (!existsSync(file)) return { mandates, offline }
  let db: Database | undefined
  try {
    db = new Database(file, { readonly: true })
    db.run('PRAGMA busy_timeout = 500')
    if (!db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='events'").get()) {
      return { mandates, offline }
    }
    const rows = db
      .query<{ id: number; kind: string; owner: string; pid: number; session: string }, []>(
        'SELECT id, kind, owner, pid, session FROM events ORDER BY id',
      )
      .all()
    for (const row of rows) {
      if (row.kind === 'offline') offline.add(row.session)
      else if (row.kind === 'online') offline.delete(row.session)
      else if (row.kind === 'autonomy') {
        mandates.set(row.owner, {
          id: row.id,
          event: row.id,
          target: { owner: row.owner, pid: row.pid, session: row.session },
        })
      } else if (row.kind === 'autonomy-resume') {
        const previous = mandates.get(row.owner)
        if (previous?.target) {
          mandates.set(row.owner, {
            id: previous.id,
            event: row.id,
            target: { owner: row.owner, pid: row.pid, session: row.session },
          })
        }
      } else if (row.kind === 'autonomy-revoke') {
        const previous = mandates.get(row.owner)
        if (previous) mandates.set(row.owner, { id: previous.id, event: row.id })
      }
    }
  } catch {
    return { mandates, offline }
  } finally {
    db?.close()
  }
  return { mandates, offline }
}

function decisionChangesMandate(decision: unknown): boolean {
  if (!decision || typeof decision !== 'object') return false
  if ('impact' in decision && decision.impact && typeof decision.impact === 'object' && 'kind' in decision.impact) {
    return !['technical', 'integration'].includes(String(decision.impact.kind))
  }
  return 'changesScope' in decision && Boolean(decision.changesScope)
}

function validReviewDispatcher(target: ReviewDispatcher | undefined): target is ReviewDispatcher {
  return (
    target !== undefined &&
    positive(target.pid) !== undefined &&
    typeof target.session === 'string' &&
    target.session.trim().length > 0 &&
    (target.owner === undefined || (typeof target.owner === 'string' && target.owner.trim().length > 0))
  )
}

function validReviewGrant(launch: ReviewDispatcher | undefined, grant: ReviewGrant | undefined): boolean {
  if (!validReviewDispatcher(launch) || !grant || !positive(grant.id)) return false
  if (!grant.target) return true
  if (!validReviewDispatcher(grant.target)) return false
  return launch.owner !== undefined
    ? launch.owner === grant.target.owner
    : launch.pid === grant.target.pid && launch.session === grant.target.session
}

// Matches omp-review-loop/orchestrators.ts reachable(): any signal error (including EPERM on PID reuse
// by another OS user) makes the delegated coordinator unreachable so authority returns to the operator.
export function reviewDispatcherReachable(
  target: Pick<ReviewDispatcher, 'pid' | 'session'>,
  offline: ReadonlySet<string>,
  probe: (pid: number) => void = (pid) => {
    process.kill(pid, 0)
  },
): boolean {
  if (offline.has(target.session) || !positive(target.pid)) return false
  try {
    probe(target.pid)
    return true
  } catch {
    return false
  }
}

const REVIEW_LIMITS: Record<string, number> = { S: 1, M: 2, L: 3 }

function validAutonomy(value: unknown): value is FrozenAutonomy {
  if (!value || typeof value !== 'object' || !('id' in value) || !('standalone' in value)) return false
  const id = value.id
  const standalone = value.standalone
  return typeof id === 'number' && Number.isSafeInteger(id) && id >= 1 && typeof standalone === 'boolean'
}

function sessionGrant(autonomy: FrozenAutonomy | undefined, grant: ReviewGrant | undefined) {
  return autonomy !== undefined && grant?.autonomy === autonomy.id
}

function reviewText(value: unknown, max = 600): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= max
}

function declaredLevel(decision: unknown): string | undefined {
  if (!decision || typeof decision !== 'object' || !('assessment' in decision)) return undefined
  const assessment = decision.assessment
  if (!assessment || typeof assessment !== 'object' || !('level' in assessment)) return undefined
  return typeof assessment.level === 'string' ? assessment.level : undefined
}

function needsDecider(tier: string, blocks: number, decision: unknown) {
  if (blocks > (REVIEW_LIMITS[tier] ?? 2)) return true
  const level = declaredLevel(decision)
  return level === 'structural' || level === 'architecture'
}

type LiteReview = {
  id: number
  tree: string
  pr: number
  stream: string
  tier: string
  budget: 'strict' | 'bounded'
  coordinator?: number
  coordinatorSession?: string
  launch?: ReviewDispatcher
  autonomy?: FrozenAutonomy
  excluded?: boolean
  binding: { delegation?: ReviewGrant }
  verdict?: 'approve' | 'block'
  matches?: unknown[]
  blocks: number
  decision?: unknown
  decisionId?: number
  decisionAt?: number
  withdrawn?: number
  operator?: string
  coordinatorConfirmed?: boolean
  coordinatorAction?: string
  rejected?: boolean
  arbitration?: 'operator' | 'coordinator' | 'independent' | 'local'
}

function isExcluded(r: LiteReview | undefined) {
  return !!r && (r.excluded || (!!r.autonomy && !!r.binding.delegation && !r.binding.delegation.target))
}

function frozenAutonomy(
  reviews: Map<number, LiteReview>,
  event: { stream?: unknown; autonomy?: unknown },
  budget: 'strict' | 'bounded',
  launch: ReviewDispatcher | undefined,
  latest: LiteReview | undefined,
  predecessor: LiteReview | undefined,
): FrozenAutonomy | undefined {
  if (latest) return latest.autonomy
  if ([...reviews.values()].some((item) => item.stream === event.stream)) {
    const from = predecessor?.stream === event.stream ? predecessor : undefined
    const held = from?.launch
    const sameLineage =
      held !== undefined &&
      launch !== undefined &&
      (held.owner !== undefined
        ? held.owner === launch.owner
        : held.pid === launch.pid && held.session === launch.session && held.owner === launch.owner)
    if (!from?.autonomy || budget !== 'bounded' || !launch || isExcluded(from) || !sameLineage) return undefined
    if (from.autonomy.standalone) return { id: from.autonomy.id, standalone: true }
    return validAutonomy(event.autonomy) && event.autonomy.id === from.autonomy.id && !event.autonomy.standalone
      ? { id: from.autonomy.id, standalone: false }
      : undefined
  }
  return budget === 'bounded' && launch && validAutonomy(event.autonomy)
    ? { id: event.autonomy.id, standalone: event.autonomy.standalone }
    : undefined
}

function replayArbitrationActor(r: LiteReview, decision: unknown, arbitration: unknown): LiteReview['arbitration'] {
  if (r.excluded && needsDecider(r.tier, r.blocks, decision)) return 'operator'
  if (!r.autonomy) return undefined
  const held =
    !!decision && typeof decision === 'object' && 'impact' in decision && needsDecider(r.tier, r.blocks, decision)
  if (arbitration === undefined) return held ? 'operator' : undefined
  if (!arbitration || typeof arbitration !== 'object' || !('actor' in arbitration) || !('reason' in arbitration))
    return 'operator'
  const { actor, reason } = arbitration
  if (
    (actor !== 'independent' && actor !== 'coordinator' && actor !== 'operator' && actor !== 'local') ||
    !reviewText(reason)
  )
    return 'operator'
  if (actor === 'operator') return 'operator'
  if (!decision || typeof decision !== 'object' || !('impact' in decision) || decisionChangesMandate(decision))
    return 'operator'
  const advice = 'advice' in arbitration ? arbitration.advice : undefined
  const adviceVerdict =
    advice && typeof advice === 'object' && 'verdict' in advice && 'reason' in advice ? advice : undefined
  const declared = declaredLevel(decision)
  if (actor === 'local') {
    return r.blocks <= (REVIEW_LIMITS[r.tier] ?? 2) && (!declared || declared === 'local') && advice === undefined
      ? 'local'
      : 'operator'
  }
  if (actor === 'independent') {
    return r.autonomy.standalone && adviceVerdict?.verdict === 'agree' && reviewText(adviceVerdict.reason)
      ? 'independent'
      : 'operator'
  }
  return !r.autonomy.standalone && (advice === undefined || adviceVerdict?.verdict === 'agree')
    ? 'coordinator'
    : 'operator'
}

type PendingDecision = {
  journal: string
  entry: number
  at: number
  pr: number
  goal: string
  project: string
  delegated: boolean
}

function scanPendingOperatorDecisions(
  repoKeys: string[],
  treeFilter: string | undefined,
  env: Env,
  probe: ((pid: number) => void) | undefined,
): Map<string, PendingDecision> {
  const ids = new Map<string, PendingDecision>()
  const uniqueRepos = [
    ...new Set(
      repoKeys.filter(Boolean).map((k) => {
        try {
          return realpathSync(k)
        } catch {
          return k
        }
      }),
    ),
  ]
  if (uniqueRepos.length === 0) return ids
  const dir = env.OMP_REVIEW_LOOP_DIR || join(homedir(), '.local', 'state', 'omp-review-loop')
  if (!existsSync(dir)) return ids

  const registry = readReviewOrchestrators(dir)
  const resolveMandate = (launch: ReviewDispatcher): ReviewGrant | undefined => {
    const own = launch.owner === undefined ? undefined : registry.mandates.get(launch.owner)
    if (!own) return undefined
    return own.target ? { id: own.event, target: own.target, autonomy: own.id } : { id: own.event, autonomy: own.id }
  }
  const reachable = (target: ReviewDispatcher): boolean => reviewDispatcherReachable(target, registry.offline, probe)

  for (const repoKey of uniqueRepos) {
    const hash = createHash('sha256').update(repoKey).digest('hex')
    const path = join(dir, `${hash}.sqlite`)
    if (!existsSync(path)) continue
    let db: Database | undefined
    try {
      db = new Database(path, { readonly: true })
      db.run('PRAGMA busy_timeout = 500')
      if (!db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='entries'").get()) continue
      const rows = db
        .query<{ id: number; at: number; tree: string; payload: string }, []>(
          'SELECT id, at, tree, payload FROM entries ORDER BY id',
        )
        .all()
      const reviews = new Map<number, LiteReview>()
      const reviewPhase = (r: LiteReview): string => {
        if (r.operator === 'stop' || r.coordinatorAction === 'stop') return 'stopped'
        if (!r.verdict) return 'reviewing'
        if (r.verdict === 'approve') return 'approved'
        if (!r.matches) return 'comparing'
        if (r.operator === 'confirm' || r.coordinatorConfirmed) return 'correction'
        const lim = REVIEW_LIMITS[r.tier] ?? 2
        if (
          !r.decision &&
          ((r.matches?.length ?? 0) > 0 ||
            r.blocks >= lim ||
            r.operator === 'keep' ||
            r.coordinatorAction === 'revise' ||
            r.coordinatorAction === 'analyze' ||
            r.withdrawn !== undefined)
        ) {
          return 'diagnosis'
        }
        if (r.decision && decisionChangesMandate(r.decision)) return 'operator'
        if (r.decision && (r.arbitration === 'operator' || r.arbitration === 'coordinator')) return 'operator'
        if (r.decision && r.arbitration === 'independent') return 'correction'
        const extension = !r.excluded && r.budget === 'bounded' && r.blocks === lim + 1 && !r.rejected
        if (r.decision && r.blocks > lim && (!extension || r.coordinator !== undefined)) return 'operator'
        return 'correction'
      }

      for (const row of rows) {
        const event = JSON.parse(row.payload)
        if (event.kind === 'begin') {
          let latest: LiteReview | undefined
          let predecessor: LiteReview | undefined
          for (const prior of reviews.values()) {
            if (prior.pr === event.pr) latest = prior
            else if (event.from !== undefined && prior.pr === event.from) predecessor = prior
          }
          const budget: 'strict' | 'bounded' = latest?.budget ?? (event.budget === 'bounded' ? 'bounded' : 'strict')
          const coordinator = latest ? latest.coordinator : positive(event.coordinator)
          const coordinatorSession = latest
            ? latest.coordinatorSession
            : typeof event.coordinatorSession === 'string'
              ? event.coordinatorSession
              : undefined
          const launch: ReviewDispatcher | undefined = latest
            ? latest.launch
            : (event.launch ??
              (event.budget === 'bounded' && coordinator !== undefined && coordinatorSession
                ? { pid: coordinator, session: coordinatorSession }
                : undefined))
          const autonomy = frozenAutonomy(reviews, event, budget, launch, latest, predecessor)
          const excluded =
            isExcluded(latest) || isExcluded(predecessor) || (!latest && !autonomy && !!predecessor?.autonomy)
          reviews.set(row.id, {
            id: row.id,
            tree: row.tree,
            pr: Number(event.pr),
            stream: String(event.stream || ''),
            tier: String(event.tier || 'M'),
            budget,
            coordinator,
            coordinatorSession,
            launch,
            autonomy,
            excluded: excluded || undefined,
            binding: latest?.binding ?? {},
            blocks: 0,
          })
          continue
        }
        const r = reviews.get(event.review)
        if (!r || r.tree !== row.tree) continue
        switch (event.kind) {
          case 'verdict':
            r.verdict = event.verdict
            if (event.verdict === 'block') {
              r.blocks = [...reviews.values()].filter((x) => x.pr === r.pr && x.verdict === 'block').length
            }
            break
          case 'compared':
            r.matches = Array.isArray(event.matches) ? event.matches : []
            break
          case 'decision':
            r.decision = event.decision
            r.decisionId = row.id
            r.decisionAt = row.at
            r.withdrawn = undefined
            r.operator = undefined
            r.coordinatorConfirmed = false
            r.coordinatorAction = undefined
            r.arbitration = replayArbitrationActor(r, event.decision, event.arbitration)
            break
          case 'withdraw':
            r.withdrawn = event.decisionId
            r.decision = undefined
            r.decisionId = undefined
            r.arbitration = undefined
            break
          case 'operator':
            r.operator = event.action
            if (event.action === 'keep') {
              r.rejected = true
              r.decision = undefined
              r.decisionId = undefined
              r.arbitration = undefined
            }
            break
          case 'delegation':
            r.binding.delegation = { id: row.id, target: event.target }
            break
          case 'coordinator':
            if (event.delegationId !== undefined) {
              r.coordinatorAction = event.action
              if (event.action === 'revise') {
                r.rejected = true
                r.decision = undefined
                r.decisionId = undefined
                r.arbitration = undefined
              } else if (event.action === 'analyze') {
                r.decision = undefined
                r.decisionId = undefined
                r.arbitration = undefined
              }
              r.coordinatorConfirmed = event.action === 'confirm'
            } else if (r.binding.delegation === undefined && r.autonomy === undefined) {
              if (event.action === 'analyze') {
                r.coordinatorAction = 'analyze'
                r.decision = undefined
                r.decisionId = undefined
                r.arbitration = undefined
              } else r.coordinatorConfirmed = true
            }
            break
        }
      }

      for (const r of reviews.values()) {
        if (treeFilter && r.tree !== treeFilter) continue
        if (reviewPhase(r) !== 'operator' || !r.decision || r.decisionId === undefined || r.decisionAt === undefined)
          continue
        const resolved = !r.autonomy || r.binding.delegation || !r.launch ? undefined : resolveMandate(r.launch)
        const grant =
          resolved && validReviewGrant(r.launch, resolved) && sessionGrant(r.autonomy, resolved) ? resolved : undefined
        const changes = decisionChangesMandate(r.decision)
        let auth: 'operator' | 'coordinator' =
          r.arbitration === 'operator' || (r.autonomy && !sessionGrant(r.autonomy, grant))
            ? 'operator'
            : grant?.target && !changes
              ? 'coordinator'
              : 'operator'
        if (grant?.target && auth === 'coordinator' && !reachable(grant.target)) auth = 'operator'
        ids.set(`${hash.slice(0, 12)}:${r.id}:${r.decisionId}`, {
          journal: hash,
          entry: r.decisionId,
          at: r.decisionAt,
          pr: r.pr,
          goal: decisionGoal(r.decision),
          project: repoNameFromCommonDir(repoKey),
          delegated: auth !== 'operator',
        })
      }
    } catch {
      // Ignore unreadable or busy journals.
    } finally {
      db?.close()
    }
  }
  return ids
}

// Attention counters and ids only count what awaits the operator; coordinator-held proposals are not included.
function operatorIds(pending: Map<string, PendingDecision>): string[] {
  return [...pending]
    .filter(([, item]) => !item.delegated)
    .map(([id]) => id)
    .sort()
}

export function detectPendingOperatorDecisionIds(
  repoKeys: string[],
  treeFilter?: string,
  env: Env = process.env,
  probe?: (pid: number) => void,
): string[] {
  return operatorIds(scanPendingOperatorDecisions(repoKeys, treeFilter, env, probe))
}

// Reader limits: the Tern reader accepts 16 KiB per pane file, so cards stay far below it.
export const MAX_DECISION_CARDS = 16
const MAX_GOAL_CHARS = 80
const MAX_GOAL_BYTES = 240

function decisionGoal(decision: unknown): string {
  const brief = decision && typeof decision === 'object' ? (decision as { brief?: unknown }).brief : undefined
  return boundedGoal(brief && typeof brief === 'object' ? (brief as { goal?: unknown }).goal : undefined)
}

function boundedGoal(raw: unknown): string {
  let goal = ''
  if (typeof raw === 'string') {
    for (const char of raw) {
      const code = char.codePointAt(0) ?? 0
      goal += code < 32 || (code >= 127 && code <= 159) || code === 0x2028 || code === 0x2029 ? ' ' : char
    }
    goal = goal.replace(/\s+/g, ' ').trim()
  }
  goal = [...goal].slice(0, MAX_GOAL_CHARS).join('')
  while (Buffer.byteLength(goal) > MAX_GOAL_BYTES) goal = goal.slice(0, -1)
  return goal
}

export function decisionReference(number: number): string {
  return `D${String(number).padStart(3, '0')}`
}

// Read-only lookup of globally assigned numbers; unnumbered decisions get no card (and no authority).
export function detectPendingOperatorDecisionCards(
  repoKeys: string[],
  treeFilter?: string,
  env: Env = process.env,
  probe?: (pid: number) => void,
): { ids: string[]; cards: DecisionCard[]; missing: number } {
  const pending = scanPendingOperatorDecisions(repoKeys, treeFilter, env, probe)
  const ids = operatorIds(pending)
  const cards: DecisionCard[] = []
  let mapped = 0
  const directory = env.OMP_REVIEW_LOOP_DIR || join(homedir(), '.local', 'state', 'omp-review-loop')
  const file = join(directory, 'decisions.sqlite')
  if (pending.size === 0) return { ids, cards, missing: 0 }
  if (!existsSync(file)) return { ids, cards, missing: pending.size }
  let db: Database | undefined
  try {
    db = new Database(file, { readonly: true })
    db.run('PRAGMA busy_timeout = 500')
    if (!db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='decisions'").get()) {
      return { ids, cards, missing: pending.size }
    }
    const lookup = db.query<{ number: number; at: number }, [string, number, number]>(
      'SELECT number, at FROM decisions WHERE journal = ? AND entry = ? AND at = ? ORDER BY number LIMIT 1',
    )
    const seen = new Set<number>()
    for (const item of pending.values()) {
      const row = lookup.get(item.journal, item.entry, item.at)
      if (!row) continue
      const number = row.number
      if (!Number.isSafeInteger(number) || number < 1 || seen.has(number)) continue
      if (!Number.isSafeInteger(row.at) || row.at < 0 || !Number.isSafeInteger(item.pr) || item.pr < 1) continue
      seen.add(number)
      cards.push({
        reference: decisionReference(number),
        pr: item.pr,
        goal: item.goal || 'Décision à prendre',
        at: row.at,
        binding: createHash('sha256')
          .update(`${resolve(directory, `${item.journal}.sqlite`)}:${item.entry}:${item.at}`)
          .digest('hex')
          .slice(0, 32),
        project: item.project,
        delegated: item.delegated,
      })
      mapped++
    }
  } catch {
    return { ids, cards: [], missing: pending.size }
  } finally {
    db?.close()
  }
  cards.sort(
    (a, b) =>
      Number(a.delegated) - Number(b.delegated) ||
      a.reference.length - b.reference.length ||
      (a.reference < b.reference ? -1 : 1),
  )
  // `missing` counts every pending proposal (coordinator-held included) without a usable number,
  // independently of the card cap, so the allocator can be asked to reconcile.
  return { ids, cards: cards.slice(0, MAX_DECISION_CARDS), missing: pending.size - mapped }
}

// Live projection: an active review-loop answers this request synchronously from its own replay, so the
// pane never re-implements its authority rules. The reply is data only and is revalidated here.
export const DECISION_PROJECTION_CHANNEL = 'omp-review-loop:projection'

export type DecisionProjection = { ids: string[]; cards: DecisionCard[]; missing: number }

export type DecisionProjectionRequest = {
  version: 1
  repos: { repo: string; project: string }[]
  tree?: string
  sessionId?: string
  // Set synchronously by the listener.
  result?: unknown
}

type ProjectionBus = {
  hasListeners(channel: string): boolean
  emit(channel: string, data: unknown): void
}

const PENDING_ID = /^[a-f0-9]{12}:[1-9]\d*:[1-9]\d*$/
const CARD_REFERENCE = /^D(?:00[1-9]|0[1-9]\d|[1-9]\d{2,})$/
const CARD_BINDING = /^[a-f0-9]{32}$/

function cleanCard(raw: unknown): DecisionCard | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const c: Record<string, unknown> = { ...raw }
  const { pr, at } = c
  if (typeof c.reference !== 'string' || !CARD_REFERENCE.test(c.reference)) return undefined
  if (typeof pr !== 'number' || !Number.isSafeInteger(pr) || pr < 1) return undefined
  if (typeof at !== 'number' || !Number.isSafeInteger(at) || at < 0) return undefined
  if (typeof c.binding !== 'string' || !CARD_BINDING.test(c.binding)) return undefined
  if (typeof c.project !== 'string' || !c.project || c.project.includes('/') || Buffer.byteLength(c.project) > 255)
    return undefined
  if (typeof c.delegated !== 'boolean') return undefined
  if (c.responder !== undefined && c.responder !== 'coordinator' && c.responder !== 'independent') return undefined
  if (c.responder !== undefined && !c.delegated) return undefined
  return {
    reference: c.reference,
    pr,
    goal: boundedGoal(c.goal) || 'Décision à prendre',
    at,
    binding: c.binding,
    project: boundedGoal(c.project) || c.project,
    delegated: c.delegated,
    ...(c.responder !== undefined && { responder: c.responder }),
  }
}

// Order is operator-held, coordinator-held, then confirmed autonomous; the projection's own order holds
// inside each group. Duplicates and anything beyond the cap are dropped.
export function acceptDecisionProjection(value: unknown): DecisionProjection | undefined {
  if (!value || typeof value !== 'object') return undefined
  const v: Record<string, unknown> = { ...value }
  const { missing } = v
  if (v.version !== 1 || !Array.isArray(v.ids) || !Array.isArray(v.cards)) return undefined
  if (typeof missing !== 'number' || !Number.isSafeInteger(missing) || missing < 0) return undefined
  const ids = new Set<string>()
  for (const id of v.ids) {
    if (typeof id !== 'string' || !PENDING_ID.test(id)) return undefined
    ids.add(id)
  }
  const groups: DecisionCard[][] = [[], [], []]
  const references = new Set<string>()
  const bindings = new Set<string>()
  for (const raw of v.cards) {
    const card = cleanCard(raw)
    if (!card || references.has(card.reference) || bindings.has(card.binding)) continue
    references.add(card.reference)
    bindings.add(card.binding)
    groups[card.responder ? 2 : card.delegated ? 1 : 0].push(card)
  }
  return {
    ids: [...ids].sort(),
    cards: groups.flat().slice(0, MAX_DECISION_CARDS),
    missing,
  }
}

// undefined: no live review-loop answered (absent, disabled, older, or failed); the caller falls back to
// the journal scan. Nothing here writes or grants authority.
export function projectDecisionCards(
  bus: ProjectionBus,
  repoKeys: string[],
  tree: string | undefined,
  sessionId: string | undefined,
): DecisionProjection | undefined {
  const repos = new Map<string, string>()
  for (const key of repoKeys) {
    if (!key) continue
    let real = key
    try {
      real = realpathSync(key)
    } catch {}
    repos.set(real, repoNameFromCommonDir(real))
  }
  if (repos.size === 0) return { ids: [], cards: [], missing: 0 }
  if (!bus.hasListeners(DECISION_PROJECTION_CHANNEL)) return undefined
  const request: DecisionProjectionRequest = {
    version: 1,
    repos: [...repos].map(([repo, project]) => ({ repo, project })),
    ...(tree && { tree }),
    ...(sessionId && { sessionId }),
  }
  bus.emit(DECISION_PROJECTION_CHANNEL, request)
  return acceptDecisionProjection(request.result)
}

export function detectPendingOperatorDecisions(
  repoKeys: string[],
  treeFilter?: string,
  env: Env = process.env,
  probe?: (pid: number) => void,
): number {
  return detectPendingOperatorDecisionIds(repoKeys, treeFilter, env, probe).length
}

function matchesOwner(claim: Claim, pid: number, sessionId: string | undefined, pane: string | undefined): boolean {
  const claimPid = positive(claim.pid)
  if (!claimPid || !processAlive(claimPid, claim.proc_start)) return false
  const claimPane = positive(claim.tern_pane)
  return (
    claimPid === pid ||
    (!!sessionId && claim.session_id === sessionId) ||
    (!!pane && claimPane !== undefined && String(claimPane) === pane)
  )
}

export type ParentBinding = {
  pid: number
  procStart?: string
  sessionId?: string
  pane?: string
  budget?: 'strict' | 'bounded'
  subject?: string
  valid: boolean
}

export function captureParentBinding(env: Env = process.env, pid = process.pid): ParentBinding | undefined {
  const coordinator = positive(env.OMP_REVIEW_COORDINATOR)
  if (!coordinator || coordinator === pid) return undefined
  const sessionId = env.OMP_REVIEW_COORDINATOR_SESSION || undefined
  const instance = env.OMP_REVIEW_COORDINATOR_INSTANCE || undefined
  const parent = readOrchestratorRegistry(registryPath(env)).find(
    (claim) =>
      positive(claim.pid) === coordinator &&
      (!sessionId || claim.session_id === sessionId) &&
      (!instance || claim.instance_id === instance),
  )
  const procStart = parent?.proc_start
  const pane = positive(env.OMP_DISPATCH_ORCH_PANE) ?? positive(parent?.tern_pane)
  return {
    pid: coordinator,
    procStart,
    sessionId: sessionId || parent?.session_id,
    pane: pane ? String(pane) : undefined,
    budget:
      env.OMP_REVIEW_BUDGET === 'strict' || env.OMP_REVIEW_BUDGET === 'bounded' ? env.OMP_REVIEW_BUDGET : undefined,
    subject: env.OMP_DISPATCH_SUBJECT || undefined,
    valid: !!procStart && processAlive(coordinator, procStart),
  }
}

export function resolveRole(
  repoKey: string | undefined,
  sessionId: string | undefined,
  pane: string | undefined,
  env: Env = process.env,
  pid = process.pid,
  binding: ParentBinding | null = captureParentBinding(env, pid) ?? null,
  inspect: () => unknown = defaultTernInspect,
  repoOf: (cwd: string) => string | undefined = (cwd) => detectGitIdentity(cwd)?.repoKey,
) {
  const claims = readOrchestratorRegistry(registryPath(env))
  const ownedClaims = claims.filter((claim) => matchesOwner(claim, pid, sessionId, pane))
  const primaryClaim = (repoKey ? ownedClaims.find((claim) => claim.repo === repoKey) : undefined) ?? ownedClaims[0]
  if (primaryClaim) {
    const primaryRepo = primaryClaim.slug || (primaryClaim.repo ? repoNameFromCommonDir(primaryClaim.repo) : undefined)
    const fallbackRepo =
      primaryRepo && ownedClaims.length > 1 ? `${primaryRepo} +${ownedClaims.length - 1}` : primaryRepo
    const matchesCwdRepo = Boolean(repoKey && ownedClaims.some((claim) => claim.repo === repoKey))
    const wip = countClaimsWip(ownedClaims, inspect, repoOf)
    const seenRepos = new Set<string>()
    let limitTotal = 0
    let hasLimit = false
    for (const claim of ownedClaims) {
      if (claim.repo) {
        if (seenRepos.has(claim.repo)) continue
        seenRepos.add(claim.repo)
      }
      const limit = positive(claim.wip_limit)
      if (limit !== undefined) {
        limitTotal += limit
        hasLimit = true
      }
    }
    return {
      role: 'orchestrator' as const,
      claimedRepo: fallbackRepo,
      claimedRepoKey: primaryClaim.repo,
      claimedRepoKeys: [...seenRepos],
      claimCount: ownedClaims.length,
      matchesCwdRepo,
      wipActive: wip ? wip.active : null,
      wipDone: wip && wip.done > 0 ? wip.done : undefined,
      wipPanes: wip ? wip.panes : undefined,
      wipDonePanes: wip && wip.donePanes.length > 0 ? wip.donePanes : undefined,
      wipLimit: hasLimit ? limitTotal : null,
    }
  }

  if (binding)
    return {
      role: 'bound' as const,
      orchestratorPid: binding.pid,
      orchestratorPane: binding.pane,
      orchestratorProcStart: binding.procStart,
      orchestratorSessionId: binding.sessionId,
      orchestratorAlive: binding.valid && processAlive(binding.pid, binding.procStart),
      budget: binding.budget,
      subject: binding.subject,
      dispatchState: readBoundDispatchState(env.OMP_DISPATCH_RUN, pane),
    }
  return { role: 'solo' as const }
}

export function formatOmpStatus(record: Omit<PaneState, 'updatedAt'>): string | undefined {
  const base = [record.repo, record.branch].filter(Boolean).join(' · ')
  const issue = record.pr || record.issue
  const decisionPart =
    record.pendingDecisions && record.pendingDecisions > 0
      ? `⚠ ${record.pendingDecisions} ${record.pendingDecisions === 1 ? 'decision' : 'decisions'}`
      : undefined
  if (record.role === 'orchestrator') {
    const donePart = record.wipDone && record.wipDone > 0 ? ` (${record.wipDone} done)` : ''
    const wipPart =
      record.wipActive != null && record.wipLimit != null
        ? `${record.wipActive}/${record.wipLimit} WIP${donePart}`
        : record.wipActive != null
          ? `${record.wipActive} WIP${donePart}`
          : undefined
    return ['★ ORCH', base, issue ? `#${issue}` : undefined, wipPart, decisionPart].filter(Boolean).join(' · ')
  }
  if (record.role === 'solo' && !record.repo) return undefined
  const identity = [base, issue ? `#${issue}` : undefined].filter(Boolean).join(' · ')
  if (record.role === 'solo') return [identity, decisionPart].filter(Boolean).join(' · ')
  const suffix = record.orchestratorAlive
    ? `bound → ORCH (pid ${record.orchestratorPid}${record.budget ? ` · ${record.budget}` : ''})`
    : `ORCH offline (pid ${record.orchestratorPid})`
  return `↳ ${[identity, record.dispatchState, decisionPart, suffix].filter(Boolean).join(' · ')}`
}

export function detectGitIdentity(
  cwd: string,
): { repo: string; repoKey: string; tree: string; branch: string; headSha?: string } | undefined {
  const run = (args: string[]) =>
    execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
  let common: string
  let tree: string
  let repoKey: string
  let realTree: string
  let headSha: string | undefined
  try {
    const lines = run(['rev-parse', '--path-format=absolute', '--git-common-dir', '--show-toplevel', 'HEAD']).split(
      '\n',
    )
    ;[common, tree, headSha] = lines
    if (!common || !tree) return undefined
    repoKey = realpathSync(common)
    realTree = realpathSync(tree)
  } catch {
    try {
      const lines = run(['rev-parse', '--path-format=absolute', '--git-common-dir', '--show-toplevel']).split('\n')
      ;[common, tree] = lines
      if (!common || !tree) return undefined
      repoKey = realpathSync(common)
      realTree = realpathSync(tree)
    } catch {
      return undefined
    }
  }
  let branch: string
  try {
    branch = run(['symbolic-ref', '--quiet', '--short', 'HEAD'])
  } catch {
    if (!headSha) return undefined
    branch = headSha.slice(0, 7)
  }
  return { repo: repoNameFromCommonDir(repoKey), repoKey, tree: realTree, branch, headSha }
}

function validPane(pane: string) {
  return /^[1-9][0-9]*$/.test(pane)
}

function regular(path: string): boolean {
  try {
    return lstatSync(path).isFile()
  } catch {
    return false
  }
}

function assertPrivateDir(dir: string) {
  const absolute = resolve(dir)
  let current = parse(absolute).root
  for (const component of absolute.slice(current.length).split('/').filter(Boolean)) {
    current = join(current, component)
    if (lstatSync(current).isSymbolicLink()) throw new Error('Pane directory contains a symlink')
  }
  const stat = lstatSync(absolute)
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error('Pane directory is not a regular directory')
  if (typeof process.getuid === 'function') {
    if (stat.uid !== process.getuid()) throw new Error('Pane directory is not owned by the current user')
    if ((stat.mode & 0o7777) !== 0o700) throw new Error('Pane directory permissions must be 0700')
  }
}

export function safeDirectory(dir: string) {
  if (dir.split('/').some((component) => component === '.' || component === '..'))
    throw new Error('Pane directory contains dot traversal')
  const absolute = resolve(dir)
  let current = parse(absolute).root
  for (const component of absolute.slice(current.length).split('/').filter(Boolean)) {
    current = join(current, component)
    try {
      const stat = lstatSync(current)
      if (stat.isSymbolicLink() || !stat.isDirectory())
        throw new Error('Pane directory contains a symlink or non-directory')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      try {
        mkdirSync(current, { mode: 0o700 })
      } catch (mkdirError) {
        if ((mkdirError as NodeJS.ErrnoException).code !== 'EEXIST') throw mkdirError
      }
      const stat = lstatSync(current)
      if (stat.isSymbolicLink() || !stat.isDirectory())
        throw new Error('Pane directory contains a symlink or non-directory')
    }
  }
  assertPrivateDir(absolute)
}

function ownerFilename(owner: Pick<PaneState, 'pane' | 'pid' | 'procStart'>): string | undefined {
  if (!validPane(owner.pane) || !positive(owner.pid) || !owner.procStart || !/^\d+$/.test(owner.procStart))
    return undefined
  return `${owner.pane}-${owner.pid}-${owner.procStart}.json`
}

export function writePaneState(dir: string, record: PaneState): void {
  const name = ownerFilename(record)
  if (!name) throw new Error('Invalid pane owner')
  safeDirectory(dir)
  const path = join(dir, name)
  try {
    if (!lstatSync(path).isFile()) throw new Error('Pane state is not a regular file')
    try {
      const previous = JSON.parse(readFileSync(path, 'utf8'))
      const { updatedAt: _old, ...before } = previous as Record<string, unknown>
      const { updatedAt: _new, ...after } = record
      if (isDeepStrictEqual(before, JSON.parse(JSON.stringify(after)))) return
    } catch {
      // Replace malformed records atomically.
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  const tmp = join(dir, `.${name}.${randomBytes(12).toString('hex')}.tmp`)
  let fd: number | undefined
  try {
    fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600)
    writeFileSync(fd, JSON.stringify(record))
    closeSync(fd)
    fd = undefined
    renameSync(tmp, path)
  } finally {
    if (fd !== undefined) closeSync(fd)
    try {
      unlinkSync(tmp)
    } catch {}
  }
}

export function removePaneState(dir: string, owner: Pick<PaneState, 'pane' | 'pid' | 'procStart'>): void {
  const name = ownerFilename(owner)
  if (!name) return
  try {
    safeDirectory(dir)
    const path = join(dir, name)
    if (regular(path)) unlinkSync(path)
  } catch {}
}

export function pruneStalePaneStates(dir: string): void {
  try {
    safeDirectory(dir)
    for (const name of readdirSync(dir)) {
      const match = /^([1-9]\d*)-([1-9]\d*)-(\d+)\.(?:json|open-[0-9a-f]{32}-(?:D\d{3,}-[0-9a-f]{32}|history))$/.exec(
        name,
      )
      if (!match || !positive(match[2]) || processAlive(Number(match[2]), match[3])) continue
      const path = join(dir, name)
      if (regular(path)) {
        try {
          unlinkSync(path)
        } catch {}
      }
    }
  } catch {}
}

const OPEN_REQUEST = /^([1-9]\d*)-([1-9]\d*)-(\d+)\.open-([0-9a-f]{32})-(?:(D\d{3,})-([0-9a-f]{32})|history)$/

// Changes with the session id, so a click made on a pane file of an earlier session never matches.
export function openTokenFor(owner: Pick<PaneState, 'pane' | 'pid' | 'procStart'>, sessionId: string | undefined) {
  return createHash('sha256')
    .update(`${sessionId ?? ''}:${owner.pane}:${owner.pid}:${owner.procStart ?? ''}`)
    .digest('hex')
    .slice(0, 32)
}

export type OpenTarget = { reference: string; binding?: string }
const OPEN_REQUEST_MAX_AGE_MS = 30_000
const MAX_OPEN_REQUESTS = 16

export function removeOpenRequests(dir: string, owner: Pick<PaneState, 'pane' | 'pid' | 'procStart'>): void {
  const stem = ownerFilename(owner)?.slice(0, -'.json'.length)
  if (!stem) return
  try {
    safeDirectory(dir)
    for (const name of readdirSync(dir)) {
      if (!name.startsWith(`${stem}.open-`) || !OPEN_REQUEST.test(name)) continue
      const path = join(dir, name)
      if (regular(path)) unlinkSync(path)
    }
  } catch {}
}

// Tern's reader creates empty `<owner>.open-<token>-D001-<binding>` / `.open-<token>-history` files in the
// private pane directory. Every request of this exact owner is unlinked (consumed). It is dispatched only
// when a listener is active (`active`), its token is the one published by this session, and a D### request
// matches a published card's reference and binding; anything else is discarded. Opening never grants
// authority, the receiving listener only displays. Without `active`, fresh well-formed requests count as missed.
export function consumeOpenRequests(
  dir: string,
  owner: Pick<PaneState, 'pane' | 'pid' | 'procStart'>,
  active?: { token: string; cards: readonly Pick<DecisionCard, 'reference' | 'binding'>[] },
  now = Date.now(),
): { targets: OpenTarget[]; missed: number } {
  const none = { targets: [], missed: 0 }
  const stem = ownerFilename(owner)?.slice(0, -'.json'.length)
  if (!stem || owner.pid !== process.pid || !processAlive(owner.pid, owner.procStart)) return none
  const targets: OpenTarget[] = []
  let missed = 0
  try {
    safeDirectory(dir)
    let handled = 0
    for (const name of readdirSync(dir).sort()) {
      const match = OPEN_REQUEST.exec(name)
      if (!match || name.slice(0, name.indexOf('.open-')) !== stem) continue
      if (++handled > MAX_OPEN_REQUESTS) break
      const path = join(dir, name)
      try {
        const stat = lstatSync(path)
        const fresh = now - stat.mtimeMs <= OPEN_REQUEST_MAX_AGE_MS && stat.mtimeMs - now <= 5_000
        const mine = typeof process.getuid !== 'function' || stat.uid === process.getuid()
        const valid = stat.isFile() && stat.size === 0 && stat.nlink === 1 && mine && fresh
        unlinkSync(path)
        if (!valid) continue
        if (!active) {
          missed++
          continue
        }
        const [, , , , token, reference, binding] = match
        if (token !== active.token) continue
        const target: OpenTarget = reference ? { reference, binding } : { reference: 'history' }
        if (reference && !active.cards.some((card) => card.reference === reference && card.binding === binding))
          continue
        if (!targets.some((t) => t.reference === target.reference && t.binding === target.binding)) targets.push(target)
      } catch {}
    }
  } catch {
    return none
  }
  return { targets, missed }
}
