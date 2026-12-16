import { spawnSync } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { expect } from 'vitest'
import { type Running, start, type TestConfig, waiting } from './omp-heavy-test-fixture'

export const cleanEnv = {
  PI_TERMINAL_OWNER_PID: '',
  PI_SESSION_ID: '',
  OMP_REVIEW_DISPATCH_INSTANCE: '',
  OMP_REVIEW_COORDINATOR: '',
  OMP_REVIEW_COORDINATOR_SESSION: '',
  OMP_REVIEW_COORDINATOR_INSTANCE: '',
}

export function git(cwd: string, ...args: string[]) {
  const result = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8' })
  if (result.status !== 0) throw new Error(result.stderr || `git ${args.join(' ')} failed`)
  return result.stdout.trim()
}

export function initRepo(dir: string) {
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

export async function waitForRegistered(
  cwd: string,
  runtime: string,
  cfg: TestConfig,
  children: Running[],
  job: Running,
) {
  await job.waitFor('stderr', waiting)
  for (let attempt = 0; attempt < 15; attempt++) {
    const text = await runStatus(cwd, runtime, cfg, children)
    const line = text.split('\n').find((entry) => entry.startsWith('WAIT #') && entry.includes(`pid=${job.child.pid} `))
    const ticket = line?.match(/\bticket=(\d{20}\.\d+)\b/)?.[1]
    if (ticket) return ticket
  }
  throw new Error(`waiter pid=${job.child.pid} did not register a ticket`)
}

export function runStatus(cwd: string, runtime: string, cfg: TestConfig, children: Running[]) {
  const child = start(cwd, runtime, ['status'], { ...cfg, env: cleanEnv })
  children.push(child)
  return child.closed.then((res) => {
    expect(res.code, child.stderr).toBe(0)
    return child.stdout
  })
}
