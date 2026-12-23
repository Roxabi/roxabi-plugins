import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { wrapper } from './omp-heavy-test-fixture'

// Restrict only this subprocess; retain the kernel's real affinity throughout the wrapper.
const shim = [
  'import json, os, runpy, sys',
  'wrapper, selection, command = sys.argv[1:4]',
  'allowed = sorted(os.sched_getaffinity(0))',
  "selected = allowed[:1] if selection == 'single' else sorted({allowed[0], allowed[-1]})",
  'os.sched_setaffinity(0, selected)',
  "os.environ['AFFINITY_TEST_START'] = json.dumps(sorted(os.sched_getaffinity(0)))",
  "main = runpy.run_path(wrapper)['main']",
  // No idle CPU: only memory may delay the command.
  "main.__globals__['resources'] = lambda pid=0: (12, 0, 0, os.sched_getaffinity(pid), os.cpu_count() or 1)",
  "main.__globals__['RAMP_SECONDS'] = 0",
  'sys.argv = [wrapper, command, *sys.argv[4:]]',
  'sys.exit(main())',
].join('\n')

// The command, its child and grandchild each ask the kernel for their actual mask.
const probe = [
  '#!/usr/bin/env python3',
  'import json, os, subprocess, sys',
  "role = sys.argv[1] if sys.argv[1:] in (['child'], ['grandchild']) else 'command'",
  'masks = {role: sorted(os.sched_getaffinity(0))}',
  "if role != 'grandchild':",
  "    descendant = 'child' if role == 'command' else 'grandchild'",
  '    masks.update(json.loads(subprocess.check_output([sys.executable, __file__, descendant])))',
  'else:',
  "    masks['start'] = json.loads(os.environ['AFFINITY_TEST_START'])",
  "    masks['override'] = os.environ.get('VITEST_MAX_WORKERS')",
  'print(json.dumps(masks))',
].join('\n')

type Masks = { start: number[]; command: number[]; child: number[]; grandchild: number[]; override: string | null }

function runProbe(selection: 'sparse' | 'single', light: boolean): Masks {
  const root = mkdtempSync(join(tmpdir(), 'omp-heavy-affinity-'))
  try {
    const command = join(root, light ? 'pytest' : 'affinity-probe')
    writeFileSync(command, probe, { mode: 0o755 })
    const result = spawnSync(
      'python3',
      ['-I', '-c', shim, wrapper, selection, command, ...(light ? ['test_probe.py'] : [])],
      {
        cwd: root,
        env: { ...process.env, XDG_RUNTIME_DIR: root, VITEST_MAX_WORKERS: '6' },
        encoding: 'utf8',
        timeout: 15_000,
      },
    )
    expect(result.error).toBeUndefined()
    expect(result.status, result.stderr).toBe(0)
    const masks = JSON.parse(result.stdout) as Masks
    expect(masks.child).toEqual(masks.command)
    return masks
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

it.skipIf(process.platform !== 'linux').each([
  ['sparse', false],
  ['single', false],
  ['sparse', true],
] as const)('keeps the caller mask and worker settings (%s mask, light: %s)', (selection, light) => {
  const { start, command, grandchild, override } = runProbe(selection, light)
  expect(override).toBe('6')
  expect(start.length).toBeGreaterThan(0)
  expect(command).toEqual(start)
  expect(grandchild).toEqual(start)
})
