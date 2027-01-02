import type * as ChildProcess from 'node:child_process'
import { createRequire } from 'node:module'
import path from 'node:path'
import { CORE_SCHEMA, intCoreTag, mapTag, loadAll as parseYamlDocuments } from 'js-yaml'
import { afterAll, afterEach, expect, vi } from 'vitest'
import { unitSdkRoots } from './plugins/omp-build/testing/unit-sdk-scopes.ts'

// Node workers model the SDK boundary. Roots must be explicitly provisioned.
afterEach(() => unitSdkRoots.clear())
vi.mock('@oh-my-pi/pi-coding-agent', () => ({
  SettingsManager: {
    create: (cwd: string) => {
      if (!unitSdkRoots.has(cwd)) throw new Error('unit SDK root not provisioned')
      return { cwd }
    },
  },
}))
vi.mock('@oh-my-pi/pi-coding-agent/task/settings', () => ({
  cfgTaskAgentModelOverrides: {
    get: (settings: { cwd: string }) => unitSdkRoots.get(settings.cwd),
  },
}))

// The real registry and event bus are used by fixtures. Their Node host does
// not provide the Bun runtime required by the SDK's logging and TUI modules;
// isolate those unrelated dependencies rather than replacing either SDK API.
vi.mock('@oh-my-pi/pi-utils', async () => ({
  logger: { debug: vi.fn(), error: vi.fn() },
  sanitizeText: (await import('@oh-my-pi/pi-utils/sanitize-text')).sanitizeText,
}))
// The native reconciler imports these terminal painters, and both load Bun's native addon.
// No fixture registers a link scheme or renders a JSON node.
vi.mock('@oh-my-pi/pi-tui/term/painters/md', () => ({
  nodeLinkSchemes: () => [],
  routedLinkSchemes: () => [],
}))
vi.mock('@oh-my-pi/pi-tui/term/painters/json', () => ({
  jsonLines: () => {
    throw new Error('SDK JSON layout is unavailable in the Node test host')
  },
}))
vi.mock('@oh-my-pi/pi-tui/tools/task', () => ({
  oneLineLabel: () => {
    throw new Error('SDK task activity formatting is unavailable in the Node test host')
  },
}))
// Headless workers have no native host. Native tests opt in and use the real reconciler for geometry.
vi.mock('@oh-my-pi/pi-tui/host', () => ({
  nativeRendering: vi.fn(() => false),
  nativeSupports: vi.fn(() => false),
}))
// The package root loads the whole terminal driver, which needs Bun. Plugins read only this from it.
vi.mock('@oh-my-pi/pi-tui', async () => ({
  nativeRendering: (await import('@oh-my-pi/pi-tui/host')).nativeRendering,
}))

/**
 * Strips the repository-location env git hands to hooks, before any test runs.
 *
 * A pre-push hook fired from a linked worktree exports
 * GIT_DIR=<repo>/.git/worktrees/<id>, and lefthook runs this suite under it. A
 * fixture that passes that env on to git then works on the real repository,
 * not its temp dir: `git init` reinitialises the worktree's git dir, takes it
 * for a bare repository (the path does not end in `/.git`) and writes
 * `core.bare = true` into the config every worktree shares; `git commit` lands
 * fixture commits on the branch being pushed. Clearing the variables here
 * covers every test, including the next one written without its own scrub.
 *
 * The list is `git rev-parse --local-env-vars` (git 2.55).
 */
for (const name of [
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_CONFIG',
  'GIT_CONFIG_PARAMETERS',
  'GIT_CONFIG_COUNT',
  'GIT_OBJECT_DIRECTORY',
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_IMPLICIT_WORK_TREE',
  'GIT_GRAFT_FILE',
  'GIT_INDEX_FILE',
  'GIT_NO_REPLACE_OBJECTS',
  'GIT_REPLACE_REF_BASE',
  'GIT_PREFIX',
  'GIT_SHALLOW_FILE',
  'GIT_COMMON_DIR',
]) {
  delete process.env[name]
}

/**
 * Gives every git process a test starts a global config that turns automatic
 * maintenance off.
 *
 * `git commit`, `merge`, `fetch` and `rebase`, and `receive-pack` in the bare
 * remote a push lands in, end by starting `git maintenance run --auto
 * --detach`. That process outlives the command and takes
 * `.git/objects/maintenance.lock`, so a teardown removing the fixture meanwhile
 * fails with ENOTEMPTY (#917). The config file reaches the remote side of a
 * local push, which drops GIT_CONFIG_COUNT; the GIT_CONFIG_COUNT keys reach
 * code under test that swaps the global config for /dev/null, as the review
 * gate does. A fixture that drops the caller's GIT_* passes GIT_CONFIG_GLOBAL
 * on.
 */
process.env.GIT_CONFIG_GLOBAL = path.join(import.meta.dirname, 'vitest.gitconfig')
process.env.GIT_CONFIG_COUNT = '1'
process.env.GIT_CONFIG_KEY_0 = 'maintenance.auto'
process.env.GIT_CONFIG_VALUE_0 = 'false'

/**
 * Counts the processes a test file really forks, and fails a unit test that
 * forks any.
 *
 * A forking test pays for process startup plus whatever the child does, which
 * on a loaded CI runner can exceed the 5s default priced for an in-process
 * unit test (#502). Those tests belong in the `integration` project, named
 * `*.integration.test.*`, where the budget is 60s.
 *
 * The count is taken at run time rather than read off the source, because the
 * property that matters is whether the test *reaches* a fork. A test that
 * forks only through an imported helper looks clean in its own text and still
 * pays the full cost.
 */
const childProcess = createRequire(import.meta.url)('node:child_process') as typeof ChildProcess

const SPAWNERS = ['exec', 'execFile', 'execFileSync', 'execSync', 'fork', 'spawn', 'spawnSync'] as const

let forks = 0

type Spawn = (this: unknown, ...args: unknown[]) => unknown

/**
 * Wraps a spawn entry point around `call`, keeping every own property of the
 * original.
 *
 * `util.promisify` dispatches on the `promisify.custom` symbol, which is how
 * `promisify(exec)` resolves to `{ stdout, stderr }` instead of the bare first
 * callback argument. A wrapper that drops it would quietly change the shape of
 * a live consumer's result (see promote/lib/hotfix-density.ts).
 */
function wrap<T extends object>(original: T, call: (original: Spawn, self: unknown, args: unknown[]) => unknown): T {
  const wrapper = function (this: unknown, ...args: unknown[]) {
    return call(original as unknown as Spawn, this, args)
  }
  Object.defineProperties(wrapper, Object.getOwnPropertyDescriptors(original))
  return wrapper as unknown as T
}

function counted<T extends object>(original: T): T {
  return wrap(original, (fn, self, args) => {
    forks++
    return fn.apply(self, args)
  })
}

// Patching needs write access to the module's exports, which the namespace
// type does not model. The counted calls stay typed at every call site.
const patchable = childProcess as unknown as Record<string, object>

for (const name of SPAWNERS) {
  const original = patchable[name]
  if (typeof original !== 'function') continue
  patchable[name] = counted(original)
}

/**
 * Keeps a sync child's stderr off the run output.
 *
 * `execSync` / `execFileSync` copy the child's stderr onto this worker's
 * stderr once it exits, exactly when `!options.stdio` (lib/child_process.js).
 * vitest does not attribute that write, so under a git hook every fixture that
 * provokes an expected error — a usage error, a refused bootstrap, a malformed
 * `.dev/stack.yml` — printed it as bare text that read like a real failure.
 * In that case `stdio` becomes `pipe`, which `spawnSync` already used, so only
 * the copy goes: a failing call keeps the child's stderr on the error it throws
 * (`error.stderr`), and a zero-exit call drops it. A test that reads a
 * succeeding child's stderr uses `spawnSync` or passes an explicit `stdio`,
 * which is left as given.
 *
 * The options are found where Node looks for them; anything Node rejects is
 * left for Node to reject.
 */
const piped = (options: unknown) => ({ ...(options as object), stdio: 'pipe' })
const quiet = (options: unknown) => !(options as { stdio?: unknown } | null | undefined)?.stdio

// execSync(command, options?): a function there is a callback; anything else is spread into the options.
patchable.execSync = wrap(patchable.execSync, (fn, self, args) => {
  if (typeof args[1] === 'function') args[1] = piped(undefined)
  else if (quiet(args[1])) args[1] = piped(args[1])
  return fn.apply(self, args)
})

// execFileSync(file, args?, options?): a non-array object in the args slot is the options,
// and a function there makes Node discard the options slot.
patchable.execFileSync = wrap(patchable.execFileSync, (fn, self, args) => {
  const second = args[1]
  if (typeof second === 'function') return fn.call(self, args[0], piped(undefined))
  const at = second !== null && typeof second === 'object' && !Array.isArray(second) ? 1 : 2
  const options = args[at]
  if ((options == null || (typeof options === 'object' && !Array.isArray(options))) && quiet(options)) {
    args[at] = piped(options)
  }
  return fn.apply(self, args)
})

const bunYamlSchema = CORE_SCHEMA.withTags(
  {
    ...intCoreTag,
    resolve(source, explicit, tag) {
      // Bun also accepts signed hex and octal without enabling YAML 1.1 scalars.
      if (/^[+-]0[xo]/.test(source)) {
        const magnitude = intCoreTag.resolve(source.slice(1), explicit, tag)
        if (typeof magnitude === 'number') return source[0] === '-' ? -magnitude : magnitude
      }
      return intCoreTag.resolve(source, explicit, tag)
    },
  },
  {
    ...mapTag,
    // Bun converts collection keys to object property names too.
    addPair: (carrier, key, value) => mapTag.addPair(carrier, String(key), value),
  },
)

function parseBunYaml(text: string): unknown {
  const documents = parseYamlDocuments(text, { schema: bunYamlSchema })
  return documents.length > 1 ? documents : (documents[0] ?? null)
}

/**
 * Bun global shim for Vitest (Node.js worker) environment.
 *
 * Tests that spy on Bun.spawnSync / Bun.spawn via vi.spyOn need Bun to be
 * defined — the spy wraps the shim and the mock replaces the return value,
 * so the shim implementation only matters for tests that call it directly
 * (e.g. doctor.integration.test.ts subprocess integration tests).
 *
 * It routes through `childProcess.spawnSync`, already counted above, so a fork
 * started here is counted exactly once.
 */
if (typeof globalThis.Bun === 'undefined') {
  // biome-ignore lint/suspicious/noExplicitAny: bun-types makes the Bun global too complex to satisfy without any
  ;(globalThis as any).Bun = {
    YAML: { parse: parseBunYaml },
    spawnSync: (
      cmd: string[],
      opts?: {
        stdout?: string
        stderr?: string
        cwd?: string
        env?: Record<string, string>
      },
    ) => {
      const result = childProcess.spawnSync(cmd[0], cmd.slice(1), {
        cwd: opts?.cwd,
        env: opts?.env,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      return {
        stdout: result.stdout ? new Uint8Array(result.stdout) : new Uint8Array(),
        stderr: result.stderr ? new Uint8Array(result.stderr) : new Uint8Array(),
        exitCode: result.status ?? 1,
        success: (result.status ?? 1) === 0,
      }
    },
    // Async spawn — tests that use it mock it via vi.spyOn(Bun, 'spawn')
    spawn: (..._args: unknown[]) => ({
      exited: Promise.resolve(1),
      stdout: null,
      stderr: null,
    }),
  }
} else {
  // Under a real Bun runtime the shim is absent, and Bun.spawn* reaches the OS
  // without passing through node:child_process. Count it directly.
  const bun = globalThis.Bun as unknown as Record<string, object>
  for (const name of ['spawn', 'spawnSync'] as const) {
    if (typeof bun[name] === 'function') bun[name] = counted(bun[name])
  }
}

/**
 * Matches the `integration` project's include glob. A looser `includes()` check
 * would exempt a file the glob does not actually route there, such as
 * `x.integration.test.helpers.test.ts`.
 */
const INTEGRATION_FILE = /\.integration\.test\.(?:c|m)?[jt]sx?$/

afterAll(() => {
  if (forks === 0) return
  const testPath = expect.getState().testPath ?? ''
  if (INTEGRATION_FILE.test(testPath)) return
  throw new Error(
    `This test forked ${forks} process(es) on the 5s unit budget, so it flakes under CI load (#502).\n` +
      `Rename it to *.integration.test.<ext> to run it in the integration project at 60s.`,
  )
})
