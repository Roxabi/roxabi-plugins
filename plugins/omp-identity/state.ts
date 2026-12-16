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
import { basename, dirname, join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'

export type Claim = {
  repo?: string
  role?: string
  pid?: number
  proc_start?: string
  session?: string
  instance?: string
  pane?: string | number
  run_dir?: string
  wip_limit?: number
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
const positive = (value: unknown): number | undefined => {
  const n = typeof value === 'string' && !/^[1-9]\d*$/.test(value) ? NaN : Number(value)
  return Number.isSafeInteger(n) && n > 0 ? n : undefined
}
export function paneDirectory(env: Env = process.env) {
  return env.OMP_IDENTITY_DIR || join(env.XDG_RUNTIME_DIR || env.TMPDIR || '/tmp', 'omp-panes')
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
  const name = basename(commonDir)
  return name === '.git' ? basename(dirname(commonDir)) : name.endsWith('.git') ? name.slice(0, -4) : name
}
export function extractIssueFromBranch(branch: string): number | undefined {
  const match =
    /(?:^(?:feat|fix|chore|perf|refactor|docs|test|ci|build|style|revert|hotfix|bugfix|issue|pr)\/|^(?:issue|pr)-|^#)([1-9]\d{0,5})(?:$|[-/])/.exec(
      branch,
    )
  return match ? Number(match[1]) : undefined
}
export function readOrchestratorRegistry(path: string): Record<string, Claim> {
  try {
    const data: unknown = JSON.parse(readFileSync(path, 'utf8'))
    return data && typeof data === 'object' && !Array.isArray(data) ? (data as Record<string, Claim>) : {}
  } catch {
    return {}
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
export function detectReviewLoopPr(repoKey: string, tree: string, env: Env = process.env): number | undefined {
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
    const closed = new Set<number>()
    for (const row of rows) {
      const event = JSON.parse(row.payload)
      if (
        (event.kind === 'verdict' && event.verdict === 'approve') ||
        ((event.kind === 'operator' || event.kind === 'coordinator') && event.action === 'stop')
      )
        closed.add(event.review)
      if (event.kind === 'begin') return closed.has(row.id) ? undefined : positive(event.pr)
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
  return claimPid === pid || (!!sessionId && claim.session === sessionId) || (!!pane && String(claim.pane) === pane)
}
export function resolveRole(
  repoKey: string | undefined,
  sessionId: string | undefined,
  pane: string | undefined,
  env: Env = process.env,
  pid = process.pid,
) {
  const claims = readOrchestratorRegistry(registryPath(env))
  const ownedEntries = Object.entries(claims).filter(
    ([, value]) => value && typeof value === 'object' && matchesOwner(value, pid, sessionId, pane),
  )
  const primaryEntry = (repoKey ? ownedEntries.find(([key]) => key === repoKey) : undefined) ?? ownedEntries[0]
  if (primaryEntry) {
    const [claimedKey, claim] = primaryEntry
    const primaryRepo = repoNameFromCommonDir(claim.repo || claimedKey)
    const fallbackRepo = ownedEntries.length > 1 ? `${primaryRepo} +${ownedEntries.length - 1}` : primaryRepo
    return {
      role: 'orchestrator' as const,
      claimedRepo: fallbackRepo,
      claimedRepoKey: claimedKey,
      wipActive: claim.run_dir ? countActiveWip(claim.run_dir) : null,
      wipLimit: positive(claim.wip_limit) ?? null,
    }
  }
  const coordinator = positive(env.OMP_REVIEW_COORDINATOR)
  if (!coordinator || coordinator === pid) return { role: 'solo' as const }
  const parent = Object.values(claims).find(
    (c) =>
      c &&
      typeof c === 'object' &&
      (c.pid === coordinator ||
        (!!env.OMP_REVIEW_COORDINATOR_SESSION && c.session === env.OMP_REVIEW_COORDINATOR_SESSION)),
  )
  const parentPane = positive(env.OMP_DISPATCH_ORCH_PANE) ?? positive(parent?.pane)
  const budget: 'strict' | 'bounded' | undefined =
    env.OMP_REVIEW_BUDGET === 'strict' || env.OMP_REVIEW_BUDGET === 'bounded' ? env.OMP_REVIEW_BUDGET : undefined
  return {
    role: 'bound' as const,
    orchestratorPid: coordinator,
    orchestratorPane: parentPane ? String(parentPane) : undefined,
    orchestratorAlive: processAlive(coordinator, parent?.pid === coordinator ? parent.proc_start : undefined),
    budget,
    subject: env.OMP_DISPATCH_SUBJECT,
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
): { repo: string; repoKey: string; tree: string; branch: string } | undefined {
  const run = (args: string[]) =>
    execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
  let common: string
  let tree: string
  let repoKey: string
  let realTree: string
  try {
    ;[common, tree] = run(['rev-parse', '--path-format=absolute', '--git-common-dir', '--show-toplevel']).split('\n')
    if (!common || !tree) return undefined
    repoKey = realpathSync(common)
    realTree = realpathSync(tree)
  } catch {
    return undefined
  }
  let branch: string
  try {
    branch = run(['symbolic-ref', '--quiet', '--short', 'HEAD'])
  } catch {
    try {
      branch = run(['rev-parse', '--short', 'HEAD'])
    } catch {
      return undefined
    }
  }
  return { repo: repoNameFromCommonDir(repoKey), repoKey, tree: realTree, branch }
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
function safeDirectory(dir: string) {
  try {
    const stat = lstatSync(dir)
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error('Pane directory is not a regular directory')
    return
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  mkdirSync(dir, { recursive: true, mode: 0o700 })
}
export function writePaneState(dir: string, record: PaneState): void {
  if (!validPane(record.pane)) throw new Error('Invalid pane ID')
  safeDirectory(dir)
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
}
export function removePaneState(dir: string, pane: string, pid = process.pid): void {
  if (!validPane(pane)) return
  const path = join(dir, `${pane}.json`)
  try {
    safeDirectory(dir)
    if (regular(path) && JSON.parse(readFileSync(path, 'utf8')).pid === pid) unlinkSync(path)
  } catch {}
}
export function pruneStalePaneStates(dir: string): void {
  try {
    safeDirectory(dir)
    for (const name of readdirSync(dir)) {
      if (!/^[1-9][0-9]*\.json$/.test(name)) continue
      const path = join(dir, name)
      try {
        if (!regular(path)) continue
        const state = JSON.parse(readFileSync(path, 'utf8'))
        if (positive(state.pid) && !processAlive(state.pid, state.procStart)) unlinkSync(path)
      } catch {}
    }
  } catch {}
}
