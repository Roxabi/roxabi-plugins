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
  wipActive?: number | null
  wipLimit?: number | null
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

export function countActiveWip(
  runDir: string,
  repoKey: string,
  inspect: () => unknown = () =>
    JSON.parse(execFileSync('tern', ['inspect', '--json'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })),
  repoOf: (cwd: string) => string | undefined = (cwd) => detectGitIdentity(cwd)?.repoKey,
): number | null {
  try {
    const lines = readFileSync(join(runDir, 'blocks.tsv'), 'utf8').split(/\r?\n/)
    const data = inspect()
    if (!data || typeof data !== 'object' || !('panes' in data) || !Array.isArray(data.panes)) return null
    const panes = new Set(
      data.panes.map((entry: unknown) =>
        entry && typeof entry === 'object' && 'pane' in entry ? entry.pane : undefined,
      ),
    )
    let count = 0
    for (const line of lines) {
      const [name, block, , cwd] = line.split('\t')
      if (!name || name.startsWith('#') || !cwd || !positive(block)) continue
      if (panes.has(Number(block)) && repoOf(cwd) === repoKey) count++
    }
    return count
  } catch {
    return null
  }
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
) {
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
    }
  const claims = readOrchestratorRegistry(registryPath(env))
  const ownedClaims = claims.filter((claim) => matchesOwner(claim, pid, sessionId, pane))
  const primaryClaim = (repoKey ? ownedClaims.find((claim) => claim.repo === repoKey) : undefined) ?? ownedClaims[0]
  if (primaryClaim) {
    const primaryRepo = primaryClaim.slug || (primaryClaim.repo ? repoNameFromCommonDir(primaryClaim.repo) : undefined)
    const fallbackRepo =
      primaryRepo && ownedClaims.length > 1 ? `${primaryRepo} +${ownedClaims.length - 1}` : primaryRepo
    return {
      role: 'orchestrator' as const,
      claimedRepo: fallbackRepo,
      claimedRepoKey: primaryClaim.repo,
      orchestratorPane: positive(primaryClaim.tern_pane) ? String(primaryClaim.tern_pane) : undefined,
      wipActive:
        primaryClaim.run_dir && primaryClaim.repo ? countActiveWip(primaryClaim.run_dir, primaryClaim.repo) : null,
      wipLimit: positive(primaryClaim.wip_limit) ?? null,
    }
  }

  return { role: 'solo' as const }
}

export function formatOmpStatus(record: Omit<PaneState, 'updatedAt'>): string | undefined {
  const base = [record.repo, record.branch].filter(Boolean).join(' · ')
  const issue = record.pr || record.issue
  if (record.role === 'orchestrator')
    return [
      `★ ORCH${record.orchestratorPane ? ` #${record.orchestratorPane}` : ''}`,
      base,
      issue ? `#${issue}` : undefined,
      record.wipActive != null && record.wipLimit != null ? `${record.wipActive}/${record.wipLimit} WIP` : undefined,
    ]
      .filter(Boolean)
      .join(' · ')
  if (record.role === 'solo' && !record.repo) return undefined
  const identity = [base, issue ? `#${issue}` : undefined].filter(Boolean).join(' · ')
  if (record.role === 'solo') return identity
  const suffix = record.orchestratorAlive
    ? `bound → ORCH (pid ${record.orchestratorPid}${record.budget ? ` · ${record.budget}` : ''})`
    : `ORCH offline (pid ${record.orchestratorPid})`
  return `↳ ${[identity, suffix].filter(Boolean).join(' · ')}`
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
      const match = /^([1-9]\d*)-([1-9]\d*)-(\d+)\.json$/.exec(name)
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
