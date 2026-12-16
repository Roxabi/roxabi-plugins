import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import {
  holdSlot,
  oneSlot,
  type Running,
  settle,
  start,
  type TestConfig,
  threeSlots,
  twoSlots,
  waiting,
} from './omp-heavy-test-fixture'

const cleanEnv = {
  PI_TERMINAL_OWNER_PID: '',
  PI_SESSION_ID: '',
  OMP_REVIEW_DISPATCH_INSTANCE: '',
  OMP_REVIEW_COORDINATOR: '',
  OMP_REVIEW_COORDINATOR_SESSION: '',
  OMP_REVIEW_COORDINATOR_INSTANCE: '',
}

const record = "require('node:fs').appendFileSync(process.argv[1], process.argv[2] + '\\n')"

function git(cwd: string, ...args: string[]) {
  const result = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8' })
  if (result.status !== 0) throw new Error(result.stderr || `git ${args.join(' ')} failed`)
  return result.stdout.trim()
}

function initRepo(dir: string) {
  mkdirSync(dir, { recursive: true })
  git(dir, 'init')
  const tree = git(dir, 'mktree')
  const commit = git(
    dir,
    '-c',
    'user.name=Test User',
    '-c',
    'user.email=test@example.invalid',
    'commit-tree',
    tree,
    '-m',
    'Initial',
  )
  git(dir, 'update-ref', 'refs/heads/main', commit)
  git(dir, 'symbolic-ref', 'HEAD', 'refs/heads/main')
  return dir
}

function addWorktree(repo: string, target: string) {
  git(repo, 'worktree', 'add', '--detach', target)
  return target
}

async function waitForRegistered(cwd: string, runtime: string, cfg: TestConfig, children: Running[], job: Running) {
  await job.waitFor('stderr', waiting)
  for (let attempt = 0; attempt < 15; attempt++) {
    const text = await runStatus(cwd, runtime, cfg, children)
    const line = text.split('\n').find((entry) => entry.startsWith('WAIT #') && entry.includes(`pid=${job.child.pid} `))
    const ticket = line?.match(/\bticket=(\d{20}\.\d+)\b/)?.[1]
    if (ticket) return ticket
  }
  throw new Error(`waiter pid=${job.child.pid} did not register a ticket`)
}

function readLog(log: string) {
  return readFileSync(log, 'utf8').trim().split('\n').filter(Boolean)
}

function readTimings(runtime: string) {
  const path = join(runtime, 'omp-heavy.timings.jsonl')
  return readFileSync(path, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>)
}

function runStatus(cwd: string, runtime: string, cfg: TestConfig, children: Running[]) {
  const child = start(cwd, runtime, ['status'], { ...cfg, env: cleanEnv })
  children.push(child)
  return child.closed.then((res) => {
    expect(res.code, child.stderr).toBe(0)
    return child.stdout
  })
}

it.skipIf(process.platform !== 'linux')(
  'caps a repository across worktrees at N-1 slots when another repository waits, and still uses the last slot when alone',
  async () => {
    const root = mkdtempSync(join(tmpdir(), 'omp-heavy-fair-3slot-'))
    const runtime = join(root, 'runtime')
    const log = join(root, 'order.log')
    mkdirSync(runtime)
    const repoA = initRepo(join(root, 'repo-a'))
    const wtA1 = addWorktree(repoA, join(root, 'wt-a1'))
    const wtA2 = addWorktree(repoA, join(root, 'wt-a2'))
    const wtA3 = addWorktree(repoA, join(root, 'wt-a3'))
    const repoB = initRepo(join(root, 'repo-b'))
    const children: Running[] = []
    const cfg: TestConfig = { ...threeSlots, env: cleanEnv }
    try {
      // Fill all 3 slots: 2 from repo A (across worktrees) and 1 from repo B.
      const hA1 = start(wtA1, runtime, [process.execPath, '-e', holdSlot(0)], cfg)
      children.push(hA1)
      await hA1.waitFor('stdout', 'ready omp-heavy.lock\n')

      const hA2 = start(wtA2, runtime, [process.execPath, '-e', holdSlot(0)], cfg)
      children.push(hA2)
      await hA2.waitFor('stdout', 'ready omp-heavy.lock.1\n')

      const hB = start(repoB, runtime, [process.execPath, '-e', holdSlot(0)], cfg)
      children.push(hB)
      await hB.waitFor('stdout', 'ready omp-heavy.lock.2\n')

      // Queue repo A (wtA3) first, then repo B. Both wait because 3/3 slots are busy.
      const wA = start(wtA3, runtime, [process.execPath, '-e', record, log, 'A-wait'], cfg)
      children.push(wA)
      await waitForRegistered(root, runtime, cfg, children, wA)

      const wB = start(repoB, runtime, [process.execPath, '-e', record, log, 'B-wait'], cfg)
      children.push(wB)
      await waitForRegistered(root, runtime, cfg, children, wB)

      // Release repo B's slot so active = {A: 2}. Repo B must jump ahead of older A-wait.
      // First verify passive status reflects fairness while still 3/3 (or once B holds 1 vs A holds 2).
      const statusBefore = await runStatus(root, runtime, cfg, children)
      const waitLines = statusBefore.split('\n').filter((line) => line.startsWith('WAIT #'))
      expect(waitLines[0]).toContain('repo-b')
      expect(waitLines[1]).toContain('repo-a:wt-a3')
      expect(waitLines[1]).toContain('fairness')

      // Hold the newly admitted B slot so we can verify A-wait does NOT start before B finishes.
      hB.child.stdin.end('release\n')
      expect((await hB.closed).code).toBe(0)
      expect((await wB.closed).code).toBe(0)
      expect((await wA.closed).code).toBe(0)

      // B ran first on the 3rd slot; once B finished and only A remained, A STILL used the 3rd slot (3/3).
      expect(readLog(log)).toEqual(['B-wait', 'A-wait'])

      const timings = readTimings(runtime)
      const deferred = timings.find((entry) => entry.pid === wA.child.pid)
      expect(deferred?.wait_reasons).toMatchObject({ fairness: expect.any(Number) })

      hA1.child.stdin.end('release\n')
      hA2.child.stdin.end('release\n')
      expect((await hA1.closed).code).toBe(0)
      expect((await hA2.closed).code).toBe(0)
    } finally {
      await settle(children, root)
    }
  },
  30_000,
)

it.skipIf(process.platform !== 'linux')(
  'caps a repository at 1 of 2 slots on a two-slot machine when another repository waits',
  async () => {
    const root = mkdtempSync(join(tmpdir(), 'omp-heavy-fair-2slot-'))
    const runtime = join(root, 'runtime')
    const log = join(root, 'order.log')
    mkdirSync(runtime)
    const repoA = initRepo(join(root, 'repo-a'))
    const repoB = initRepo(join(root, 'repo-b'))
    const children: Running[] = []
    const cfg: TestConfig = { ...twoSlots, env: cleanEnv }
    try {
      const hA = start(repoA, runtime, [process.execPath, '-e', holdSlot(0)], cfg)
      children.push(hA)
      await hA.waitFor('stdout', 'ready omp-heavy.lock\n')

      const hOther = start(root, runtime, [process.execPath, '-e', holdSlot(0)], cfg)
      children.push(hOther)
      await hOther.waitFor('stdout', 'ready omp-heavy.lock.1\n')

      const wA = start(repoA, runtime, [process.execPath, '-e', record, log, 'A2'], cfg)
      children.push(wA)
      await waitForRegistered(root, runtime, cfg, children, wA)

      const wB = start(repoB, runtime, [process.execPath, '-e', record, log, 'B1'], cfg)
      children.push(wB)
      await waitForRegistered(root, runtime, cfg, children, wB)

      hOther.child.stdin.end('release\n')
      expect((await hOther.closed).code).toBe(0)
      expect((await wB.closed).code).toBe(0)
      expect((await wA.closed).code).toBe(0)
      expect(readLog(log)).toEqual(['B1', 'A2'])

      hA.child.stdin.end('release\n')
      expect((await hA.closed).code).toBe(0)
    } finally {
      await settle(children, root)
    }
  },
  30_000,
)

it.skipIf(process.platform !== 'linux')(
  'rotates repositories round-robin on a single slot and across the shared last slot',
  async () => {
    const root = mkdtempSync(join(tmpdir(), 'omp-heavy-fair-rr-'))
    const runtime = join(root, 'runtime')
    const log = join(root, 'order.log')
    mkdirSync(runtime)
    const repoA = initRepo(join(root, 'repo-a'))
    const repoB = initRepo(join(root, 'repo-b'))
    const repoC = initRepo(join(root, 'repo-c'))
    const children: Running[] = []
    const cfg: TestConfig = { ...oneSlot, env: cleanEnv }
    try {
      const holder = start(root, runtime, [process.execPath, '-e', holdSlot(0)], cfg)
      children.push(holder)
      await holder.waitFor('stdout', 'ready omp-heavy.lock\n')

      const queueOne = async (dir: string, label: string) => {
        const job = start(dir, runtime, [process.execPath, '-e', record, log, label], cfg)
        children.push(job)
        await waitForRegistered(root, runtime, cfg, children, job)
        return job
      }

      const a1 = await queueOne(repoA, 'A1')
      const a2 = await queueOne(repoA, 'A2')
      const a3 = await queueOne(repoA, 'A3')
      const b1 = await queueOne(repoB, 'B1')
      const b2 = await queueOne(repoB, 'B2')
      const c1 = await queueOne(repoC, 'C1')

      holder.child.stdin.end('release\n')
      expect((await holder.closed).code).toBe(0)
      for (const job of [a1, a2, a3, b1, b2, c1]) {
        expect((await job.closed).code).toBe(0)
      }
      expect(readLog(log)).toEqual(['A1', 'B1', 'C1', 'A2', 'B2', 'A3'])
    } finally {
      await settle(children, root)
    }
  },
  30_000,
)

it.skipIf(process.platform !== 'linux')(
  'rotates the remaining third slot round-robin across waiting repositories while repo A holds two slots',
  async () => {
    const root = mkdtempSync(join(tmpdir(), 'omp-heavy-fair-3slot-rr-'))
    const runtime = join(root, 'runtime')
    const log = join(root, 'order.log')
    mkdirSync(runtime)
    const repoA = initRepo(join(root, 'repo-a'))
    const repoB = initRepo(join(root, 'repo-b'))
    const repoC = initRepo(join(root, 'repo-c'))
    const children: Running[] = []
    const cfg: TestConfig = { ...threeSlots, env: cleanEnv }
    try {
      const hA1 = start(repoA, runtime, [process.execPath, '-e', holdSlot(0)], cfg)
      children.push(hA1)
      await hA1.waitFor('stdout', 'ready omp-heavy.lock\n')

      const hA2 = start(repoA, runtime, [process.execPath, '-e', holdSlot(0)], cfg)
      children.push(hA2)
      await hA2.waitFor('stdout', 'ready omp-heavy.lock.1\n')

      const hGate = start(root, runtime, [process.execPath, '-e', holdSlot(0)], cfg)
      children.push(hGate)
      await hGate.waitFor('stdout', 'ready omp-heavy.lock.2\n')

      const queueOne = async (dir: string, label: string) => {
        const job = start(dir, runtime, [process.execPath, '-e', record, log, label], cfg)
        children.push(job)
        await waitForRegistered(root, runtime, cfg, children, job)
        return job
      }

      const a3 = await queueOne(repoA, 'A3')
      const b1 = await queueOne(repoB, 'B1')
      const b2 = await queueOne(repoB, 'B2')
      const c1 = await queueOne(repoC, 'C1')

      hGate.child.stdin.end('release\n')
      expect((await hGate.closed).code).toBe(0)
      for (const job of [a3, b1, b2, c1]) {
        expect((await job.closed).code).toBe(0)
      }
      // Repo B and C rotate on slot 3 (B1 -> C1 -> B2) while repo A stays capped at 2/3 until no other repo waits.
      expect(readLog(log)).toEqual(['B1', 'C1', 'B2', 'A3'])

      hA1.child.stdin.end('release\n')
      hA2.child.stdin.end('release\n')
      expect((await hA1.closed).code).toBe(0)
      expect((await hA2.closed).code).toBe(0)
    } finally {
      await settle(children, root)
    }
  },
  30_000,
)

it.skipIf(process.platform !== 'linux')(
  'lets explicit operator priority bypass the per-repository cap',
  async () => {
    const root = mkdtempSync(join(tmpdir(), 'omp-heavy-fair-prio-'))
    const runtime = join(root, 'runtime')
    const log = join(root, 'order.log')
    mkdirSync(runtime)
    const repoA = initRepo(join(root, 'repo-a'))
    const repoB = initRepo(join(root, 'repo-b'))
    const children: Running[] = []
    const cfg: TestConfig = { ...twoSlots, env: cleanEnv }
    try {
      const hA = start(repoA, runtime, [process.execPath, '-e', holdSlot(0)], cfg)
      children.push(hA)
      await hA.waitFor('stdout', 'ready omp-heavy.lock\n')

      const hOther = start(root, runtime, [process.execPath, '-e', holdSlot(0)], cfg)
      children.push(hOther)
      await hOther.waitFor('stdout', 'ready omp-heavy.lock.1\n')

      const wB = start(repoB, runtime, [process.execPath, '-e', record, log, 'B-normal'], cfg)
      children.push(wB)
      await waitForRegistered(root, runtime, cfg, children, wB)

      const wA = start(repoA, runtime, ['--priority', '--', process.execPath, '-e', record, log, 'A-priority'], cfg)
      children.push(wA)
      await waitForRegistered(root, runtime, cfg, children, wA)

      hOther.child.stdin.end('release\n')
      expect((await hOther.closed).code).toBe(0)
      expect((await wA.closed).code).toBe(0)
      expect((await wB.closed).code).toBe(0)
      expect(readLog(log)).toEqual(['A-priority', 'B-normal'])

      hA.child.stdin.end('release\n')
      expect((await hA.closed).code).toBe(0)
    } finally {
      await settle(children, root)
    }
  },
  30_000,
)

it.skipIf(process.platform !== 'linux')(
  'rotates non-Git jobs with Git repositories once fairness state exists without creating state for pure non-Git runs',
  async () => {
    const root = mkdtempSync(join(tmpdir(), 'omp-heavy-fair-nongit-'))
    const runtime = join(root, 'runtime')
    const log = join(root, 'order.log')
    mkdirSync(runtime)
    const repoA = initRepo(join(root, 'repo-a'))
    const children: Running[] = []
    const cfg: TestConfig = { ...oneSlot, env: cleanEnv }
    try {
      // Pure non-Git run creates no fairness file.
      const pure = start(root, runtime, [process.execPath, '-e', 'process.exit(0)'], cfg)
      children.push(pure)
      expect((await pure.closed).code).toBe(0)
      expect(readdirSync(runtime)).not.toContain('omp-heavy.fairness.json')

      // Run one Git repo job so fairness state is initialized for repo A.
      const seed = start(repoA, runtime, [process.execPath, '-e', 'process.exit(0)'], cfg)
      children.push(seed)
      expect((await seed.closed).code).toBe(0)
      expect(readdirSync(runtime)).toContain('omp-heavy.fairness.json')

      // Holder is non-Git (seq[''] = 2 > seq[repoA] = 1). Queue X1, X2 ahead of A1, A2:
      // round-robin must alternate A1 -> X1 -> A2 -> X2 so neither bucket starves the other.
      const holder = start(root, runtime, [process.execPath, '-e', holdSlot(0)], cfg)
      children.push(holder)
      await holder.waitFor('stdout', 'ready omp-heavy.lock\n')

      const x1 = start(root, runtime, [process.execPath, '-e', record, log, 'X1'], cfg)
      children.push(x1)
      await waitForRegistered(root, runtime, cfg, children, x1)

      const x2 = start(root, runtime, [process.execPath, '-e', record, log, 'X2'], cfg)
      children.push(x2)
      await waitForRegistered(root, runtime, cfg, children, x2)

      const a1 = start(repoA, runtime, [process.execPath, '-e', record, log, 'A1'], cfg)
      children.push(a1)
      await waitForRegistered(root, runtime, cfg, children, a1)

      const a2 = start(repoA, runtime, [process.execPath, '-e', record, log, 'A2'], cfg)
      children.push(a2)
      await waitForRegistered(root, runtime, cfg, children, a2)

      holder.child.stdin.end('release\n')
      expect((await holder.closed).code).toBe(0)
      for (const job of [x1, x2, a1, a2]) expect((await job.closed).code).toBe(0)
      expect(readLog(log)).toEqual(['A1', 'X1', 'A2', 'X2'])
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
      for (let i = 1; i <= 70; i++) manyClones[`1:${i}`] = i
      writeFileSync(join(runtime, 'omp-heavy.fairness.json'), JSON.stringify({ seq: 70, clones: manyClones }), {
        mode: 0o600,
      })
      const pruneRun = start(repoB, runtime, [process.execPath, '-e', 'process.exit(0)'], cfg)
      children.push(pruneRun)
      expect((await pruneRun.closed).code).toBe(0)
      const pruned = JSON.parse(readFileSync(join(runtime, 'omp-heavy.fairness.json'), 'utf8')) as {
        seq: number
        clones: Record<string, number>
      }
      expect(pruned.seq).toBe(71)
      expect(Object.keys(pruned.clones).length).toBeLessThanOrEqual(64)
      expect(pruned.clones['1:1']).toBeUndefined()

      // 3. Corrupt, out-of-range, or symlinked fairness state fails closed.
      for (const bad of ['{"seq": true, "clones": {}}', '{"seq": 1, "clones": {"1:2": 5}}']) {
        writeFileSync(join(runtime, 'omp-heavy.fairness.json'), bad, { mode: 0o600 })
        const badStatus = start(root, runtime, ['status'], cfg)
        children.push(badStatus)
        expect((await badStatus.closed).code).not.toBe(0)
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
