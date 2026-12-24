import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import {
  cancel,
  holdSlot,
  type Resources,
  type Running,
  settle,
  start,
  waiting,
  wrapper,
} from './omp-heavy-test-fixture'

// 48 GiB covers two or three untrained jobs (7 GiB reserve + width-scaled peak + growth).
const healthy: Resources = [48, 24, 0, 24]

it.skipIf(process.platform !== 'linux')('admits the sole survivor if expiry and cancellation coincide', async () => {
  const root = mkdtempSync(join(tmpdir(), 'omp-heavy-expiry-'))
  const children: Running[] = []
  // A locked older ticket disappears during the younger waiter's resource
  // sample. That waiter loses priority but is still first. One extra poll
  // would cost the remaining deadline, even with ample capacity.
  const script = `
import fcntl, json, runpy, subprocess, sys, time
from pathlib import Path
runtime = Path.cwd()
subprocess.run(['git', 'init', '-q'], check=True)
state = runpy.run_path(sys.argv[1])
clock = [100.0]
time.monotonic = lambda: clock[0]
sys.argv = [sys.argv[1], 'priority', 'repo', '.', '1']
assert state['main']() == 0
older = runtime / (state['TICKET_PREFIX'] + '00000000000000000001.1')
with older.open('w') as stream:
    fcntl.flock(stream, fcntl.LOCK_EX)
    json.dump({'priority_v': 1, 'pid': 1}, stream)
    stream.flush()
    def sample():
        older.unlink()
        clock[0] = 101.1
        return 20, 24, 0, set(range(24)), 24
    state['main'].__globals__['resources'] = sample
    state['command']['pause'] = lambda delay: clock.__setitem__(0, clock[0] + delay)
    sys.argv = [sys.argv[0], '--wait-timeout', '1.2', 'echo', 'admitted']
    sys.exit(state['main']())
`
  try {
    const env = {
      PI_TERMINAL_OWNER_PID: '',
      PI_SESSION_ID: '',
      OMP_REVIEW_DISPATCH_INSTANCE: '',
      OMP_REVIEW_COORDINATOR: '',
      OMP_REVIEW_COORDINATOR_SESSION: '',
      OMP_REVIEW_COORDINATOR_INSTANCE: '',
    }
    const child = start(root, root, ['-I', '-c', script, wrapper], { env }, 'python3')
    children.push(child)
    expect((await child.closed).code, child.stderr).toBe(0)
    expect(child.stdout).toMatch(/^admitted$/m)
    expect(child.stderr).not.toContain(waiting)
  } finally {
    await settle(children, root)
  }
})

function mask(root: string, holder: Running): number[] {
  const slot = /ready (omp-heavy\.lock(?:\.\d+)?)\n/.exec(holder.stdout)?.[1]
  expect(slot).toBeDefined()
  const cpus = JSON.parse(readFileSync(join(root, slot as string), 'utf8')).cpus
  expect(Array.isArray(cpus)).toBe(true)
  expect(cpus.every((cpu: unknown) => Number.isInteger(cpu) && Number(cpu) >= 0 && Number(cpu) < 24)).toBe(true)
  expect(new Set(cpus).size).toBe(cpus.length)
  expect(cpus).toEqual([...cpus].sort((left: number, right: number) => left - right))
  return cpus
}

it.skipIf(process.platform !== 'linux')(
  'leaves every job the CPUs of its caller and withholds an unmeasured fourth',
  async () => {
    const root = mkdtempSync(join(tmpdir(), 'omp-heavy-budget-'))
    const children: Running[] = []
    const launch = async (resources: Resources = healthy) => {
      const child = start(root, root, [process.execPath, '-e', holdSlot(0)], { resources })
      children.push(child)
      await child.waitFor('stdout', 'ready ')
      return child
    }
    const status = async () => {
      const child = start(root, root, ['status'], { resources: healthy })
      children.push(child)
      expect((await child.closed).code, child.stderr).toBe(0)
      return child.stdout
    }
    try {
      const first = await launch()
      expect(mask(root, first)).toHaveLength(24)
      const firstStatus = await status()
      expect(firstStatus).toMatch(/^RUN .*\bvisible_cpus=24 peak=10240MiB source=default samples=0\b/m)
      expect(firstStatus).toContain('RAM 48.0 GiB available | CPU 24 logical, 24.0 idle | memory pressure 0.0%')
      expect(firstStatus).toContain('next: ready')

      const second = await launch()
      expect(mask(root, second)).toHaveLength(24)
      // No idle CPU delays the third. A fourth stays queued until its command is measured.
      const third = await launch([48, 0, 0, 24])
      expect(mask(root, third)).toHaveLength(24)
      const fullStatus = await status()
      expect(fullStatus.match(/^RUN .*\bvisible_cpus=24\b/gm)).toHaveLength(3)
      expect(fullStatus).toContain('limit: fourth needs a measured job')

      const fourth = start(root, root, [process.execPath, '-e', holdSlot(0)], { resources: healthy })
      children.push(fourth)
      await fourth.waitFor('stderr', waiting)
      expect(fourth.stdout).toBe('')
      expect(await status()).toContain('limit: fourth needs a measured job')
      expect(await cancel(fourth)).toBe('SIGTERM')

      first.child.stdin.end('release')
      expect((await first.closed).code).toBe(0)
      const replacement = await launch()
      expect(mask(root, replacement)).toHaveLength(24)

      for (const child of [second, third, replacement]) child.child.stdin.end('release')
      for (const child of [second, third, replacement]) expect((await child.closed).code).toBe(0)

      const bun = join(root, 'bun')
      writeFileSync(bun, '#!/bin/sh\nexit 0\n')
      chmodSync(bun, 0o755)
      const light = start(root, root, [bun, 'run', 'test', 'example.test.ts'], { resources: healthy })
      children.push(light)
      expect((await light.closed).code).toBe(0)

      const records = readFileSync(join(root, 'omp-heavy.timings.jsonl'), 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line))
      for (const child of [first, second, third, replacement]) {
        expect(records.find((record) => record.pid === child.child.pid)).toMatchObject({
          kind: 'heavy',
          cpu_count: 24,
        })
      }
      const lightRecord = records.find((record) => record.pid === light.child.pid)
      expect(lightRecord).toMatchObject({ kind: 'light' })
      expect(lightRecord).not.toHaveProperty('cpu_count')
    } finally {
      await settle(children, root)
    }
  },
  20_000,
)

it.skipIf(process.platform !== 'linux')(
  'keeps a seven-CPU caller mask and unblocks the waiter behind it',
  async () => {
    const root = mkdtempSync(join(tmpdir(), 'omp-heavy-budget-restricted-'))
    const children: Running[] = []
    try {
      const holder = start(root, root, [process.execPath, '-e', holdSlot(0)], { resources: healthy })
      children.push(holder)
      await holder.waitFor('stdout', 'ready ')
      const waiter = start(root, root, [process.execPath, '-e', holdSlot(0)], {
        resources: healthy,
        peer: { pid: 0, cores: 7 },
        ramp: true,
      })
      children.push(waiter)
      await waiter.waitFor('stderr', waiting)
      const next = start(root, root, [process.execPath, '-e', holdSlot(0)], { resources: healthy })
      children.push(next)
      await next.waitFor('stderr', waiting)
      if (!waiter.child.pid) throw new Error('missing waiter PID')
      const status = start(root, root, ['status'], {
        resources: healthy,
        peer: { pid: waiter.child.pid, cores: 7 },
        ramp: true,
      })
      children.push(status)
      expect((await status.closed).code, status.stderr).toBe(0)
      expect(status.stdout).toContain('next: ramp:')
      const path = join(root, 'omp-heavy.lock')
      const job = JSON.parse(readFileSync(path, 'utf8'))
      writeFileSync(path, JSON.stringify({ ...job, started: 0 }))
      await waiter.waitFor('stdout', 'ready ')
      expect(mask(root, waiter)).toEqual([0, 1, 2, 3, 4, 5, 6])
      await next.waitFor('stdout', 'ready ')
      expect(mask(root, next)).toHaveLength(24)
      for (const child of [holder, waiter, next]) child.child.stdin.end('release')
      for (const child of [holder, waiter, next]) expect((await child.closed).code).toBe(0)
    } finally {
      await settle(children, root)
    }
  },
  15_000,
)

it.skipIf(process.platform !== 'linux').each(['binding', 'already binding', 'cancelled', 'replaced'])(
  'withholds a stale preview when the FIFO head is %s during status',
  async (transition) => {
    const root = mkdtempSync(join(tmpdir(), 'omp-heavy-status-transition-'))
    const children: Running[] = []
    // Hold actual tickets and slot locks. Trigger the transition exactly at the
    // affinity lookup, without depending on process scheduling or sleep delays.
    const script = `
import fcntl, json, os, runpy, sys
from pathlib import Path
state = runpy.run_path(sys.argv[1])
runtime = Path(os.environ['XDG_RUNTIME_DIR'])
transition = sys.argv[2]

def hold(path, job):
    fd = os.open(path, os.O_CREAT | os.O_WRONLY, 0o600)
    fcntl.flock(fd, fcntl.LOCK_EX)
    if job:
        os.write(fd, json.dumps(job).encode())

slot, second, *_ = state['SLOT_NAMES']
hold(runtime / slot, {'started': 0, 'cpus': list(range(8))})
ticket = runtime / (state['TICKET_PREFIX'] + '1')
hold(ticket, {'pid': os.getpid(), 'queued': 1})
if transition == 'already binding':
    hold(runtime / second, {})

def sample(pid=0):
    if transition == 'binding':
        hold(runtime / second, {})
    elif transition == 'cancelled':
        ticket.unlink()
    elif transition == 'replaced':
        ticket.rename(runtime / (state['TICKET_PREFIX'] + '2'))
    return 24, 24, 0, set(range(8, 13)), 24

status = state['status']
status.__globals__['resources'] = sample
status(runtime)
`
    try {
      const status = start(root, root, ['-I', '-c', script, wrapper, transition], {}, 'python3')
      children.push(status)
      expect((await status.closed).code, status.stderr).toBe(0)
      expect(status.stdout).toContain('CPU 24 logical, 24.0 idle')
      expect(status.stdout).toContain('next: preview unavailable:')
      expect(status.stdout).toMatch(/^WAIT #1 .*preview unavailable:/m)
    } finally {
      await settle(children, root)
    }
  },
)

it.skipIf(process.platform !== 'linux')(
  'waits for a timed legacy holder without a CPU assignment to drain',
  async () => {
    const root = mkdtempSync(join(tmpdir(), 'omp-heavy-budget-legacy-'))
    const children: Running[] = []
    try {
      const legacy = start(
        root,
        root,
        [
          '-c',
          "import fcntl, json, os, sys\nfd = os.open(sys.argv[1], os.O_RDWR | os.O_CREAT, 0o600)\nfcntl.flock(fd, fcntl.LOCK_EX)\nos.write(fd, json.dumps({'started': 0}).encode())\nprint('holding', flush=True)\nsys.stdin.read()",
          join(root, 'omp-heavy.lock'),
        ],
        {},
        'python3',
      )
      children.push(legacy)
      await legacy.waitFor('stdout', 'holding\n')
      const next = start(root, root, [process.execPath, '-e', holdSlot(0)], { resources: healthy })
      children.push(next)
      await next.waitFor('stderr', waiting)
      expect(next.stdout).toBe('')
      legacy.child.stdin.end()
      expect((await legacy.closed).code).toBe(0)
      await next.waitFor('stdout', 'ready ')
      expect(mask(root, next)).toHaveLength(24)
      next.child.stdin.end('release')
      expect((await next.closed).code).toBe(0)
    } finally {
      await settle(children, root)
    }
  },
  15_000,
)

it.skipIf(process.platform !== 'linux')(
  'admits after handover even when no CPUs are idle',
  async () => {
    const root = mkdtempSync(join(tmpdir(), 'omp-heavy-handover-'))
    const children: Running[] = []
    try {
      const holder = start(root, root, [process.execPath, '-e', holdSlot(0)], { resources: healthy })
      children.push(holder)
      await holder.waitFor('stdout', 'ready ')
      const next = start(root, root, [process.execPath, '-e', holdSlot(0)], {
        resources: [20, 0, 0, 24],
      })
      children.push(next)
      await next.waitFor('stderr', waiting)
      holder.child.stdin.end('release')
      expect((await holder.closed).code).toBe(0)
      await next.waitFor('stdout', 'ready ')
      expect(mask(root, next)).toHaveLength(24)
      next.child.stdin.end('release')
      expect((await next.closed).code).toBe(0)
    } finally {
      await settle(children, root)
    }
  },
  15_000,
)

it.skipIf(process.platform !== 'linux')(
  'makes even a sole job wait for the memory reserve and low pressure',
  async () => {
    // Without history: 4 GiB up to five CPUs, then 768 MiB per CPU, at most 10 GiB.
    for (const [resources, admitted] of [
      [[10.99, 0, 0, 1], false],
      [[11, 0, 0, 1], true],
      [[12.24, 0, 0, 7], false],
      [[12.25, 0, 0, 7], true],
      [[16.99, 0, 0, 24], false],
      [[17, 0, 0.99, 24], true],
      [[17, 0, 1, 24], false],
    ] as [Resources, boolean][]) {
      const root = mkdtempSync(join(tmpdir(), 'omp-heavy-budget-pressure-'))
      const children: Running[] = []
      try {
        const child = start(root, root, [process.execPath, '-e', holdSlot(0)], { resources })
        children.push(child)
        if (!admitted) {
          await child.waitFor('stderr', waiting)
          expect(child.stdout, JSON.stringify(resources)).toBe('')
          expect(await cancel(child)).toBe('SIGTERM')
          continue
        }
        await child.waitFor('stdout', 'ready ')
        expect(child.stderr, JSON.stringify(resources)).toBe('')
        expect(mask(root, child)).toHaveLength(resources[3])
        child.child.stdin.end('release')
        expect((await child.closed).code).toBe(0)
      } finally {
        await settle(children, root)
      }
    }
  },
  20_000,
)
