import { execFileSync, spawnSync } from 'node:child_process'
import {
  accessSync,
  chmodSync,
  constants,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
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
  // The prefix must not contain "editable": the text assertions search the row's lines for that word. Git reports the
  // physical path, so a symlinked TMPDIR must not leak into the expected ones.
  root = realpathSync(mkdtempSync(path.join(tmpdir(), 'cleanup-dependents-')))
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

// A fake venv as uv and pipx create one, marked by pyvenv.cfg; returns its site-packages directory.
function venv(base: string, name: string): string {
  write(path.join(base, name), 'pyvenv.cfg', 'home = /usr/bin\n')
  const site = path.join(base, name, 'lib', 'python3.12', 'site-packages')
  mkdirSync(site, { recursive: true })
  return site
}

function pth(base: string, tool: string, file: string, lines: string[]): string {
  return write(venv(base, tool), file, `${lines.join('\n')}\n`)
}

function directUrl(base: string, tool: string, dist: string, url: string, editable: boolean): string {
  const record = { url, dir_info: editable ? { editable: true } : {} }
  return write(venv(base, tool), `${dist}.dist-info/direct_url.json`, JSON.stringify(record))
}

function command(args: string[], json = true, env: NodeJS.ProcessEnv = {}) {
  // A bound keeps a blocking regression from wedging the worker, which cannot time out a synchronous call.
  return spawnSync('bun', [CLI, ...args, ...(json ? ['--json'] : [])], {
    cwd: root,
    env: { ...FIXTURE_ENV, HOME: home, UV_TOOL_DIR: uvTools(), PIPX_HOME: path.join(root, 'pipx'), ...env },
    encoding: 'utf8',
    timeout: 30_000,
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

function remove(target: string, entry: Row, extra: string[] = [], force = false, env: NodeJS.ProcessEnv = {}) {
  const args = ['remove', ...(force ? ['--force'] : []), '--repo', repo, '--path', target]
  args.push('--expect', entry.token, '--confirm', target)
  if (entry.requiresUsageConfirmation) args.push('--ack-unknown-usage', target)
  return command([...args, ...extra], true, env)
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

  it('reads the roots the tools use: overrides with `..` and `~`, the defaults beside them, the global home', () => {
    const target = setup()
    // uv keeps `hop/..` unnormalized, so the kernel follows `hop` first and reaches deep/uv-real, not uv-real.
    mkdirSync(path.join(root, 'deep', 'x'), { recursive: true })
    symlinkSync(path.join(root, 'deep', 'x'), path.join(root, 'hop'))
    const uv = pth(path.join(root, 'deep', 'uv-real'), 'dotted', '_editable_impl_dotted.pth', [`${target}/src`])
    pth(path.join(root, 'uv-real'), 'decoy', '_editable_impl_decoy.pth', [`${target}/src`])
    // Tools installed before an override was exported still run from the default stores, macOS's pipx one included.
    const store = path.join(home, '.local', 'share', 'uv', 'tools')
    const stored = pth(store, 'stored', '_editable_impl_stored.pth', [`${target}/src`])
    const pipx = pth(path.join(home, 'pipx-home', 'venvs'), 'tilde', '_editable_impl_tilde.pth', [`${target}/src`])
    const library = path.join(home, 'Library', 'Application Support', 'pipx', 'venvs')
    const mac = pth(library, 'mac', '_editable_impl_mac.pth', [`${target}/src`])
    const global = pth(path.join(root, 'global', 'venvs'), 'shared', '_editable_impl_shared.pth', [`${target}/src`])
    const env = { UV_TOOL_DIR: `${root}/hop/../uv-real`, PIPX_HOME: '~/pipx-home', PIPX_GLOBAL_HOME: `${root}/global` }
    const result = command(['inventory', '--repo', repo], true, env)
    expect(result.status, result.stderr).toBe(0)
    const entry = (JSON.parse(result.stdout) as Report).worktrees.find((item) => item.path === target)
    expect(entry?.editableInstalls).toEqual([
      { manager: 'uv tool', name: 'dotted', source: uv, target: `${target}/src` },
      { manager: 'uv tool', name: 'stored', source: stored, target: `${target}/src` },
      { manager: 'pipx', name: 'tilde', source: pipx, target: `${target}/src` },
      { manager: 'pipx', name: 'mac', source: mac, target: `${target}/src` },
      { manager: 'pipx', name: 'shared', source: global, target: `${target}/src` },
    ])
  })

  it('changes nothing for a worktree that editable installs outside it do not target', () => {
    const target = setup()
    mkdirSync(path.join(root, 'elsewhere', 'src'), { recursive: true })
    mkdirSync(`${target}b/src`, { recursive: true })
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

  it('ignores what Python does not load from an outside venv', () => {
    const target = setup()
    pth(uvTools(), 'stale', '_editable_impl_stale.pth', [`${target}/missing`])
    // A whitespace run inside a long line must not make right-stripping quadratic: a backtracking strip outlasts the
    // subprocess bound on a line this long, while a linear one takes milliseconds.
    pth(uvTools(), 'long', '_long.pth', [`/x${' '.repeat(1_000_000)}y`])
    // uv skips dot-prefixed names, and Python treats no directory without pyvenv.cfg as a venv.
    write(venv(uvTools(), '.retired'), 'broken-0.1.0.dist-info/direct_url.json', '{')
    pth(uvTools(), 'plain', '_editable_impl_plain.pth', [`${target}/src`])
    rmSync(path.join(uvTools(), 'plain', 'pyvenv.cfg'))
    // A venv physically inside the worktree is removed with it.
    pth(path.join(target, '.pipx', 'venvs'), 'inner', 'pipx_shared.pth', [`${target}/src`])
    const result = command(['inventory', '--repo', repo], true, { PIPX_HOME: path.join(target, '.pipx') })
    expect(result.status, result.stderr).toBe(0)
    const parsed = JSON.parse(result.stdout) as Report
    expect(parsed.errors).toEqual([])
    const entry = parsed.worktrees.find((item) => item.path === target) as Row
    expect(entry.editableInstalls).toEqual([])
    expect(entry.requiresEditableInstallConfirmation).toBe(false)
  })

  it('counts the .pth lines any CPython release loads, in a venv marked beside its interpreter too', () => {
    const target = setup()
    // Releases before the hidden-file rule read dot-prefixed files.
    const hidden = pth(uvTools(), 'hidden', '.legacy.pth', [`${target}/src`])
    // 3.13+ splits at U+2028 (str.splitlines()); older releases read the line whole.
    const split = pth(uvTools(), 'split', '_split.pth', [`/nonexistent\u2028${target}/src`])
    const whole = path.join(root, 'a\u2028b')
    symlinkSync(path.join(target, 'src'), whole)
    const unsplit = pth(uvTools(), 'unsplit', '_unsplit.pth', [whole])
    const marked = pth(uvTools(), 'marked', '_marked.pth', [`${target}/src`])
    mkdirSync(path.join(uvTools(), 'marked', 'bin'))
    renameSync(path.join(uvTools(), 'marked', 'pyvenv.cfg'), path.join(uvTools(), 'marked', 'bin', 'pyvenv.cfg'))
    // Releases before 3.13 keep a leading BOM in the first line.
    const bom = pth(uvTools(), 'bom', '_bom.pth', ['\ufeffbom'])
    const named = path.join(path.dirname(bom), '\ufeffbom')
    symlinkSync(path.join(target, 'src'), named)
    expect(row(target).editableInstalls).toEqual([
      { manager: 'uv tool', name: 'bom', source: bom, target: named },
      { manager: 'uv tool', name: 'hidden', source: hidden, target: `${target}/src` },
      { manager: 'uv tool', name: 'marked', source: marked, target: `${target}/src` },
      { manager: 'uv tool', name: 'split', source: split, target: `${target}/src` },
      { manager: 'uv tool', name: 'unsplit', source: unsplit, target: whole },
    ])
  })

  it('names editable uv receipt requirements and pipx packages when no direct_url.json was recorded', () => {
    const target = setup()
    // UV_NO_INSTALLER_METADATA leaves only an import hook, whose `.pth` holds no path line.
    const hook = 'import __editable___hooked_0_1_finder; __editable___hooked_0_1_finder.install()'
    const site = path.dirname(pth(uvTools(), 'hooked', '__editable__.hooked-0.1.pth', [hook]))
    write(
      site,
      'hooked-0.1.dist-info/RECORD',
      '__editable__.hooked-0.1.pth,sha256=x,75\nhooked-0.1.dist-info/RECORD,,\n',
    )
    mkdirSync(path.join(site, 'Dep_Lib-1.0.dist-info'))
    // A same-name alternative installed from elsewhere: a regular wheel, or one whose direct_url.json names its source.
    write(site, 'twin-2.0.dist-info/RECORD', 'twin/__init__.py,sha256=x,0\ntwin-2.0.dist-info/RECORD,,\n')
    directUrl(uvTools(), 'hooked', 'pinned-1.0', pathToFileURL(path.join(root, 'elsewhere')).href, false)
    const editable = (name: string, dir: string, extra = '') =>
      `{ name = "${name}", editable = ${JSON.stringify(path.join(target, dir))}${extra} }`
    // A requirement whose marker excludes this platform installs nothing, or another source of the same name.
    const marker = `, marker = "sys_platform == 'darwin'"`
    const excluded = [editable('mac-only', 'mac', marker), editable('twin', 'twin', marker)]
    const receipt = write(
      path.join(uvTools(), 'hooked'),
      'uv-receipt.toml',
      [
        '[tool]',
        `requirements = [${editable('hooked', '')}, { name = "httpx" }, ${excluded.join(', ')}, { name = "twin" }]`,
        `overrides = [${editable('dep.lib', 'dep')}, ${editable('pinned', 'pinned', marker)}]`,
        'entrypoints = [{ name = "hooked", install-path = "/bin/hooked", from = "hooked" }]',
      ].join('\n'),
    )
    // pipx installs `[...pip_args, package_or_url]`: its own --editable ends pip_args, and --pip-args can hold
    // `-e <path>` of their own; an `[extras]` suffix is not part of the path, and a VCS URL is cloned into the venv.
    const pipx = (pkg: string, url: string, args: string[]) => ({ package: pkg, package_or_url: url, pip_args: args })
    venv(path.join(root, 'pipx', 'venvs'), 'app')
    const metadata = write(
      path.join(root, 'pipx', 'venvs', 'app'),
      'pipx_metadata.json',
      JSON.stringify({
        main_package: pipx('app', `${target}[cli]`, ['--find-links', '/wheels', '-e', `${target}/extra`, '--editable']),
        injected_packages: {
          plug: pipx('plug', 'plug', [`--editable=${target}/plug`]),
          plain: pipx('plain', 'plain', []),
          vcs: pipx('vcs', 'vcs', ['-e', 'git+https://example.invalid/vcs.git#egg=vcs']),
        },
        pipx_metadata_version: '0.12',
      }),
    )
    expect(row(target).editableInstalls).toEqual([
      { manager: 'uv tool', name: 'hooked', source: receipt, target },
      { manager: 'uv tool', name: 'hooked', source: receipt, target: `${target}/dep` },
      { manager: 'pipx', name: 'app', source: metadata, target: `${target}/extra` },
      { manager: 'pipx', name: 'app', source: metadata, target },
      { manager: 'pipx', name: 'app', source: metadata, target: `${target}/plug` },
    ])
  })

  it('joins a relative .pth line to site-packages as Python names it, through every alias of a root', () => {
    const target = setup()
    const physical = path.join(root, 'store', 'uv')
    mkdirSync(physical, { recursive: true })
    const link = path.join(root, 'uv-link')
    symlinkSync(physical, link)
    // The default store is a second spelling of the same root: only the line joined to it reaches <worktree>/src.
    const store = path.join(home, '.local', 'share', 'uv', 'tools')
    mkdirSync(path.dirname(store), { recursive: true })
    symlinkSync(physical, store)
    venv(link, 'rel')
    const named = path.join(store, 'rel', 'lib', 'python3.12', 'site-packages')
    write(named, '_editable_impl_rel.pth', `${path.relative(named, `${target}/src`)}\n`)
    const source = path.join(physical, 'rel', 'lib', 'python3.12', 'site-packages', '_editable_impl_rel.pth')
    const result = command(['inventory', '--repo', repo], true, { UV_TOOL_DIR: link })
    expect(result.status, result.stderr).toBe(0)
    const entry = (JSON.parse(result.stdout) as Report).worktrees.find((item) => item.path === target)
    expect(entry?.editableInstalls).toEqual([{ manager: 'uv tool', name: 'rel', source, target: `${target}/src` }])
  })

  it('keeps a dependent whose venv the worktree only names through a symlink', () => {
    const target = setup()
    const store = path.join(root, 'store-out')
    mkdirSync(store)
    const link = path.join(target, 'tools-link')
    symlinkSync(store, link)
    pth(link, 'outside', '_editable_impl_outside.pth', [`${target}/src`])
    const source = path.join(store, 'outside', 'lib', 'python3.12', 'site-packages', '_editable_impl_outside.pth')
    const result = command(['inventory', '--repo', repo], true, { UV_TOOL_DIR: link })
    expect(result.status, result.stderr).toBe(0)
    const entry = (JSON.parse(result.stdout) as Report).worktrees.find((item) => item.path === target)
    expect(entry?.editableInstalls).toEqual([{ manager: 'uv tool', name: 'outside', source, target: `${target}/src` }])
  })

  it('escapes control, separator and bidirectional characters in human output', () => {
    setup()
    const odd = path.join(root, 'odd\u0085\u202e\u2028wt')
    git(repo, home, 'worktree', 'add', '-q', '-b', 'feat/odd', odd)
    pth(uvTools(), 'odd\u0085\u202ename', '_editable_impl_odd.pth', [`${odd}/src`])
    const listed = command(['inventory', '--repo', repo], false)
    expect(listed.status, listed.stderr).toBe(0)
    const lines = listed.stdout.split('\n').filter((line) => line.startsWith('  Editable install'))
    expect(lines).toHaveLength(2)
    expect(lines[0]).toContain('"odd\\u0085\\u202ename"')
    expect(lines[1]).toContain('odd\\u0085\\u202e\\u2028wt')
    expect(lines.join('\n')).not.toMatch(/[\u0085\u202e\u2028]/)

    const broken = write(venv(uvTools(), 'bad\nline'), 'bad-0.1.0.dist-info/direct_url.json', '{')
    const failed = command(['inventory', '--repo', repo], false)
    expect(failed.status).toBe(1)
    expect(failed.stderr).toContain(broken.replace('\n', '\\u000a'))
    expect(failed.stderr).not.toContain('bad\nline')
  })

  it.skipIf(process.getuid?.() === 0)(
    'refuses to clear a row through a directory this user owns but cannot search',
    () => {
      const target = setup()
      // The recorded path may be an alias into the worktree; only its owner can tell, so the scan is incomplete.
      const hidden = path.join(root, 'private')
      mkdirSync(hidden)
      symlinkSync(target, path.join(hidden, 'link'))
      const source = directUrl(uvTools(), 'mine', 'mine-0.1', pathToFileURL(`${hidden}/link/src`).href, true)
      chmodSync(hidden, 0o000)
      try {
        const result = command(['inventory', '--repo', repo])
        expect(result.status).toBe(1)
        const parsed = JSON.parse(result.stdout) as Report
        expect(parsed.errors.map((error) => [error.path, error.scope])).toEqual([[source, 'editable-installs']])
        expect(parsed.worktrees.find((item) => item.path === target)?.eligible).toBe(false)
      } finally {
        chmodSync(hidden, 0o700)
      }
    },
  )

  // Another user's private directory and record, as a root `pipx install --global` from /root leaves them.
  const unreachable = (paths: string[], mode: number) =>
    paths.find((item) => {
      try {
        if (statSync(item).uid === process.getuid?.()) return false
        accessSync(item, mode)
        return false
      } catch (e) {
        return (e as NodeJS.ErrnoException).code === 'EACCES'
      }
    })
  const privateDir = unreachable(['/root'], constants.X_OK)
  const privateFile = unreachable(['/etc/shadow', '/etc/gshadow', '/etc/sudoers'], constants.R_OK)

  it.skipIf(!privateDir || !privateFile)("skips another user's private directories and records", () => {
    const target = setup()
    directUrl(uvTools(), 'theirs', 'theirs-0.1', pathToFileURL(`${privateDir}/src`).href, true)
    venv(uvTools(), 'global')
    symlinkSync(privateFile as string, path.join(uvTools(), 'global', 'pipx_metadata.json'))
    const entry = row(target)
    expect(entry.editableInstalls).toEqual([])
    expect(entry.eligible).toBe(true)
  })

  it('reports a PIPX_HOME whose home directory cannot be determined', () => {
    const target = setup()
    // The account database answers "not found" whatever accounts the host has.
    const bin = path.join(root, 'bin')
    write(bin, 'getent', '#!/bin/sh\nexit 2\n')
    chmodSync(path.join(bin, 'getent'), 0o755)
    const env = { PIPX_HOME: '~no-such-user-1058/pipx', PATH: `${bin}:${process.env.PATH}` }
    const result = command(['inventory', '--repo', repo], true, env)
    expect(result.status).toBe(1)
    const parsed = JSON.parse(result.stdout) as Report
    expect(parsed.errors.map((error) => [error.path, error.scope])).toEqual([
      ['~no-such-user-1058/pipx', 'editable-installs'],
    ])
    expect(parsed.worktrees.find((item) => item.path === target)?.eligible).toBe(false)
  })

  it('matches a recorded path that reaches the worktree through a symlink, or leaves it through one', () => {
    const target = setup()
    const alias = path.join(root, 'alias')
    symlinkSync(target, alias)
    const entering = pth(uvTools(), 'aliased', '_editable_impl_aliased.pth', [`${alias}/src`])
    // `via -> bridge/../src` reaches <worktree>/src: the kernel follows `bridge` before applying `..`. The payload is a
    // literal string; path.join would collapse it to `src`.
    symlinkSync(path.join(target, 'src'), path.join(root, 'bridge'))
    symlinkSync('bridge/../src', path.join(root, 'via'))
    const bridged = pth(uvTools(), 'bridged', '_editable_impl_bridged.pth', [path.join(root, 'via')])
    mkdirSync(path.join(root, 'elsewhere', 'pkg'), { recursive: true })
    symlinkSync(path.join(root, 'elsewhere'), path.join(target, 'vendored'))
    const leaving = pth(uvTools(), 'vendored', '_editable_impl_vendored.pth', [`${target}/vendored/pkg`])
    // Python right-strips with str.isspace(), which keeps the U+FEFF that JavaScript's trimEnd() drops.
    const feff = path.join(root, 'feff\uFEFF')
    symlinkSync(path.join(target, 'src'), feff)
    const spaced = pth(uvTools(), 'feff', '_editable_impl_feff.pth', [`${feff} \t`])
    const inventory = JSON.parse(command(['inventory', '--repo', repo]).stdout) as Report
    const entry = inventory.worktrees.find((item) => item.path === target)
    expect(entry?.editableInstalls).toEqual([
      { manager: 'uv tool', name: 'aliased', source: entering, target: `${alias}/src` },
      { manager: 'uv tool', name: 'bridged', source: bridged, target: path.join(root, 'via') },
      { manager: 'uv tool', name: 'feff', source: spaced, target: feff },
      { manager: 'uv tool', name: 'vendored', source: leaving, target: `${target}/vendored/pkg` },
    ])
  })

  it.skipIf(process.platform !== 'linux')('requires the same acknowledgment for a manual force removal', () => {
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

  it('keeps every worktree when an editable-install record is unreadable, malformed or not a file', () => {
    const target = setup()
    const record = (tool: string, contents: string) =>
      write(venv(uvTools(), tool), `${tool}-0.1.0.dist-info/direct_url.json`, contents)
    // A parser message can quote what it read; the error names the record instead.
    const broken = record('broken', 'LEAKED_MARKER {')
    const dangling = path.join(venv(uvTools(), 'dangling'), 'dangling-0.1.0.dist-info', 'direct_url.json')
    mkdirSync(path.dirname(dangling))
    symlinkSync(path.join(root, 'nowhere.json'), dangling)
    // PEP 610 requires `url` and one origin object; an import hook in a .pth can still load the project.
    const empty = record('empty', '{}')
    // With no writer, a blocking read of this FIFO would hang the inventory.
    const fifo = path.join(venv(uvTools(), 'fifo'), 'stuck.pth')
    execFileSync('mkfifo', [fifo])
    const latin = write(venv(uvTools(), 'latin'), 'latin.pth', '')
    writeFileSync(latin, Buffer.from([0x2f, 0xff, 0x0a]))
    const noUrl = record('nourl', JSON.stringify({ dir_info: { editable: true } }))
    const relative = record('relurl', JSON.stringify({ url: 'file:linked', dir_info: { editable: true } }))
    const shape = record('shape', '[]')
    const flag = record('strflag', JSON.stringify({ url: pathToFileURL(target).href, dir_info: { editable: 'true' } }))
    const venvRecord = (tool: string, file: string, contents: string) => {
      venv(uvTools(), tool)
      return write(path.join(uvTools(), tool), file, contents)
    }
    const pipxBad = venvRecord('pipxbad', 'pipx_metadata.json', 'LEAKED_MARKER')
    const editable = { main_package: { package: 'x', package_or_url: 'linked', pip_args: ['--editable'] } }
    const pipxRelative = venvRecord('pipxrel', 'pipx_metadata.json', JSON.stringify(editable))
    const toml = venvRecord('toml', 'uv-receipt.toml', '[tool]\nfoo = LEAKED_MARKER\n')
    const tomlRelative = venvRecord(
      'tomlrel',
      'uv-receipt.toml',
      '[tool]\nrequirements = [{ name = "x", editable = "y" }]',
    )
    const result = command(['inventory', '--repo', repo])
    expect(result.status).toBe(1)
    const parsed = JSON.parse(result.stdout) as Report
    const paths = [broken, dangling, empty, fifo, latin, noUrl, pipxBad, pipxRelative, relative, shape, flag]
    paths.push(toml, tomlRelative)
    expect(parsed.errors.map((error) => [error.path, error.scope])).toEqual(
      paths.map((item) => [item, 'editable-installs']),
    )
    expect(result.stdout).not.toContain('LEAKED_MARKER')
    const entry = parsed.worktrees.find((item) => item.path === target) as Row
    expect(entry.eligible).toBe(false)
    expect(entry.reasons).toContain('editable-install inspection incomplete')
    const refused = remove(target, entry)
    expect(refused.status).not.toBe(0)
    expect(JSON.parse(refused.stdout).error).toContain('editable-install inspection incomplete')
    expect(existsSync(target)).toBe(true)
  })

  it('stales the selection when another dependent appears after inventory', () => {
    const target = setup()
    pth(uvTools(), 'demo', '_editable_impl_demo.pth', [`${target}/src`])
    const entry = row(target)
    pth(uvTools(), 'late', '_editable_impl_late.pth', [`${target}/src`])
    const refused = remove(target, entry, ack(target))
    expect(refused.status).not.toBe(0)
    expect(JSON.parse(refused.stdout).error).toContain('inventory token is stale')
    expect(existsSync(target)).toBe(true)
  })

  it('refuses when a dependent appears while removal inspects the worktree', () => {
    const target = setup()
    const late = path.join(venv(uvTools(), 'late'), '_editable_impl_late.pth')
    const entry = row(target)
    expect(entry.requiresEditableInstallConfirmation).toBe(false)
    // A git wrapper publishes the install once removal has scanned the venvs and lists the worktrees.
    const realGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim()
    const bin = path.join(root, 'bin')
    const script = `#!/bin/sh\ncase " $* " in *" worktree list "*) printf '%s\\n' "$LATE_TARGET" > "$LATE_PTH" ;; esac\n`
    write(bin, 'git', `${script}exec ${JSON.stringify(realGit)} "$@"\n`)
    chmodSync(path.join(bin, 'git'), 0o755)
    const env = { PATH: `${bin}:${process.env.PATH}`, LATE_PTH: late, LATE_TARGET: `${target}/src` }
    const refused = remove(target, entry, [], false, env)
    expect(refused.status).not.toBe(0)
    expect(JSON.parse(refused.stdout).error).toContain('editable installs changed during removal')
    expect(existsSync(late)).toBe(true)
    expect(existsSync(target)).toBe(true)
  })

  it('requires the acknowledgment to remove an empty orphan shell an install targets', () => {
    setup()
    const shell = path.join(home, '.omp', 'wt', 'repo', 'shell')
    mkdirSync(shell, { recursive: true })
    const source = directUrl(uvTools(), 'demo', 'demo-0.1.0', pathToFileURL(shell).href, true)
    const install = { manager: 'uv tool', name: 'demo', source, target: shell }
    const entry = row(shell)
    expect(entry.eligible).toBe(true)
    expect(entry.editableInstalls).toEqual([install])
    expect(remove(shell, entry).status).not.toBe(0)
    expect(existsSync(shell)).toBe(true)
    const removed = remove(shell, entry, ack(shell))
    expect(removed.status, removed.stderr || removed.stdout).toBe(0)
    expect(JSON.parse(removed.stdout)).toEqual({ removed: shell, editableInstalls: [install] })
    expect(existsSync(shell)).toBe(false)
  })
})
