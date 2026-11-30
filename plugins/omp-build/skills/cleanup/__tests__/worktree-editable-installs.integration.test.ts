import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { FIXTURE_ENV, git, initRepo } from './fixture'

const CLI = path.resolve(import.meta.dirname, '..', 'worktrees.ts')
let root = ''
let home = ''
let repo = ''

type Install = { manager: string; name: string; source: string; target: string }
type Row = {
  path: string
  eligible: boolean
  reasons: string[]
  token: string
  removalMode: 'safe' | 'force'
  requiresUsageConfirmation: boolean
  requiresDiscardConfirmation: boolean
  editableInstalls: Install[]
  requiresEditableInstallConfirmation: boolean
}
type Report = { worktrees: Row[]; errors: { path: string; message: string; scope?: string }[] }

// The worktree commits a package under src/, as a project installed with `uv tool install -e .` would.
function setup(): string {
  // The prefix must not contain "editable": the text assertions search the row's lines for that word.
  root = mkdtempSync(path.join(tmpdir(), 'cleanup-dependents-'))
  home = path.join(root, 'home')
  repo = path.join(root, 'repo')
  mkdirSync(home)
  initRepo(repo, home)
  write(repo, 'src/demo/__init__.py', '')
  git(repo, home, 'add', 'src')
  git(repo, home, 'commit', '-q', '-m', 'feat: package')
  const target = path.join(root, 'linked')
  git(repo, home, 'worktree', 'add', '-q', '-b', 'feat/editable', target)
  return target
}

afterEach(() => {
  if (root) rmSync(root, { recursive: true, force: true })
  root = ''
})

function write(base: string, name: string, contents: string): string {
  const result = path.join(base, name)
  mkdirSync(path.dirname(result), { recursive: true })
  writeFileSync(result, contents)
  return result
}

// Fake tool roots: the CLI never sees the operator's ~/.local, UV_TOOL_DIR or PIPX_HOME.
const uvTools = () => path.join(root, 'uv-tools')
const sitePackages = (base: string, name: string) => path.join(base, name, 'lib', 'python3.12', 'site-packages')

function pth(base: string, tool: string, file: string, lines: string[]): string {
  return write(sitePackages(base, tool), file, `${lines.join('\n')}\n`)
}

function directUrl(base: string, tool: string, dist: string, url: string, editable: boolean): string {
  const record = { url, dir_info: editable ? { editable: true } : {} }
  return write(sitePackages(base, tool), `${dist}.dist-info/direct_url.json`, JSON.stringify(record))
}

function command(args: string[], json = true) {
  return spawnSync('bun', [CLI, ...args, ...(json ? ['--json'] : [])], {
    cwd: root,
    env: { ...FIXTURE_ENV, HOME: home, UV_TOOL_DIR: uvTools(), PIPX_HOME: path.join(root, 'pipx') },
    encoding: 'utf8',
  })
}

function row(target: string, force = false): Row {
  const result = command(['inventory', '--repo', repo, ...(force ? ['--force'] : [])])
  expect(result.status, result.stderr || result.stdout).toBe(0)
  const parsed = JSON.parse(result.stdout) as Report
  expect(parsed.errors).toEqual([])
  const entry = parsed.worktrees.find((item) => item.path === target)
  expect(entry, `missing worktree ${target}`).toBeDefined()
  return entry as Row
}

// The indented lines the human inventory prints under the row of `target`.
function textBlock(target: string): string[] {
  const result = command(['inventory', '--repo', repo], false)
  expect(result.status, result.stderr).toBe(0)
  const lines = result.stdout.split('\n')
  const start = lines.findIndex((line) => line.startsWith(`${JSON.stringify(target)}\t`))
  expect(start, result.stdout).toBeGreaterThanOrEqual(0)
  const block: string[] = []
  for (const line of lines.slice(start + 1)) {
    if (!line.startsWith('  ')) break
    block.push(line)
  }
  return block
}

function remove(target: string, entry: Row, extra: string[] = [], force = false) {
  const args = ['remove', ...(force ? ['--force'] : []), '--repo', repo, '--path', target]
  args.push('--expect', entry.token, '--confirm', target)
  if (entry.requiresUsageConfirmation) args.push('--ack-unknown-usage', target)
  return command([...args, ...extra])
}

const ack = (target: string) => ['--ack-editable-installs', target]

describe('editable installs importing from a worktree', () => {
  it('names a uv tool .pth install and removes the worktree only with its acknowledgment', () => {
    const target = setup()
    const source = pth(uvTools(), 'demo', '_editable_impl_demo.pth', [`${target}/src`])
    pth(uvTools(), 'demo', 'distutils-precedence.pth', ["import os; os.environ.get('SETUPTOOLS_USE_DISTUTILS')"])
    const install = { manager: 'uv tool', name: 'demo', source, target: `${target}/src` }
    const entry = row(target)
    expect(entry.eligible).toBe(true)
    expect(entry.editableInstalls).toEqual([install])
    expect(entry.requiresEditableInstallConfirmation).toBe(true)
    expect(textBlock(target).some((line) => line.includes('uv tool "demo"') && line.includes(source))).toBe(true)

    const refused = remove(target, entry)
    expect(refused.status).not.toBe(0)
    expect(JSON.parse(refused.stdout).error).toContain('--ack-editable-installs')
    expect(JSON.parse(refused.stdout).error).toContain('uv tool "demo"')
    expect(remove(target, entry, ack(`${target}-other`)).status).not.toBe(0)
    expect(existsSync(path.join(target, 'src/demo/__init__.py'))).toBe(true)

    const removed = remove(target, entry, ack(target))
    expect(removed.status, removed.stderr || removed.stdout).toBe(0)
    expect(JSON.parse(removed.stdout)).toEqual({ removed: target, editableInstalls: [install] })
    expect(existsSync(target)).toBe(false)
    expect(git(repo, home, 'rev-parse', '--verify', 'refs/heads/feat/editable').trim()).toMatch(/^[0-9a-f]+$/)
    // Detection only: the dependent environment is never rewritten.
    expect(readFileSync(source, 'utf8')).toBe(`${target}/src\n`)
  })

  it('names editable direct_url.json installs from uv tool and pipx, not a non-editable copy', () => {
    const target = setup()
    const url = pathToFileURL(target).href
    const uv = directUrl(uvTools(), 'demo', 'demo-0.1.0', url, true)
    directUrl(uvTools(), 'copied', 'demo-0.1.0', url, false)
    const pipx = directUrl(path.join(root, 'pipx', 'venvs'), 'piped', 'demo-0.1.0', url, true)
    const entry = row(target)
    expect(entry.editableInstalls).toEqual([
      { manager: 'uv tool', name: 'demo', source: uv, target },
      { manager: 'pipx', name: 'piped', source: pipx, target },
    ])
    expect(entry.requiresEditableInstallConfirmation).toBe(true)
    expect(entry.eligible).toBe(true)
  })

  it('changes nothing for a worktree that editable installs outside it do not target', () => {
    const target = setup()
    mkdirSync(path.join(root, 'elsewhere', 'src'), { recursive: true })
    pth(uvTools(), 'other', '_editable_impl_other.pth', [path.join(root, 'elsewhere', 'src')])
    // A sibling whose path merely starts with the worktree path is outside it.
    pth(uvTools(), 'sibling', '_editable_impl_sibling.pth', [`${target}b/src`])
    directUrl(uvTools(), 'sibling', 'sibling-0.1.0', pathToFileURL(`${target}b`).href, true)
    const entry = row(target)
    expect(entry.editableInstalls).toEqual([])
    expect(entry.requiresEditableInstallConfirmation).toBe(false)
    expect(entry.eligible).toBe(true)
    expect(textBlock(target).filter((line) => /editable/i.test(line))).toEqual([])

    const unnecessary = remove(target, entry, ack(target))
    expect(unnecessary.status).not.toBe(0)
    expect(existsSync(target)).toBe(true)
    const removed = remove(target, entry)
    expect(removed.status, removed.stderr || removed.stdout).toBe(0)
    expect(JSON.parse(removed.stdout)).toEqual({ removed: target })
  })

  it('matches a recorded path that reaches the worktree through a symlink, or leaves it through one', () => {
    const target = setup()
    const alias = path.join(root, 'alias')
    symlinkSync(target, alias)
    const entering = pth(uvTools(), 'aliased', '_editable_impl_aliased.pth', [`${alias}/src`])
    mkdirSync(path.join(root, 'elsewhere', 'pkg'), { recursive: true })
    symlinkSync(path.join(root, 'elsewhere'), path.join(target, 'vendored'))
    const leaving = pth(uvTools(), 'vendored', '_editable_impl_vendored.pth', [`${target}/vendored/pkg`])
    const inventory = JSON.parse(command(['inventory', '--repo', repo]).stdout) as Report
    const entry = inventory.worktrees.find((item) => item.path === target)
    expect(entry?.editableInstalls).toEqual([
      { manager: 'uv tool', name: 'aliased', source: entering, target: `${alias}/src` },
      { manager: 'uv tool', name: 'vendored', source: leaving, target: `${target}/vendored/pkg` },
    ])
  })

  it('requires the same acknowledgment for a manual force removal', () => {
    const target = setup()
    const source = pth(uvTools(), 'demo', '_editable_impl_demo.pth', [`${target}/src`])
    const install = { manager: 'uv tool', name: 'demo', source, target: `${target}/src` }
    const entry = row(target, true)
    expect(entry.removalMode).toBe('force')
    expect(entry.editableInstalls).toEqual([install])
    expect(entry.requiresEditableInstallConfirmation).toBe(true)
    expect(entry.requiresDiscardConfirmation).toBe(false)
    expect(remove(target, entry, [], true).status).not.toBe(0)
    expect(existsSync(target)).toBe(true)
    const removed = remove(target, entry, ack(target), true)
    expect(removed.status, removed.stderr || removed.stdout).toBe(0)
    expect(JSON.parse(removed.stdout)).toMatchObject({ removed: target, editableInstalls: [install] })
    expect(existsSync(target)).toBe(false)
  })

  it('keeps every worktree when an editable-install record cannot be read', () => {
    const target = setup()
    const broken = write(sitePackages(uvTools(), 'broken'), 'broken-0.1.0.dist-info/direct_url.json', '{')
    const result = command(['inventory', '--repo', repo])
    expect(result.status).toBe(1)
    const parsed = JSON.parse(result.stdout) as Report
    expect(parsed.errors).toEqual([{ path: broken, message: expect.any(String), scope: 'editable-installs' }])
    const entry = parsed.worktrees.find((item) => item.path === target) as Row
    expect(entry.eligible).toBe(false)
    expect(entry.reasons).toContain('editable-install inspection incomplete')
    expect(remove(target, entry, ack(target)).status).not.toBe(0)
    expect(existsSync(target)).toBe(true)
  })
})
