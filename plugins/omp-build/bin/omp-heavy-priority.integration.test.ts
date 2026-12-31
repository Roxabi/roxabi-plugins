import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { holdSlot, oneSlot, type Running, settle, start, waiting, wrapper } from './omp-heavy-test-fixture'

const env = {
  OMPCODE: '',
  PI_SESSION_FILE: '',
  PI_TERMINAL_OWNER_PID: '',
}
const config = { ...oneSlot, env }
const record = "require('node:fs').appendFileSync(process.argv[1], process.argv[2] + '\\n')"

type Job = { id: string; running: Running }

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'omp-heavy-priority-'))
  const runtime = join(root, 'runtime')
  const log = join(root, 'order.log')
  const clock = join(root, 'clock')
  mkdirSync(runtime)
  writeFileSync(clock, '0')
  const script = [
    'import os, runpy, sys, time',
    'from pathlib import Path',
    'wrapper, clock = sys.argv[1:3]',
    'original_time = time.monotonic',
    'time.monotonic = lambda: original_time() + float(open(clock).read())',
    "main = runpy.run_path(wrapper)['main']",
    'allowed = set(range(1))',
    'def sample(pid=0):',
    "    armed = Path(clock + '.armed')",
    '    if armed.exists() and armed.read_text() == str(os.getpid()):',
    "        Path(clock + '.next').write_text('120')",
    "        os.replace(clock + '.next', clock)",
    "        Path(clock + '.witness').write_text(str(os.getpid()))",
    '        armed.unlink()',
    '    return (11, 1, 0, allowed, 1)',
    "main.__globals__['resources'] = sample",
    "main.__globals__['RAMP_SECONDS'] = 0",
    'sys.argv = [wrapper, *sys.argv[3:]]',
    'sys.exit(main())',
  ].join('\n')
  const children: Running[] = []
  const launch = (cwd: string, args: string[], mounted = false) => {
    const device = [
      'import os',
      'from pathlib import Path',
      'original_stat = Path.stat',
      'def mounted_stat(self, *args, **kwargs):',
      '    result = original_stat(self, *args, **kwargs)',
      '    if str(self) == os.getcwd():',
      '        values = list(result)',
      '        values[2] += 1',
      '        return os.stat_result(values)',
      '    return result',
      'Path.stat = mounted_stat',
    ].join('\n')
    const running = start(
      cwd,
      runtime,
      ['-I', '-c', mounted ? `${device}\n${script}` : script, wrapper, clock, ...args],
      config,
      'python3',
    )
    children.push(running)
    return running
  }
  const command = async (args: string[]) => {
    const running = launch(root, args)
    const result = await running.closed
    return { ...result, stdout: running.stdout, stderr: running.stderr }
  }
  const status = async () => {
    const result = await command(['status'])
    expect(result.code, result.stderr).toBe(0)
    return result.stdout
  }
  const holder = async () => {
    const running = launch(root, [processExec, '-e', holdSlot(0)])
    await running.waitFor('stdout', 'ready omp-heavy.lock\n')
    return running
  }
  const queue = async (name: string, cwd = root, priority = false, mounted = false): Promise<Job> => {
    const running = launch(
      cwd,
      [...(priority ? ['--priority', '--'] : []), processExec, '-e', record, log, name],
      mounted,
    )
    await running.waitFor('stderr', waiting)
    let id: string | undefined
    for (let attempt = 0; attempt < 10 && !id; attempt++) {
      const text = await status()
      const line = text
        .split('\n')
        .find((entry) => entry.startsWith('WAIT #') && entry.includes(`pid=${running.child.pid} `))
      id = line?.match(/\bticket=(\d{20}\.\d+)\b/)?.[1]
    }
    expect(id).toMatch(/^\d{20}\.\d+$/)
    if (!id) throw new Error('waiter did not register a ticket')
    return { id, running }
  }
  const check = async (expected: Array<[Job, string]>) => {
    const text = await status()
    const lines = text.split('\n').filter((line) => line.startsWith('WAIT #'))
    expect(lines).toHaveLength(expected.length)
    expected.forEach(([job, priority], index) => {
      expect(lines[index]).toMatch(new RegExp(`^WAIT #${index + 1} pid=${job.running.child.pid} `))
      expect(lines[index]).toContain(`ticket=${job.id}`)
      expect(lines[index]).toContain(`priority=${priority}`)
    })
    return text
  }
  const priority = async (...args: string[]) => {
    const result = await command(['priority', ...args])
    expect(result.code, result.stderr).toBe(0)
  }
  const drain = async (active: Running, jobs: Job[], order: string[]) => {
    for (const job of jobs) expect(job.running.stdout).toBe('')
    expect(active.child.exitCode).toBeNull()
    active.child.stdin.end('release\n')
    expect((await active.closed).code).toBe(0)
    for (const job of jobs) expect((await job.running.closed).code, job.running.stderr).toBe(0)
    expect(readFileSync(log, 'utf8')).toBe(`${order.join('\n')}\n`)
  }
  const advanceClock = (seconds: number) => {
    writeFileSync(`${clock}.next`, String(seconds))
    renameSync(`${clock}.next`, clock)
  }
  const armSample = (job: Job) => writeFileSync(`${clock}.armed`, String(job.running.child.pid))
  const sampleWitness = () => readFileSync(`${clock}.witness`, 'utf8')
  return {
    root,
    runtime,
    children,
    command,
    holder,
    queue,
    check,
    priority,
    drain,
    advanceClock,
    armSample,
    sampleWitness,
  }
}

const processExec = process.execPath

it.skipIf(process.platform !== 'linux')('drains legacy waiters without claiming they can be promoted', async () => {
  const f = fixture()
  try {
    const active = await f.holder()
    const old = [
      'import fcntl, json, os, sys',
      "ticket = '00000000000000000001.' + str(os.getpid())",
      "fd = os.open('omp-heavy.ticket.' + ticket, os.O_CREAT | os.O_WRONLY, 0o600)",
      'fcntl.flock(fd, fcntl.LOCK_EX)',
      "os.write(fd, json.dumps({'pid': os.getpid()}).encode())",
      "print('ready', flush=True)",
      'sys.stdin.readline()',
    ].join('\n')
    const legacy = start(f.runtime, f.runtime, ['-I', '-c', old], config, 'python3')
    f.children.push(legacy)
    await legacy.waitFor('stdout', 'ready\n')
    const id = `00000000000000000001.${legacy.child.pid}`
    const urgent = await f.queue('urgent', f.root, true)
    await f.check([
      [{ id, running: legacy }, 'legacy'],
      [urgent, 'operator'],
    ])
    expect((await f.command(['priority', 'ticket', id, 'on'])).code).not.toBe(0)
    legacy.child.stdin.end('release\n')
    expect((await legacy.closed).code).toBe(0)
    await f.drain(active, [urgent], ['urgent'])
  } finally {
    await settle(f.children, f.root)
  }
})

function git(cwd: string, ...args: string[]) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, ...env } })
  expect(result.status, result.stderr).toBe(0)
  return result.stdout.trim()
}

it.skipIf(process.platform !== 'linux')(
  'admits four promoted jobs FIFO ahead of an older normal job without preempting the holder',
  async () => {
    const f = fixture()
    try {
      const active = await f.holder()
      const normal = await f.queue('normal')
      const first = await f.queue('first')
      const second = await f.queue('second', f.root, true)
      const third = await f.queue('third')
      const fourth = await f.queue('fourth', f.root, true)
      const expired = await f.command(['--wait-timeout', '0.2', '--priority', '--exec-timeout', '1', 'true'])
      expect(expired.code).toBe(124)
      expect(expired.stderr).toContain(waiting)
      expect((await f.command(['priority', 'ticket', String(first.running.child.pid), 'on'])).code).not.toBe(0)
      expect((await f.command(['priority', 'ticket', '1', 'on'])).code).not.toBe(0)
      await f.priority('ticket', third.id, 'on')
      await f.priority('ticket', first.id, 'on')
      await f.check([
        [first, 'operator'],
        [second, 'operator'],
        [third, 'operator'],
        [fourth, 'operator'],
        [normal, 'normal'],
      ])
      await f.priority('ticket', first.id, 'off')
      await f.check([
        [second, 'operator'],
        [third, 'operator'],
        [fourth, 'operator'],
        [normal, 'normal'],
        [first, 'normal'],
      ])
      await f.priority('ticket', first.id, 'on')
      await f.check([
        [first, 'operator'],
        [second, 'operator'],
        [third, 'operator'],
        [fourth, 'operator'],
        [normal, 'normal'],
      ])
      await f.drain(active, [normal, first, second, third, fourth], ['first', 'second', 'third', 'fourth', 'normal'])
      for (const action of ['on', 'off']) {
        const stale = await f.command(['priority', 'ticket', first.id, action])
        expect(stale.code).not.toBe(0)
      }
    } finally {
      await settle(f.children, f.root)
    }
  },
  30_000,
)

it.skipIf(process.platform !== 'linux')(
  'prioritizes existing and future worktrees of one clone, not a same-name clone, and revokes immediately',
  async () => {
    const f = fixture()
    try {
      const origin = join(f.root, 'origin')
      const parentA = join(f.root, 'a')
      const parentB = join(f.root, 'b')
      for (const dir of [origin, parentA, parentB]) mkdirSync(dir)
      git(origin, 'init')
      const tree = git(origin, 'mktree')
      const commit = git(
        origin,
        '-c',
        'user.name=Test User',
        '-c',
        'user.email=test@example.invalid',
        'commit-tree',
        tree,
        '-m',
        'Initial',
      )
      git(origin, 'update-ref', 'refs/heads/main', commit)
      git(origin, 'symbolic-ref', 'HEAD', 'refs/heads/main')
      const clone = join(parentA, 'project')
      const other = join(parentB, 'project')
      const worktree = join(f.root, 'worktree')
      const futureWorktree = join(f.root, 'future-worktree')
      git(f.root, 'clone', origin, clone)
      git(f.root, 'clone', origin, other)
      git(clone, 'worktree', 'add', '--detach', worktree)
      const active = await f.holder()
      const normal = await f.queue('normal', other)
      const existing = await f.queue('existing', worktree)
      await f.priority('repo', clone, '60')
      git(clone, 'worktree', 'add', '--detach', futureWorktree)
      const future = await f.queue('future', futureWorktree)
      const text = await f.check([
        [existing, 'repo'],
        [future, 'repo'],
        [normal, 'normal'],
      ])
      expect(text).toContain('project')
      await f.priority('repo', worktree, 'off')
      await f.check([
        [normal, 'normal'],
        [existing, 'normal'],
        [future, 'normal'],
      ])
      await f.drain(active, [normal, existing, future], ['normal', 'existing', 'future'])
      const nextHolder = await f.holder()
      const nextNormal = await f.queue('next-normal', other)
      const nextExisting = await f.queue('next-existing', worktree)
      await f.priority('repo', clone, '60')
      const nextFuture = await f.queue('next-future', futureWorktree)
      await f.check([
        [nextExisting, 'repo'],
        [nextFuture, 'repo'],
        [nextNormal, 'normal'],
      ])
      await f.drain(
        nextHolder,
        [nextNormal, nextExisting, nextFuture],
        ['normal', 'existing', 'future', 'next-existing', 'next-future', 'next-normal'],
      )
    } finally {
      await settle(f.children, f.root)
    }
  },
  30_000,
)

it.skipIf(process.platform !== 'linux')(
  'keeps a moved clone priority and excludes a replacement at its old path',
  async () => {
    const f = fixture()
    try {
      const origin = join(f.root, 'origin')
      const original = join(f.root, 'project')
      const moved = join(f.root, 'moved')
      mkdirSync(origin)
      git(origin, 'init')
      git(f.root, 'clone', origin, original)
      const active = await f.holder()
      const existing = await f.queue('existing', original)
      await f.priority('repo', original, '60')
      await f.check([[existing, 'repo']])
      renameSync(original, moved)
      git(f.root, 'clone', origin, original)
      const nested = join(moved, 'nested')
      mkdirSync(nested)
      const replacement = await f.queue('replacement', original)
      const relocated = await f.queue('relocated', moved)
      const subdir = await f.queue('subdir', nested)
      await f.check([
        [existing, 'repo'],
        [relocated, 'repo'],
        [subdir, 'repo'],
        [replacement, 'normal'],
      ])
      await f.priority('repo', nested, 'off')
      await f.check([
        [existing, 'normal'],
        [replacement, 'normal'],
        [relocated, 'normal'],
        [subdir, 'normal'],
      ])
      await f.drain(
        active,
        [existing, replacement, relocated, subdir],
        ['existing', 'replacement', 'relocated', 'subdir'],
      )
    } finally {
      await settle(f.children, f.root)
    }
  },
  30_000,
)

it.skipIf(process.platform !== 'linux')(
  'revokes from a lookalike but preserves a real nested bare repository',
  async () => {
    const f = fixture()
    try {
      const repo = join(f.root, 'repo')
      const fixtureDir = join(repo, 'fixture')
      const bare = join(repo, 'bare')
      git(f.root, 'init', repo)
      git(repo, 'init', '--bare', bare)
      mkdirSync(join(fixtureDir, 'objects'), { recursive: true })
      mkdirSync(join(fixtureDir, 'refs'))
      writeFileSync(join(fixtureDir, 'HEAD'), 'not a ref\n')
      const common = (dir: string) => git(dir, 'rev-parse', '--path-format=absolute', '--git-common-dir')
      expect(common(fixtureDir)).toBe(common(repo))
      expect(common(bare)).not.toBe(common(repo))
      const active = await f.holder()
      const first = await f.queue('first', repo)
      await f.priority('repo', repo, '60')
      const nested = await f.queue('nested', fixtureDir)
      const separate = await f.queue('bare', bare)
      await f.check([
        [first, 'repo'],
        [nested, 'repo'],
        [separate, 'normal'],
      ])
      await f.priority('repo', bare, '60')
      await f.priority('repo', fixtureDir, 'off')
      const later = await f.queue('later', fixtureDir)
      await f.check([
        [separate, 'repo'],
        [first, 'normal'],
        [nested, 'normal'],
        [later, 'normal'],
      ])
      await f.drain(active, [first, nested, separate, later], ['bare', 'first', 'nested', 'later'])
    } finally {
      await settle(f.children, f.root)
    }
  },
  30_000,
)

it.skipIf(process.platform !== 'linux')(
  'withdraws priority from the same clone Git discovers for each HEAD separator',
  async () => {
    const f = fixture()
    try {
      const parent = join(f.root, 'parent')
      const nested = join(parent, 'nested')
      git(f.root, 'init', parent)
      git(parent, 'init', '--bare', nested)
      const common = (dir: string) => git(dir, 'rev-parse', '--path-format=absolute', '--git-common-dir')
      const parentId = common(parent)
      const nestedId = common(nested)
      expect(nestedId).not.toBe(parentId)
      const active = await f.holder()
      const outer = await f.queue('outer', parent)
      const inner = await f.queue('inner', nested)
      for (const separator of [' ', '\t', '\r', '\n', '\v', '\f']) {
        await f.priority('repo', parent, '60')
        writeFileSync(join(nested, 'HEAD'), 'ref: refs/heads/main\n')
        await f.priority('repo', nested, '60')
        writeFileSync(join(nested, 'HEAD'), `ref:${separator}refs/heads/main\n`)
        const target = common(nested)
        expect([parentId, nestedId]).toContain(target)
        await f.priority('repo', nested, 'off')
        const [withdrawn, retained] = target === parentId ? [outer, inner] : [inner, outer]
        await f.check([
          [retained, 'repo'],
          [withdrawn, 'normal'],
        ])
      }
      writeFileSync(join(nested, 'HEAD'), 'ref: refs/heads/main\n')
      await f.priority('repo', nested, 'off')
      await f.drain(active, [outer, inner], ['outer', 'inner'])
    } finally {
      await settle(f.children, f.root)
    }
  },
  30_000,
)

it.skipIf(process.platform !== 'linux')(
  'retains a clone grant without local config but not across a filesystem boundary',
  async () => {
    const f = fixture()
    try {
      const origin = join(f.root, 'origin')
      const clone = join(f.root, 'clone')
      const mounted = join(clone, 'mounted')
      mkdirSync(origin)
      git(origin, 'init')
      git(f.root, 'clone', origin, clone)
      mkdirSync(mounted)
      const active = await f.holder()
      const existing = await f.queue('existing', clone)
      await f.priority('repo', clone, '60')
      await f.check([[existing, 'repo']])
      renameSync(join(clone, '.git', 'config'), join(f.root, 'saved-config'))
      const acrossDevice = await f.queue('mounted', mounted, false, true)
      const future = await f.queue('future', clone)
      await f.check([
        [existing, 'repo'],
        [future, 'repo'],
        [acrossDevice, 'normal'],
      ])
      await f.priority('repo', clone, 'off')
      await f.check([
        [existing, 'normal'],
        [future, 'normal'],
        [acrossDevice, 'normal'],
      ])
      await f.drain(active, [existing, acrossDevice, future], ['existing', 'mounted', 'future'])
    } finally {
      await settle(f.children, f.root)
    }
  },
  30_000,
)

it.skipIf(process.platform !== 'linux')(
  'rechecks priority when a repository grant expires during the selected waiter resource sample',
  async () => {
    const f = fixture()
    try {
      const repo = join(f.root, 'project')
      mkdirSync(repo)
      git(repo, 'init')
      const active = await f.holder()
      const promoted = await f.queue('promoted', repo)
      const normal = await f.queue('normal')
      const other = await f.queue('other', f.root, true)
      await f.priority('repo', repo, '60')
      await f.check([
        [promoted, 'repo'],
        [other, 'operator'],
        [normal, 'normal'],
      ])
      f.armSample(promoted)
      await f.drain(active, [normal, promoted, other], ['other', 'promoted', 'normal'])
      expect(f.sampleWitness()).toBe(String(promoted.running.child.pid))
    } finally {
      await settle(f.children, f.root)
    }
  },
  30_000,
)

it.skipIf(process.platform !== 'linux')(
  'expires a repository promotion and restores normal fairness ordering',
  async () => {
    const f = fixture()
    try {
      const repo = join(f.root, 'project')
      mkdirSync(repo)
      git(repo, 'init')
      const active = await f.holder()
      const normal = await f.queue('normal')
      const promoted = await f.queue('promoted', repo)
      for (const invalid of ['0', '-1', 'NaN', 'inf']) {
        expect((await f.command(['priority', 'repo', repo, invalid])).code).not.toBe(0)
      }
      await f.priority('repo', repo, '60')
      await f.check([
        [promoted, 'repo'],
        [normal, 'normal'],
      ])
      f.advanceClock(120)
      await f.check([
        [promoted, 'normal'],
        [normal, 'normal'],
      ])
      // The non-Git incumbent has released its slot by admission time.
      await f.drain(active, [normal, promoted], ['normal', 'promoted'])
    } finally {
      await settle(f.children, f.root)
    }
  },
  30_000,
)

it.skipIf(process.platform !== 'linux')(
  'keeps operator promotions from a previous version and ignores its delegation',
  async () => {
    const f = fixture()
    try {
      const repo = join(f.root, 'project')
      mkdirSync(repo)
      git(repo, 'init')
      const active = await f.holder()
      const delegated = await f.queue('delegated')
      const promoted = await f.queue('promoted', repo)
      const chosen = await f.queue('chosen')
      await f.priority('repo', repo, '60')
      await f.priority('ticket', chosen.id, 'on')

      // What the previous version also wrote: a grant, its promotion and the launcher of each ticket.
      const handle = `h1.${process.pid}.1.${'0'.repeat(32)}`
      const file = join(f.runtime, 'omp-heavy.priority.json')
      const state = JSON.parse(readFileSync(file, 'utf8'))
      state.grants = { [handle]: true }
      state.tickets[`omp-heavy.ticket.${delegated.id}`] = { delegate: handle }
      state.tickets[`omp-heavy.ticket.${chosen.id}`].delegate = handle
      writeFileSync(file, JSON.stringify(state))
      for (const job of [delegated, promoted, chosen]) {
        const ticket = join(f.runtime, `omp-heavy.ticket.${job.id}`)
        writeFileSync(ticket, JSON.stringify({ ...JSON.parse(readFileSync(ticket, 'utf8')), launcher: handle }))
      }

      const text = await f.check([
        [promoted, 'repo'],
        [chosen, 'operator'],
        [delegated, 'normal'],
      ])
      expect(text).not.toContain(handle)
      await f.priority('ticket', delegated.id, 'off')
      const written = JSON.parse(readFileSync(file, 'utf8'))
      expect(written.grants).toEqual({})
      expect(JSON.stringify(written)).not.toContain(handle)
      expect(written.repos).toEqual(state.repos)
      await f.check([
        [promoted, 'repo'],
        [chosen, 'operator'],
        [delegated, 'normal'],
      ])
      await f.drain(active, [delegated, promoted, chosen], ['promoted', 'chosen', 'delegated'])
    } finally {
      await settle(f.children, f.root)
    }
  },
  30_000,
)
