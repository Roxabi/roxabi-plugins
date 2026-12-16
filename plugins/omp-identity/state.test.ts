import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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
  registryPath,
  repoNameFromCommonDir,
  resolveRole,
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
  it('formats each role without displaying repository keys', () => {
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
  it('uses runtime overrides and validates process identity', () => {
    expect(paneDirectory({ XDG_RUNTIME_DIR: '/runtime' })).toBe('/runtime/omp-panes')
    expect(registryPath({ OMP_ORCHESTRATORS_REGISTRY: '/registry' })).toBe('/registry')
    expect(processAlive(process.pid, processStart(process.pid))).toBe(true)
    if (process.platform === 'linux') expect(processAlive(process.pid, '0')).toBe(false)
    expect(resolveRole(undefined, undefined, undefined, { OMP_REVIEW_COORDINATOR: String(process.pid) }).role).toBe(
      'solo',
    )
  })
  it('resolves orchestrator claims even when running outside a repo checkout and heals malformed cache JSON', () => {
    const dir = mkdtempSync(join(tmpdir(), 'omp-identity-unit-'))
    try {
      const reg = join(dir, 'orchestrators.json')
      writeFileSync(
        reg,
        JSON.stringify({
          '/repos/alpha/.git': {
            repo: '/repos/alpha/.git',
            pid: process.pid,
            proc_start: processStart(process.pid),
            session: 'orch-sess',
            pane: '9001',
            wip_limit: 5,
          },
        }),
      )
      const role = resolveRole(undefined, 'orch-sess', '9001', { OMP_ORCHESTRATORS_REGISTRY: reg }, process.pid)
      expect(role.role).toBe('orchestrator')
      if (role.role === 'orchestrator') {
        expect(role.claimedRepo).toBe('alpha')
        expect(role.wipLimit).toBe(5)
      }

      const panesDir = join(dir, 'panes')
      writePaneState(panesDir, base)
      writeFileSync(join(panesDir, '123.json'), '{corrupt')
      writePaneState(panesDir, { ...base, branch: 'fix/99-heal' })
      const healed = JSON.parse(readFileSync(join(panesDir, '123.json'), 'utf8')) as PaneState
      expect(healed.branch).toBe('fix/99-heal')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
