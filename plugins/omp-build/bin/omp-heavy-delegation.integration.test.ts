import { mkdirSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { holdSlot, oneSlot, type Running, settle, start, waiting } from './omp-heavy-test-fixture'

const clean = {
  PI_TERMINAL_OWNER_PID: '',
  PI_SESSION_ID: '',
  OMP_REVIEW_DISPATCH_INSTANCE: '',
  OMP_REVIEW_COORDINATOR: '',
  OMP_REVIEW_COORDINATOR_SESSION: '',
  OMP_REVIEW_COORDINATOR_INSTANCE: '',
}

function coordinator(pid: number, session = 'session-alpha', instance = 'instance-alpha') {
  return {
    ...clean,
    PI_TERMINAL_OWNER_PID: String(pid),
    PI_SESSION_ID: session,
    OMP_REVIEW_DISPATCH_INSTANCE: instance,
  }
}

function worker(pid: number, session = 'session-alpha', instance = 'instance-alpha') {
  return {
    ...clean,
    OMP_REVIEW_COORDINATOR: String(pid),
    OMP_REVIEW_COORDINATOR_SESSION: session,
    OMP_REVIEW_COORDINATOR_INSTANCE: instance,
  }
}

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'omp-heavy-delegation-'))
  const runtime = join(root, 'runtime')
  const repo = join(root, 'fictional-repo')
  mkdirSync(runtime)
  mkdirSync(repo)
  const children: Running[] = []
  const launch = (args: string[], env: Record<string, string> = clean, command?: string) => {
    const child = start(repo, runtime, args, { ...oneSlot, env }, command)
    children.push(child)
    return child
  }
  const cli = async (args: string[], env: Record<string, string> = clean) => {
    const child = launch(args, env)
    const result = await child.closed
    return { code: result.code, stdout: child.stdout }
  }
  const status = async () => {
    const result = await cli(['status'])
    expect(result.code).toBe(0)
    return result.stdout
  }
  const job = async (env: Record<string, string>, priority = false) => {
    const child = launch([...(priority ? ['--priority'] : []), process.execPath, '-e', holdSlot(0)], env)
    await child.waitFor('stderr', waiting)
    const pid = child.child.pid
    if (pid === undefined) throw new Error('waiting command has no process ID')
    let id = ''
    await expect
      .poll(
        async () => {
          const output = await status()
          const line = output.split('\n').find((entry) => entry.startsWith('WAIT #') && entry.includes(` pid=${pid} `))
          id = line?.match(/(?:^| )ticket=(\d{20}\.\d+)(?: |$)/)?.[1] ?? ''
          return id
        },
        { timeout: 5000 },
      )
      .not.toBe('')
    return { child, id }
  }
  const expectPriority = (output: string, id: string, priority: string) => {
    const line = output.split('\n').find((entry) => entry.includes(`ticket=${id} `))
    expect(line).toMatch(/^WAIT #\d+ pid=\d+ /)
    expect(line).toContain(`priority=${priority}`)
    expect(line).toContain('fictional-repo')
  }
  return { root, repo, children, launch, cli, job, status, expectPriority }
}

it.skipIf(process.platform !== 'linux')(
  'requires an explicit live coordinator grant and scopes promotions to its own waiters',
  async () => {
    const f = fixture()
    try {
      const holder = f.launch([process.execPath, '-e', holdSlot(0)])
      await holder.waitFor('stdout', 'ready omp-heavy.lock\n')
      const own = await f.job(worker(process.pid))
      const foreignSession = await f.job(worker(process.pid, 'session-beta'))
      const foreignInstance = await f.job(worker(process.pid, 'session-alpha', 'instance-beta'))
      const holderPid = holder.child.pid
      if (holderPid === undefined) throw new Error('slot holder has no process ID')
      const foreignPid = await f.job(worker(holderPid))
      const operator = await f.job(clean, true)
      const identity = coordinator(process.pid)
      expect((await f.cli(['priority', 'whoami'], clean)).code).not.toBe(0)
      expect((await f.cli(['priority', 'whoami'], { ...identity, PI_SESSION_ID: '' })).code).not.toBe(0)
      expect((await f.cli(['priority', 'whoami'], { ...identity, OMP_REVIEW_DISPATCH_INSTANCE: '' })).code).not.toBe(0)
      expect((await f.cli(['priority', 'whoami'], { ...identity, PI_TERMINAL_OWNER_PID: '' })).code).not.toBe(0)
      const who = await f.cli(['priority', 'whoami'], identity)
      expect(who.code).toBe(0)
      const handle = who.stdout.trim()
      expect(handle).not.toBe('')
      expect(who.stdout).toBe(`${handle}\n`)

      // Review coordinator context alone does not grant authority.
      expect((await f.cli(['priority', 'ticket', own.id, 'on'], identity)).code).not.toBe(0)
      expect((await f.cli(['priority', 'ticket', own.id, 'on'], worker(process.pid))).code).not.toBe(0)
      let snapshot = await f.status()
      for (const item of [own, foreignSession, foreignInstance, foreignPid]) {
        f.expectPriority(snapshot, item.id, 'normal')
      }
      f.expectPriority(snapshot, operator.id, 'operator')

      expect((await f.cli(['priority', 'delegate', handle, 'on'])).code).toBe(0)
      expect((await f.cli(['priority', 'ticket', own.id, 'on'], identity)).code).toBe(0)
      expect(
        (await f.cli(['priority', 'ticket', own.id, 'on'], coordinator(process.pid, 'session-beta'))).code,
      ).not.toBe(0)
      expect(
        (await f.cli(['priority', 'ticket', own.id, 'on'], coordinator(process.pid, 'session-alpha', 'instance-beta')))
          .code,
      ).not.toBe(0)
      for (const item of [foreignSession, foreignInstance, foreignPid, operator]) {
        expect((await f.cli(['priority', 'ticket', item.id, 'on'], identity)).code).not.toBe(0)
        expect((await f.cli(['priority', 'ticket', item.id, 'off'], identity)).code).not.toBe(0)
      }
      expect((await f.cli(['priority', 'ticket', String(own.child.child.pid), 'on'], identity)).code).not.toBe(0)
      expect((await f.cli(['priority', 'ticket', '1', 'on'], identity)).code).not.toBe(0)
      expect((await f.cli(['priority', 'repo', f.repo, '60'], identity)).code).not.toBe(0)
      expect((await f.cli(['priority', 'delegate', handle, 'on'], identity)).code).not.toBe(0)
      const denied = await f.cli(['--priority', process.execPath, '-e', "process.stdout.write('unexpected')"], identity)
      expect(denied.code).not.toBe(0)
      expect(denied.stdout).not.toContain('unexpected')
      const deniedWorker = await f.cli(['--priority', process.execPath, '-e', "process.stdout.write('unexpected')"], {
        ...worker(process.pid),
        PI_TERMINAL_OWNER_PID: identity.PI_TERMINAL_OWNER_PID,
        PI_SESSION_ID: identity.PI_SESSION_ID,
        OMP_REVIEW_DISPATCH_INSTANCE: identity.OMP_REVIEW_DISPATCH_INSTANCE,
      })
      expect(deniedWorker.code).not.toBe(0)
      expect(deniedWorker.stdout).not.toContain('unexpected')
      snapshot = await f.status()
      f.expectPriority(snapshot, own.id, 'delegated')
      for (const item of [foreignSession, foreignInstance, foreignPid]) {
        f.expectPriority(snapshot, item.id, 'normal')
      }
      f.expectPriority(snapshot, operator.id, 'operator')

      expect((await f.cli(['priority', 'ticket', own.id, 'off'], identity)).code).toBe(0)
      f.expectPriority(await f.status(), own.id, 'normal')
      expect((await f.cli(['priority', 'ticket', own.id, 'on'], identity)).code).toBe(0)
      expect((await f.cli(['priority', 'ticket', own.id, 'on'])).code).toBe(0)
      f.expectPriority(await f.status(), own.id, 'operator')
      expect((await f.cli(['priority', 'ticket', own.id, 'off'])).code).toBe(0)
      f.expectPriority(await f.status(), own.id, 'delegated')
      expect((await f.cli(['priority', 'ticket', own.id, 'on'])).code).toBe(0)
      expect((await f.cli(['priority', 'delegate', handle, 'off'])).code).toBe(0)
      snapshot = await f.status()
      f.expectPriority(snapshot, own.id, 'operator')
      f.expectPriority(snapshot, operator.id, 'operator')
      expect((await f.cli(['priority', 'ticket', own.id, 'on'], identity)).code).not.toBe(0)
      expect((await f.cli(['priority', 'ticket', own.id, 'off'])).code).toBe(0)
      f.expectPriority(await f.status(), own.id, 'normal')
      expect((await f.cli(['priority', 'delegate', handle, 'on'])).code).toBe(0)
      snapshot = await f.status()
      f.expectPriority(snapshot, own.id, 'normal')
      f.expectPriority(snapshot, operator.id, 'operator')

      holder.child.stdin.end('release\n')
      expect((await holder.closed).code).toBe(0)
      await operator.child.waitFor('stdout', 'ready omp-heavy.lock\n')
      expect(own.child.stdout).toBe('')
      operator.child.child.stdin.end('release\n')
      expect((await operator.child.closed).code).toBe(0)
      await own.child.waitFor('stdout', 'ready omp-heavy.lock\n')
      own.child.child.stdin.end('release\n')
      expect((await own.child.closed).code).toBe(0)
    } finally {
      await settle(f.children, f.root)
    }
  },
  60_000,
)

it.skipIf(process.platform !== 'linux')(
  'drops delegated promotions on revocation and does not restore them on regrant or coordinator restart',
  async () => {
    const f = fixture()
    try {
      const holder = f.launch([process.execPath, '-e', holdSlot(0)])
      await holder.waitFor('stdout', 'ready omp-heavy.lock\n')
      const coordinatorProcess = f.launch(
        ['-e', "process.stdout.write('live\\n'); process.stdin.resume()"],
        clean,
        process.execPath,
      )
      await coordinatorProcess.waitFor('stdout', 'live\n')
      const pid = coordinatorProcess.child.pid
      if (pid === undefined) throw new Error('coordinator has no process ID')
      const identity = coordinator(pid)
      const own = await f.job(worker(pid))
      const direct = await f.job(clean, true)
      const who = await f.cli(['priority', 'whoami'], identity)
      expect(who.code).toBe(0)
      const handle = who.stdout.trim()
      expect(handle).not.toBe('')
      expect((await f.cli(['priority', 'delegate', handle, 'on'])).code).toBe(0)
      expect((await f.cli(['priority', 'ticket', own.id, 'on'], identity)).code).toBe(0)
      f.expectPriority(await f.status(), own.id, 'delegated')
      expect((await f.cli(['priority', 'delegate', handle, 'off'])).code).toBe(0)
      let snapshot = await f.status()
      f.expectPriority(snapshot, own.id, 'normal')
      f.expectPriority(snapshot, direct.id, 'operator')
      expect((await f.cli(['priority', 'delegate', handle, 'on'])).code).toBe(0)
      f.expectPriority(await f.status(), own.id, 'normal')
      expect((await f.cli(['priority', 'ticket', own.id, 'on'], identity)).code).toBe(0)
      coordinatorProcess.child.stdin.end()
      expect((await coordinatorProcess.closed).code).toBe(0)
      snapshot = await f.status()
      f.expectPriority(snapshot, own.id, 'normal')
      f.expectPriority(snapshot, direct.id, 'operator')
      expect((await f.cli(['priority', 'ticket', own.id, 'on'], identity)).code).not.toBe(0)

      const replacement = f.launch(
        ['-e', "process.stdout.write('live\\n'); process.stdin.resume()"],
        clean,
        process.execPath,
      )
      await replacement.waitFor('stdout', 'live\n')
      const replacementPid = replacement.child.pid
      if (replacementPid === undefined) throw new Error('replacement coordinator has no process ID')
      const replacementIdentity = coordinator(replacementPid, 'session-alpha', 'instance-beta')
      const replacementWho = await f.cli(['priority', 'whoami'], replacementIdentity)
      expect(replacementWho.code).toBe(0)
      expect(replacementWho.stdout.trim()).not.toBe(handle)
      expect((await f.cli(['priority', 'ticket', own.id, 'on'], replacementIdentity)).code).not.toBe(0)
      expect((await f.cli(['priority', 'delegate', replacementWho.stdout.trim(), 'on'])).code).toBe(0)
      expect((await f.cli(['priority', 'ticket', own.id, 'on'], replacementIdentity)).code).not.toBe(0)
      snapshot = await f.status()
      f.expectPriority(snapshot, own.id, 'normal')
      f.expectPriority(snapshot, direct.id, 'operator')
    } finally {
      await settle(f.children, f.root)
    }
  },
  60_000,
)
