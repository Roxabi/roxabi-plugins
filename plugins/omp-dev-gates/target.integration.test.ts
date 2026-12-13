import { execFile, execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Target } from './target.ts'

// Exercise the same YAML parser and executable lookup as the installed extension.
const exec = promisify(execFile)
const modulePath = fileURLToPath(new URL('./target.ts', import.meta.url))
const bun = execFileSync('bun', ['-e', 'process.stdout.write(process.execPath)'], { encoding: 'utf8' })

async function resolveTarget(input: string, cwd: string): Promise<Target> {
  const script = `
    import { resolveTarget } from ${JSON.stringify(modulePath)}
    console.log(JSON.stringify(await resolveTarget(${JSON.stringify(input)}, process.cwd())))
  `
  const { stdout } = await exec(bun, ['--no-install', '-e', script], { cwd })
  return JSON.parse(stdout)
}

let directory: string

function git(...args: string[]): string {
  return execFileSync('git', ['-C', directory, ...args], { encoding: 'utf8' }).trim()
}

function checkout(origin = 'https://github.com/Acme/Books.git'): void {
  git('-c', 'init.defaultBranch=main', 'init', '-q')
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--allow-empty', '-qm', 'initial')
  git('remote', 'add', 'origin', origin)
}

describe('resolveTarget local checkouts', () => {
  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'target-checkout-'))
    vi.stubEnv('GITHUB_REPO', undefined)
  })
  afterEach(() => {
    vi.unstubAllEnvs()
    rmSync(directory, { recursive: true, force: true })
  })

  it('accepts only explicit coordinates without a checkout or pin', async () => {
    for (const ref of ['Acme/Books#42', 'https://github.com/Acme/Books/issues/42']) {
      await expect(resolveTarget(ref, directory)).resolves.toMatchObject({
        repo: 'Acme/Books',
        number: 42,
        localBranchHints: null,
      })
    }
    await expect(resolveTarget('#42', directory)).rejects.toThrow(/OWNER\/REPO#N/)
  })

  it('limits hints to exact issue tokens in the matching checkout', async () => {
    checkout()
    for (const branch of ['feat/42-pdf', 'team/feat/42', '42-fix', 'feat/420-pdf', 'feat/142-pdf', 'feat/abc-42']) {
      git('branch', branch)
    }
    const oid = git('rev-parse', 'HEAD')
    await expect(resolveTarget('#42', directory)).resolves.toEqual({
      repo: 'Acme/Books',
      number: 42,
      resolvedBy: 'origin',
      localBranchHints: ['42-fix', 'feat/42-pdf', 'team/feat/42'].map((name) => ({ name, oid })),
    })
    expect((await resolveTarget('Other/Books#42', directory)).localBranchHints).toBeNull()
  })

  it('never evaluates SSH configuration or infers ownership from a routable SSH origin', async () => {
    checkout('git@github.com:Acme/Books.git')
    git('branch', 'feat/42-pdf')
    const marker = join(directory, 'ssh-ran')
    writeFileSync(join(directory, 'ssh'), '#!/bin/sh\n: > ssh-ran\necho "hostname github.com"\n', { mode: 0o755 })
    vi.stubEnv('PATH', `${directory}:${process.env.PATH}`)
    for (const origin of ['git@github.com:Acme/Books.git', 'ssh://git@ssh.github.com:443/Acme/Books.git']) {
      git('remote', 'set-url', 'origin', origin)
      vi.stubEnv('GITHUB_REPO', undefined)
      await expect(resolveTarget('#42', directory)).rejects.toThrow(/OWNER\/REPO#N/)
      expect((await resolveTarget('Acme/Books#42', directory)).localBranchHints).toBeNull()
      vi.stubEnv('GITHUB_REPO', 'Acme/Books')
      await expect(resolveTarget('#42', directory)).resolves.toMatchObject({
        repo: 'Acme/Books',
        resolvedBy: 'GITHUB_REPO',
        localBranchHints: null,
      })
    }
    expect(existsSync(marker)).toBe(false)
  })

  it('recognizes literal GitHub endpoints without an SSH client', async () => {
    checkout('git@github.com:Acme/Books.git')
    symlinkSync('/usr/bin/git', join(directory, 'git'))
    vi.stubEnv('PATH', directory)
    expect((await resolveTarget('#42', directory)).repo).toBe('Acme/Books')
    git('remote', 'set-url', 'origin', 'ssh://git@ssh.github.com:443/Acme/Books.git')
    expect((await resolveTarget('#42', directory)).repo).toBe('Acme/Books')
  })

  it('requires an explicit target for SSH aliases or multiple origins', async () => {
    checkout('git@github-work:Acme/Books.git')
    await expect(resolveTarget('42', directory)).rejects.toThrow(/OWNER\/REPO#N/)
    git('remote', 'set-url', 'origin', 'https://github.com/Acme/Books.git')
    git('remote', 'set-url', '--add', 'origin', 'https://github.com/Other/Books.git')
    await expect(resolveTarget('42', directory)).rejects.toThrow(/OWNER\/REPO#N/)
    expect((await resolveTarget('Acme/Books#42', directory)).localBranchHints).toBeNull()
  })

  it('honors tracker pins without attributing another checkout to the pin', async () => {
    checkout('https://github.com/Other/Project.git')
    mkdirSync(join(directory, '.dev'))
    for (const scalar of [
      " 'Acme/Books'",
      '\n  Acme/Books',
      "\n  'Acme/Books'",
      '\n  "Acme/Books"',
      '\n\n  Acme/Books',
      ' # tracking repo\n\n  Acme/Books # public\nother_key: true',
    ]) {
      writeFileSync(join(directory, '.dev', 'dev-core.yml'), `github_repo:${scalar}\n`)
      await expect(resolveTarget('42', directory)).resolves.toMatchObject({
        repo: 'Acme/Books',
        resolvedBy: 'github_repo',
        localBranchHints: null,
      })
    }
    vi.stubEnv('GITHUB_REPO', 'Other/Project')
    await expect(resolveTarget('42', directory)).resolves.toMatchObject({
      repo: 'Other/Project',
      resolvedBy: 'GITHUB_REPO',
      localBranchHints: [],
    })
  })

  it('rejects invalid or ambiguous pins rather than falling back to origin', async () => {
    checkout()
    mkdirSync(join(directory, '.dev'))
    const config = join(directory, '.dev', 'dev-core.yml')
    for (const pins of [
      'github_repo: bad pin\n',
      'github_repo:\nAcme/Books\n',
      'github_repo:\n  Acme/Books\n  Other/Books\n',
      'github_repo: Acme/Books\n  archived\n',
      'github_repo: Acme/Books\n"github_repo": Other/Books\n',
      'github_repo: Acme/Books\ngithub_repo: Other/Books\n',
      'github_repo:\n  Acme/Books\ngithub_repo:\n  Other/Books\n',
    ]) {
      writeFileSync(config, pins)
      await expect(resolveTarget('42', directory)).rejects.toThrow(/OWNER\/REPO#N/)
    }
    vi.stubEnv('GITHUB_REPO', 'bad pin')
    await expect(resolveTarget('42', directory)).rejects.toThrow(/GITHUB_REPO/)
    expect((await resolveTarget('Acme/Books#42', directory)).repo).toBe('Acme/Books')
  })

  it('rejects invalid numbers and non-issue references', async () => {
    for (const input of ['0', '-1', '2147483648', 'Acme/Books#0', 'https://github.com/Acme/Books/pull/42']) {
      await expect(resolveTarget(input, directory)).rejects.toThrow(/OWNER\/REPO#N/)
    }
  })
})
