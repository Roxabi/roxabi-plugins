import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'

const entry = fileURLToPath(new URL('./index.ts', import.meta.url))
const defaultDirectory = join('.local', 'state', 'omp-review-loop')

// Loads the plugin from its path with the OMP loader, then binds it again as a subagent does.
const script = `
  import { bindPreparedExtensions, loadExtensions } from '@oh-my-pi/pi-coding-agent/extensibility/extensions/loader'
  const cwd = process.env.HOME
  const root = await loadExtensions([${JSON.stringify(entry)}], cwd)
  const child = await bindPreparedExtensions(root.preparedExtensions, cwd)
  const registered = [root, child].map(({ extensions, errors }) => ({
    errors,
    extensions: extensions.map((extension) =>
      Object.entries(extension).filter(([, value]) => (value?.size ?? value?.length) > 0).map(([key]) => key),
    ),
  }))
  console.log(JSON.stringify(registered))
`

// The OMP loader keeps its own cache under ~/.omp; every other path belongs to a plugin.
const files = (home: string) =>
  readdirSync(home, { recursive: true, encoding: 'utf8' })
    .filter((path) => path.split(sep)[0] !== '.omp')
    .sort()

// `directory` holds the files of the current plugin; elsewhere than its default, OMP_REVIEW_LOOP_DIR names it.
function load(reviewLoop?: string, directory = defaultDirectory) {
  const home = mkdtempSync(join(tmpdir(), 'review-loop-v2-'))
  try {
    const journal = join(home, directory, 'journal.sqlite')
    mkdirSync(join(home, directory), { recursive: true })
    writeFileSync(journal, 'current plugin')
    const before = files(home)
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, BUN_RUNTIME_TRANSPILER_CACHE_PATH: '0' }
    for (const name of ['OMP_REVIEW_LOOP', 'OMP_REVIEW_LOOP_DIR', 'XDG_STATE_HOME']) delete env[name]
    if (reviewLoop !== undefined) env.OMP_REVIEW_LOOP = reviewLoop
    if (directory !== defaultDirectory) env.OMP_REVIEW_LOOP_DIR = join(home, directory)
    const result = spawnSync('bun', ['--no-install', '-e', script], {
      cwd: fileURLToPath(new URL('../..', import.meta.url)),
      encoding: 'utf8',
      env,
    })
    expect(result.status, result.stderr).toBe(0)
    expect(files(home)).toEqual(before)
    expect(readFileSync(journal, 'utf8')).toBe('current plugin')
    return { registered: JSON.parse(result.stdout), stderr: result.stderr }
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
}

// An extension always carries its two paths; anything else would be a registration.
const nothing = { errors: [], extensions: [['path', 'resolvedPath']] }

it.each([undefined, '1'])('registers nothing and says why once when OMP_REVIEW_LOOP is %s', (value) => {
  const { registered, stderr } = load(value)
  expect(registered).toEqual([nothing, nothing])
  expect(stderr.match(/omp-review-loop-v2: inactive/g)).toHaveLength(1)
  expect(stderr).toContain('OMP_REVIEW_LOOP=0')
})

it.each([defaultDirectory, 'redirected'])(
  'registers only its tool, its hold and its command, silently, and writes nothing when the current review loop is disabled and keeps its state in %s',
  (directory) => {
    const { registered, stderr } = load('0', directory)
    const both = { errors: [], extensions: [['path', 'resolvedPath', 'handlers', 'tools', 'commands']] }
    expect(registered).toEqual([both, both])
    expect(stderr).toBe('')
  },
)
