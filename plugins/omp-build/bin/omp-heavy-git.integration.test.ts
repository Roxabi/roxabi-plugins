import { type ChildProcess, execFileSync, spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import {
  closeSync,
  constants,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
  writeSync,
} from 'node:fs'
import { watch } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { expect, it } from 'vitest'
import { quietWrapper } from './omp-heavy-test-fixture'

it.skipIf(process.platform !== 'linux')(
  'preserves an inherited descriptor through a wrapped manual Git push and its pre-push hook',
  () => {
    const root = mkdtempSync(join(tmpdir(), 'omp-heavy-git-fd-'))
    const cwd = join(root, 'worktree')
    const runtime = join(root, 'runtime')
    const marker = join(root, 'hook-marker')
    const git = (...args: string[]) => execFileSync('git', args, { cwd, stdio: 'pipe', timeout: 5000 })
    try {
      mkdirSync(cwd)
      mkdirSync(runtime)
      git('init', '-q', '--initial-branch=main')
      git(
        '-c',
        'user.name=Slot Test',
        '-c',
        'user.email=slot@example.test',
        'commit',
        '-qm',
        'fixture',
        '--allow-empty',
      )
      git('init', '-q', '--bare', join(root, 'origin.git'))
      git('remote', 'add', 'origin', join(root, 'origin.git'))
      writeFileSync(join(cwd, '.git', 'hooks', 'pre-push'), '#!/bin/sh\nprintf "hook marker\\n" >&8\n', {
        mode: 0o700,
      })

      const result = spawnSync(
        'bash',
        [
          '-c',
          'exec 8>"$1"; shift; exec "$@"',
          'push-fixture',
          marker,
          quietWrapper(root),
          'git',
          'push',
          'origin',
          'main',
        ],
        { cwd, env: { ...process.env, XDG_RUNTIME_DIR: runtime }, encoding: 'utf8', timeout: 10_000 },
      )
      expect(result.status, result.stderr).toBe(0)
      expect(readFileSync(marker, 'utf8')).toBe('hook marker\n')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  },
  15_000,
)

it.skipIf(process.platform !== 'linux')(
  'holds the slot through Git pre-push after the Bun caller exits',
  async () => {
    const root = mkdtempSync(join(tmpdir(), 'omp-heavy-git-'))
    const cwd = join(root, 'worktree')
    const runtime = join(root, 'runtime')
    const fifo = join(root, 'release')
    const lock = join(runtime, 'omp-heavy.lock')
    const git = (...args: string[]) => execFileSync('git', args, { cwd, stdio: 'pipe', timeout: 5000 })
    const witness = new AbortController()
    let release: number | undefined
    let holder: ChildProcess | undefined
    let hookReleased = false
    try {
      mkdirSync(cwd)
      mkdirSync(runtime)
      git('init', '-q', '--initial-branch=main')
      git(
        '-c',
        'user.name=Slot Test',
        '-c',
        'user.email=slot@example.test',
        'commit',
        '-qm',
        'fixture',
        '--allow-empty',
      )
      git('init', '-q', '--bare', join(root, 'origin.git'))
      git('remote', 'add', 'origin', join(root, 'origin.git'))
      execFileSync('mkfifo', [fifo], { timeout: 5000 })
      release = openSync(fifo, constants.O_RDWR)
      writeFileSync(
        join(cwd, '.git', 'hooks', 'pre-push'),
        '#!/usr/bin/env bash\n: > "$SLOT_TEST_READY"\nread -r _ < "$SLOT_TEST_RELEASE"\nexit 17\n',
        { mode: 0o700 },
      )
      const entry = join(root, 'push.ts')
      writeFileSync(
        entry,
        `import { defaultGit } from ${JSON.stringify(resolve(import.meta.dirname, '..', 'roxabi', 'workflow-checkout.ts'))}\n` +
          "const result = await defaultGit({ inheritPushLock: true })(process.cwd(), ['push', 'origin', 'main'])\n" +
          'process.exitCode = result.code\n',
      )
      const command = quietWrapper(root)
      const ready = (async () => {
        for await (const event of watch(root, {
          signal: AbortSignal.any([witness.signal, AbortSignal.timeout(6000)]),
        })) {
          if (event.filename === 'hook-ready') break
        }
      })()
      holder = spawn(command, ['bun', entry], {
        cwd,
        detached: true,
        env: {
          ...process.env,
          XDG_RUNTIME_DIR: runtime,
          SLOT_TEST_READY: join(root, 'hook-ready'),
          SLOT_TEST_RELEASE: fifo,
        },
        stdio: 'ignore',
      })
      await ready
      const exited = once(holder, 'exit', { signal: AbortSignal.timeout(5000) })
      expect(holder.kill('SIGTERM')).toBe(true)
      expect(await exited).toEqual([null, 'SIGTERM'])
      const blocked = spawnSync('flock', ['-n', '-E', '75', lock, 'true'], { timeout: 5000 })
      expect(blocked.status).toBe(75)
      writeSync(release, 'release\n')
      const freed = spawnSync('flock', ['-w', '5', lock, 'true'], { timeout: 6000 })
      expect(freed.status).toBe(0)
      hookReleased = true
    } finally {
      witness.abort()
      if (!hookReleased && holder?.pid) {
        try {
          process.kill(-holder.pid, 'SIGKILL')
        } catch {
          // The fixture group already exited.
        }
      }
      if (release !== undefined) closeSync(release)
      rmSync(root, { recursive: true, force: true })
    }
  },
  15_000,
)
