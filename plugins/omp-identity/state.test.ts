import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import {
  captureParentBinding,
  consumeOpenRequests,
  countActiveWip,
  countClaimsWip,
  extractIssueFromBranch,
  formatOmpStatus,
  isNestedPaneProcess,
  liveInspectPanes,
  openTokenFor,
  type PaneState,
  paneDirectory,
  processAlive,
  processStart,
  pruneStalePaneStates,
  readBoundDispatchState,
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
    expect(formatOmpStatus({ ...base, role: 'orchestrator', wipActive: 2, wipDone: 2, wipLimit: 5 })).toBe(
      '★ ORCH · example-app · feat/42-auth · #42 · 2/5 WIP (2 done)',
    )
    expect(formatOmpStatus({ ...base, role: 'orchestrator', wipActive: 2, wipDone: 1 })).toBe(
      '★ ORCH · example-app · feat/42-auth · #42 · 2 WIP (1 done)',
    )
    expect(formatOmpStatus({ ...base, role: 'orchestrator', wipActive: 2, wipLimit: 5, pendingDecisions: 2 })).toBe(
      '★ ORCH · example-app · feat/42-auth · #42 · 2/5 WIP · ⚠ 2 decisions',
    )
    expect(formatOmpStatus({ ...base, role: 'solo', pendingDecisions: 1 })).toBe(
      'example-app · feat/42-auth · #42 · ⚠ 1 decision',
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
    expect(
      formatOmpStatus({
        ...base,
        role: 'bound',
        dispatchState: 'done',
        orchestratorAlive: true,
        orchestratorPid: 20,
        budget: 'bounded',
      }),
    ).toBe('↳ example-app · feat/42-auth · #42 · done · bound → ORCH (pid 20 · bounded)')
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

  it('counts open non-exited panes, tracks done marks, and aggregates multi-claim runs in one inspect call', () => {
    const dir = mkdtempSync(join(tmpdir(), 'omp-identity-wip-'))
    const runA = join(dir, 'run-a')
    const runB = join(dir, 'run-b')
    try {
      mkdirSync(join(runA, 'state'), { recursive: true })
      mkdirSync(join(runB, 'state'), { recursive: true })
      writeFileSync(
        join(runA, 'blocks.tsv'),
        [
          'restored\t10\t999999\t/repo-a\tbrief',
          'done\t11\t0\t/repo-a\tbrief',
          'exited\t15\t0\t/repo-a\tbrief',
          'closed\t12\t1\t/repo-a\tbrief',
          'other\t13\t1\t/other\tbrief',
          '#ignored\t14\t1\t/repo-a\tbrief',
        ].join('\n'),
      )
      writeFileSync(join(runA, 'state', 'done'), 'done (2026-12-16T21:45:21+01:00)\n')
      writeFileSync(join(runB, 'blocks.tsv'), 'second\t16\t2\t/repo-b\tbrief\n')
      writeFileSync(join(runB, 'state', 'second'), 'blocked\n')
      const inspect = vi.fn(() =>
        liveInspectPanes(
          JSON.stringify({
            panes: [
              { pane: 10, exited: null },
              { pane: 11 },
              { pane: 13 },
              { pane: 14 },
              { pane: 15, exited: 0 },
              { pane: 16, exited: null },
            ],
          }),
        ),
      )
      const repoOf = (cwd: string) => (cwd === '/repo-a' ? 'repo-a' : cwd === '/repo-b' ? 'repo-b' : 'other')
      expect(countActiveWip(runA, 'repo-a', inspect, repoOf)).toBe(2)
      expect(inspect).toHaveBeenCalledOnce()

      const multi = countClaimsWip(
        [
          { run_dir: runA, repo: 'repo-a' },
          { run_dir: runB, repo: 'repo-b' },
        ],
        inspect,
        repoOf,
      )
      expect(inspect).toHaveBeenCalledTimes(2)
      expect(multi).toEqual({
        active: 3,
        done: 1,
        panes: ['10', '11', '16'],
        donePanes: ['11'],
      })

      expect(readBoundDispatchState(runA, '11')).toBe('done')
      expect(readBoundDispatchState(runB, '16')).toBe('blocked')
      expect(readBoundDispatchState(runA, '10')).toBeUndefined()

      // Reject symlinked state files and path traversal names.
      const secret = join(dir, 'outside')
      writeFileSync(secret, 'done\n')
      symlinkSync(secret, join(runA, 'state', 'restored'))
      expect(readBoundDispatchState(runA, '10')).toBeUndefined()

      const reg = join(dir, 'orchestrators.json')
      writeFileSync(
        reg,
        JSON.stringify([
          {
            repo: 'repo-a',
            slug: 'alpha',
            pid: process.pid,
            proc_start: processStart(process.pid),
            session_id: 'multi',
            tern_pane: '9001',
            run_dir: runA,
            wip_limit: 5,
          },
          {
            repo: 'repo-b',
            slug: 'beta',
            pid: process.pid,
            proc_start: processStart(process.pid),
            session_id: 'multi',
            tern_pane: '9001',
            run_dir: runB,
            wip_limit: 3,
          },
        ]),
      )
      const orch = resolveRole(
        'parent-meta',
        'multi',
        '9001',
        { OMP_ORCHESTRATORS_REGISTRY: reg },
        process.pid,
        null,
        inspect,
        repoOf,
      )
      expect(orch).toMatchObject({
        role: 'orchestrator',
        claimedRepo: 'alpha +1',
        claimCount: 2,
        matchesCwdRepo: false,
        wipActive: 3,
        wipDone: 1,
        wipPanes: ['10', '11', '16'],
        wipDonePanes: ['11'],
        wipLimit: 8,
      })

      const bound = resolveRole(
        'repo-a',
        'child-sess',
        '11',
        {
          OMP_ORCHESTRATORS_REGISTRY: reg,
          OMP_REVIEW_COORDINATOR: String(process.pid),
          OMP_REVIEW_COORDINATOR_SESSION: 'multi',
          OMP_DISPATCH_RUN: runA,
        },
        process.pid + 1,
      )
      expect(bound).toMatchObject({ role: 'bound', dispatchState: 'done' })

      expect(
        countActiveWip(runA, 'repo-a', () => {
          throw new Error('unavailable')
        }),
      ).toBeNull()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('detects nested child processes inheriting the same TERN_PANE owner', () => {
    const start = processStart(process.pid) ?? '100'
    const env = { OMP_IDENTITY_PANE_OWNER: `123:${process.pid}:${start}` }
    expect(isNestedPaneProcess('123', env, process.pid + 1)).toBe(true)
    expect(isNestedPaneProcess('123', env, process.pid)).toBe(false)
    expect(isNestedPaneProcess('456', env, process.pid + 1)).toBe(false)
    expect(isNestedPaneProcess('123', { OMP_IDENTITY_PANE_OWNER: '123:2147483647:1' }, process.pid)).toBe(false)
    expect(isNestedPaneProcess('123', { OMP_IDENTITY_PANE_OWNER: 'malformed' }, process.pid)).toBe(false)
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

  it('dispatches only requests carrying the published token and a published card binding', () => {
    const dir = mkdtempSync(join(tmpdir(), 'omp-identity-open-'))
    try {
      const panes = join(dir, 'panes')
      const procStart = processStart(process.pid) ?? '1'
      const owner = { pane: '123', pid: process.pid, procStart }
      safeDirectory(panes)
      const stem = `123-${process.pid}-${procStart}`
      const token = 'a'.repeat(32)
      const binding = 'b'.repeat(32)
      const active = { token, cards: [{ reference: 'D001', binding }] }
      const touch = (name: string, body = '') => {
        const path = join(panes, name)
        writeFileSync(path, body)
        return path
      }
      touch(`${stem}.open-${token}-D001-${binding}`)
      touch(`${stem}.open-${token}-history`)
      touch(`${stem}.open-${'c'.repeat(32)}-D001-${binding}`)
      touch(`${stem}.open-${'c'.repeat(32)}-history`)
      touch(`${stem}.open-${token}-D001-${'d'.repeat(32)}`)
      touch(`${stem}.open-${token}-D002-${binding}`)
      touch(`${stem}.open-${token}-D001-${binding};x`)
      touch(`${stem}.open-${token}-D003-${binding}`, 'x')
      touch(`124-${process.pid}-${procStart}.open-${token}-history`)
      const old = touch(`${stem}.open-${token}-D004-${binding}`)
      utimesSync(old, 1, 1)
      symlinkSync(join(dir, 'target'), join(panes, `${stem}.open-${token}-D005-${binding}`))
      expect(consumeOpenRequests(panes, owner, active)).toEqual({
        targets: [{ reference: 'D001', binding }, { reference: 'history' }],
        missed: 0,
      })
      expect(
        readdirSync(panes)
          .filter((name) => name.includes('.open-'))
          .sort(),
      ).toEqual([`${stem}.open-${token}-D001-${binding};x`, `124-${process.pid}-${procStart}.open-${token}-history`])
      expect(consumeOpenRequests(panes, owner, active)).toEqual({ targets: [], missed: 0 })
      expect(consumeOpenRequests(panes, { ...owner, procStart: '0' }, active).targets).toEqual([])
      touch(`${stem}.open-${token}-history`)
      expect(consumeOpenRequests(panes, owner)).toEqual({ targets: [], missed: 1 })
      expect(existsSync(join(panes, `${stem}.open-${token}-history`))).toBe(false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('derives a session-bound open token', () => {
    const owner = { pane: '123', pid: 7, procStart: '9' }
    expect(openTokenFor(owner, 's1')).toMatch(/^[0-9a-f]{32}$/)
    expect(openTokenFor(owner, 's1')).toBe(openTokenFor(owner, 's1'))
    expect(openTokenFor(owner, 's2')).not.toBe(openTokenFor(owner, 's1'))
    expect(openTokenFor({ ...owner, pid: 8 }, 's1')).not.toBe(openTokenFor(owner, 's1'))
  })
})
