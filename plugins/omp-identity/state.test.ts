import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import {
  captureParentBinding,
  countActiveWip,
  extractIssueFromBranch,
  formatOmpStatus,
  type PaneState,
  paneDirectory,
  processAlive,
  processStart,
  pruneStalePaneStates,
  registryPath,
  removePaneState,
  repoNameFromCommonDir,
  resolveRole,
  safeDirectory,
  writePaneState,
} from './state.ts'

vi.mock('bun:sqlite', () => ({ Database: class {} }))

const base: PaneState = {
  schema: 1,
  pane: '123',
  pid: 1,
  repo: 'example-app',
  branch: 'feat/42-auth',
  issue: 42,
  role: 'solo',
  updatedAt: 1,
}

describe('identity state', () => {
  it('uses the common Git directory and only accepts branch conventions', () => {
    expect(repoNameFromCommonDir('/repos/example-app/.git')).toBe('example-app')
    expect(repoNameFromCommonDir('/repos/example-app.git')).toBe('example-app')
    for (const branch of [
      'feat/42-auth',
      'fix/42',
      'chore/42-cleanup',
      'perf/42-speed',
      'refactor/42-core',
      'issue-42',
      'issue/42',
      'pr-42',
      'pr/42',
      '#42',
    ])
      expect(extractIssueFromBranch(branch)).toBe(42)
    for (const branch of ['feat/0-test', 'feat/20261216-test', 'release/42', 'feat/1234567-test', 'feature/42'])
      expect(extractIssueFromBranch(branch)).toBeUndefined()
  })

  it('formats each role without displaying repository keys or worktree paths', () => {
    expect(formatOmpStatus({ ...base, repoKey: '/private/.git' })).toBe('example-app · feat/42-auth · #42')
    expect(formatOmpStatus({ ...base, role: 'orchestrator', wipActive: 2, wipLimit: 4 })).toBe(
      '★ ORCH · example-app · feat/42-auth · #42 · 2/4 WIP',
    )
    expect(formatOmpStatus({ ...base, role: 'orchestrator', orchestratorPane: '9', pr: 55 })).toBe(
      '★ ORCH · example-app · feat/42-auth · #55',
    )
    expect(formatOmpStatus({ ...base, role: 'orchestrator', orchestratorPane: '9', issue: undefined })).toBe(
      '★ ORCH · example-app · feat/42-auth',
    )
    expect(
      formatOmpStatus({
        ...base,
        role: 'bound',
        pr: 55,
        orchestratorAlive: true,
        orchestratorPid: 20,
        budget: 'bounded',
      }),
    ).toBe('↳ example-app · feat/42-auth · #55 · bound → ORCH (pid 20 · bounded)')
    expect(formatOmpStatus({ ...base, role: 'bound', orchestratorAlive: false, orchestratorPid: 20 })).toContain(
      'ORCH offline (pid 20)',
    )
    expect(formatOmpStatus({ ...base, repo: undefined })).toBeUndefined()
  })

  it('selects cache paths and rejects overly permissive directories', () => {
    expect(paneDirectory({ OMP_IDENTITY_DIR: '/override', XDG_RUNTIME_DIR: '/runtime' })).toBe('/override')
    expect(paneDirectory({ XDG_RUNTIME_DIR: '/runtime' })).toBe('/runtime/omp-panes')
    expect(paneDirectory({ XDG_STATE_HOME: '/state' })).toBe('/state/omp-identity/panes')
    expect(paneDirectory({ HOME: '/home/example' })).toBe('/home/example/.local/state/omp-identity/panes')
    expect(paneDirectory({ TMPDIR: '/var/tmp' })).toBeUndefined()
    expect(registryPath({ OMP_ORCHESTRATORS_REGISTRY: '/registry' })).toBe('/registry')
    expect(registryPath({ TMPDIR: '/var/tmp' })).toBe('/tmp/omp-orchestrators.json')
    expect(processAlive(process.pid, processStart(process.pid))).toBe(true)
    if (process.platform === 'linux') expect(processAlive(process.pid, '0')).toBe(false)
    expect(resolveRole(undefined, undefined, undefined, { OMP_REVIEW_COORDINATOR: String(process.pid) }).role).toBe(
      'solo',
    )

    if (typeof process.getuid === 'function') {
      const root = mkdtempSync(join(tmpdir(), 'omp-identity-perms-'))
      try {
        const loose = join(root, 'loose')
        mkdirSync(loose, { mode: 0o755 })
        chmodSync(loose, 0o755)
        expect(() => safeDirectory(loose)).toThrow(/permissions/i)
        chmodSync(loose, 0o700)
        expect(() => safeDirectory(loose)).not.toThrow()
        const link = join(root, 'link')
        symlinkSync(loose, link)
        expect(() => safeDirectory(join(link, 'panes'))).toThrow(/symlink/i)
        expect(() => safeDirectory(`${link}/../panes`)).toThrow(/traversal/i)
      } finally {
        rmSync(root, { recursive: true, force: true })
      }
    }
  })

  it('reads array orchestrator claims (session_id / tern_pane / slug) for both orchestrator and bound roles', () => {
    const dir = mkdtempSync(join(tmpdir(), 'omp-identity-unit-'))
    try {
      const reg = join(dir, 'orchestrators.json')
      writeFileSync(
        reg,
        JSON.stringify([
          {
            repo: '/repos/alpha/.git',
            slug: 'alpha',
            role: 'repo-orchestrator',
            pid: process.pid,
            proc_start: processStart(process.pid),
            session_id: 'orch-sess',
            instance_id: 'inst-1',
            tern_pane: '9001',
            wip_limit: 5,
            claimed_at: '2026-01-01T00:00:00Z',
          },
        ]),
      )

      const orch = resolveRole(undefined, 'orch-sess', '9001', { OMP_ORCHESTRATORS_REGISTRY: reg }, process.pid)
      expect(orch.role).toBe('orchestrator')
      if (orch.role === 'orchestrator') {
        expect(orch.claimedRepo).toBe('alpha')
        expect(orch.wipActive).toBeNull()
        expect(orch).not.toHaveProperty('orchestratorPane')
        expect(orch.wipLimit).toBe(5)
      }

      const bound = resolveRole(
        '/repos/alpha/.git',
        'child-sess',
        '9002',
        {
          OMP_ORCHESTRATORS_REGISTRY: reg,
          OMP_REVIEW_COORDINATOR: String(process.pid),
          OMP_REVIEW_COORDINATOR_SESSION: 'orch-sess',
          OMP_REVIEW_BUDGET: 'bounded',
        },
        process.pid + 1,
      )
      expect(bound.role).toBe('bound')
      if (bound.role === 'bound') {
        expect(bound.orchestratorPane).toBe('9001')
        expect(bound.orchestratorAlive).toBe(true)
        expect(bound.orchestratorProcStart).toBe(processStart(process.pid))
        expect(bound.orchestratorSessionId).toBe('orch-sess')
        expect(bound.budget).toBe('bounded')
      }
      writeFileSync(
        reg,
        JSON.stringify([
          {
            repo: '/repos/alpha/.git',
            pid: process.pid,
            proc_start: '0',
            session_id: 'orch-sess',
            tern_pane: '9001',
          },
        ]),
      )
      const reused = resolveRole(
        '/repos/alpha/.git',
        'child',
        '9002',
        {
          OMP_ORCHESTRATORS_REGISTRY: reg,
          OMP_REVIEW_COORDINATOR: String(process.pid),
          OMP_REVIEW_COORDINATOR_SESSION: 'orch-sess',
        },
        process.pid + 1,
      )
      expect(reused.role).toBe('bound')
      if (reused.role === 'bound') {
        expect(reused.orchestratorProcStart).toBe('0')
        expect(reused.orchestratorAlive).toBe(false)
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('pins the original parent and never adopts a later or mismatched claim', () => {
    const dir = mkdtempSync(join(tmpdir(), 'omp-identity-parent-'))
    try {
      const reg = join(dir, 'registry')
      const env = {
        OMP_ORCHESTRATORS_REGISTRY: reg,
        OMP_REVIEW_COORDINATOR: String(process.pid),
        OMP_REVIEW_COORDINATOR_SESSION: 'parent',
        OMP_REVIEW_COORDINATOR_INSTANCE: 'first',
      }
      const claim = {
        pid: process.pid,
        proc_start: processStart(process.pid),
        session_id: 'parent',
        instance_id: 'first',
      }
      const missing = captureParentBinding(env, process.pid + 1)
      if (!missing) throw new Error('Expected the dispatch binding without a registry claim')
      writeFileSync(reg, JSON.stringify([claim]))
      const role = () => resolveRole(undefined, 'child', undefined, env, process.pid + 1, missing)
      expect(role()).toMatchObject({ role: 'bound', orchestratorAlive: false })
      const captured = captureParentBinding(env, process.pid + 1)
      if (!captured) throw new Error('Expected the dispatch binding with a registry claim')
      expect(resolveRole(undefined, 'child', undefined, env, process.pid + 1, captured)).toMatchObject({
        role: 'bound',
        orchestratorAlive: true,
        orchestratorProcStart: claim.proc_start,
      })
      writeFileSync(reg, JSON.stringify([claim, { ...claim, session_id: 'child', slug: 'claimed', tern_pane: '42' }]))
      expect(resolveRole(undefined, 'child', '42', env, process.pid + 1, captured)).toMatchObject({
        role: 'orchestrator',
        claimedRepo: 'claimed',
      })
      writeFileSync(reg, JSON.stringify([claim]))
      expect(resolveRole(undefined, 'child', '42', env, process.pid + 1, captured)).toMatchObject({
        role: 'bound',
        orchestratorAlive: true,
        orchestratorProcStart: claim.proc_start,
        orchestratorSessionId: 'parent',
      })
      writeFileSync(reg, JSON.stringify([{ ...claim, proc_start: '0' }]))
      expect(resolveRole(undefined, 'child', undefined, env, process.pid + 1, captured)).toMatchObject({
        orchestratorAlive: true,
        orchestratorProcStart: claim.proc_start,
      })
      writeFileSync(reg, JSON.stringify([{ ...claim, instance_id: 'other' }]))
      expect(captureParentBinding(env, process.pid + 1)).toMatchObject({ valid: false })
      writeFileSync(reg, JSON.stringify([{ ...claim, session_id: 'other' }]))
      expect(captureParentBinding(env, process.pid + 1)).toMatchObject({ valid: false })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('counts open panes for the repository regardless of process or declared state', () => {
    const dir = mkdtempSync(join(tmpdir(), 'omp-identity-wip-'))
    try {
      writeFileSync(
        join(dir, 'blocks.tsv'),
        [
          'restored\t10\t999999\t/repo\tbrief',
          'done\t11\t0\t/repo\tbrief',
          'closed\t12\t1\t/repo\tbrief',
          'other\t13\t1\t/other\tbrief',
          '#ignored\t14\t1\t/repo\tbrief',
        ].join('\n'),
      )
      mkdirSync(join(dir, 'state'))
      writeFileSync(join(dir, 'state', 'done'), 'done')
      const inspect = vi.fn(() => ({ panes: [{ pane: 10 }, { pane: 11 }, { pane: 13 }, { pane: 14 }] }))
      expect(countActiveWip(dir, 'repo', inspect, (cwd) => (cwd === '/repo' ? 'repo' : 'other'))).toBe(2)
      expect(inspect).toHaveBeenCalledOnce()
      expect(
        countActiveWip(dir, 'repo', () => {
          throw new Error('unavailable')
        }),
      ).toBeNull()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('uses exact owners to heal, remove and prune without a shared lock', () => {
    const dir = mkdtempSync(join(tmpdir(), 'omp-identity-owner-'))
    try {
      const panesDir = join(dir, 'panes')
      const owner = { ...base, pid: process.pid, procStart: processStart(process.pid) }
      const path = join(panesDir, `123-${owner.pid}-${owner.procStart}.json`)
      writePaneState(panesDir, owner)
      writeFileSync(path, '{corrupt')
      writePaneState(panesDir, { ...owner, branch: 'fix/99' })
      expect(JSON.parse(readFileSync(path, 'utf8')).branch).toBe('fix/99')
      const other = { ...owner, procStart: '0' }
      writePaneState(panesDir, other)
      removePaneState(panesDir, other)
      expect(readFileSync(path, 'utf8')).toContain('fix/99')
      writeFileSync(path, '{corrupt')
      removePaneState(panesDir, owner)
      expect(() => readFileSync(path)).toThrow()
      writePaneState(panesDir, owner)
      const dead = join(panesDir, '124-2147483647-1.json')
      writeFileSync(dead, '{invalid')
      pruneStalePaneStates(panesDir)
      expect(() => readFileSync(dead)).toThrow()
      expect(readFileSync(path, 'utf8')).toContain('example-app')
      expect(() => writePaneState(panesDir, { ...owner, procStart: undefined })).toThrow()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
