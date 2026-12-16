import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import {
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
      '★ ORCH · example-app · feat/42-auth · 2/4 WIP',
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

  it('scopes fallback cache directories per user and rejects overly permissive directories', () => {
    expect(paneDirectory({ XDG_RUNTIME_DIR: '/runtime' })).toBe('/runtime/omp-panes')
    expect(paneDirectory({ TMPDIR: '/var/tmp', USER: 'alice' })).toBe('/var/tmp/omp-panes-alice')
    expect(registryPath({ OMP_ORCHESTRATORS_REGISTRY: '/registry' })).toBe('/registry')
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
      } finally {
        rmSync(root, { recursive: true, force: true })
      }
    }
  })

  it('reads array orchestrator claims (session_id / tern_pane / slug) for both orchestrator and bound roles', () => {
    const dir = mkdtempSync(join(tmpdir(), 'omp-identity-unit-'))
    try {
      const runDir = join(dir, 'run')
      mkdirSync(join(runDir, 'state'), { recursive: true })
      writeFileSync(join(runDir, 'blocks.tsv'), 'LOT-A\t10\t111\t/wt/a\t/b\nLOT-B\t11\t222\t/wt/b\t/b\n')
      writeFileSync(join(runDir, 'state', 'LOT-A'), 'working\tok\n')
      writeFileSync(join(runDir, 'state', 'LOT-B'), 'done\tmerged\n')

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
            run_dir: runDir,
            wip_limit: 5,
            claimed_at: '2026-01-01T00:00:00Z',
          },
        ]),
      )

      const orch = resolveRole(undefined, 'orch-sess', '9001', { OMP_ORCHESTRATORS_REGISTRY: reg }, process.pid)
      expect(orch.role).toBe('orchestrator')
      if (orch.role === 'orchestrator') {
        expect(orch.claimedRepo).toBe('alpha')
        expect(orch.wipActive).toBe(1)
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
        expect(bound.budget).toBe('bounded')
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('heals malformed JSON, preserves republished records on remove, and recovers stale locks', () => {
    const dir = mkdtempSync(join(tmpdir(), 'omp-identity-lock-'))
    try {
      const panesDir = join(dir, 'panes')
      writePaneState(panesDir, { ...base, pid: process.pid, procStart: processStart(process.pid) })
      writeFileSync(join(panesDir, '123.json'), '{corrupt')
      writePaneState(panesDir, { ...base, pid: process.pid, procStart: processStart(process.pid), branch: 'fix/99' })
      const healed = JSON.parse(readFileSync(join(panesDir, '123.json'), 'utf8')) as PaneState
      expect(healed.branch).toBe('fix/99')

      // Removing with a different owner PID does not delete a freshly republished file.
      removePaneState(panesDir, '123', process.pid + 1, 'other-start')
      expect(JSON.parse(readFileSync(join(panesDir, '123.json'), 'utf8')).branch).toBe('fix/99')

      // Stale lock left by a dead PID is reclaimed during prune.
      writeFileSync(join(panesDir, '.lock'), JSON.stringify({ pid: 2147483647, token: 'dead', at: 1 }))
      writeFileSync(join(panesDir, '124.json'), JSON.stringify({ ...base, pane: '124', pid: 2147483647 }))
      pruneStalePaneStates(panesDir)
      expect(() => readFileSync(join(panesDir, '124.json'))).toThrow()
      expect(JSON.parse(readFileSync(join(panesDir, '123.json'), 'utf8')).branch).toBe('fix/99')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
