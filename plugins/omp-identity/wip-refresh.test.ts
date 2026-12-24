import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ExtensionAPI, ExtensionContext } from '@oh-my-pi/pi-coding-agent'
import { expect, it, vi } from 'vitest'
import extension from './index.ts'

vi.mock('bun:sqlite', () => ({ Database: class {} }))

type Reply = (error: Error | null, output: string) => void
const replies: Reply[] = []
vi.mock('node:child_process', () => ({
  execFileSync(file: string, args: string[], { cwd }: { cwd: string }) {
    if (file !== 'git') throw new Error(`Unexpected synchronous command: ${file}`)
    return args[0] === 'rev-parse' ? `${cwd}/.git\n${cwd}\n` : 'main'
  },
  execFile(_file: string, _args: string[], _options: unknown, reply: Reply) {
    replies.push(reply)
    return { kill: vi.fn() }
  },
}))

it('keeps WIP responsive and uses the last successful inspection until a valid replacement arrives', () => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'identity-refresh-')))
  const registry = join(cwd, 'claims.json')
  const handlers: Record<string, (event: unknown, ctx: ExtensionContext) => void> = {}
  const context = (id: string) =>
    ({
      cwd,
      agent: { kind: 'main' },
      sessionManager: { getSessionId: () => id },
      ui: { setStatus: vi.fn() },
    }) as unknown as ExtensionContext
  const first = context('first')
  const current = context('current')
  vi.useFakeTimers()
  vi.stubEnv('OMP_IDENTITY', '1')
  vi.stubEnv('TERN_PANE', '')
  vi.stubEnv('OMP_ORCHESTRATORS_REGISTRY', registry)
  vi.stubEnv('OMP_REVIEW_LOOP_DIR', cwd)
  try {
    mkdirSync(join(cwd, '.git'))
    mkdirSync(join(cwd, 'state'))
    writeFileSync(join(cwd, 'blocks.tsv'), `work\t42\t0\t${cwd}\tbrief\n`)
    extension({
      on(name: string, handler: (typeof handlers)[string]) {
        handlers[name] = handler
      },
      registerCommand: vi.fn(),
      events: { hasListeners: () => false },
    } as unknown as ExtensionAPI)
    handlers.session_start({}, first)
    expect(replies).toHaveLength(0)
    writeFileSync(registry, JSON.stringify([{ pid: process.pid, repo: join(cwd, '.git'), run_dir: cwd }]))
    vi.advanceTimersByTime(3_000)
    expect(first.ui.setStatus).toHaveBeenLastCalledWith('omp-identity', expect.stringContaining('ORCH'))
    handlers.session_switch({}, current)
    handlers.tool_execution_end({ toolName: 'bash' }, current)
    vi.advanceTimersByTime(3_000)
    expect(replies).toHaveLength(1)
    expect(current.ui.setStatus).toHaveBeenLastCalledWith('omp-identity', expect.not.stringContaining('WIP'))
    replies[0](null, '{"panes":[{"pane":42}]}')
    expect(first.ui.setStatus).not.toHaveBeenCalledWith('omp-identity', expect.stringContaining('1 WIP'))
    expect(current.ui.setStatus).toHaveBeenLastCalledWith('omp-identity', expect.stringContaining('1 WIP'))

    vi.advanceTimersByTime(3_000)
    writeFileSync(join(cwd, 'state', 'work'), 'done\n')
    handlers.turn_end({}, current)
    expect(current.ui.setStatus).toHaveBeenLastCalledWith('omp-identity', expect.stringContaining('1 WIP (1 done)'))
    replies[1](new Error('timeout'), '')
    vi.advanceTimersByTime(3_000)
    replies[2](null, '{')
    vi.advanceTimersByTime(3_000)
    replies[3](null, '{"panes":[{}]}')
    vi.advanceTimersByTime(3_000)
    expect(current.ui.setStatus).toHaveBeenLastCalledWith('omp-identity', expect.stringContaining('1 WIP (1 done)'))
    replies[4](null, '{"panes":[]}')
    expect(current.ui.setStatus).toHaveBeenLastCalledWith('omp-identity', expect.stringContaining('0 WIP'))

    vi.advanceTimersByTime(3_000)
    handlers.session_shutdown({}, current)
    replies[5](null, '{"panes":[{"pane":42}]}')
    expect(current.ui.setStatus).toHaveBeenLastCalledWith('omp-identity', expect.stringContaining('0 WIP'))
  } finally {
    vi.useRealTimers()
    vi.unstubAllEnvs()
    rmSync(cwd, { recursive: true, force: true })
  }
})
