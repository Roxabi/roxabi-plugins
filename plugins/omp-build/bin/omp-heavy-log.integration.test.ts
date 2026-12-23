import {
  closeSync,
  ftruncateSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  statSync,
  writeFileSync,
  writeSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { cancel, holdSlot, oneSlot, type Running, settle, start, threeSlots, waiting } from './omp-heavy-test-fixture'

const limit = 5_000_000
const journal = (root: string) => join(root, 'omp-heavy.timings.jsonl')
const archive = (root: string) => `${journal(root)}.1`

// A sparse file exercises the real byte threshold without writing a 5 MB fixture.
function seed(path: string, size: number, marker: string) {
  const fd = openSync(path, 'w', 0o600)
  try {
    writeSync(fd, marker, 0, 'utf8')
    ftruncateSync(fd, size)
    writeSync(fd, '\n', size - 1, 'utf8')
  } finally {
    closeSync(fd)
  }
}

function prefix(path: string, length: number) {
  const fd = openSync(path, 'r')
  try {
    const buffer = Buffer.alloc(length)
    readSync(fd, buffer, 0, length, 0)
    return buffer.toString()
  } finally {
    closeSync(fd)
  }
}

function events(path: string) {
  const content = readFileSync(path, 'utf8')
  expect(content.endsWith('\n')).toBe(true)
  return content
    .trimEnd()
    .split('\n')
    .map((line) => JSON.parse(line))
}

it.skipIf(process.platform !== 'linux')(
  'records wait reasons, cancellation phases, admission and command usage',
  async () => {
    const root = mkdtempSync(join(tmpdir(), 'omp-heavy-usage-'))
    const children: Running[] = []
    try {
      const holder = start(root, root, [process.execPath, '-e', holdSlot(0)], oneSlot)
      children.push(holder)
      await holder.waitFor('stdout', 'ready ')
      const waiter = start(root, root, [process.execPath, '-e', holdSlot(0)], { ...oneSlot, signalReady: true })
      children.push(waiter)
      await waiter.waitFor('stderr', waiting)
      await waiter.waitFor('stderr', 'signal-ready\n')
      expect(await cancel(waiter)).toBe('SIGTERM')

      expect(await cancel(holder)).toBe('SIGTERM')
      const bun = join(root, 'bun')
      writeFileSync(bun, '#!/bin/sh\nexit 0\n', { mode: 0o755 })
      const light = start(root, root, [bun, 'run', 'test', 'example.test.ts'], {})
      children.push(light)
      expect((await light.closed).code).toBe(0)

      const records = events(journal(root))
      const cancelled = records.find((record) => record.pid === waiter.child.pid)
      expect(cancelled).toMatchObject({
        cancel: { phase: 'waiting', signal: 'SIGTERM', sender: expect.any(String) },
        wait_reasons: { registration: expect.any(Number), ram: expect.any(Number) },
      })
      const reasonMs = Object.values(cancelled.wait_reasons as Record<string, number>).reduce((sum, ms) => sum + ms, 0)
      expect(Math.abs(reasonMs - cancelled.wait_ms)).toBeLessThan(300)

      const heavy = records.find((record) => record.pid === holder.child.pid)
      expect(heavy).toMatchObject({
        admission: { available_gib: 10, memory_pressure: 0, idle_cpus: 1, active: 0 },
        cpu_count: 1,
        estimate: { peak_mib: 4096, source: 'default', samples: 0, growth_mib: 0, required_mib: 10240 },
        wait_reasons: { registration: expect.any(Number) },
        cancel: { phase: 'running', signal: 'SIGTERM' },
        cpu_ms: expect.any(Number),
        max_rss_mib: expect.any(Number),
        peak_anon_mib: expect.any(Number),
        min_mem_available_gib: expect.any(Number),
      })
      const lightRecord = records.find((record) => record.pid === light.child.pid)
      expect(lightRecord).toMatchObject({
        kind: 'light',
        cpu_ms: expect.any(Number),
        max_rss_mib: expect.any(Number),
        peak_anon_mib: expect.any(Number),
        min_mem_available_gib: expect.any(Number),
      })
      expect(lightRecord).not.toHaveProperty('admission')
      expect(lightRecord).not.toHaveProperty('wait_reasons')
    } finally {
      await settle(children, root)
    }
  },
  15_000,
)

it.skipIf(process.platform !== 'linux')('appends below the limit without replacing the archive', async () => {
  const root = mkdtempSync(join(tmpdir(), 'omp-heavy-log-'))
  const children: Running[] = []
  try {
    seed(journal(root), limit - 4096, 'existing journal')
    writeFileSync(archive(root), 'previous archive\n', { mode: 0o600 })
    const child = start(root, root, [process.execPath, '-e', 'process.exit(0)'], {})
    children.push(child)
    expect((await child.closed).code).toBe(0)
    expect(statSync(journal(root)).size).toBeGreaterThan(limit - 4096)
    expect(statSync(journal(root)).size).toBeLessThanOrEqual(limit)
    expect(prefix(journal(root), 'existing journal'.length)).toBe('existing journal')
    const fd = openSync(journal(root), 'r')
    try {
      const appended = Buffer.alloc(statSync(journal(root)).size - (limit - 4096))
      readSync(fd, appended, 0, appended.length, limit - 4096)
      expect(appended.toString().endsWith('\n')).toBe(true)
      expect(JSON.parse(appended.toString())).toMatchObject({ pid: child.child.pid, exit_code: 0 })
    } finally {
      closeSync(fd)
    }
    expect(readFileSync(archive(root), 'utf8')).toBe('previous archive\n')
  } finally {
    await settle(children, root)
  }
})

it.skipIf(process.platform !== 'linux')(
  'rotates before append, replaces the prior archive and keeps files private',
  async () => {
    const root = mkdtempSync(join(tmpdir(), 'omp-heavy-log-'))
    const children: Running[] = []
    try {
      writeFileSync(archive(root), 'obsolete archive\n', { mode: 0o600 })
      for (const marker of ['first journal', 'second journal']) {
        seed(journal(root), limit - 1, marker)
        const child = start(root, root, [process.execPath, '-e', 'process.exit(0)'], {})
        children.push(child)
        expect((await child.closed).code).toBe(0)
        expect(statSync(archive(root)).size).toBe(limit - 1)
        expect(prefix(archive(root), marker.length)).toBe(marker)
        expect(events(journal(root))).toMatchObject([{ pid: child.child.pid, exit_code: 0 }])
        expect(statSync(journal(root)).mode & 0o777).toBe(0o600)
        expect(statSync(archive(root)).mode & 0o777).toBe(0o600)
      }
    } finally {
      await settle(children, root)
    }
  },
)

it.skipIf(process.platform !== 'linux')(
  'isolates rotation from a legacy writer that finishes after upgrade',
  async () => {
    const root = mkdtempSync(join(tmpdir(), 'omp-heavy-log-upgrade-'))
    const children: Running[] = []
    const legacy = join(root, 'omp-heavy.jsonl')
    const writer = openSync(legacy, 'a', 0o600)
    try {
      writeSync(writer, '{"old":1}\n')
      seed(journal(root), limit, 'full journal')
      const child = start(root, root, [process.execPath, '-e', 'process.exit(0)'], {})
      children.push(child)
      expect((await child.closed).code).toBe(0)
      writeSync(writer, '{"old":2}\n')
      expect(events(legacy)).toEqual([{ old: 1 }, { old: 2 }])
      expect(statSync(archive(root)).size).toBe(limit)
      expect(prefix(archive(root), 'full journal'.length)).toBe('full journal')
      expect(events(journal(root))).toMatchObject([{ pid: child.child.pid, exit_code: 0 }])
    } finally {
      closeSync(writer)
      await settle(children, root)
    }
  },
)

it.skipIf(process.platform !== 'linux')(
  'records concurrent completions exactly once across rotation',
  async () => {
    const root = mkdtempSync(join(tmpdir(), 'omp-heavy-log-'))
    const children: Running[] = []
    try {
      seed(journal(root), limit - 1, 'old journal')
      for (let index = 0; index < 3; index++) {
        const child = start(root, root, [process.execPath, '-e', holdSlot(0)], threeSlots)
        children.push(child)
      }
      await Promise.all(children.map((child) => child.waitFor('stdout', 'ready ')))
      for (const child of children) child.child.stdin.end('release')
      const results = await Promise.all(children.map((child) => child.closed))
      expect(results.map((result) => result.code)).toEqual([0, 0, 0])
      expect(statSync(archive(root)).size).toBe(limit - 1)
      expect(prefix(archive(root), 'old journal'.length)).toBe('old journal')
      const logged = events(journal(root))
      expect(logged).toHaveLength(children.length)
      expect(logged.map((event) => event.pid).sort()).toEqual(children.map((child) => child.child.pid).sort())
      expect(logged.map((event) => event.exit_code)).toEqual([0, 0, 0])
    } finally {
      await settle(children, root)
    }
  },
  15_000,
)

it.skipIf(process.platform !== 'linux')(
  'preserves successful and failing command statuses when rotation fails',
  async () => {
    const root = mkdtempSync(join(tmpdir(), 'omp-heavy-log-'))
    const children: Running[] = []
    try {
      seed(journal(root), limit - 1, 'retained journal')
      mkdirSync(archive(root))
      for (const code of [0, 37]) {
        const child = start(root, root, [process.execPath, '-e', `process.exit(${code})`], {})
        children.push(child)
        expect((await child.closed).code).toBe(code)
        expect(child.stderr).toContain('omp-heavy: cannot log timings:')
      }
      expect(statSync(journal(root)).size).toBe(limit - 1)
      expect(prefix(journal(root), 'retained journal'.length)).toBe('retained journal')
      expect(statSync(archive(root)).isDirectory()).toBe(true)
    } finally {
      await settle(children, root)
    }
  },
)
