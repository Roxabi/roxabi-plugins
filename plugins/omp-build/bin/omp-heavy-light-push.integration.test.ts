import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { holdSlot, oneSlot, type Running, settle, start, waiting } from './omp-heavy-test-fixture'

it.skipIf(process.platform !== 'linux')(
  'bypasses only hookless or safely allowlisted pushes without skipping hooks',
  async () => {
    const root = mkdtempSync(join(tmpdir(), 'omp-heavy-light-'))
    const repo = join(root, 'example-light')
    const other = join(root, 'example-hookless')
    const config = join(root, 'config')
    const allow = join(config, 'omp-heavy', 'light-push-repos')
    const hook = join(repo, '.git', 'hooks', 'pre-push')
    const marker = join(root, 'hook-marker')
    const children: Running[] = []
    const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, stdio: 'pipe' })
    try {
      mkdirSync(repo)
      mkdirSync(other)
      mkdirSync(join(config, 'omp-heavy'), { recursive: true })
      execFileSync('git', ['init', '-q', '--initial-branch=main'], { cwd: other, stdio: 'pipe' })
      git('init', '-q', '--initial-branch=main')
      git(
        '-c',
        'user.name=Test User',
        '-c',
        'user.email=test@example.test',
        'commit',
        '-qm',
        'fixture',
        '--allow-empty',
      )
      git('init', '-q', '--bare', join(root, 'origin.git'))
      git('remote', 'add', 'origin', join(root, 'origin.git'))
      const env = {
        HOME: root,
        XDG_CONFIG_HOME: config,
        GIT_CONFIG_GLOBAL: undefined,
        GIT_CONFIG_COUNT: undefined,
        GIT_CONFIG_KEY_0: undefined,
        GIT_CONFIG_VALUE_0: undefined,
        GIT_SEQUENCE_EDITOR: undefined,
      }
      const holder = start(root, root, [process.execPath, '-e', holdSlot(0)], oneSlot)
      children.push(holder)
      await holder.waitFor('stdout', 'ready omp-heavy.lock\n')
      const push = () => {
        const process = start(repo, root, ['--wait-timeout', '0.5', 'git', 'push', 'origin', 'main'], {
          ...oneSlot,
          env,
        })
        children.push(process)
        return process
      }
      const hookless = push()
      expect((await hookless.closed).code).toBe(0)
      writeFileSync(hook, `#!/bin/sh\necho hook >> '${marker}'\n`, { mode: 0o700 })
      for (const [cwd, args] of [
        [other, ['-C', repo, 'push', 'origin', 'main']],
        [other, ['-c', 'core.hooksPath=/nonexistent', 'push', 'origin', 'main']],
      ] as const) {
        const indirect = start(cwd, root, ['--wait-timeout', '0.5', 'git', ...args], { ...oneSlot, env })
        children.push(indirect)
        await indirect.waitFor('stderr', waiting)
        expect((await indirect.closed).code).toBe(124)
      }
      const hooked = push()
      await hooked.waitFor('stderr', waiting)
      expect((await hooked.closed).code).toBe(124)
      writeFileSync(allow, '# example\nexample-light # permitted\n', { mode: 0o600 })
      const allowed = push()
      expect((await allowed.closed).code).toBe(0)
      expect(readFileSync(marker, 'utf8')).toBe('hook\n')
      const redirected = start(repo, root, ['--wait-timeout', '0.5', 'git', 'push', 'origin', 'main'], {
        ...oneSlot,
        env: { ...env, GIT_DIR: join(other, '.git') },
      })
      children.push(redirected)
      await redirected.waitFor('stderr', waiting)
      expect((await redirected.closed).code).toBe(124)
      chmodSync(allow, 0o666)
      const unsafe = push()
      await unsafe.waitFor('stderr', waiting)
      expect((await unsafe.closed).code).toBe(124)
      unlinkSync(allow)
      const target = join(root, 'allow-target')
      writeFileSync(target, 'example-light\n', { mode: 0o600 })
      symlinkSync(target, allow)
      const linked = push()
      await linked.waitFor('stderr', waiting)
      expect((await linked.closed).code).toBe(124)
      expect(readFileSync(marker, 'utf8')).toBe('hook\n')
      holder.child.stdin.end('release\n')
      expect((await holder.closed).code).toBe(0)
      const logs = readFileSync(join(root, 'omp-heavy.timings.jsonl'), 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line))
      expect(logs.filter((event) => event.command === 'git push').map((event) => event.kind)).toEqual([
        'light',
        'heavy',
        'heavy',
        'heavy',
        'light',
        'heavy',
        'heavy',
        'heavy',
      ])
    } finally {
      await settle(children, root)
    }
  },
  15_000,
)

it.skipIf(process.platform !== 'linux')(
  'keeps recursive and configured-hook pushes in the heavy lane',
  async () => {
    const root = mkdtempSync(join(tmpdir(), 'omp-heavy-git-policy-'))
    const repo = join(root, 'example')
    const config = join(root, 'config')
    const children: Running[] = []
    try {
      mkdirSync(repo)
      mkdirSync(join(config, 'omp-heavy'), { recursive: true })
      const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, stdio: 'pipe' })
      git('init', '-q', '--initial-branch=main')
      const holder = start(root, root, [process.execPath, '-e', holdSlot(0)], oneSlot)
      children.push(holder)
      await holder.waitFor('stdout', 'ready omp-heavy.lock\n')
      const nested = join(repo, 'nested')
      mkdirSync(nested)
      const expectHeavy = async (args: string[], extra: Record<string, string> = {}, gitExe = 'git', cwd = repo) => {
        const child = start(cwd, root, ['--wait-timeout', '0.4', gitExe, 'push', ...args], {
          ...oneSlot,
          env: {
            HOME: root,
            XDG_CONFIG_HOME: config,
            GIT_CONFIG_GLOBAL: undefined,
            GIT_CONFIG_COUNT: undefined,
            GIT_CONFIG_KEY_0: undefined,
            GIT_CONFIG_VALUE_0: undefined,
            GIT_SEQUENCE_EDITOR: undefined,
            ...extra,
          },
        })
        children.push(child)
        await child.waitFor('stderr', waiting)
        expect((await child.closed).code).toBe(124)
      }
      const allow = join(config, 'omp-heavy', 'light-push-repos')
      writeFileSync(allow, 'example\n', { mode: 0o600 })
      await expectHeavy(['--recurse-submodules=on-demand'])
      await expectHeavy(['--rec'])
      await expectHeavy(['--recurs'])
      await expectHeavy([], { GIT_CONFIG: join(repo, '.git', 'config') })
      await expectHeavy([], { GIT_GRAFT_FILE: join(root, 'grafts') })
      const fakeDir = join(root, 'bin')
      mkdirSync(fakeDir)
      const fakeGit = join(fakeDir, 'git')
      writeFileSync(fakeGit, '#!/bin/sh\nexit 1\n', { mode: 0o700 })
      await expectHeavy([], {}, fakeGit)
      git('config', 'submodule.recurse', 'true')
      await expectHeavy([])
      git('config', '--unset', 'submodule.recurse')
      const gitConfig = join(repo, '.git', 'config')
      writeFileSync(gitConfig, `${readFileSync(gitConfig, 'utf8')}\n[submodule]\n\trecurse\n`)
      await expectHeavy([])
      git('config', '--unset', 'submodule.recurse')
      git('config', 'push.recurseSubmodules', 'on-demand')
      await expectHeavy([])
      git('config', '--unset', 'push.recurseSubmodules')
      writeFileSync(join(repo, '.gitmodules'), '')
      await expectHeavy([])
      git('add', '.gitmodules')
      unlinkSync(join(repo, '.gitmodules'))
      await expectHeavy([])
      await expectHeavy([], {}, 'git', nested)
      git('-c', 'user.name=Test User', '-c', 'user.email=test@example.test', 'commit', '-qm', 'modules')
      git('rm', '--cached', '.gitmodules')
      await expectHeavy([])
      await expectHeavy([], {}, 'git', nested)
      git('-c', 'user.name=Test User', '-c', 'user.email=test@example.test', 'commit', '-qm', 'remove modules')
      unlinkSync(allow)
      const hookList = spawnSync('git', ['hook', 'list', 'pre-push'], { cwd: repo, encoding: 'utf8' })
      if (hookList.status !== 129) {
        expect([0, 1]).toContain(hookList.status)
        git('config', 'hook.example.event', 'pre-push')
        git('config', 'hook.example.command', 'true')
        await expectHeavy([])
      }
      // A normal checkout whose basename contains ':' must not inherit an allowlisted prefix.
      const colonRepo = join(root, 'example:other')
      mkdirSync(colonRepo)
      execFileSync('git', ['init', '-q', '--initial-branch=main'], { cwd: colonRepo })
      writeFileSync(join(colonRepo, '.git', 'hooks', 'pre-push'), '#!/bin/sh\nexit 0\n', { mode: 0o700 })
      writeFileSync(allow, 'example\n', { mode: 0o600 })
      await expectHeavy([], {}, 'git', colonRepo)
      // A checkout using --separate-git-dir must stay heavy both without and with a pre-push hook.
      const sepCheckout = join(root, 'large-unlisted')
      const sepMeta = join(root, 'example')
      execFileSync('git', ['init', '-q', `--separate-git-dir=${sepMeta}`, sepCheckout])
      await expectHeavy([], {}, 'git', sepCheckout)
      writeFileSync(join(sepMeta, 'hooks', 'pre-push'), '#!/bin/sh\nexit 0\n', { mode: 0o700 })
      await expectHeavy([], {}, 'git', sepCheckout)
      writeFileSync(allow, `example\n${'x'.repeat(65536)}`, { mode: 0o600 })
      // An oversized allowlist must not let an executable hook skip the queue.
      writeFileSync(join(repo, '.git', 'hooks', 'pre-push'), '#!/bin/sh\nexit 0\n', { mode: 0o700 })
      await expectHeavy([])
      holder.child.stdin.end('release\n')
      expect((await holder.closed).code).toBe(0)
    } finally {
      await settle(children, root)
    }
  },
  15_000,
)
