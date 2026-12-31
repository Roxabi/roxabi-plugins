import { spawnSync } from 'node:child_process'
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { wrapper } from './omp-heavy-test-fixture'

// What OMP sets, one at a time: a test run from an OMP session already has some of them.
const markers = ['OMPCODE', 'PI_SESSION_FILE', 'PI_TERMINAL_OWNER_PID']
const shell = Object.fromEntries(markers.map((marker) => [marker, '']))

it.skipIf(process.platform !== 'linux')(
  'refuses a priority from an OMP session, or a removed command, and writes nothing',
  () => {
    const root = mkdtempSync(join(tmpdir(), 'omp-heavy-access-'))
    try {
      for (const marker of markers) {
        for (const args of [
          ['--priority', 'echo', 'ran'],
          ['priority', 'repo', '.', '60'],
          ['priority', 'ticket', '00000000000000000001.1', 'on'],
        ]) {
          const env = { ...process.env, ...shell, [marker]: '1', XDG_RUNTIME_DIR: root }
          const refused = spawnSync(wrapper, args, { cwd: root, env, encoding: 'utf8' })
          expect(refused.status, `${marker}: ${args.join(' ')}`).toBe(2)
          expect(refused.stderr).toContain('only available to an operator shell')
          expect(refused.stdout).toBe('')
        }
      }
      for (const args of [['whoami'], ['delegate', 'h1.1.1.0', 'on']]) {
        const env = { ...process.env, ...shell, XDG_RUNTIME_DIR: root }
        const refused = spawnSync(wrapper, ['priority', ...args], { cwd: root, env, encoding: 'utf8' })
        expect(refused.status, args.join(' ')).toBe(2)
        expect(refused.stderr).toContain('usage: priority repo')
      }
      expect(readdirSync(root)).toEqual([])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  },
)
