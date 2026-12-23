import { spawnSync } from 'node:child_process'
import { once } from 'node:events'
import {
  accessSync,
  chmodSync,
  closeSync,
  constants,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { expect, it } from 'vitest'
import {
  cancel,
  holdSlot,
  oneSlot,
  quietWrapper,
  type Running,
  settle,
  start,
  twoSlots,
  waiting,
  wrapper,
} from './omp-heavy-test-fixture'

const invalidRuntime = 'omp-heavy: XDG_RUNTIME_DIR must be an absolute existing directory owned by the current user\n'

it.skipIf(process.platform !== 'linux')('keeps Git subprocess latency out of ordinary queue deadlines', async () => {
  const root = mkdtempSync(join(tmpdir(), 'omp-heavy-discovery-'))
  const children: Running[] = []
  try {
    writeFileSync(join(root, 'git'), '#!/bin/sh\nprintf lookup > invoked\nexit 1\n', { mode: 0o700 })
    const child = start(root, root, ['--wait-timeout', '5', 'echo', 'done'], {
      ...oneSlot,
      env: { PATH: `${root}:${process.env.PATH}` },
    })
    children.push(child)
    expect((await child.closed).code, child.stderr).toBe(0)
    expect(child.stdout).toBe('done\n')
    expect(readdirSync(root)).not.toContain('invoked')
  } finally {
    await settle(children, root)
  }
})

it.skipIf(process.platform !== 'linux')('keeps status passive even after the explicit separator', async () => {
  const root = mkdtempSync(join(tmpdir(), 'omp-heavy-query-'))
  const children: Running[] = []
  try {
    writeFileSync(join(root, 'status'), '#!/bin/sh\nexit 42\n', { mode: 0o700 })
    const child = start(root, root, ['--', 'status'], {
      ...oneSlot,
      env: { PATH: `${root}:${process.env.PATH}` },
    })
    children.push(child)
    expect((await child.closed).code, child.stderr).toBe(0)
    expect(child.stdout).toContain('0 running, 0 waiting')
    expect(readdirSync(root)).toEqual(['status'])
  } finally {
    await settle(children, root)
  }
})

it.skipIf(process.platform !== 'linux')('executes a command named priority after the explicit separator', async () => {
  const root = mkdtempSync(join(tmpdir(), 'omp-heavy-command-'))
  const children: Running[] = []
  try {
    writeFileSync(join(root, 'priority'), '#!/bin/sh\nprintf "command: %s\\n" "$*"\n', { mode: 0o700 })
    const child = start(root, root, ['--wait-timeout', '5', '--', 'priority', 'repo', '.', '90'], {
      ...oneSlot,
      env: { PATH: `${root}:${process.env.PATH}` },
    })
    children.push(child)
    expect((await child.closed).code, child.stderr).toBe(0)
    expect(child.stdout).toBe('command: repo . 90\n')
    expect(readdirSync(root)).not.toContain('omp-heavy.priority.json')
  } finally {
    await settle(children, root)
  }
})

it.skipIf(process.platform !== 'linux')(
  'runs a second command beside the first and queues a cancellable third until a slot frees',
  async () => {
    const root = mkdtempSync(join(tmpdir(), 'omp-heavy-test-'))
    const runtime = join(root, 'runtime')
    const firstDir = join(root, 'first')
    const secondDir = join(root, 'second')
    for (const dir of [runtime, firstDir, secondDir]) mkdirSync(dir)
    const children: Running[] = []
    try {
      const holder = start(firstDir, runtime, [process.execPath, '-e', holdSlot(23)], twoSlots)
      children.push(holder)
      await holder.waitFor('stdout', 'ready omp-heavy.lock\n')
      const beside = start(secondDir, runtime, [process.execPath, '-e', holdSlot(29)], twoSlots)
      children.push(beside)
      await beside.waitFor('stdout', 'ready omp-heavy.lock.1\n')
      expect(holder.stdout).toBe('ready omp-heavy.lock\n')
      expect(beside.stderr).toBe('')

      const cancelled = start(
        secondDir,
        runtime,
        [process.execPath, '-e', "process.stdout.write('unexpected start\\n')"],
        twoSlots,
      )
      children.push(cancelled)
      await cancelled.waitFor('stderr', waiting)
      expect(cancelled.stdout).toBe('')
      expect(await cancel(cancelled)).toBe('SIGTERM')

      const script =
        "process.stdin.setEncoding('utf8'); let input = ''; process.stdin.on('data', chunk => input += chunk); process.stdin.on('end', () => { console.log(JSON.stringify({ args: process.argv.slice(1), cwd: process.cwd(), env: process.env.OMP_HEAVY_TEST_VALUE, input })); process.exit(37) })"
      const waiter = start(secondDir, runtime, [process.execPath, '-e', script, 'one argument', 'two'], twoSlots)
      children.push(waiter)
      await waiter.waitFor('stderr', waiting)
      expect(waiter.stdout).toBe('')
      waiter.child.stdin.end('input data\n')
      holder.child.stdin.end('release\n')
      expect((await holder.closed).code).toBe(23)
      expect((await waiter.closed).code).toBe(37)
      expect(waiter.stderr).toBe(waiting)
      expect(JSON.parse(waiter.stdout)).toEqual({
        args: ['one argument', 'two'],
        cwd: secondDir,
        env: 'inherited value',
        input: 'input data\n',
      })
      expect(cancelled.stdout).toBe('')
      beside.child.stdin.end('release\n')
      expect((await beside.closed).code).toBe(29)
    } finally {
      await settle(children, root)
    }
  },
  15_000,
)

it.skipIf(process.platform !== 'linux')(
  'keeps a stalled waiter ahead of a newcomer and skips a cancelled waiter',
  async () => {
    const root = mkdtempSync(join(tmpdir(), 'omp-heavy-order-'))
    const log = join(root, 'order.log')
    const children: Running[] = []
    try {
      const holder = start(root, root, [process.execPath, '-e', holdSlot(23)], oneSlot)
      children.push(holder)
      await holder.waitFor('stdout', 'ready omp-heavy.lock\n')
      const record = "require('node:fs').appendFileSync(process.argv[1], process.argv[2] + '\\n')"
      const queue = async (name: string) => {
        const waiter = start(root, root, [process.execPath, '-e', record, log, name], oneSlot)
        children.push(waiter)
        await waiter.waitFor('stderr', waiting)
        return waiter
      }
      const first = await queue('first')
      const second = await queue('second')
      const third = await queue('third')
      const secondPid = second.child.pid
      if (secondPid === undefined) throw new Error('waiting command has no process ID')
      // A stopped waiter cannot retry a lock the moment it is released, as under heavy load.
      process.kill(secondPid, 'SIGSTOP')
      expect(await cancel(third)).toBe('SIGTERM')
      holder.child.stdin.end('release\n')
      expect((await holder.closed).code).toBe(23)
      expect((await first.closed).code).toBe(0)

      const newcomer = await queue('newcomer')
      process.kill(secondPid, 'SIGCONT')
      expect((await second.closed).code, second.stderr).toBe(0)
      expect((await newcomer.closed).code).toBe(0)
      expect(readFileSync(log, 'utf8')).toBe('first\nsecond\nnewcomer\n')
      for (const waiter of [first, second, newcomer]) expect(waiter.stderr).toBe(waiting)
    } finally {
      await settle(children, root)
    }
  },
  15_000,
)

it.skipIf(process.platform !== 'linux')(
  'admits the next waiter while a stopped waiter still holds a cancelled ticket it was removing',
  async () => {
    const root = mkdtempSync(join(tmpdir(), 'omp-heavy-reap-'))
    const tickets = () => readdirSync(root).filter((name) => name.startsWith('omp-heavy.ticket.'))
    const children: Running[] = []
    try {
      const holder = start(root, root, [process.execPath, '-e', holdSlot(23)], oneSlot)
      children.push(holder)
      await holder.waitFor('stdout', 'ready omp-heavy.lock\n')
      const cancelled = start(
        root,
        root,
        [process.execPath, '-e', "process.stdout.write('unexpected start\\n')"],
        oneSlot,
      )
      children.push(cancelled)
      await cancelled.waitFor('stderr', waiting)
      const queued = tickets()
      const [ticket] = queued
      if (ticket === undefined || queued.length !== 1) throw new Error(`expected one ticket, found: ${queued}`)
      expect(await cancel(cancelled)).toBe('SIGTERM')
      expect(tickets()).toEqual([])
      // Simulate an abandoned ticket still held by another reaper.
      writeFileSync(join(root, ticket), '{}')
      const stopped = start(
        root,
        root,
        [
          '-c',
          "import fcntl, os, sys\nfd = os.open(sys.argv[1], os.O_RDONLY)\nfcntl.flock(fd, fcntl.LOCK_SH | fcntl.LOCK_NB)\nprint('holding', flush=True)\nsys.stdin.read()",
          join(root, ticket),
        ],
        {},
        'python3',
      )
      children.push(stopped)
      await stopped.waitFor('stdout', 'holding\n')

      const next = start(root, root, [process.execPath, '-e', "process.stdout.write('next ran\\n')"], oneSlot)
      children.push(next)
      await next.waitFor('stderr', waiting)
      holder.child.stdin.end('release\n')
      expect((await holder.closed).code).toBe(23)
      await next.waitFor('stdout', 'next ran\n')
      expect((await next.closed).code).toBe(0)
      expect(next.stderr).toBe(waiting)
      expect(cancelled.stdout).toBe('')
      expect(tickets()).toEqual([])
      stopped.child.stdin.end()
      expect((await stopped.closed).code).toBe(0)
    } finally {
      await settle(children, root)
    }
  },
  15_000,
)

it.skipIf(process.platform !== 'linux')(
  'announces the wait while a command stopped mid-registration holds the queue',
  async () => {
    const root = mkdtempSync(join(tmpdir(), 'omp-heavy-register-'))
    const children: Running[] = []
    try {
      // Holds the registration lock the way a command stopped while registering would.
      const registering = start(
        root,
        root,
        [
          '-c',
          "import fcntl, os, sys\nfd = os.open(sys.argv[1], os.O_WRONLY | os.O_CREAT, 0o600)\nfcntl.flock(fd, fcntl.LOCK_EX)\nprint('holding', flush=True)\nsys.stdin.read()",
          join(root, 'omp-heavy.queue'),
        ],
        {},
        'python3',
      )
      children.push(registering)
      await registering.waitFor('stdout', 'holding\n')

      const next = start(root, root, [process.execPath, '-e', "process.stdout.write('next ran\\n')"], twoSlots)
      children.push(next)
      await next.waitFor('stderr', waiting)
      expect(next.stdout).toBe('')
      registering.child.stdin.end()
      expect((await registering.closed).code).toBe(0)
      await next.waitFor('stdout', 'next ran\n')
      expect((await next.closed).code).toBe(0)
      expect(next.stderr).toBe(waiting)
    } finally {
      await settle(children, root)
    }
  },
  15_000,
)

it.skipIf(process.platform !== 'linux')(
  'keeps the inherited lock through Git and its external command',
  async () => {
    const root = mkdtempSync(join(tmpdir(), 'omp-heavy-git-'))
    const bin = join(root, 'bin')
    mkdirSync(bin)
    const gitCommand = join(bin, 'git-hold')
    writeFileSync(
      gitCommand,
      '#!/bin/sh\nreadlink "/proc/self/fd/$OMP_HEAVY_LOCK_FD"\nprintf "git-ready\\n"\nread -r line\n',
    )
    chmodSync(gitCommand, 0o755)
    const children: Running[] = []
    try {
      const holder = start(root, root, ['git', 'hold'], {
        ...oneSlot,
        env: { PATH: `${bin}:${process.env.PATH}` },
      })
      children.push(holder)
      await holder.waitFor('stdout', 'git-ready\n')
      expect(holder.stdout).toContain(join(root, 'omp-heavy.lock'))
      const waiter = start(root, root, [process.execPath, '-e', "process.stdout.write('started\\n')"], oneSlot)
      children.push(waiter)
      await waiter.waitFor('stderr', waiting)
      expect(waiter.stdout).toBe('')
      holder.child.stdin.end('release\n')
      expect((await holder.closed).code).toBe(0)
      expect((await waiter.closed).code).toBe(0)
      expect(waiter.stdout).toBe('started\n')
    } finally {
      await settle(children, root)
    }
  },
  15_000,
)

it.skipIf(process.platform !== 'linux')(
  'holds admission while a descendant outlives its launched parent',
  async () => {
    const root = mkdtempSync(join(tmpdir(), 'omp-heavy-child-'))
    const fifo = join(root, 'release')
    const created = spawnSync('mkfifo', [fifo], { timeout: 5000 })
    expect(created.status).toBe(0)
    const release = openSync(fifo, constants.O_RDWR)
    const children: Running[] = []
    let holderClosed = false
    try {
      const holder = start(
        root,
        root,
        ['bash', '-c', '(printf "ready\\n"; read -r line < "$1") & wait', 'holder', fifo],
        oneSlot,
      )
      children.push(holder)
      holder.closed.then(() => {
        holderClosed = true
      })
      await holder.waitFor('stdout', 'ready\n')
      const exited = once(holder.child, 'exit')
      expect(holder.child.kill('SIGTERM')).toBe(true)
      expect(await exited).toEqual([null, 'SIGTERM'])
      const waiter = start(root, root, [process.execPath, '-e', "process.stdout.write('started\\n')"], oneSlot)
      children.push(waiter)
      await waiter.waitFor('stderr', waiting)
      expect(waiter.stdout).toBe('')
      writeSync(release, 'release\n')
      expect((await waiter.closed).code).toBe(0)
      expect(waiter.stdout).toBe('started\n')
      expect((await holder.closed).signal).toBe('SIGTERM')
    } finally {
      closeSync(release)
      for (const [index, { child }] of children.entries()) {
        if (child.pid && (index === 0 ? !holderClosed : child.exitCode === null && child.signalCode === null)) {
          try {
            process.kill(-child.pid, 'SIGKILL')
          } catch {
            /* already exited */
          }
        }
      }
      await Promise.allSettled(children.map(({ closed }) => closed))
      rmSync(root, { recursive: true, force: true })
    }
  },
  15_000,
)

it.skipIf(process.platform !== 'linux')(
  'refuses missing commands and invalid runtime directories without starting the command',
  () => {
    const root = mkdtempSync(join(tmpdir(), 'omp-heavy-invalid-'))
    try {
      const file = join(root, 'file')
      writeFileSync(file, '')
      const command = [process.execPath, '-e', "process.stdout.write('unexpected start')"]
      for (const runtime of [undefined, 'relative', join(root, 'missing'), file]) {
        const env = { ...process.env, XDG_RUNTIME_DIR: runtime }
        const result = spawnSync(wrapper, command, { env, encoding: 'utf8', timeout: 5000 })
        expect(result.status).toBe(2)
        expect(result.stderr).toBe(invalidRuntime)
        expect(result.stdout).toBe('')
      }
      const noCommand = spawnSync(wrapper, [], {
        env: { ...process.env, XDG_RUNTIME_DIR: root },
        encoding: 'utf8',
        timeout: 5000,
      })
      expect(noCommand.status).toBe(2)
      expect(noCommand.stderr).toBe('omp-heavy: usage: omp-heavy <command> [args...]\n       omp-heavy status\n')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  },
)

it.skipIf(process.platform !== 'linux')('handles help and invalid options without queuing', () => {
  const root = mkdtempSync(join(tmpdir(), 'omp-heavy-help-'))
  try {
    const usage = 'usage: omp-heavy <command> [args...]\n       omp-heavy status\n'
    for (const option of ['--help', '-h']) {
      const result = spawnSync(wrapper, [option], {
        env: { ...process.env, XDG_RUNTIME_DIR: undefined },
        encoding: 'utf8',
        timeout: 5000,
      })
      expect(result.status).toBe(0)
      expect(result.stdout).toContain(usage)
      expect(result.stderr).toBe('')
    }
    const invalid = spawnSync(wrapper, ['-x'], {
      env: { ...process.env, XDG_RUNTIME_DIR: root },
      encoding: 'utf8',
      timeout: 5000,
    })
    expect(invalid.status).toBe(2)
    expect(invalid.stdout).toBe('')
    expect(invalid.stderr).toBe(`omp-heavy: ${usage}`)
    expect(readdirSync(root)).toEqual([])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

it.skipIf(process.platform !== 'linux')('does not delay an immediate command for the sampling interval', () => {
  const root = mkdtempSync(join(tmpdir(), 'omp-heavy-immediate-'))
  try {
    const command = quietWrapper(root)
    const started = performance.now()
    const result = spawnSync(command, ['true'], {
      env: { ...process.env, XDG_RUNTIME_DIR: root },
      encoding: 'utf8',
      timeout: 5000,
    })
    expect(result.status, result.stderr).toBe(0)
    expect(performance.now() - started).toBeLessThan(1500)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

it.skipIf(process.platform !== 'linux')('exports the inherited lock descriptor and refuses a symlink lock', () => {
  const root = mkdtempSync(join(tmpdir(), 'omp-heavy-fd-'))
  try {
    accessSync(wrapper, constants.X_OK)
    const env = { ...process.env, XDG_RUNTIME_DIR: root }
    const command = quietWrapper(root)
    const script = [
      'import fcntl, os',
      "fd = int(os.environ['OMP_HEAVY_LOCK_FD'])",
      'assert os.get_inheritable(fd)',
      "assert os.path.samefile(f'/proc/self/fd/{fd}', os.path.join(os.environ['XDG_RUNTIME_DIR'], 'omp-heavy.lock'))",
      'fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)',
    ].join('; ')
    const result = spawnSync(command, ['python3', '-I', '-c', script], { env, encoding: 'utf8', timeout: 5000 })
    expect(result.status, result.stderr).toBe(0)
    rmSync(join(root, 'omp-heavy.lock'))
    symlinkSync(join(root, 'target'), join(root, 'omp-heavy.lock'))
    const refused = spawnSync(command, [process.execPath, '-e', "process.stdout.write('unexpected start')"], {
      env,
      encoding: 'utf8',
      timeout: 5000,
    })
    expect(refused.status).not.toBe(0)
    expect(refused.stderr).toContain('omp-heavy:')
    expect(refused.stdout).toBe('')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

it.skipIf(process.platform !== 'linux')(
  'fails closed for opted-in feature pushes without putting other effects in the slot',
  () => {
    const home = mkdtempSync(join(tmpdir(), 'feature slot '))
    try {
      const config = join(home, 'config', 'omp')
      const runtime = join(home, 'run')
      const feature = resolve(import.meta.dirname, '..', 'skills', 'feature')
      const env = { ...process.env, HOME: home, XDG_CONFIG_HOME: join(home, 'config'), XDG_RUNTIME_DIR: runtime }
      const run = (command: string) =>
        spawnSync('bash', [join(feature, 'trusted-bun.sh'), join(feature, 'feature-cli.ts'), command], {
          encoding: 'utf8',
          env,
          timeout: 5000,
        })

      expect(run('push')).toMatchObject({ status: 2, stdout: '' })
      mkdirSync(config, { recursive: true })
      writeFileSync(join(config, 'omp-heavy.enabled'), '')
      const missing = run('push')
      expect(missing).toMatchObject({ status: 1, stdout: '' })
      expect(missing.stderr).toContain('local validation slot enabled')
      expect(run('land')).toMatchObject({ status: 2, stdout: '' })

      const bin = join(home, '.local', 'bin')
      mkdirSync(bin, { recursive: true })
      symlinkSync(quietWrapper(home), join(bin, 'omp-heavy'))
      const unavailable = run('push')
      expect(unavailable).toMatchObject({ status: 2, stdout: '' })
      expect(unavailable.stderr).toContain('omp-heavy: XDG_RUNTIME_DIR')
      mkdirSync(runtime)
      const admitted = run('push')
      expect(admitted).toMatchObject({ status: 2, stdout: '' })
      expect(admitted.stderr).toContain('missing --repo')
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  },
)
