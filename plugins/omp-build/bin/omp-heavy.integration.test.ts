import { type ChildProcessWithoutNullStreams, spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import {
  closeSync,
  constants,
  mkdirSync,
  mkdtempSync,
  openSync,
  rmSync,
  symlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { expect, it } from 'vitest'

const wrapper = resolve(import.meta.dirname, 'omp-heavy')
const waiting = 'omp-heavy: waiting for a validation slot\n'
const invalidRuntime = 'omp-heavy: XDG_RUNTIME_DIR must be an absolute existing directory owned by the current user\n'
const invalidThreshold =
  'omp-heavy: OMP_HEAVY_SECOND_SLOT_MIN_AVAILABLE_GIB must be a non-negative number of GiB or inf\n'
// The second slot opens whatever the memory level (0) or never (inf).
const twoSlots = { OMP_HEAVY_SECOND_SLOT_MIN_AVAILABLE_GIB: '0' }
const oneSlot = { OMP_HEAVY_SECOND_SLOT_MIN_AVAILABLE_GIB: 'inf' }
// Prints the name of the inherited slot file, then holds it until stdin delivers data.
const holdSlot = (code: number) =>
  "const slot = require('node:fs').readlinkSync('/proc/self/fd/' + process.env.OMP_HEAVY_LOCK_FD).split('/').pop(); " +
  `process.stdout.write('ready ' + slot + '\\n'); process.stdin.once('data', () => process.exit(${code}))`

type Running = {
  child: ChildProcessWithoutNullStreams
  stdout: string
  stderr: string
  closed: Promise<{ code: number | null; signal: NodeJS.Signals | null }>
  waitFor: (stream: 'stdout' | 'stderr', text: string) => Promise<void>
}

function start(cwd: string, runtime: string, args: string[], env: Record<string, string>): Running {
  const child = spawn(wrapper, args, {
    cwd,
    env: { ...process.env, XDG_RUNTIME_DIR: runtime, OMP_HEAVY_TEST_VALUE: 'inherited value', ...env },
    detached: true,
    stdio: 'pipe',
  })
  const completion = Promise.withResolvers<{ code: number | null; signal: NodeJS.Signals | null }>()
  child.once('error', completion.reject)
  child.once('close', (code, signal) => completion.resolve({ code, signal }))
  const running: Running = {
    child,
    stdout: '',
    stderr: '',
    closed: completion.promise,
    waitFor: (stream, text) => {
      if (running[stream].includes(text)) return Promise.resolve()
      const result = Promise.withResolvers<void>()
      const source = child[stream]
      // Real-process watchdog: fake timers cannot bound a child that fails to signal.
      const timer = setTimeout(() => finish(new Error(`Timed out waiting for ${text}`)), 5000)
      const onData = () => {
        if (running[stream].includes(text)) finish()
      }
      const onClose = () => finish(new Error(`Process closed before ${text}: ${running.stderr}`))
      function finish(error?: Error) {
        clearTimeout(timer)
        source.off('data', onData)
        child.off('close', onClose)
        if (error) result.reject(error)
        else result.resolve()
      }
      source.on('data', onData)
      child.once('close', onClose)
      return result.promise
    },
  }
  child.stdout.on('data', (chunk) => {
    running.stdout += chunk.toString()
  })
  child.stderr.on('data', (chunk) => {
    running.stderr += chunk.toString()
  })
  return running
}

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
      const cancelledPid = cancelled.child.pid
      if (cancelledPid === undefined) throw new Error('waiting command has no process ID')
      process.kill(cancelledPid, 'SIGTERM')
      expect((await cancelled.closed).signal).toBe('SIGTERM')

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
      for (const { child } of children) {
        if (child.exitCode === null && child.signalCode === null && child.pid) {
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
  'admits commands one at a time in arrival order while memory is below the second-slot threshold',
  async () => {
    const root = mkdtempSync(join(tmpdir(), 'omp-heavy-order-'))
    const children: Running[] = []
    try {
      const holder = start(root, root, [process.execPath, '-e', holdSlot(23)], oneSlot)
      children.push(holder)
      await holder.waitFor('stdout', 'ready omp-heavy.lock\n')
      expect(holder.stderr).toBe('')
      const earlier = start(root, root, [process.execPath, '-e', holdSlot(31)], oneSlot)
      children.push(earlier)
      await earlier.waitFor('stderr', waiting)
      const later = start(root, root, [process.execPath, '-e', "process.stdout.write('later\\n')"], oneSlot)
      children.push(later)
      await later.waitFor('stderr', waiting)

      holder.child.stdin.end('release\n')
      expect((await holder.closed).code).toBe(23)
      await earlier.waitFor('stdout', 'ready omp-heavy.lock\n')
      expect(later.stdout).toBe('')
      earlier.child.stdin.end('release\n')
      expect((await earlier.closed).code).toBe(31)
      expect((await later.closed).code).toBe(0)
      expect(later.stdout).toBe('later\n')
      expect(later.stderr).toBe(waiting)
    } finally {
      for (const { child } of children) {
        if (child.exitCode === null && child.signalCode === null && child.pid) {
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
  'refuses missing commands, invalid runtime directories and invalid thresholds without starting the command',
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
      expect(noCommand.stderr).toBe('omp-heavy: usage: omp-heavy <command> [args...]\n')
      for (const threshold of ['-1', 'nan', 'twelve']) {
        const env = { ...process.env, XDG_RUNTIME_DIR: root, OMP_HEAVY_SECOND_SLOT_MIN_AVAILABLE_GIB: threshold }
        const result = spawnSync(wrapper, command, { env, encoding: 'utf8', timeout: 5000 })
        expect(result.status).toBe(2)
        expect(result.stderr).toBe(invalidThreshold)
        expect(result.stdout).toBe('')
      }
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  },
)

it.skipIf(process.platform !== 'linux')('exports the inherited lock descriptor and refuses a symlink lock', () => {
  const root = mkdtempSync(join(tmpdir(), 'omp-heavy-fd-'))
  try {
    const env = { ...process.env, XDG_RUNTIME_DIR: root }
    const script = [
      'import fcntl, os',
      "fd = int(os.environ['OMP_HEAVY_LOCK_FD'])",
      'assert os.get_inheritable(fd)',
      "assert os.path.samefile(f'/proc/self/fd/{fd}', os.path.join(os.environ['XDG_RUNTIME_DIR'], 'omp-heavy.lock'))",
      'fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)',
    ].join('; ')
    const result = spawnSync(wrapper, ['python3', '-I', '-c', script], { env, encoding: 'utf8', timeout: 5000 })
    expect(result.status, result.stderr).toBe(0)
    rmSync(join(root, 'omp-heavy.lock'))
    symlinkSync(join(root, 'target'), join(root, 'omp-heavy.lock'))
    const refused = spawnSync(wrapper, [process.execPath, '-e', "process.stdout.write('unexpected start')"], {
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
      symlinkSync(wrapper, join(bin, 'omp-heavy'))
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
