import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { expect, it } from 'vitest'
import { cancel, holdSlot, type Running, settle, start, twoSlots, waiting, wrapper } from './omp-heavy-test-fixture'

function decisions(body: string): Record<string, string> {
  const script = `
import json, runpy, sys
s = runpy.run_path(sys.argv[1])
job = dict(repository='a1', repo='demo:review', command='git push')
allowed = set(range(4))

def learned(peak):
    profiles = s['history']['Profiles']()
    for _ in range(5):
        profiles.add(dict(job, kind='heavy', cpu_count=4, peak_anon_mib=peak, run_ms=5000, ended_at=1, exit_code=0))
    return profiles

def peer(estimate, current, high, started=0, repository='b2'):
    return dict(started=started, repository=repository, command='git push', cpus=list(allowed), anon_mib=current, peak_anon_mib=high,
                estimate=dict(peak_mib=estimate, source='history', samples=5))

tiny, measured, unknown = learned(9), learned(1800), s['history']['Profiles']()
heavy = peer(3000, 1500, 3000)

def ask(active, profiles, ram=128, pressure=0, idle=0):
    sample = ram, idle, pressure, allowed, 24
    return s['schedule']['decide'](active, job, sample, 100, 10, profiles)[0] or 'admitted'

print(json.dumps(${body}))
`
  const result = spawnSync('python3', ['-I', '-c', script, wrapper], { encoding: 'utf8' })
  expect(result.status, result.stderr).toBe(0)
  return JSON.parse(result.stdout)
}

it.skipIf(process.platform !== 'linux')(
  'lets no first or tiny job bypass missing memory readings, idle CPUs aside',
  () => {
    const got =
      decisions(`{lane + name: ask(active, tiny, *reading) for lane, active in (('first ', []), ('tiny ', [heavy] * 4))
    for name, reading in dict(no_ram=(None,), low_ram=(2,), no_pressure=(128, None), pressure=(128, 1),
                              no_idle_reading=(128, 0.99, None)).items()}`)
    for (const lane of ['first', 'tiny']) {
      expect(got).toMatchObject({
        [`${lane} no_ram`]: 'ram',
        [`${lane} low_ram`]: 'ram',
        [`${lane} no_pressure`]: 'memory_pressure',
        [`${lane} pressure`]: 'memory_pressure',
        [`${lane} no_idle_reading`]: 'admitted',
      })
    }
  },
)

it.skipIf(process.platform !== 'linux')('charges only the growth still expected from running jobs', () => {
  // Both peers can grow by 11,900 MiB: one back to its observed peak, the other to its forecast.
  const got = decisions(`dict(
    short=ask([peer(400, 100, 12000), peer(12000, 100, 300)], measured, (6144 + 1800 + 2 * 11900 - 1) / 1024),
    fits=ask([peer(400, 100, 12000), peer(12000, 100, 300)], measured, (6144 + 1800 + 2 * 11900) / 1024),
    settled=ask([peer(3000, 3000, 3000)] * 3, measured, (6144 + 1800) / 1024),
    overshoot=ask([peer(9, 5132, 5132, repository='a1')], tiny, (6144 + 5132 - 1) / 1024),
    covered=ask([peer(9, 5132, 5132, repository='a1')], tiny, (6144 + 5132) / 1024),
    legacy=ask([{}], measured))`)
  expect(got).toEqual({
    short: 'ram',
    fits: 'admitted',
    settled: 'admitted',
    overshoot: 'ram',
    covered: 'admitted',
    legacy: 'drain',
  })
})

it.skipIf(process.platform !== 'linux')('allows four heavy jobs and one tiny job, and ramps on heavy ones only', () => {
  const got = decisions(`dict(
    fourth=ask([heavy] * 3, measured), unmeasured=ask([heavy] * 3, unknown), fifth=ask([heavy] * 4, measured),
    tiny_fifth=ask([heavy] * 4, tiny), tiny_twice=ask([peer(20, 20, 20)], tiny),
    beside_tiny=ask([heavy] * 3 + [peer(20, 20, 20)], measured),
    grown=ask([heavy] * 3 + [peer(80, 40, 900)], measured), beside_grown=ask([peer(80, 40, 900)], tiny),
    ramp=ask([peer(3000, 1500, 3000, 91)], measured), ramped=ask([peer(3000, 1500, 3000, 90)], measured),
    after_tiny=ask([peer(20, 20, 20, 99)], measured))`)
  expect(got).toEqual({
    fourth: 'admitted',
    unmeasured: 'slots',
    fifth: 'slots',
    tiny_fifth: 'admitted',
    tiny_twice: 'slots',
    beside_tiny: 'admitted',
    // A tiny job that outgrew its lane counts as heavy.
    grown: 'slots',
    beside_grown: 'admitted',
    ramp: 'ramp',
    ramped: 'admitted',
    after_tiny: 'admitted',
  })
})

it.skipIf(process.platform !== 'linux')(
  'previews and admits a measured fourth job, then only a tiny fifth',
  async () => {
    const root = mkdtempSync(join(tmpdir(), 'omp-heavy-four-'))
    const children: Running[] = []
    const log = join(root, 'omp-heavy.timings.jsonl')
    const launch = (args: string[], pressure = 0) => {
      const child = start(root, root, args, { resources: [32, 0, pressure, 24] })
      children.push(child)
      return child
    }
    const args = [process.execPath, '-e', holdSlot(0), 'private-test-argument']
    const tiny = ['sh', '-c', 'exec "$@"', 'sh', ...args]
    spawnSync('git', ['init', '-q', root])
    spawnSync('git', ['-C', root, 'remote', 'add', 'origin', 'https://user:secret@example.test/demo.git'])
    const repository = createHash('sha256').update('https://example.test/demo.git').digest('hex').slice(0, 16)
    const history = Array.from({ length: 10 }, (_, i) => ({
      kind: 'heavy',
      repository,
      repo: `${basename(root)}:other`,
      command: i % 2 ? 'sh' : basename(process.execPath),
      ended_at: Date.now() / 1000 - 100 + i,
      cpu_count: 24,
      run_ms: 30000,
      wait_ms: 0,
      cpu_ms: 60000,
      peak_anon_mib: i % 2 ? 9 : 1024,
      exit_code: 0,
    }))
    try {
      writeFileSync(log, `${history.map((row) => JSON.stringify(row)).join('\n')}\n`, { mode: 0o600 })
      for (let i = 0; i < 3; i++) await launch(args).waitFor('stdout', 'ready ')
      const blocked = launch(args, 1)
      await blocked.waitFor('stderr', waiting)
      const status = launch(['status'])
      expect((await status.closed).code, status.stderr).toBe(0)
      expect(status.stdout).toMatch(/3 running, 1 waiting \| next: ready peak=1024MiB source=history samples=5/)
      expect(await cancel(blocked)).toBe('SIGTERM')
      const fourth = launch(args)
      await fourth.waitFor('stdout', 'ready omp-heavy.lock.3')
      const fifth = launch(args)
      await fifth.waitFor('stderr', waiting)
      expect(await cancel(fifth)).toBe('SIGTERM')
      await launch(tiny).waitFor('stdout', 'ready omp-heavy.lock.4')
      fourth.child.stdin.end('release')
      expect((await fourth.closed).code, fourth.stderr).toBe(0)
      const records = readFileSync(log, 'utf8').trim().split('\n')
      expect(JSON.parse(records[records.length - 1] as string)).toMatchObject({
        admission: { active: 3 },
        estimate: { source: 'history', peak_mib: 1024 },
        cpu_count: 24,
        repository,
      })
      expect(records.join('')).not.toContain('secret')
    } finally {
      await settle(children, root)
    }
  },
)

it.skipIf(process.platform !== 'linux')('samples the queue once per group without exposing arguments', async () => {
  const root = mkdtempSync(join(tmpdir(), 'omp-heavy-samples-'))
  const children: Running[] = []
  try {
    const args = [process.execPath, '-e', holdSlot(0), 'not-in-samples']
    for (let i = 0; i < 3; i++) {
      const job = start(root, root, args, twoSlots)
      children.push(job)
      if (i < 2) await job.waitFor('stdout', 'ready ')
      else await job.waitFor('stderr', waiting)
    }
    const path = join(root, 'omp-heavy.samples.jsonl')
    await expect.poll(() => readFileSync(path, 'utf8'), { timeout: 8000, interval: 100 }).toContain('sampled_at')
    const raw = readFileSync(path, 'utf8')
    expect(raw).not.toContain('not-in-samples')
    expect(statSync(path).mode & 0o777).toBe(0o600)
    const reading = JSON.parse(raw.trim())
    expect(reading).toMatchObject({ available_gib: 18, idle_cpus: 8, memory_pressure: 0, waiting: 1 })
    expect(reading.running).toHaveLength(2)
    expect(reading.running[0].cpu_count).toBeGreaterThan(0)
  } finally {
    await settle(children, root)
  }
})

it.skipIf(process.platform !== 'linux')('measures running commands again before it admits another one', async () => {
  const root = mkdtempSync(join(tmpdir(), 'omp-heavy-released-'))
  const children: Running[] = []
  // A running command that published 12,000 MiB, then released nearly all of it.
  const holder = spawn(
    'python3',
    [
      '-I',
      '-c',
      `
import fcntl, json, os, sys, time
fd = os.open(sys.argv[1], os.O_RDWR | os.O_CREAT, 0o600)
fcntl.flock(fd, fcntl.LOCK_EX)
os.pwrite(fd, json.dumps(dict(pid=os.getpid(), repo='released', command='build', kind='heavy', cpus=[0],
    queued=time.monotonic() - 100, started=time.monotonic() - 100, anon_mib=12000, peak_anon_mib=12000,
    estimate=dict(peak_mib=12000, source='history', samples=5))).encode(), 0)
print('ready', flush=True)
sys.stdin.read()
`,
      join(root, 'omp-heavy.lock'),
    ],
    { stdio: ['pipe', 'pipe', 'inherit'] },
  )
  try {
    await new Promise((ready) => holder.stdout.once('data', ready))
    // 12 GiB covers the reserve and the 4 GiB default, not the growth back to 12,000 MiB.
    const blocked = start(root, root, ['true'], { resources: [12, 1, 0, 1] })
    children.push(blocked)
    await blocked.waitFor('stderr', waiting)
    expect(await cancel(blocked)).toBe('SIGTERM')
    const fits = start(root, root, ['true'], { resources: [22, 1, 0, 1] })
    children.push(fits)
    expect((await fits.closed).code, fits.stderr).toBe(0)
  } finally {
    holder.kill('SIGKILL')
    await settle(children, root)
  }
})

it.skipIf(process.platform !== 'linux')('identifies a repository by its origin, not by its directory or inode', () => {
  const root = mkdtempSync(join(tmpdir(), 'omp-heavy-identity-'))
  const git = (...args: string[]) => {
    const result = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8' })
    expect(result.status, result.stderr).toBe(0)
  }
  const identify = (path: string, env = {}) => {
    const script = [
      'import runpy, sys',
      'w = runpy.run_path(sys.argv[1])',
      "print(w['history']['repository_identity'](w['priority']['clone_directory'](w['Path'].cwd())))",
    ].join('\n')
    const result = spawnSync('python3', ['-I', '-c', script, wrapper], {
      cwd: join(root, path),
      env: { ...process.env, ...env },
      encoding: 'utf8',
    })
    expect(result.status, result.stderr).toBe(0)
    return result.stdout.trim()
  }
  try {
    git('init', '-q', '--separate-git-dir', join(root, 'common.git'), 'main')
    git('-C', 'main', 'remote', 'add', 'origin', 'https://example.test/one/app.git')
    git(
      '-C',
      'main',
      '-c',
      'user.name=t',
      '-c',
      'user.email=t@example.test',
      'commit',
      '-q',
      '--allow-empty',
      '-m',
      'x',
    )
    git('-C', 'main', 'worktree', 'add', '-q', join(root, 'linked'))
    git('init', '-q', 'app')
    const without = identify('app')
    git('-C', 'app', 'remote', 'add', 'origin', 'https://example.test/one/app.git')
    const clone = identify('app')
    rmSync(join(root, 'app'), { recursive: true })
    git('init', '-q', 'app')
    git('-C', 'app', 'remote', 'add', 'origin', 'https://example.test/two/app.git')
    const main = identify('main')
    expect(main).toMatch(/^[0-9a-f]{16}$/)
    expect([identify('linked'), clone, identify('main', { GIT_DIR: join(root, 'app/.git') })]).toEqual([
      main,
      main,
      main,
    ])
    expect(identify('app')).not.toBe(main)
    git('-C', 'app', 'remote', 'set-url', 'origin', '../base')
    expect([without, identify('.'), identify('app')]).toEqual(['None', 'None', 'None'])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
