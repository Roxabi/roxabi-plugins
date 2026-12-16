import { chmodSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { cleanEnv, initRepo, runStatus, waitForRegistered } from './omp-heavy-fairness-test-fixture'
import {
  holdSlot,
  oneSlot,
  type Running,
  settle,
  start,
  type TestConfig,
  twoSlots,
  wrapper,
} from './omp-heavy-test-fixture'

it.skipIf(process.platform !== 'linux')(
  'runs an old wrapper against the new queue during a partial install',
  async () => {
    const root = mkdtempSync(join(tmpdir(), 'omp-heavy-fair-old-wrapper-'))
    const runtime = join(root, 'runtime')
    mkdirSync(runtime)
    const repo = initRepo(join(root, 'repo'))
    const children: Running[] = []
    const cfg: TestConfig = { ...oneSlot, env: cleanEnv }
    try {
      const holder = start(root, runtime, [process.execPath, '-e', holdSlot(0)], cfg)
      children.push(holder)
      await holder.waitFor('stdout', 'ready omp-heavy.lock\n')

      // Emulate #1129's four-argument attempt and boolean selected() callback while
      // using the installed companions. No Git history is required in CI.
      const oldWrapper = `
import runpy, sys
wrapper = sys.argv[1]
main = runpy.run_path(wrapper)['main']
g = main.__globals__
g['resources'] = lambda pid=0: (1, 1, 0, {0}, 1)
g['bind_cpus'] = lambda cpus: sorted(cpus)
g['RAMP_SECONDS'] = 0
ordering = g['ordering']
attempt = ordering['attempt']
take_ticket = g['take_ticket']
def old_ticket(runtime, queue, job, deadline, state):
    job.pop('fairness_v', None)
    return take_ticket(runtime, queue, job, deadline, state)
def old_attempt(runtime, queue, name, admit, *, slots):
    def old_admit(selected):
        return admit(lambda free: (selected(), ''))
    return attempt(runtime, queue, name, old_admit)
g['take_ticket'] = old_ticket
ordering['attempt'] = old_attempt
sys.argv = [wrapper, *sys.argv[2:]]
sys.exit(main())
`
      const old = start(
        repo,
        runtime,
        ['-I', '-c', oldWrapper, wrapper, process.execPath, '-e', 'process.exit(0)'],
        cfg,
        'python3',
      )
      children.push(old)
      const ticket = await waitForRegistered(root, runtime, cfg, children, old)
      const metadata = JSON.parse(readFileSync(join(runtime, `omp-heavy.ticket.${ticket}`), 'utf8'))
      expect(metadata.priority_v).toBe(1)
      expect(metadata).not.toHaveProperty('fairness_v')

      holder.child.stdin.end('release\n')
      expect((await holder.closed).code).toBe(0)
      expect((await old.closed).code, old.stderr).toBe(0)
    } finally {
      await settle(children, root)
    }
  },
  30_000,
)
it.skipIf(process.platform !== 'linux')(
  'drains pre-fairness tickets without deadlock and bounds/validates fairness state',
  async () => {
    const root = mkdtempSync(join(tmpdir(), 'omp-heavy-fair-compat-'))
    const runtime = join(root, 'runtime')
    mkdirSync(runtime)
    const repoA = initRepo(join(root, 'repo-a'))
    const repoB = initRepo(join(root, 'repo-b'))
    const children: Running[] = []
    const cfg: TestConfig = { ...twoSlots, env: cleanEnv }
    try {
      // 1. Pre-fairness (#1129) ticket with priority_v=1 and no fairness_v keeps FIFO order
      //    so mixed binaries never deadlock, while explicit priority still jumps ahead.
      const hA = start(repoA, runtime, [process.execPath, '-e', holdSlot(0)], cfg)
      children.push(hA)
      await hA.waitFor('stdout', 'ready omp-heavy.lock\n')
      const hOther = start(root, runtime, [process.execPath, '-e', holdSlot(0)], cfg)
      children.push(hOther)
      await hOther.waitFor('stdout', 'ready omp-heavy.lock.1\n')

      const wA = start(repoA, runtime, [process.execPath, '-e', 'process.exit(0)'], cfg)
      children.push(wA)
      await waitForRegistered(root, runtime, cfg, children, wA)

      // Lock a younger synthetic pre-fairness ticket (priority_v=1, no fairness_v) in repo B.
      const preFairScript = `
import fcntl, json, os, sys, time
from pathlib import Path
runtime = Path(sys.argv[1])
name = f'omp-heavy.ticket.{time.monotonic_ns():020d}.{os.getpid()}'
p = runtime / name
fd = os.open(p, os.O_RDWR | os.O_CREAT | os.O_EXCL, 0o600)
fcntl.flock(fd, fcntl.LOCK_EX)
os.write(fd, json.dumps({'priority_v': 1, 'pid': os.getpid(), 'repo': 'repo-b', 'command': 'old', 'queued': time.monotonic()}).encode())
print('ready', flush=True)
sys.stdin.readline()
p.unlink(missing_ok=True)
os.close(fd)
`
      const preFair = start(repoB, runtime, ['-I', '-c', preFairScript, runtime], cfg, 'python3')
      children.push(preFair)
      await preFair.waitFor('stdout', 'ready\n')

      const st = await runStatus(root, runtime, cfg, children)
      const waits = st.split('\n').filter((line) => line.startsWith('WAIT #'))
      // Because preFair is younger and has no fairness_v, wA (older) stays WAIT #1 (no deadlock).
      expect(waits[0]).toContain('repo-a')
      expect(waits[1]).toContain('repo-b')

      preFair.child.stdin.end('release\n')
      hOther.child.stdin.end('release\n')
      hA.child.stdin.end('release\n')
      expect((await preFair.closed).code).toBe(0)
      expect((await wA.closed).code).toBe(0)
      expect((await hOther.closed).code).toBe(0)
      expect((await hA.closed).code).toBe(0)

      // 2. Bounded to 64 entries when recording a 65th clone.
      const manyClones: Record<string, number> = {}
      for (let i = 1; i <= 64; i++) manyClones[`1:${i}`] = i
      writeFileSync(join(runtime, 'omp-heavy.fairness.json'), JSON.stringify({ seq: 64, clones: manyClones }), {
        mode: 0o600,
      })
      const pruneRun = start(repoB, runtime, [process.execPath, '-e', 'process.exit(0)'], cfg)
      children.push(pruneRun)
      expect((await pruneRun.closed).code).toBe(0)
      const pruned = JSON.parse(readFileSync(join(runtime, 'omp-heavy.fairness.json'), 'utf8')) as {
        seq: number
        clones: Record<string, number>
      }
      expect(pruned.seq).toBe(65)
      expect(Object.keys(pruned.clones).length).toBeLessThanOrEqual(64)
      expect(pruned.clones['1:1']).toBeUndefined()

      // 3. Corrupt, out-of-range, or symlinked fairness state fails closed.
      for (const bad of ['{"seq": true, "clones": {}}', '{"seq": 1, "clones": {"1:2": 5}}']) {
        writeFileSync(join(runtime, 'omp-heavy.fairness.json'), bad, { mode: 0o600 })
        const badStatus = start(root, runtime, ['status'], cfg)
        children.push(badStatus)
        expect((await badStatus.closed).code).not.toBe(0)
      }

      const fairnessPath = join(runtime, 'omp-heavy.fairness.json')
      const tooMany: Record<string, number> = {}
      for (let i = 1; i <= 65; i++) tooMany[`1:${i}`] = i
      for (const [state, mode] of [
        [JSON.stringify({ seq: 65, clones: tooMany }), 0o600],
        [JSON.stringify({ seq: 0, clones: {} }), 0o644],
      ] as const) {
        writeFileSync(fairnessPath, state)
        chmodSync(fairnessPath, mode)
        for (const args of [['status'], [process.execPath, '-e', 'process.exit(0)']]) {
          const rejected = start(repoA, runtime, args, cfg)
          children.push(rejected)
          expect((await rejected.closed).code, rejected.stderr).not.toBe(0)
        }
      }

      const target = join(root, 'external.json')
      writeFileSync(target, '{"seq": 0, "clones": {}}', { mode: 0o600 })
      const symRuntime = join(root, 'sym-runtime')
      mkdirSync(symRuntime)
      symlinkSync(target, join(symRuntime, 'omp-heavy.fairness.json'))
      const symStatus = start(root, symRuntime, ['status'], cfg)
      children.push(symStatus)
      expect((await symStatus.closed).code).not.toBe(0)
    } finally {
      await settle(children, root)
    }
  },
  30_000,
)
