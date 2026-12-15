import { spawnSync } from 'node:child_process'
import { resolve } from 'node:path'
import { expect, it } from 'vitest'

const usage = resolve(import.meta.dirname, 'omp_heavy_usage.py')

function supervise(scenario: string[]): Record<string, unknown> {
  const script = [
    'import json, os, signal, sys, time',
    'from runpy import run_path',
    "supervise = run_path(sys.argv[1])['supervise']",
    'def read_pids(fd, count):',
    "    data = b''",
    "    while data.count(b'\\n') < count:",
    '        data += os.read(fd, 64)',
    '    return [int(line) for line in data.split()]',
    ...scenario,
  ].join('\n')
  const result = spawnSync('python3', ['-I', '-c', script, usage], { encoding: 'utf8', timeout: 10_000 })
  expect(result.stderr).toBe('')
  return JSON.parse(result.stdout)
}

it.skipIf(process.platform !== 'linux')('counts a sampled worker that outlives the command in max_rss_mib', () => {
  const job = supervise([
    'ready_r, ready_w = os.pipe()',
    'child = os.fork()',
    'if child == 0:',
    '    if os.fork() == 0:',
    "        data = b'x' * (96 << 20)",
    "        os.write(ready_w, b'%d\\n' % os.getpid())",
    '        time.sleep(30)',
    '        os._exit(0)',
    '    time.sleep(1)',
    '    os._exit(3)', // Exits without reaping its worker.
    'worker = read_pids(ready_r, 1)[0]',
    'job = {}',
    'try:',
    '    code = supervise(child, job)',
    'finally:',
    '    os.kill(worker, signal.SIGKILL)',
    'print(json.dumps(dict(job, code=code)))',
  ])
  expect(job.code).toBe(3)
  expect(job.max_rss_mib).toBeGreaterThanOrEqual(96)
  expect(job.peak_anon_mib).toBeGreaterThanOrEqual(96)
})

it.skipIf(process.platform !== 'linux')('returns the exit status without finishing a scan in progress', () => {
  const job = supervise([
    'go_r, go_w = os.pipe()',
    'ready_r, ready_w = os.pipe()',
    'child = os.fork()',
    'if child == 0:',
    '    for _ in range(4):',
    '        if os.fork() == 0:',
    "            os.write(ready_w, b'%d\\n' % os.getpid())",
    '            time.sleep(30)',
    '            os._exit(0)',
    '    os.read(go_r, 1)',
    '    os._exit(7)',
    'os.close(go_r)',
    'workers = read_pids(ready_r, 4)',
    // Each process read is slow; the first one lets the command exit mid-scan.
    'state = supervise.__globals__',
    "read_memory = state['memory_kib']",
    'calls = []',
    'def slow(pid):',
    '    if not calls:',
    "        os.write(go_w, b'x')",
    '    calls.append(pid)',
    '    time.sleep(0.5)',
    '    return read_memory(pid)',
    "state['memory_kib'] = slow",
    'job = {}',
    'started = time.monotonic()',
    'try:',
    '    code = supervise(child, job)',
    'finally:',
    '    for worker in workers:',
    '        os.kill(worker, signal.SIGKILL)',
    'print(json.dumps(dict(job, code=code, elapsed=time.monotonic() - started, reads=len(calls))))',
  ])
  expect(job.code).toBe(7)
  // A finished scan would read all five processes: 2.5 s.
  expect(job.reads).toBe(1)
  expect(job.elapsed).toBeLessThan(1.5)
  expect(job).not.toHaveProperty('peak_anon_mib')
  expect(job).toMatchObject({ cpu_ms: expect.any(Number), max_rss_mib: expect.any(Number) })
})
