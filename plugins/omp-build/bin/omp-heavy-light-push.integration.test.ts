import { execFileSync } from 'node:child_process'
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
      const env = { XDG_CONFIG_HOME: config }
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
      ])
    } finally {
      await settle(children, root)
    }
  },
  15_000,
)
