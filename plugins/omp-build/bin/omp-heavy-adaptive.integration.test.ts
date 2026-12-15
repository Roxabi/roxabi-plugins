import { spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import {
  cancel,
  holdSlot,
  oneSlot,
  type Resources,
  type Running,
  settle,
  start,
  type TestConfig,
  threeSlots,
  twoSlots,
  waiting,
} from './omp-heavy-test-fixture'

it.skipIf(process.platform !== 'linux')(
  'reports the foreground command PID so it can be killed without killing the supervisor',
  async () => {
    const root = mkdtempSync(join(tmpdir(), 'omp-heavy-status-pid-'))
    const children: Running[] = []
    try {
      const holder = start(
        root,
        root,
        [process.execPath, '-e', "console.log('command-pid=' + process.pid); process.stdin.resume()"],
        oneSlot,
      )
      children.push(holder)
      await holder.waitFor('stdout', '\n')
      const pid = Number(/command-pid=(\d+)/.exec(holder.stdout)?.[1])
      expect(Number.isInteger(pid) && pid > 0).toBe(true)

      const status = start(root, root, ['status'], oneSlot)
      children.push(status)
      expect((await status.closed).code).toBe(0)
      const reported = /^RUN pid=(\d+)\b/m.exec(status.stdout)
      expect(reported).not.toBeNull()
      expect(Number(reported?.[1])).toBe(pid)
      expect(pid).not.toBe(holder.child.pid)

      process.kill(pid, 'SIGKILL')
      expect(await holder.closed).toEqual({ code: null, signal: 'SIGKILL' })
      const free = spawnSync('flock', ['-n', join(root, 'omp-heavy.lock'), 'true'], { timeout: 5000 })
      expect(free.status).toBe(0)
    } finally {
      await settle(children, root)
    }
  },
  15_000,
)

it.skipIf(process.platform !== 'linux')(
  'respects ramp while an older wrapper holds an empty legacy slot',
  async () => {
    const root = mkdtempSync(join(tmpdir(), 'omp-heavy-legacy-ramp-'))
    const children: Running[] = []
    try {
      const legacy = start(
        root,
        root,
        [
          '-c',
          "import fcntl, os, sys\nfd = os.open(sys.argv[1], os.O_WRONLY | os.O_CREAT, 0o600)\nfcntl.flock(fd, fcntl.LOCK_EX)\nprint('holding', flush=True)\nsys.stdin.read()",
          join(root, 'omp-heavy.lock'),
        ],
        {},
        'python3',
      )
      children.push(legacy)
      await legacy.waitFor('stdout', 'holding\n')
      expect(readFileSync(join(root, 'omp-heavy.lock'), 'utf8')).toBe('')

      const next = start(root, root, [process.execPath, '-e', "process.stdout.write('admitted\\n')"], {
        ...threeSlots,
        ramp: true,
      })
      children.push(next)
      await next.waitFor('stderr', waiting)
      expect(next.stdout).toBe('')
      legacy.child.stdin.end()
      expect((await legacy.closed).code).toBe(0)
      expect((await next.closed).code).toBe(0)
      expect(next.stdout).toBe('admitted\n')
    } finally {
      await settle(children, root)
    }
  },
  15_000,
)

it.skipIf(process.platform !== 'linux')(
  'enforces resource boundaries for the second and third slots and ignores the obsolete threshold',
  async () => {
    const root = mkdtempSync(join(tmpdir(), 'omp-heavy-threshold-'))
    const children: Running[] = []
    try {
      const holder = start(root, root, [process.execPath, '-e', holdSlot(23)], oneSlot)
      children.push(holder)
      await holder.waitFor('stdout', 'ready omp-heavy.lock\n')

      for (const resources of [
        [11, 8, 0, 8],
        [12, 8, 0, 7],
        [12, 1.99, 0, 8],
        [12, 8, 1, 8],
      ] as Resources[]) {
        const blocked = start(root, root, [process.execPath, '-e', holdSlot(0)], {
          resources,
          env: { OMP_HEAVY_SECOND_SLOT_MIN_AVAILABLE_GIB: '0' },
        })
        children.push(blocked)
        await blocked.waitFor('stderr', waiting)
        expect(blocked.stdout).toBe('')
        expect(await cancel(blocked)).toBe('SIGTERM')
      }

      for (const obsolete of ['-1', 'nan', 'twelve']) {
        const admitted = start(root, root, [process.execPath, '-e', "process.stdout.write('admitted\\n')"], {
          ...twoSlots,
          env: { OMP_HEAVY_SECOND_SLOT_MIN_AVAILABLE_GIB: obsolete },
        })
        children.push(admitted)
        expect((await admitted.closed).code).toBe(0)
        expect(admitted.stdout).toBe('admitted\n')
      }

      const second = start(root, root, [process.execPath, '-e', holdSlot(29)], {
        resources: [12, 2, 0.99, 8],
        env: { OMP_HEAVY_SECOND_SLOT_MIN_AVAILABLE_GIB: 'inf' },
      })
      children.push(second)
      await second.waitFor('stdout', 'ready omp-heavy.lock.1\n')

      for (const resources of [
        [19, 16, 0, 16],
        [20, 16, 0, 15],
        [20, 1.99, 0, 16],
        [20, 16, 1, 16],
      ] as Resources[]) {
        const blocked = start(root, root, [process.execPath, '-e', holdSlot(0)], {
          resources,
          env: { OMP_HEAVY_SECOND_SLOT_MIN_AVAILABLE_GIB: '0' },
        })
        children.push(blocked)
        await blocked.waitFor('stderr', waiting)
        expect(blocked.stdout).toBe('')
        expect(await cancel(blocked)).toBe('SIGTERM')
      }

      const third = start(root, root, [process.execPath, '-e', holdSlot(31)], {
        resources: [20, 2, 0.99, 16],
        env: { OMP_HEAVY_SECOND_SLOT_MIN_AVAILABLE_GIB: 'inf' },
      })
      children.push(third)
      await third.waitFor('stdout', 'ready omp-heavy.lock.2\n')
      const fourth = start(root, root, [process.execPath, '-e', holdSlot(0)], threeSlots)
      children.push(fourth)
      await fourth.waitFor('stderr', waiting)
      expect(fourth.stdout).toBe('')
      expect(await cancel(fourth)).toBe('SIGTERM')
      for (const child of [holder, second, third]) child.child.stdin.end('release\n')
      expect((await holder.closed).code).toBe(23)
      expect((await second.closed).code).toBe(29)
      expect((await third.closed).code).toBe(31)
    } finally {
      await settle(children, root)
    }
  },
  15_000,
)

it.skipIf(process.platform !== 'linux')(
  'shows the queue and lets a focused test pass while full and coverage tests wait',
  async () => {
    const root = mkdtempSync(join(tmpdir(), 'omp-heavy-status-'))
    const runtime = join(root, 'runtime')
    const project = join(root, 'sample-project')
    const bin = join(root, 'bin')
    for (const dir of [runtime, project, bin]) mkdirSync(dir)
    const bun = join(bin, 'bun')
    writeFileSync(bun, '#!/bin/sh\nprintf "finished\\n"\n')
    chmodSync(bun, 0o755)
    const children: Running[] = []
    try {
      const holder = start(project, runtime, [process.execPath, '-e', holdSlot(23), 'private-holder-argument'], oneSlot)
      children.push(holder)
      await holder.waitFor('stdout', 'ready omp-heavy.lock\n')

      const full = start(project, runtime, [bun, 'run', 'test'], oneSlot)
      children.push(full)
      await full.waitFor('stderr', waiting)
      const coverage = start(project, runtime, [bun, 'run', 'test', '--coverage'], oneSlot)
      children.push(coverage)
      await coverage.waitFor('stderr', waiting)

      const status = start(project, runtime, ['status'], oneSlot)
      children.push(status)
      expect((await status.closed).code).toBe(0)
      for (const field of ['RAM', 'CPU', 'running', 'waiting', 'RUN', 'WAIT #1', 'WAIT #2', 'sample-project']) {
        expect(status.stdout).toContain(field)
      }
      expect(status.stdout).toMatch(/WAIT #1 .*CPU limit/)
      expect(status.stdout).toMatch(/WAIT #2 .*FIFO/)
      expect(status.stdout).toMatch(/\d+(?:\.\d+)?\s*(?:ms|s|m|h)\b|\d+:\d{2}/i)
      expect(status.stdout).not.toContain('private-holder-argument')
      expect(status.stdout).not.toContain('--coverage')

      const light = start(project, runtime, [bun, 'run', 'test', 'src/example.test.ts'], oneSlot)
      children.push(light)
      expect((await light.closed).code).toBe(0)
      expect(light.stdout).toBe('finished\n')
      expect(light.stderr).not.toContain(waiting)
      expect(full.stdout).toBe('')
      expect(coverage.stdout).toBe('')

      holder.child.stdin.end('release\n')
      expect((await holder.closed).code).toBe(23)
      expect((await full.closed).code).toBe(0)
      expect((await coverage.closed).code).toBe(0)

      const log = readFileSync(join(runtime, 'omp-heavy.timings.jsonl'), 'utf8')
      const records = log
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line))
      expect(records).toHaveLength(4)
      expect(records.filter((record) => record.kind === 'light')).toHaveLength(1)
      expect(records.filter((record) => record.kind === 'heavy')).toHaveLength(3)
      for (const record of records) {
        expect(record).toMatchObject({
          repo: 'sample-project',
          command: expect.any(String),
          wait_ms: expect.any(Number),
          run_ms: expect.any(Number),
          exit_code: expect.any(Number),
          kind: expect.stringMatching(/^(heavy|light)$/),
        })
        expect(record.wait_ms).toBeGreaterThanOrEqual(0)
        expect(record.run_ms).toBeGreaterThanOrEqual(0)
        expect(record).not.toHaveProperty('argv')
      }
      expect(records.find((record) => record.pid === light.child.pid)).toMatchObject({ kind: 'light', wait_ms: 0 })
      expect(records.find((record) => record.pid === full.child.pid).wait_ms).toBeGreaterThan(0)
      const held = records.find((record) => record.pid === holder.child.pid)
      expect(held.exit_code).toBe(23)
      expect(held.run_ms).toBeGreaterThan(0)
      expect(log).not.toContain('private-holder-argument')
      expect(log).not.toContain('src/example.test.ts')
      expect(log).not.toContain('--coverage')
    } finally {
      await settle(children, root)
    }
  },
  15_000,
)

it.skipIf(process.platform !== 'linux')(
  'explains resource, ramp, capacity and FIFO waits in status',
  async () => {
    const root = mkdtempSync(join(tmpdir(), 'omp-heavy-reasons-'))
    const children: Running[] = []
    const status = async (config: TestConfig) => {
      const query = start(root, root, ['status'], config)
      children.push(query)
      expect((await query.closed).code).toBe(0)
      return query.stdout
    }
    const queue = async (config: TestConfig) => {
      const waiter = start(root, root, [process.execPath, '-e', holdSlot(0)], config)
      children.push(waiter)
      await waiter.waitFor('stderr', waiting)
      return waiter
    }
    try {
      const first = start(root, root, [process.execPath, '-e', holdSlot(0)], threeSlots)
      children.push(first)
      await first.waitFor('stdout', 'ready omp-heavy.lock\n')

      for (const [resources, reason] of [
        [[11, 8, 0, 8], 'RAM: need 12 GiB available'],
        [[12, 1.99, 0, 8], 'CPU: need 2 idle CPUs'],
        [[12, 8, 1, 8], 'RAM: need memory pressure below 1%'],
        [[12, 8, 0, 7], 'CPU limit: need 8 logical CPUs'],
      ] as [Resources, string][]) {
        const config = { resources }
        const blocked = await queue(config)
        expect(await status(config)).toContain(`next: ${reason}`)
        expect(await cancel(blocked)).toBe('SIGTERM')
      }

      const ramp = await queue({ ...threeSlots, ramp: true })
      expect(await status({ ...threeSlots, ramp: true })).toMatch(/\bramp\b/i)
      expect(await cancel(ramp)).toBe('SIGTERM')

      const second = start(root, root, [process.execPath, '-e', holdSlot(0)], threeSlots)
      children.push(second)
      await second.waitFor('stdout', 'ready omp-heavy.lock.1\n')
      const third = start(root, root, [process.execPath, '-e', holdSlot(0)], threeSlots)
      children.push(third)
      await third.waitFor('stdout', 'ready omp-heavy.lock.2\n')
      const fourth = await queue(threeSlots)
      const fifth = await queue(threeSlots)
      const output = await status(threeSlots)
      expect(output).toMatch(/\blimit\b/i)
      expect(output).toMatch(/\bFIFO\b/i)
      expect(await cancel(fourth)).toBe('SIGTERM')
      expect(await cancel(fifth)).toBe('SIGTERM')
      for (const child of [first, second, third]) child.child.stdin.end('release\n')
      for (const child of [first, second, third]) expect((await child.closed).code).toBe(0)
    } finally {
      await settle(children, root)
    }
  },
  15_000,
)
