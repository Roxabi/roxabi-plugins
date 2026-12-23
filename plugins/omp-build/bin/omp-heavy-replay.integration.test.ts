import { spawnSync } from 'node:child_process'
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'

const wrapper = join(import.meta.dirname, 'omp-heavy')
const replay = join(import.meta.dirname, 'omp_heavy_replay.py')

function writePrivate(path: string, lines: string[]) {
  writeFileSync(path, lines.length ? `${lines.join('\n')}\n` : '', { mode: 0o600 })
  chmodSync(path, 0o600)
}

function runSimulate(runtime: string) {
  return spawnSync(wrapper, ['simulate'], {
    env: { ...process.env, XDG_RUNTIME_DIR: runtime },
    encoding: 'utf8',
    timeout: 15_000,
  })
}

it.skipIf(process.platform !== 'linux')('reports an empty isolated journal without writing or running anything', () => {
  const runtime = mkdtempSync(join(tmpdir(), 'omp-heavy-replay-empty-'))
  try {
    writeFileSync(join(runtime, 'secret-light'), '#!/bin/sh\necho ran > invoked\n', { mode: 0o700 })
    const before = readdirSync(runtime).sort()
    const result = runSimulate(runtime)
    expect(result.status, result.stderr).toBe(0)
    expect(result.stderr).toBe('')
    expect(readdirSync(runtime).sort()).toEqual(before)
    const report = JSON.parse(result.stdout)
    expect(report.model).toBe(true)
    expect(report.limitations.length).toBeGreaterThan(0)
    expect(report.counts).toEqual({ heavy: 0, ran: 0, failed: 0, cancelled: 0, missing_peak: 0 })
    expect(report.actual.wait_p95_ms).toBeNull()
    expect(report.actual.e2e_p95_ms).toBeNull()
    expect(report.actual.throughput_per_hour).toBeNull()
    expect(report.actual.max_concurrency).toBe(0)
    expect(report.actual.fourth_slots).toBe(0)
    expect(report.adaptive.fourth_slots).toBe(0)
    expect(report.capped.fourth_slots).toBe(0)
    expect(report.adaptive.completed).toBe(0)
    expect(result.stdout).not.toContain('secret-light')
  } finally {
    rmSync(runtime, { recursive: true, force: true })
  }
})

it.skipIf(process.platform !== 'linux')('keeps a cold single run finite and does not invent CPU speedup', () => {
  const runtime = mkdtempSync(join(tmpdir(), 'omp-heavy-replay-cold-'))
  try {
    writePrivate(join(runtime, 'omp-heavy.timings.jsonl'), [
      JSON.stringify({
        pid: 424242,
        repo: 'fixture-repo',
        command: 'vitest',
        kind: 'heavy',
        ended_at: 1700001000,
        wait_ms: 1000,
        run_ms: 2000,
        exit_code: 0,
        admission: { available_gib: 20, memory_pressure: 0, idle_cpus: 8, active: 0 },
      }),
    ])
    const before = readFileSync(join(runtime, 'omp-heavy.timings.jsonl'))
    const result = runSimulate(runtime)
    expect(result.status, result.stderr).toBe(0)
    expect(readFileSync(join(runtime, 'omp-heavy.timings.jsonl'))).toEqual(before)
    const report = JSON.parse(result.stdout)
    expect(report.counts).toEqual({ heavy: 1, ran: 1, failed: 0, cancelled: 0, missing_peak: 1 })
    expect(report.actual).toMatchObject({
      wait_p95_ms: 1000,
      e2e_p95_ms: 3000,
      throughput_per_hour: 1200,
      max_concurrency: 1,
      fourth_slots: 0,
      memory_reserve_risks: 0,
      completed: 1,
    })
    expect(report.adaptive).toMatchObject({ completed: 1, wait_p95_ms: 0, e2e_p95_ms: 2000 })
    expect(report.capped).toEqual(report.adaptive)
    expect(result.stdout).not.toContain('fixture-repo')
    expect(result.stdout).not.toContain('vitest')
    expect(result.stdout).not.toContain('424242')
  } finally {
    rmSync(runtime, { recursive: true, force: true })
  }
})

it.skipIf(process.platform !== 'linux')(
  'compares mixed history as observed facts and keeps the fourth slot capped',
  () => {
    const runtime = mkdtempSync(join(tmpdir(), 'omp-heavy-replay-mixed-'))
    try {
      const archive = JSON.stringify({
        pid: 424242,
        repo: 'fixture-repo',
        command: 'vitest',
        kind: 'heavy',
        cpu_count: 8,
        cpu_ms: 40000,
        peak_anon_mib: 2048,
        ended_at: 1700000200,
        wait_ms: 100000,
        run_ms: 10000,
        exit_code: 0,
        admission: { available_gib: 20, memory_pressure: 0, idle_cpus: 8, active: 0 },
      })
      const current = [
        JSON.stringify({
          pid: 424243,
          repo: 'fixture-repo',
          command: 'vitest',
          kind: 'heavy',
          cpu_count: 8,
          cpu_ms: 20000,
          peak_anon_mib: 1024,
          ended_at: 1700000112,
          wait_ms: 0,
          run_ms: 20000,
          exit_code: 0,
        }),
        JSON.stringify({
          pid: 424244,
          repo: 'fixture-repo',
          command: 'pytest',
          kind: 'heavy',
          cpu_count: 4,
          ended_at: 1700000107,
          wait_ms: 0,
          run_ms: 15000,
          exit_code: 0,
        }),
        JSON.stringify({
          pid: 424245,
          repo: 'fixture-repo',
          command: 'vitest',
          kind: 'heavy',
          ended_at: 1700000138,
          wait_ms: 40000,
          run_ms: 5000,
          exit_code: 1,
          min_mem_available_gib: 5.2,
        }),
        JSON.stringify({
          pid: 424246,
          repo: 'fixture-repo',
          command: 'secret-light',
          kind: 'heavy',
          ended_at: 1700000110,
          wait_ms: 8000,
          run_ms: 0,
          exit_code: -15,
          cancel: { phase: 'waiting', signal: 'SIGTERM' },
        }),
        JSON.stringify({
          pid: 424247,
          repo: 'fixture-repo',
          command: 'secret-light',
          kind: 'light',
          ended_at: 1700000091,
          wait_ms: 0,
          run_ms: 1000,
          exit_code: 0,
        }),
        'not-json',
        '[]',
      ]
      writePrivate(join(runtime, 'omp-heavy.timings.jsonl.1'), [archive])
      writePrivate(join(runtime, 'omp-heavy.timings.jsonl'), current)
      const before = [
        readFileSync(join(runtime, 'omp-heavy.timings.jsonl.1')),
        readFileSync(join(runtime, 'omp-heavy.timings.jsonl')),
      ]
      const result = runSimulate(runtime)
      expect(result.status, result.stderr).toBe(0)
      expect(result.stderr).toBe('')
      expect(readFileSync(join(runtime, 'omp-heavy.timings.jsonl.1'))).toEqual(before[0])
      expect(readFileSync(join(runtime, 'omp-heavy.timings.jsonl'))).toEqual(before[1])
      const report = JSON.parse(result.stdout)
      expect(report.counts).toEqual({ heavy: 5, ran: 4, failed: 2, cancelled: 1, missing_peak: 2 })
      expect(report.actual).toMatchObject({
        wait_p95_ms: 100000,
        e2e_p95_ms: 110000,
        throughput_per_hour: 130.909,
        max_concurrency: 2,
        fourth_slots: 0,
        memory_reserve_risks: 1,
        completed: 4,
        span_ms: 110000,
      })
      expect(report.capped.fourth_slots).toBe(0)
      expect(report.capped.max_concurrency).toBeLessThanOrEqual(3)
      expect(report.adaptive.max_concurrency).toBeLessThanOrEqual(4)
      expect(report.adaptive.completed).toBe(4)
      expect(report.capped.completed).toBe(4)
      expect(result.stdout).not.toContain('fixture-repo')
      expect(result.stdout).not.toContain('secret-light')
      expect(result.stdout).not.toContain('424242')
    } finally {
      rmSync(runtime, { recursive: true, force: true })
    }
  },
)

function model(body: string) {
  const script = `
import json, sys, runpy
sim = runpy.run_path(sys.argv[1])['simulate']
wrapper = runpy.run_path(sys.argv[2])
def job(end, peak=1024, **extra):
    return dict(dict(kind='heavy', repository='a1', repo='example', command='build', cpu_count=24, cpu_ms=20000, peak_anon_mib=peak,
                     run_ms=10000, exit_code=0, wait_ms=0, ended_at=end,
                     admission=dict(active=0, idle_cpus=24, available_gib=48)), **extra)
def replay(rows):
    return sim(rows, wrapper['history'], wrapper['schedule'], set(range(24)), 24, 0)
print(json.dumps(${body}))
`
  const result = spawnSync('python3', ['-I', '-c', script, replay, wrapper], { encoding: 'utf8', timeout: 5000 })
  expect(result.status, result.stderr).toBe(0)
  return JSON.parse(result.stdout)
}

it.skipIf(process.platform !== 'linux')('replays the real policy with learned, cold and CPU-bound bursts', () => {
  const [cold, warm, busy] = model(`[
    replay([job(100)] * 4), replay([job(1 + i * 11) for i in range(5)] + [job(100)] * 4),
    replay([job(1 + i * 11) for i in range(5)] + [job(100, cpu_ms=240000)] * 2)]`)
  expect(cold.adaptive.fourth_slots).toBe(0)
  expect(warm.adaptive).toMatchObject({ max_concurrency: 4, fourth_slots: 1, wait_p95_ms: 0, completed: 9 })
  expect(warm.capped).toMatchObject({ max_concurrency: 3, fourth_slots: 0, wait_p95_ms: 10000, completed: 9 })
  // Two jobs that each need all 24 CPUs share them: both start at once and take twice as long.
  expect(busy.adaptive).toMatchObject({ max_concurrency: 2, wait_p95_ms: 0, e2e_p95_ms: 20000 })
})

it.skipIf(process.platform !== 'linux')('reports a head that can never fit instead of bypassing the reserve', () => {
  for (const admission of ['{}', 'dict(active=0, available_gib=7)']) {
    const { adaptive } = model(`replay([job(2, admission=${admission}), job(3, admission=${admission})])`)
    expect(adaptive).toMatchObject({ unstarted: 2, completed: 0, blocked: expect.stringContaining('RAM') })
  }
})

it.skipIf(process.platform !== 'linux')('learns only from finished, measured jobs', () => {
  const [failed, unknown] = model(`[
    replay([job(i * 30, 9) for i in range(1, 17)] + [job(510, 5132, exit_code=1), job(540, 4401)]),
    replay([job(i * 30, None) for i in range(1, 8)])]`)
  // The failed peak surprises the model once. The next forecast already covers it.
  expect(failed.adaptive).toMatchObject({ completed: 18, underestimated: 1 })
  expect(unknown.counts.missing_peak).toBe(7)
  expect(unknown.adaptive).toMatchObject({ completed: 7, memory_observations: 0 })
})

it.skipIf(process.platform !== 'linux')('stresses peaks recorded with fewer CPUs without changing the forecast', () => {
  const report = model('replay([job(2, 10000, cpu_count=8, admission=dict(active=0, available_gib=20))])')
  expect(report.adaptive.memory_reserve_risks).toBe(0)
  expect(report.stress.memory_reserve_risks).toBe(1)
})
