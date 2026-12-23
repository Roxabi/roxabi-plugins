import { spawnSync } from 'node:child_process'
import { resolve } from 'node:path'
import { expect, it } from 'vitest'

const usage = resolve(import.meta.dirname, 'omp_heavy_usage.py')

// Runs the wrapper's launch sequence: launch reading, fork, sampler thread, reap.
function supervise(scenario: string[]): Record<string, unknown> {
  const script = [
    'import json, os, signal, sys, time',
    'from runpy import run_path',
    'usage = run_path(sys.argv[1])',
    'def read_pids(fd, count):',
    "    data = b''",
    "    while data.count(b'\\n') < count:",
    '        data += os.read(fd, 64)',
    '    return [int(line) for line in data.split()]',
    'def spawn_worker(ready, size=0):',
    '    if os.fork() == 0:',
    "        data = b'x' * size",
    "        os.write(ready, b'%d\\n' % os.getpid())",
    '        time.sleep(30)',
    '        os._exit(0)',
    'cancel_signals = (signal.SIGINT, signal.SIGTERM, signal.SIGHUP, signal.SIGQUIT)',
    'signal.pthread_sigmask(signal.SIG_BLOCK, (*cancel_signals, signal.SIGCHLD))',
    'signal.signal(signal.SIGCHLD, lambda signum, frame: None)',
    ...scenario,
  ].join('\n')
  const result = spawnSync('python3', ['-I', '-c', script, usage], { encoding: 'utf8', timeout: 10_000 })
  expect(result.stderr).toBe('')
  return JSON.parse(result.stdout)
}

it.skipIf(process.platform !== 'linux')('counts a sampled worker that outlives the command in max_rss_mib', () => {
  const job = supervise([
    'ready_r, ready_w = os.pipe()',
    "peaks = usage['launch_reading']()",
    'child = os.fork()',
    'if child == 0:',
    '    spawn_worker(ready_w, 96 << 20)',
    '    time.sleep(1)',
    '    os._exit(3)', // Exits without reaping its worker.
    'worker = read_pids(ready_r, 1)[0]',
    'job = {}',
    'try:',
    "    code = usage['supervise'](child, job, peaks, usage['sample'](child, peaks), None, cancel_signals, {'reaped': False})",
    'finally:',
    '    os.kill(worker, signal.SIGKILL)',
    'print(json.dumps(dict(job, code=code)))',
  ])
  expect(job.code).toBe(3)
  expect(job.max_rss_mib).toBeGreaterThanOrEqual(96)
  expect(job.peak_anon_mib).toBeGreaterThanOrEqual(96)
  expect(job.min_mem_available_gib).toEqual(expect.any(Number))
})

it.skipIf(process.platform !== 'linux')(
  'returns as soon as the command exits mid-scan and keeps the peaks already read',
  () => {
    const job = supervise([
      'go_r, go_w = os.pipe()',
      'ready_r, ready_w = os.pipe()',
      "peaks = usage['launch_reading']()",
      'child = os.fork()',
      'if child == 0:',
      '    spawn_worker(ready_w)',
      '    spawn_worker(ready_w, 96 << 20)',
      '    spawn_worker(ready_w)',
      '    os.read(go_r, 1)',
      '    os._exit(7)',
      'os.close(go_r)',
      'workers = read_pids(ready_r, 3)',
      // Reading the large worker lets the command exit, then stalls the rest of the scan.
      "state = usage['scan'].__globals__",
      "read_memory = state['memory_kib']",
      'triggered = []',
      'def slow(pid):',
      '    if triggered:',
      '        time.sleep(1)',
      '    reading = read_memory(pid)',
      '    if reading[1] >= 96 << 10 and not triggered:',
      '        triggered.append(time.monotonic())',
      "        os.write(go_w, b'x')",
      '    return reading',
      "state['memory_kib'] = slow",
      'job = {}',
      'try:',
      "    code = usage['supervise'](child, job, peaks, usage['sample'](child, peaks), None, cancel_signals, {'reaped': False})",
      '    returned = time.monotonic()',
      'finally:',
      '    for worker in workers:',
      '        os.kill(worker, signal.SIGKILL)',
      'print(json.dumps(dict(job, code=code, after_exit=returned - triggered[0])))',
    ])
    expect(job.code).toBe(7)
    // Finishing the stalled scan first would take a second.
    expect(job.after_exit).toBeLessThan(0.5)
    expect(job.max_rss_mib).toBeGreaterThanOrEqual(96)
    expect(job).toMatchObject({
      cpu_ms: expect.any(Number),
      peak_anon_mib: expect.any(Number),
      min_mem_available_gib: expect.any(Number),
    })
  },
)

it.skipIf(process.platform !== 'linux')('measures all the processes of a command that lasts one second', () => {
  const job = supervise([
    'ready_r, ready_w = os.pipe()',
    "peaks = usage['launch_reading']()",
    'child = os.fork()',
    'if child == 0:',
    '    time.sleep(0.1)',
    '    for _ in range(3):',
    '        spawn_worker(ready_w, 48 << 20)',
    '    time.sleep(1)',
    '    os._exit(0)',
    'job = {}',
    'try:',
    "    code = usage['supervise'](child, job, peaks, usage['sample'](child, peaks), None, cancel_signals, {'reaped': False})",
    'finally:',
    '    for worker in read_pids(ready_r, 3):',
    '        os.kill(worker, signal.SIGKILL)',
    'print(json.dumps(dict(job, code=code)))',
  ])
  expect(job.code).toBe(0)
  expect(job.peak_anon_mib).toBeGreaterThanOrEqual(144)
})
