import { Database } from 'bun:sqlite'
import { execFileSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import {
  chmodSync,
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
import { basename, dirname, join } from 'node:path'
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
  orchestratorAlive?: boolean
  budget?: 'strict' | 'bounded'
  subject?: string
  wipActive?: number | null
  wipLimit?: number | null
  updatedAt: number
}

type Env = NodeJS.ProcessEnv
type LockMeta = { pid?: number; procStart?: string; token?: string; at?: number }

const LOCK_WAIT_STEP_MS = 5
const LOCK_MAX_ATTEMPTS = 40
const LOCK_STALE_AGE_MS = 10_000
const SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4))

function sleepMs(ms: number) {
  Atomics.wait(SLEEP_BUFFER, 0, 0, ms)
}

const positive = (value: unknown): number | undefined => {
  const n = typeof value === 'string' && !/^[1-9]\d*$/.test(value) ? NaN : Number(value)
  return Number.isSafeInteger(n) && n > 0 ? n : undefined
}

function userFallbackToken(env: Env): string {
  const raw = env.USER || env.LOGNAME
  if (raw && /^[A-Za-z0-9._-]+$/.test(raw)) return raw
  if (typeof process.getuid === 'function') return String(process.getuid())
  return 'user'
}

export function paneDirectory(env: Env = process.env) {
  if (env.OMP_IDENTITY_DIR) return env.OMP_IDENTITY_DIR
  if (env.XDG_RUNTIME_DIR) return join(env.XDG_RUNTIME_DIR, 'omp-panes')
  return join(env.TMPDIR || '/tmp', `omp-panes-${userFallbackToken(env)}`)
}

export function registryPath(env: Env = process.env) {
  return env.OMP_ORCHESTRATORS_REGISTRY || join(env.XDG_RUNTIME_DIR || env.TMPDIR || '/tmp', 'omp-orchestrators.json')
}

export function processStart(pid: number): string | undefined {
  if (process.platform !== 'linux') return undefined
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
    return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19] || undefined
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
  return !start || !actual || actual === String(start)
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

export function countActiveWip(runDir: string): number | null {
  try {
    const lines = readFileSync(join(runDir, 'blocks.tsv'), 'utf8').split(/\r?\n/)
    let count = 0
    for (const line of lines) {
      const name = line.split('\t')[0]
      if (
        !name ||
        name === 'NAME' ||
        name === 'name' ||
        !/^[A-Za-z0-9._-]+$/.test(name) ||
        name === '.' ||
        name === '..'
      )
        continue
      try {
        if (readFileSync(join(runDir, 'state', name), 'utf8').split(/\s/)[0] !== 'done') count++
      } catch {
        count++
      }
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

export function resolveRole(
  repoKey: string | undefined,
  sessionId: string | undefined,
  pane: string | undefined,
  env: Env = process.env,
  pid = process.pid,
) {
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
      wipActive: primaryClaim.run_dir ? countActiveWip(primaryClaim.run_dir) : null,
      wipLimit: positive(primaryClaim.wip_limit) ?? null,
    }
  }

  const coordinator = positive(env.OMP_REVIEW_COORDINATOR)
  if (!coordinator || coordinator === pid) return { role: 'solo' as const }
  const parent = claims.find(
    (claim) =>
      positive(claim.pid) === coordinator ||
      (!!env.OMP_REVIEW_COORDINATOR_SESSION && claim.session_id === env.OMP_REVIEW_COORDINATOR_SESSION),
  )
  const parentPane = positive(env.OMP_DISPATCH_ORCH_PANE) ?? positive(parent?.tern_pane)
  const budget: 'strict' | 'bounded' | undefined =
    env.OMP_REVIEW_BUDGET === 'strict' || env.OMP_REVIEW_BUDGET === 'bounded' ? env.OMP_REVIEW_BUDGET : undefined
  return {
    role: 'bound' as const,
    orchestratorPid: coordinator,
    orchestratorPane: parentPane ? String(parentPane) : undefined,
    orchestratorAlive: processAlive(
      coordinator,
      positive(parent?.pid) === coordinator ? parent?.proc_start : undefined,
    ),
    budget,
    subject: env.OMP_DISPATCH_SUBJECT || undefined,
  }
}

export function formatOmpStatus(record: PaneState): string | undefined {
  const base = [record.repo, record.branch].filter(Boolean).join(' · ')
  if (record.role === 'orchestrator')
    return [
      '★ ORCH',
      base,
      record.wipActive != null && record.wipLimit != null ? `${record.wipActive}/${record.wipLimit} WIP` : undefined,
    ]
      .filter(Boolean)
      .join(' · ')
  if (record.role === 'solo' && !record.repo) return undefined
  const issue = record.pr || record.issue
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
  const stat = lstatSync(dir)
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error('Pane directory is not a regular directory')
  if (typeof process.getuid === 'function') {
    if (stat.uid !== process.getuid()) throw new Error('Pane directory is not owned by the current user')
    if ((stat.mode & 0o077) !== 0) throw new Error('Pane directory permissions are too permissive')
  }
}

export function safeDirectory(dir: string) {
  try {
    assertPrivateDir(dir)
    return
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  chmodSync(dir, 0o700)
  assertPrivateDir(dir)
}

function staleLockToken(lockPath: string): string | null | undefined {
  try {
    const stat = lstatSync(lockPath)
    if (!stat.isFile()) return undefined
    const raw = readFileSync(lockPath, 'utf8')
    const meta = JSON.parse(raw) as LockMeta
    if (meta && typeof meta === 'object' && positive(meta.pid)) {
      if (processAlive(meta.pid as number, typeof meta.procStart === 'string' ? meta.procStart : undefined))
        return undefined
      return typeof meta.token === 'string' ? meta.token : null
    }
    return Date.now() - stat.mtimeMs < LOCK_STALE_AGE_MS ? undefined : null
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    try {
      const stat = lstatSync(lockPath)
      return Date.now() - stat.mtimeMs < LOCK_STALE_AGE_MS ? undefined : null
    } catch {
      return null
    }
  }
}

function withPaneLock<T>(dir: string, fn: () => T): T {
  safeDirectory(dir)
  const lockPath = join(dir, '.lock')
  const token = randomBytes(12).toString('hex')
  const meta: LockMeta = { pid: process.pid, procStart: processStart(process.pid), token, at: Date.now() }
  let acquired = false

  for (let attempt = 0; attempt < LOCK_MAX_ATTEMPTS; attempt++) {
    let fd: number | undefined
    try {
      fd = openSync(lockPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600)
      writeFileSync(fd, JSON.stringify(meta))
      closeSync(fd)
      fd = undefined
      acquired = true
      break
    } catch (error) {
      if (fd !== undefined) closeSync(fd)
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      const deadToken = staleLockToken(lockPath)
      if (deadToken !== undefined) {
        try {
          if (regular(lockPath)) {
            if (deadToken === null) {
              unlinkSync(lockPath)
            } else {
              const current = JSON.parse(readFileSync(lockPath, 'utf8')) as LockMeta
              if (current.token === deadToken) unlinkSync(lockPath)
            }
          }
        } catch {}
        continue
      }
      sleepMs(LOCK_WAIT_STEP_MS)
    }
  }

  if (!acquired) throw new Error('Pane cache lock is held by another live process')
  try {
    return fn()
  } finally {
    try {
      if (regular(lockPath)) {
        const current = JSON.parse(readFileSync(lockPath, 'utf8')) as LockMeta
        if (current.token === token) unlinkSync(lockPath)
      }
    } catch {}
  }
}

export function writePaneState(dir: string, record: PaneState): void {
  if (!validPane(record.pane)) throw new Error('Invalid pane ID')
  withPaneLock(dir, () => {
    const path = join(dir, `${record.pane}.json`)
    try {
      const stat = lstatSync(path)
      if (!stat.isFile()) throw new Error('Pane state is not a regular file')
      try {
        const previous = JSON.parse(readFileSync(path, 'utf8'))
        if (previous && typeof previous === 'object') {
          const { updatedAt: _old, ...before } = previous as Record<string, unknown>
          const { updatedAt: _new, ...after } = record
          if (isDeepStrictEqual(before, JSON.parse(JSON.stringify(after)))) return
        }
      } catch {
        /* Heal malformed JSON by overwriting atomically below. */
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    const tmp = join(dir, `.${record.pane}.${randomBytes(12).toString('hex')}.tmp`)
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
  })
}

export function removePaneState(dir: string, pane: string, pid = process.pid, start = processStart(pid)): void {
  if (!validPane(pane)) return
  try {
    withPaneLock(dir, () => {
      const path = join(dir, `${pane}.json`)
      if (!regular(path)) return
      const data = JSON.parse(readFileSync(path, 'utf8')) as Partial<PaneState>
      if (data.pid !== pid) return
      if (data.procStart && start && data.procStart !== start) return
      unlinkSync(path)
    })
  } catch {}
}

export function pruneStalePaneStates(dir: string): void {
  try {
    withPaneLock(dir, () => {
      for (const name of readdirSync(dir)) {
        if (!/^[1-9][0-9]*\.json$/.test(name)) continue
        const path = join(dir, name)
        if (!regular(path)) continue
        try {
          const data = JSON.parse(readFileSync(path, 'utf8')) as Partial<PaneState>
          if (!positive(data.pid) || !processAlive(data.pid as number, data.procStart)) unlinkSync(path)
        } catch {}
      }
    })
  } catch {}
}
