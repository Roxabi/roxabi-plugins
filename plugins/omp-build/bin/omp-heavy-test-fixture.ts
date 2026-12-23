import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process'
import { rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

export const wrapper = resolve(import.meta.dirname, 'omp-heavy')
export const waiting = 'omp-heavy: waiting for a validation slot\n'
export type Resources = [number, number, number, number]
export type TestConfig = {
  resources?: Resources
  ramp?: boolean
  env?: Record<string, string | undefined>
  peer?: { pid: number; cores: number }
  signalReady?: boolean
}
// Commands without history reserve 4 GiB on 1 CPU, 6 GiB on 8 CPUs and 10 GiB on 16 CPUs,
// above the 6 GiB machine reserve. Each budget fits exactly the named number of them.
export const oneSlot: TestConfig = { resources: [10, 1, 0, 1] }
export const twoSlots: TestConfig = { resources: [18, 8, 0, 8] }
export const threeSlots: TestConfig = { resources: [36, 16, 0, 16] }
// An executable that runs the real wrapper with fixed readings: the load and memory
// of the test machine must not decide whether a heavy command is admitted.
export function quietWrapper(dir: string): string {
  const path = join(dir, 'quiet-omp-heavy')
  const script = [
    '#!/usr/bin/env -S python3 -I',
    'import runpy, sys',
    `main = runpy.run_path(${JSON.stringify(wrapper)})['main']`,
    "main.__globals__['resources'] = lambda pid=0: (10, 1, 0, {0}, 1)",
    'sys.exit(main())',
  ].join('\n')
  writeFileSync(path, `${script}\n`, { mode: 0o755 })
  return path
}
// Prints the name of the inherited slot file, then holds it until stdin delivers data.
export const holdSlot = (code: number) =>
  "const slot = require('node:fs').readlinkSync('/proc/self/fd/' + process.env.OMP_HEAVY_LOCK_FD).split('/').pop(); " +
  `process.stdout.write('ready ' + slot + '\\n'); process.stdin.once('data', () => process.exit(${code}))`

export type Running = {
  child: ChildProcessWithoutNullStreams
  stdout: string
  stderr: string
  closed: Promise<{ code: number | null; signal: NodeJS.Signals | null }>
  waitFor: (stream: 'stdout' | 'stderr', text: string) => Promise<void>
}

export function start(cwd: string, runtime: string, args: string[], config: TestConfig, command = wrapper): Running {
  const [ram, idle, memory, cores] = config.resources ?? [36, 16, 0, 16]
  const mask = config.peer ? `set(range(${config.peer.cores})) if pid == ${config.peer.pid} else allowed` : 'allowed'
  const script = [
    'import runpy, sys',
    'wrapper = sys.argv[1]',
    "main = runpy.run_path(wrapper)['main']",
    // Simulate the sampled machine's CPU IDs even on small CI runners.
    // The affinity integration suite exercises the real inherited mask.
    `allowed = set(range(${cores}))`,
    `main.__globals__['resources'] = lambda pid=0: (${ram}, ${idle}, ${memory}, ${mask}, ${cores})`,
    ...(config.ramp ? [] : ["main.__globals__['RAMP_SECONDS'] = 0"]),
    ...(config.signalReady
      ? [
          'import signal',
          "command = main.__globals__['command']",
          "original_pause = command['pause']",
          'def pause(seconds):',
          "    previous = signal.pthread_sigmask(signal.SIG_BLOCK, command['CANCEL_SIGNALS'])",
          "    print('signal-ready', file=sys.stderr, flush=True)",
          '    try:',
          '        original_pause(seconds)',
          '    finally:',
          '        signal.pthread_sigmask(signal.SIG_SETMASK, previous)',
          "command['pause'] = pause",
        ]
      : []),
    'sys.argv = [wrapper, *sys.argv[2:]]',
    'sys.exit(main())',
  ].join('\n')
  const child = spawn(
    command === wrapper ? 'python3' : command,
    command === wrapper ? ['-I', '-c', script, wrapper, ...args] : args,
    {
      cwd,
      env: { ...process.env, XDG_RUNTIME_DIR: runtime, OMP_HEAVY_TEST_VALUE: 'inherited value', ...config.env },
      detached: true,
      stdio: 'pipe',
    },
  )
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

export async function cancel({ child, closed }: Running) {
  if (child.pid === undefined) throw new Error('waiting command has no process ID')
  process.kill(child.pid, 'SIGTERM')
  return (await closed).signal
}

export async function settle(children: Running[], root: string) {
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
