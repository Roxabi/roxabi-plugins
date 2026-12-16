import { spawnSync } from 'node:child_process'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { holdSlot, oneSlot, type Running, settle, start, waiting, wrapper } from './omp-heavy-test-fixture'

const events = (root: string) =>
  readFileSync(join(root, 'omp-heavy.timings.jsonl'), 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line))

it.skipIf(process.platform !== 'linux')(
  'separates waiting from execution deadlines and cleans expired tickets',
  async () => {
    const root = mkdtempSync(join(tmpdir(), 'omp-heavy-timeouts-'))
    const children: Running[] = []
    try {
      const holder = start(root, root, [process.execPath, '-e', holdSlot(0)], oneSlot)
      children.push(holder)
      await holder.waitFor('stdout', 'ready omp-heavy.lock\n')
      const expired = start(root, root, ['--wait-timeout', '1', process.execPath, '-e', 'process.exit(3)'], oneSlot)
      children.push(expired)
      await expired.waitFor('stderr', waiting)
      const next = start(root, root, ['--exec-timeout', '0.3', process.execPath, '-e', 'process.exit(0)'], oneSlot)
      children.push(next)
      await next.waitFor('stderr', waiting)
      expect((await expired.closed).code).toBe(124)
      expect(events(root)[0].cancel).toEqual({ phase: 'waiting', reason: 'wait_timeout' })
      holder.child.stdin.end('release\n')
      expect((await holder.closed).code).toBe(0)
      expect((await next.closed).code).toBe(0)
      expect(readdirSync(root).filter((name) => name.startsWith('omp-heavy.ticket.'))).toEqual([])

      const slow = start(
        root,
        root,
        ['--exec-timeout', '0.2', process.execPath, '-e', 'setInterval(() => {}, 1000)'],
        oneSlot,
      )
      children.push(slow)
      expect((await slow.closed).code).toBe(124)
      expect(events(root).at(-1).cancel).toEqual({ phase: 'running', signal: 'SIGTERM', reason: 'exec_timeout' })
    } finally {
      await settle(children, root)
    }
  },
  15_000,
)

it.skipIf(process.platform !== 'linux')(
  'escalates an execution timeout when the child ignores SIGTERM',
  async () => {
    const root = mkdtempSync(join(tmpdir(), 'omp-heavy-kill-'))
    const children: Running[] = []
    try {
      const child = start(
        root,
        root,
        [
          '--exec-timeout',
          '0.5',
          process.execPath,
          '-e',
          "process.on('SIGTERM', () => {}); console.log('ready'); setInterval(() => {}, 1000)",
        ],
        oneSlot,
      )
      children.push(child)
      await child.waitFor('stdout', 'ready\n')
      expect((await child.closed).code).toBe(124)
      expect(events(root).at(-1).cancel).toEqual({ phase: 'running', signal: 'SIGKILL', reason: 'exec_timeout' })
    } finally {
      await settle(children, root)
    }
  },
  10_000,
)

it.skipIf(process.platform !== 'linux')('expires during admission sampling without launching', () => {
  const root = mkdtempSync(join(tmpdir(), 'omp-heavy-sampling-'))
  try {
    const script = [
      'import runpy, sys, time',
      "main = runpy.run_path(sys.argv[1])['main']",
      'def slow(): time.sleep(0.1); return (20, 16, 0, {0}, 16)',
      "main.__globals__['resources'] = slow",
      "sys.argv = [sys.argv[1], '--wait-timeout', '0.05', sys.argv[2], '-e', \"process.stdout.write('started')\"]",
      'sys.exit(main())',
    ].join('\n')
    const result = spawnSync('python3', ['-I', '-c', script, wrapper, process.execPath], {
      env: { ...process.env, XDG_RUNTIME_DIR: root },
      encoding: 'utf8',
    })
    expect(result.status, result.stderr).toBe(124)
    expect(result.stdout).toBe('')
    expect(events(root)[0].cancel).toEqual({ phase: 'waiting', reason: 'wait_timeout' })
    expect(readdirSync(root).filter((name) => name.startsWith('omp-heavy.ticket.'))).toEqual([])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

it.skipIf(process.platform !== 'linux')('does not mark an already exited child as timed out', () => {
  const script = [
    'import runpy, sys',
    'policy = runpy.run_path(sys.argv[1])',
    'def missing(fd, sig): raise ProcessLookupError()',
    "scope = policy['watchdog'].__globals__",
    "scope['os'].pidfd_open = lambda child: 10",
    "scope['os'].close = lambda fd: None",
    "scope['signal'].pidfd_send_signal = missing",
    'class Poll:',
    '    def register(self, *args): pass',
    '    def poll(self, timeout): return []',
    "scope['select'].poll = Poll",
    "assert policy['watchdog'](123, 0) is None",
  ].join('\n')
  const result = spawnSync('python3', ['-I', '-c', script, join(import.meta.dirname, 'omp_heavy_policy.py')], {
    encoding: 'utf8',
  })
  expect(result.status, result.stderr).toBe(0)
})

it.skipIf(process.platform !== 'linux')('rejects invalid flags without creating queue files', () => {
  const root = mkdtempSync(join(tmpdir(), 'omp-heavy-invalid-'))
  try {
    for (const args of [
      ['--exec-timeout'],
      ['--wait-timeout', '0', 'true'],
      ['--exec-timeout', '-1', 'true'],
      ['--wait-timeout', 'nan', 'true'],
      ['--exec-timeout', 'inf', 'true'],
      ['--wait-timeout', '31536001', 'true'],
      ['--unknown', 'true'],
      ['--exec-timeout', '1', 'status'],
      ['--wait-timeout', '1', 'status'],
    ]) {
      const result = spawnSync(wrapper, args, { env: { ...process.env, XDG_RUNTIME_DIR: root }, encoding: 'utf8' })
      expect(result.status).toBe(2)
      expect(result.stderr).toContain('usage: omp-heavy')
      expect(readdirSync(root)).toEqual([])
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
