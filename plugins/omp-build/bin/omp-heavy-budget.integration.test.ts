import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { holdSlot, type Resources, type Running, settle, start, waiting, wrapper } from './omp-heavy-test-fixture'

const healthy: Resources = [20, 0, 0, 24]

function mask(root: string, holder: Running): number[] {
  const slot = /ready (omp-heavy\.lock(?:\.\d+)?)\n/.exec(holder.stdout)?.[1]
  expect(slot).toBeDefined()
  const cpus = JSON.parse(readFileSync(join(root, slot as string), 'utf8')).cpus
  expect(Array.isArray(cpus)).toBe(true)
  expect(cpus.every((cpu: unknown) => Number.isInteger(cpu) && Number(cpu) >= 0 && Number(cpu) < 24)).toBe(true)
  expect(new Set(cpus).size).toBe(cpus.length)
  return cpus
}

it.skipIf(process.platform !== 'linux')(
  'shares 24 CPUs without overlap, reuses released CPUs and reports the budgets',
  async () => {
    const root = mkdtempSync(join(tmpdir(), 'omp-heavy-budget-'))
    const children: Running[] = []
    const launch = async () => {
      const child = start(root, root, [process.execPath, '-e', holdSlot(0)], { resources: healthy })
      children.push(child)
      await child.waitFor('stdout', 'ready ')
      return child
    }
    const status = async () => {
      const child = start(root, root, ['status'], { resources: healthy })
      children.push(child)
      expect((await child.closed).code).toBe(0)
      return child.stdout
    }
    try {
      const first = await launch()
      const firstMask = mask(root, first)
      expect(firstMask).toHaveLength(12)
      const firstStatus = await status()
      expect(firstStatus).toMatch(/^RUN .*\bcpus=12\b/m)
      expect(firstStatus).toMatch(/next: ready[^\n]*\bcpus=8\b/i)

      const second = await launch()
      const secondMask = mask(root, second)
      const third = await launch()
      const thirdMask = mask(root, third)
      expect(secondMask).toHaveLength(8)
      expect(thirdMask).toHaveLength(4)
      expect(new Set([...firstMask, ...secondMask, ...thirdMask]).size).toBe(24)
      const fullStatus = await status()
      for (const count of [12, 8, 4]) expect(fullStatus).toMatch(new RegExp(`^RUN .*\\bcpus=${count}\\b`, 'm'))

      first.child.stdin.end('release')
      expect((await first.closed).code).toBe(0)
      const replacement = await launch()
      const replacementMask = mask(root, replacement)
      expect(new Set(replacementMask)).toEqual(new Set(firstMask))
      expect(mask(root, second)).toEqual(secondMask)
      expect(mask(root, third)).toEqual(thirdMask)
      expect(new Set([...replacementMask, ...secondMask, ...thirdMask]).size).toBe(24)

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
      for (const [child, count] of [
        [first, 12],
        [second, 8],
        [third, 4],
        [replacement, 12],
      ] as const) {
        expect(records.find((record) => record.pid === child.child.pid)).toMatchObject({
          kind: 'heavy',
          cpu_count: count,
        })
      }
      const lightRecord = records.find((record) => record.pid === light.child.pid)
      expect(lightRecord).toMatchObject({ kind: 'light' })
      expect(lightRecord).not.toHaveProperty('cpu_count')
    } finally {
      await settle(children, root)
    }
  },
  15_000,
)

it.skipIf(process.platform !== 'linux')(
  'does not overlap a holder when the waiter is restricted to already assigned CPUs',
  async () => {
    const root = mkdtempSync(join(tmpdir(), 'omp-heavy-budget-restricted-'))
    const children: Running[] = []
    const restricted: Resources = [20, 0, 0, 8]
    try {
      const holder = start(root, root, [process.execPath, '-e', holdSlot(0)], { resources: healthy })
      children.push(holder)
      await holder.waitFor('stdout', 'ready ')
      const waiter = start(root, root, [process.execPath, '-e', holdSlot(0)], { resources: restricted })
      children.push(waiter)
      await waiter.waitFor('stderr', waiting)
      if (!waiter.child.pid) throw new Error('missing waiter PID')
      const status = start(root, root, ['status'], {
        resources: healthy,
        peer: { pid: waiter.child.pid, cores: restricted[3] },
      })
      children.push(status)
      expect((await status.closed).code).toBe(0)
      expect(status.stdout).toContain('next: CPU: all allowed CPUs assigned')
      expect(status.stdout).toMatch(/^WAIT #1 .*CPU: all allowed CPUs assigned$/m)
      expect(waiter.stdout).toBe('')
      holder.child.stdin.end('release')
      expect((await holder.closed).code).toBe(0)
      await waiter.waitFor('stdout', 'ready ')
      const granted = mask(root, waiter)
      expect(granted).toHaveLength(4)
      expect(granted.every((cpu) => cpu < restricted[3])).toBe(true)
      waiter.child.stdin.end('release')
      expect((await waiter.closed).code).toBe(0)
    } finally {
      await settle(children, root)
    }
  },
  15_000,
)

it.skipIf(process.platform !== 'linux').each(['binding', 'already binding', 'cancelled', 'replaced'])(
  'withholds a stale CPU preview when the FIFO head is %s during status',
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

slot, second, _ = state['SLOT_NAMES']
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
    return 24, 0, 0, set(range(8, 13))

status = state['status']
status.__globals__['resources'] = sample
status(runtime)
`
    try {
      const status = start(root, root, ['-I', '-c', script, wrapper, transition], {}, 'python3')
      children.push(status)
      expect((await status.closed).code, status.stderr).toBe(0)
      expect(status.stdout).toContain('CPU ? logical')
      expect(status.stdout).toContain('next: preview unavailable:')
      expect(status.stdout).toMatch(/^WAIT #1 .*preview unavailable:/m)
      expect(status.stdout).not.toContain('CPU limit: need 8 logical CPUs')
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
      expect(mask(root, next)).toHaveLength(12)
      next.child.stdin.end('release')
      expect((await next.closed).code).toBe(0)
    } finally {
      await settle(children, root)
    }
  },
  15_000,
)

it.skipIf(process.platform !== 'linux')(
  'downsizes the first grant under shared pressure while keeping a one-CPU minimum',
  async () => {
    for (const [resources, count] of [
      [[20, 0, 0, 7], 7],
      [[11.99, 0, 0, 24], 6],
      [[20, 20, 0, 24], 6],
      [[20, 0, 1, 24], 6],
      [[1, 0, 0, 1], 1],
    ] as [Resources, number][]) {
      const root = mkdtempSync(join(tmpdir(), 'omp-heavy-budget-pressure-'))
      const children: Running[] = []
      try {
        const child = start(root, root, [process.execPath, '-e', holdSlot(0)], { resources })
        children.push(child)
        await child.waitFor('stdout', 'ready ')
        const cpus = mask(root, child)
        expect(cpus).toHaveLength(count)
        expect(cpus.every((cpu) => cpu < resources[3])).toBe(true)
        child.child.stdin.end('release')
        expect((await child.closed).code).toBe(0)
      } finally {
        await settle(children, root)
      }
    }
  },
  15_000,
)
