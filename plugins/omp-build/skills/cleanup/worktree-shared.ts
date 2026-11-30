import { spawnSync } from 'node:child_process'
import { realpathSync } from 'node:fs'
import { dirname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

type Changes = { tracked: number; untracked: number; ignored: number }
// `protected` keeps the worktree; the other kinds are recognized ignored artifacts that need path-bound confirmation.
type ArtifactKind = 'dependency' | 'cache' | 'build-output' | 'protected'
type IgnoredEntry = { path: string; kind: ArtifactKind }
// A `force` row discards every local entry, ignored or not, after a path-bound acknowledgment. A `safe` row keeps
// tracked, untracked and unrecognized ignored data.
type RemovalMode = 'safe' | 'force'
// One `git status --porcelain=v1 -z` record: its exact two-letter code, path and, for a rename or copy, source path.
type LocalEntry = { status: string; path: string; originalPath?: string }
// An install outside the worktree that imports from it: `source` is the `.pth` or `direct_url.json` file recording
// `target`, the import path as recorded.
type EditableInstall = { manager: 'uv tool' | 'pipx'; name: string; source: string; target: string }
type Row = {
  repository: string
  commonDir: string
  path: string
  branch: string | null
  head: string | null
  kind: string
  removalMode: RemovalMode
  localChanges: Changes | null
  localEntries: LocalEntry[]
  requiresDiscardConfirmation: boolean
  ignoredEntries: IgnoredEntry[]
  requiresArtifactConfirmation: boolean
  editableInstalls: EditableInstall[]
  requiresEditableInstallConfirmation: boolean
  activity: 'idle' | 'active' | 'unknown'
  requiresUsageConfirmation: boolean
  warnings: string[]
  usageEvidence: string[]
  eligible: boolean
  reasons: string[]
  token: string
  [key: string]: unknown
}
type Report = {
  version: 1
  repositories: { path: string; commonDir: string }[]
  worktrees: Row[]
  errors: { path: string; message: string; scope?: 'repository' | 'worktree' | 'orphan-scan' | 'editable-installs' }[]
  discoveryExclusions: { directoryNames: string[]; symlinks: string }
}
type Options = {
  command: 'inventory' | 'remove'
  repos: string[]
  roots: string[]
  scope?: string
  json: boolean
  force?: boolean
  target?: string
  expect?: string
  confirm?: string
  ackUnknownUsage?: string
  ackIgnoredArtifacts?: string
  ackDiscardLocalData?: string
  ackEditableInstalls?: string
}

// Git hooks and parent shells can redirect even `git -C`; do not inherit any Git configuration or location overrides.
const env = Object.fromEntries(
  Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')),
) as NodeJS.ProcessEnv
env.GIT_OPTIONAL_LOCKS = '0'
env.GIT_TERMINAL_PROMPT = '0'
// Index readers, including the shell scanner's ls-files, must not invoke repository fsmonitor code or trust caches.
// These are trusted per-command settings, not inherited overrides or persistent repository configuration.
env.GIT_CONFIG_COUNT = '2'
env.GIT_CONFIG_KEY_0 = 'core.fsmonitor'
env.GIT_CONFIG_VALUE_0 = 'false'
env.GIT_CONFIG_KEY_1 = 'core.untrackedCache'
env.GIT_CONFIG_VALUE_1 = 'false'
const scanner = join(dirname(fileURLToPath(import.meta.url)), 'scan-orphan-worktree-shells.sh')
const excludedDirectories = [
  '.git',
  'node_modules',
  '.cache',
  '.npm',
  '.pnpm-store',
  '.yarn',
  '.venv',
  '__pycache__',
  'vendor',
]
const inside = (parent: string, child: string) =>
  child === parent || child.startsWith(parent === sep ? sep : parent + sep)
const message = (e: unknown) => (e instanceof Error ? e.message : String(e))
// Human output escapes control characters, line and paragraph separators and bidirectional formatting characters, so
// a recorded path or message cannot forge lines, terminal sequences or a reordered display.
const printable = (text: string) =>
  text.replace(
    /[\p{Cc}\p{Zl}\p{Zp}\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu,
    (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`,
  )
function command(cmd: string, args: string[], cwd: string): string {
  const result = spawnSync(cmd, args, { cwd, env, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  if (result.error || result.status !== 0)
    throw new Error(`${cmd} ${args[0]}: ${result.error?.message || result.stderr.trim() || `exit ${result.status}`}`)
  return result.stdout
}
function git(cwd: string, ...args: string[]) {
  return command('git', ['-C', cwd, ...args], process.cwd())
}
function canonical(path: string) {
  return realpathSync(resolve(path))
}

export type { ArtifactKind, Changes, EditableInstall, IgnoredEntry, LocalEntry, Options, RemovalMode, Report, Row }
export { canonical, command, excludedDirectories, git, inside, message, printable, scanner }
