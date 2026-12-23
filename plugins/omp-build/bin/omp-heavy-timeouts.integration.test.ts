import { spawnSync } from 'node:child_process'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import {
  holdSlot,
  oneSlot,
  quietWrapper,
  type Running,
  settle,
  start,
  waiting,
  wrapper,
} from './omp-heavy-test-fixture'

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
          "process.on('SIGTERM', () => console.log('term')); console.log('ready'); setInterval(() => {}, 1000)",
        ],
        oneSlot,
      )
      children.push(child)
      await child.waitFor('stdout', 'ready\n')
      await child.waitFor('stdout', 'term\n')
      if (child.child.pid === undefined) throw new Error('missing supervisor PID')
      process.kill(child.child.pid, 'SIGTERM')
      expect((await child.closed).code).toBe(124)
      expect(events(root).at(-1).cancel).toEqual({ phase: 'running', signal: 'SIGKILL', reason: 'exec_timeout' })
    } finally {
      await settle(children, root)
    }
  },
  10_000,
)

it.skipIf(process.platform !== 'linux')(
  'preserves a normal exit after the timeout signal',
  async () => {
    const root = mkdtempSync(join(tmpdir(), 'omp-heavy-exit-'))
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
          "process.on('SIGTERM', () => process.exit(23)); console.log('ready'); setInterval(() => {}, 1000)",
        ],
        oneSlot,
      )
      children.push(child)
      await child.waitFor('stdout', 'ready\n')
      expect((await child.closed).code).toBe(23)
      expect(events(root).at(-1).cancel).toBeUndefined()
    } finally {
      await settle(children, root)
    }
  },
  10_000,
)

it.skipIf(process.platform !== 'linux')(
  'survives stop and continue while supervising',
  async () => {
    const root = mkdtempSync(join(tmpdir(), 'omp-heavy-stop-'))
    const children: Running[] = []
    try {
      const child = start(root, root, ['--exec-timeout', '5', process.execPath, '-e', holdSlot(23)], oneSlot)
      children.push(child)
      await child.waitFor('stdout', 'ready omp-heavy.lock\n')
      if (child.child.pid === undefined) throw new Error('missing supervisor PID')
      process.kill(child.child.pid, 'SIGSTOP')
      process.kill(child.child.pid, 'SIGCONT')
      child.child.stdin.end('release\n')
      expect((await child.closed).code).toBe(23)
      expect(events(root).at(-1).cancel).toBeUndefined()
    } finally {
      await settle(children, root)
    }
  },
  10_000,
)

it.skipIf(process.platform !== 'linux')('expires during the admission decision without launching', () => {
  const root = mkdtempSync(join(tmpdir(), 'omp-heavy-decision-'))
  try {
    const script = [
      'import runpy, sys, time',
      "main = runpy.run_path(sys.argv[1])['main']",
      "main.__globals__['resources'] = lambda: (20, 16, 0, {0}, 16)",
      "schedule = main.__globals__['schedule']",
      "decide = schedule['decide']",
      'def slow(*args): result = decide(*args); time.sleep(0.1); return result',
      "schedule['decide'] = slow",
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

it.skipIf(process.platform !== 'linux')(
  'preserves natural exits and external cancellation under a deadline',
  async () => {
    const root = mkdtempSync(join(tmpdir(), 'omp-heavy-external-'))
    const children: Running[] = []
    try {
      const natural = start(root, root, ['--exec-timeout', '2', process.execPath, '-e', 'process.exit(23)'], oneSlot)
      children.push(natural)
      expect((await natural.closed).code).toBe(23)
      expect(events(root).at(-1).cancel).toBeUndefined()
      const child = start(root, root, ['--exec-timeout', '5', process.execPath, '-e', holdSlot(0)], oneSlot)
      children.push(child)
      await child.waitFor('stdout', 'ready omp-heavy.lock\n')
      if (child.child.pid === undefined) throw new Error('missing supervisor PID')
      process.kill(child.child.pid, 'SIGTERM')
      expect((await child.closed).signal).toBe('SIGTERM')
      expect(events(root).at(-1).cancel).toEqual({ phase: 'running', signal: 'SIGTERM' })
      // External SIGTERM before expiry must not disable SIGKILL escalation on a stubborn child.
      const stubborn = start(
        root,
        root,
        [
          '--exec-timeout',
          '0.35',
          process.execPath,
          '-e',
          "process.on('SIGTERM', () => {}); console.log('ready'); process.stdin.resume()",
        ],
        oneSlot,
      )
      children.push(stubborn)
      await stubborn.waitFor('stdout', 'ready\n')
      if (stubborn.child.pid === undefined) throw new Error('missing stubborn supervisor PID')
      process.kill(stubborn.child.pid, 'SIGTERM')
      expect((await stubborn.closed).code).toBe(124)
      expect(events(root).at(-1).cancel).toEqual({ phase: 'running', signal: 'SIGKILL', reason: 'exec_timeout' })
      // An ignored non-SIGTERM signal (SIGHUP) before expiry must not mask a real SIGTERM timeout.
      const sighupChild = start(
        root,
        root,
        [
          '--exec-timeout',
          '0.35',
          process.execPath,
          '-e',
          "process.on('SIGHUP', () => {}); console.log('ready'); process.stdin.resume()",
        ],
        oneSlot,
      )
      children.push(sighupChild)
      await sighupChild.waitFor('stdout', 'ready\n')
      if (sighupChild.child.pid === undefined) throw new Error('missing sighup supervisor PID')
      process.kill(sighupChild.child.pid, 'SIGHUP')
      expect((await sighupChild.closed).code).toBe(124)
      expect(events(root).at(-1).cancel).toEqual({ phase: 'running', signal: 'SIGTERM', reason: 'exec_timeout' })
      // A handled first SIGTERM that restores the default disposition must not mask a later deadline SIGTERM.
      const oneshot = start(
        root,
        root,
        [
          '--exec-timeout',
          '0.35',
          process.execPath,
          '-e',
          "process.once('SIGTERM', () => console.log('handled')); console.log('ready'); process.stdin.resume()",
        ],
        oneSlot,
      )
      children.push(oneshot)
      await oneshot.waitFor('stdout', 'ready\n')
      if (oneshot.child.pid === undefined) throw new Error('missing oneshot supervisor PID')
      process.kill(oneshot.child.pid, 'SIGTERM')
      await oneshot.waitFor('stdout', 'handled\n')
      expect((await oneshot.closed).code).toBe(124)
      expect(events(root).at(-1).cancel).toEqual({ phase: 'running', signal: 'SIGKILL', reason: 'exec_timeout' })
      // External SIGKILL during the 2s SIGTERM grace period must not be attributed to exec_timeout.
      const killedInGrace = start(
        root,
        root,
        [
          '--exec-timeout',
          '0.15',
          process.execPath,
          '-e',
          "console.log('pid=' + process.pid); process.on('SIGTERM', () => console.log('got-term')); process.stdin.resume()",
        ],
        oneSlot,
      )
      children.push(killedInGrace)
      await killedInGrace.waitFor('stdout', 'got-term\n')
      const childPid = Number(killedInGrace.stdout.match(/pid=(\d+)/)?.[1])
      process.kill(childPid, 'SIGKILL')
      expect((await killedInGrace.closed).signal).toBe('SIGKILL')
      expect(events(root).at(-1).cancel).toEqual({ phase: 'running', signal: 'SIGKILL' })
      // Duplicate SIGTERM to the wrapper during the 2s timeout grace must not send a second SIGTERM;
      // escalation proceeds to SIGKILL after the grace period.
      const graceOnce = start(
        root,
        root,
        [
          '--exec-timeout',
          '0.15',
          process.execPath,
          '-e',
          "process.once('SIGTERM', () => console.log('grace-term')); process.stdin.resume()",
        ],
        oneSlot,
      )
      children.push(graceOnce)
      await graceOnce.waitFor('stdout', 'grace-term\n')
      if (graceOnce.child.pid === undefined) throw new Error('missing graceOnce supervisor PID')
      process.kill(graceOnce.child.pid, 'SIGTERM')
      expect((await graceOnce.closed).code).toBe(124)
      expect(events(root).at(-1).cancel).toEqual({ phase: 'running', signal: 'SIGKILL', reason: 'exec_timeout' })

      // A child stopped when an external SIGTERM arrives and resumed after deadline (before SIGKILL)
      // dies from the external SIGTERM, not a coalesced timeout SIGTERM.
      const pause = (ms: number) => {
        const { promise, resolve } = Promise.withResolvers<void>()
        setTimeout(resolve, ms)
        return promise
      }
      const stoppedTerm = start(
        root,
        root,
        [
          '--exec-timeout',
          '0.15',
          process.execPath,
          '-e',
          "console.log('pid=' + process.pid + ' ready'); process.stdin.resume()",
        ],
        oneSlot,
      )
      children.push(stoppedTerm)
      await stoppedTerm.waitFor('stdout', ' ready\n')
      const stoppedChildPid = Number(stoppedTerm.stdout.match(/pid=(\d+)/)?.[1])
      process.kill(stoppedChildPid, 'SIGSTOP')
      if (stoppedTerm.child.pid === undefined) throw new Error('missing stoppedTerm supervisor PID')
      process.kill(stoppedTerm.child.pid, 'SIGTERM')
      await pause(250)
      process.kill(stoppedChildPid, 'SIGCONT')
      const stoppedExit = await stoppedTerm.closed
      expect(stoppedExit.signal).toBe('SIGTERM')
      expect(events(root).at(-1).cancel?.reason).toBeUndefined()

      // Escalating to SIGKILL against a child that already died from the timeout's SIGTERM
      // between reap() and send(SIGKILL) must still report 124 + exec_timeout: SIGTERM.
      const raceScript = [
        'import os, runpy, signal, sys',
        'orig_kill = os.kill',
        'orig_wait4 = os.wait4',
        'killed = [False]',
        'def patched_kill(pid, sig):',
        '  if sig == signal.SIGKILL:',
        '    killed[0] = True',
        '  return orig_kill(pid, sig)',
        'def patched_wait4(pid, opts):',
        '  p, st, r = orig_wait4(pid, opts)',
        '  if p and killed[0] and os.WIFSIGNALED(st) and os.WTERMSIG(st) == signal.SIGKILL:',
        '    return p, signal.SIGTERM, r',
        '  return p, st, r',
        'os.kill = patched_kill',
        'os.wait4 = patched_wait4',
        'sys.argv = [sys.argv[1], "--exec-timeout", "0.15", sys.argv[2], "-e", "process.on(\\"SIGTERM\\", () => {}); setInterval(() => {}, 1000)"]',
        'try:',
        '  runpy.run_path(sys.argv[0], run_name="__main__")',
        'except SystemExit as exc:',
        '  sys.exit(exc.code)',
      ].join('\n')
      const raceRes = spawnSync('python3', ['-I', '-c', raceScript, quietWrapper(root), process.execPath], {
        env: { ...process.env, XDG_RUNTIME_DIR: root },
        encoding: 'utf8',
      })
      expect(raceRes.status).toBe(124)
      expect(events(root).at(-1).cancel).toEqual({ phase: 'running', signal: 'SIGTERM', reason: 'exec_timeout' })
    } finally {
      await settle(children, root)
    }
  },
  15_000,
)

it.skipIf(process.platform !== 'linux')(
  'keeps the slot until the journal is written and default signals across handoff',
  () => {
    const root = mkdtempSync(join(tmpdir(), 'omp-heavy-handoff-'))
    try {
      // 1. SIGTERM arriving right after acquire() returns must release the acquired slot, but only
      // after logging: the next waiter must see this measurement before it is admitted.
      const handoffScript = [
        'import os, runpy, signal, sys',
        "main = runpy.run_path(sys.argv[1])['main']",
        "main.__globals__['resources'] = lambda: (20, 16, 0, {0}, 16)",
        'orig_acquire = main.__globals__["acquire"]',
        'orig_append = main.__globals__["append_timing"]',
        'def wrapped_acquire(runtime, job, wait_timeout, *, urgent):',
        '    slot = orig_acquire(runtime, job, wait_timeout, urgent=urgent)',
        '    os.kill(os.getpid(), signal.SIGTERM)',
        '    return slot',
        'def checked_append(runtime, line):',
        '    import fcntl',
        '    fd = os.open(runtime / "omp-heavy.lock", os.O_RDONLY)',
        '    try:',
        '        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)',
        '    except BlockingIOError:',
        '        return orig_append(runtime, line)',
        '    finally:',
        '        os.close(fd)',
        "    raise AssertionError('slot released before the journal write')",
        'main.__globals__["acquire"] = wrapped_acquire',
        'main.__globals__["append_timing"] = checked_append',
        "sys.argv = [sys.argv[1], sys.argv[2], '-e', \"process.stdout.write('unexpected')\"]",
        'sys.exit(main())',
      ].join('\n')
      const r1 = spawnSync('python3', ['-I', '-c', handoffScript, wrapper, process.execPath], {
        env: { ...process.env, XDG_RUNTIME_DIR: root },
        encoding: 'utf8',
      })
      expect(r1.signal).toBe('SIGTERM')
      expect(r1.stdout).toBe('')
      expect(events(root)[0].cancel).toMatchObject({ phase: 'waiting', signal: 'SIGTERM' })
      expect(spawnSync('flock', ['-n', join(root, 'omp-heavy.lock'), 'true'], { timeout: 5000 }).status).toBe(0)
      // 2. SIGTERM during journal write after a completed heavy command must not raise an uncaught Cancelled traceback.
      const journalScript = [
        'import os, runpy, signal, sys',
        "main = runpy.run_path(sys.argv[1])['main']",
        "main.__globals__['resources'] = lambda: (20, 16, 0, {0}, 16)",
        'orig_append = main.__globals__["append_timing"]',
        'def wrapped_append(runtime, line):',
        '    os.kill(os.getpid(), signal.SIGTERM)',
        '    return orig_append(runtime, line)',
        'main.__globals__["append_timing"] = wrapped_append',
        "sys.argv = [sys.argv[1], sys.argv[2], '-e', 'process.exit(0)']",
        'sys.exit(main())',
      ].join('\n')
      const r2 = spawnSync('python3', ['-I', '-c', journalScript, wrapper, process.execPath], {
        env: { ...process.env, XDG_RUNTIME_DIR: root },
        encoding: 'utf8',
      })
      expect(r2.stderr).not.toContain('Traceback')
      expect(r2.stderr).not.toContain('Cancelled')
      expect(events(root).at(-1).exit_code).toBe(0)
      // 3. SIGINT during journal write must not escape as a Python KeyboardInterrupt traceback.
      const beforeSigint = events(root).length
      const sigintScript = journalScript.replace('signal.SIGTERM', 'signal.SIGINT')
      const r3 = spawnSync('python3', ['-I', '-c', sigintScript, wrapper, process.execPath], {
        env: { ...process.env, XDG_RUNTIME_DIR: root },
        encoding: 'utf8',
      })
      expect(r3.signal).toBe('SIGINT')
      expect(r3.stderr).not.toContain('Traceback')
      expect(r3.stderr).not.toContain('KeyboardInterrupt')
      expect(events(root).length).toBe(beforeSigint + 1)
      expect(events(root).at(-1).exit_code).toBe(0)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  },
)

it.skipIf(process.platform !== 'linux')('finishes ticket cleanup before logging a cancellation', () => {
  const root = mkdtempSync(join(tmpdir(), 'omp-heavy-cleanup-'))
  try {
    const script = [
      'import os, runpy, signal, sys',
      "main = runpy.run_path(sys.argv[1])['main']",
      "main.__globals__['resources'] = lambda: (20, 16, 0, {0}, 16)",
      'original = os.close',
      'def close(fd):',
      '    try: name = os.readlink(f"/proc/self/fd/{fd}")',
      '    except OSError: name = ""',
      '    original(fd)',
      '    if "omp-heavy.ticket." in name: os.kill(os.getpid(), signal.SIGTERM)',
      'os.close = close',
      "sys.argv = [sys.argv[1], sys.argv[2], '-e', \"process.stdout.write('unexpected')\"]",
      'sys.exit(main())',
    ].join('\n')
    const result = spawnSync('python3', ['-I', '-c', script, wrapper, process.execPath], {
      env: { ...process.env, XDG_RUNTIME_DIR: root },
      encoding: 'utf8',
    })
    expect(result.signal).toBe('SIGTERM')
    expect(result.stdout).toBe('')
    expect(readdirSync(root).filter((name) => name.startsWith('omp-heavy.ticket.'))).toEqual([])
    expect(events(root)[0].cancel).toMatchObject({ phase: 'waiting', signal: 'SIGTERM' })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

it.skipIf(process.platform !== 'linux')('cleans a ticket interrupted during registration before logging', () => {
  const root = mkdtempSync(join(tmpdir(), 'omp-heavy-registration-'))
  try {
    const script = [
      'import os, runpy, signal, sys',
      "main = runpy.run_path(sys.argv[1])['main']",
      'original = os.write',
      'def write(fd, data):',
      '    result = original(fd, data)',
      '    if b"queued" in data: os.kill(os.getpid(), signal.SIGTERM)',
      '    return result',
      'os.write = write',
      "sys.argv = [sys.argv[1], sys.argv[2], '-e', \"process.stdout.write('unexpected')\"]",
      'sys.exit(main())',
    ].join('\n')
    const result = spawnSync('python3', ['-I', '-c', script, wrapper, process.execPath], {
      env: { ...process.env, XDG_RUNTIME_DIR: root },
      encoding: 'utf8',
    })
    expect(result.signal).toBe('SIGTERM')
    expect(result.stdout).toBe('')
    expect(readdirSync(root).filter((name) => name.startsWith('omp-heavy.ticket.'))).toEqual([])
    expect(events(root)[0].cancel).toMatchObject({ phase: 'waiting', signal: 'SIGTERM' })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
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
      ['--priority', 'status'],
      ['--priority', '--priority', 'true'],
      ['--wait-timeout', '1', 'priority', 'whoami'],
      ['--priority', 'priority', 'whoami'],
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
