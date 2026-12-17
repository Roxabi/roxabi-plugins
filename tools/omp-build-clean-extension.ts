import { execFileSync, spawnSync } from 'node:child_process'
import { cpSync, existsSync, lstatSync, realpathSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { FRAMING_PROCEDURE_FILES } from '../plugins/omp-build/engine/framing-context-schema.ts'

export function verifyCleanPlugin(checkout: string, owned: string): void {
  for (let directory = realpathSync(owned); ; directory = dirname(directory)) {
    if (existsSync(join(directory, 'node_modules')))
      throw new Error(`clean extension import has ambient dependencies: ${join(directory, 'node_modules')}`)
    if (directory === dirname(directory)) break
  }
  const destination = join(owned, 'clean-plugin')
  cpSync(join(checkout, 'plugins/omp-build'), destination, {
    recursive: true,
    filter(path) {
      if (basename(path) === 'node_modules') return false
      if (lstatSync(path).isSymbolicLink()) throw new Error(`clean extension contains a symlink: ${path}`)
      return true
    },
  })
  // The extension's runtime imports the vendored Kit core from the installed
  // plugin, not from the producing checkout. Keep its license beside it.
  for (const path of [
    'vendor/kit-head-authorization/index.cjs',
    'vendor/kit-head-authorization/LICENSE',
    'skills/dev-fix/SKILL.md',
    'skills/dev-review/SKILL.md',
    'skills/dev-review/review-classes.yml',
    'skills/feature/SKILL.md',
    'skills/feature/head-authorization.cjs',
    'skills/feature/head-authorization-reader.cjs',
    'skills/feature/head-authorization-cli.js',
    'skills/feature/trusted-bun.sh',
    'skills/feature/trusted-bunfig.toml',
    ...Object.values(FRAMING_PROCEDURE_FILES),
    'skills/feature/trusted-tsconfig.json',
  ]) {
    const entry = join(destination, path)
    if (!existsSync(entry) || !lstatSync(entry).isFile())
      throw new Error(`clean extension missing required distribution file: ${path}`)
  }
  // OMP loads extensions through its SDK graph loader, which supplies host
  // package imports even when the installed plugin has no node_modules.
  // Resolve the loader from B's frozen installation, not from the plugin.
  // A single SDK load gives the consumer and extension imports one module graph.
  // Separate default loads re-evaluate module-local capabilities such as the
  // framing procedure registry, which is not how one extension graph composes.
  const consumer = join(owned, 'clean-consumer.ts')
  writeFileSync(
    consumer,
    [
      "export * as extension from './clean-plugin/omp/index.ts'",
      "export * as procedures from './clean-plugin/roxabi/feature-framing-procedures.ts'",
      "export * as projection from './clean-plugin/omp/omp-feature-framing-context.ts'",
    ].join('\n'),
  )
  const smoke = `
    import { readFileSync } from 'node:fs'
    import { join } from 'node:path'
    import { installLegacyPiSpecifierShim, loadLegacyPiModule } from '@oh-my-pi/pi-coding-agent/extensibility/plugins/legacy-pi-compat'
    installLegacyPiSpecifierShim()
    const { extension, procedures, projection } = await loadLegacyPiModule(${JSON.stringify(consumer)})
    if (typeof extension?.default !== 'function') throw new Error('extension has no default factory')
    const roster = (env) => {
      const commands = []
      const tools = []
      const shortcuts = []
      extension.default({
        events: { on() { return () => {} } },
        on() {},
        registerShortcut(name) { shortcuts.push(name) },
        registerCommand(name) { commands.push(name) },
        registerTool({ name, parameters }) {
          tools.push(name)
          if (name === 'omp_build_framing_submit' && (parameters.properties.formJson?.type !== 'string' || JSON.stringify(parameters).length > 1024)) {
            throw new Error('installed framing tool must expose a compact JSON-string envelope')
          }
        },
      }, { env })
      return { commands, tools: tools.sort().join(','), shortcuts }
    }
    // Framing is opt-in: the default roster has no submit tool, and the shortcut stays shared.
    const off = roster({})
    if (off.tools !== 'omp_build_prepare_checkout' || off.shortcuts.join() !== 'ctrl+alt+u') {
      throw new Error('unexpected default installed roster: ' + JSON.stringify(off))
    }
    const { commands, tools } = roster({ OMP_BUILD_FRAMING: '1' })
    if (tools !== 'omp_build_framing_submit,omp_build_prepare_checkout') {
      throw new Error('unexpected installed tool roster: ' + tools)
    }
    if (commands.includes('fix') || !commands.includes('uw') || !commands.includes('feature')) {
      throw new Error('unexpected installed command roster: ' + commands)
    }
    const version = JSON.parse(readFileSync(join(${JSON.stringify(destination)}, 'package.json'), 'utf8')).version
    const pin = { name: 'omp-build', version, repository: 'Roxabi/roxabi-plugins', commit: '0'.repeat(40), root: 'plugins/omp-build' }
    let changed = false
    const plugin = {
      resolveInstalledPluginPin: async () => ({ ok: true, value: pin }),
      readInstalledFile: async (path) => ({ ok: true, value: changed ? new Uint8Array([0]) : readFileSync(join(${JSON.stringify(destination)}, path)) }),
    }
    const ports = {
      plugin,
      readPinnedFile: async (ref) => ({ ok: true, value: readFileSync(join(${JSON.stringify(checkout)}, ref.path)) }),
    }
    const bundle = await procedures.loadFramingProcedures(ports)
    if (!bundle.ok || !(await procedures.verifyFramingProcedures(bundle.value)).ok) throw new Error('framing bundle failed verification')
    for (const stage of ['grilling', 'domain-modeling', 'codebase-design']) {
      if (!procedures.framingProcedureText(bundle.value, stage)) throw new Error('framing procedure unavailable: ' + stage)
    }
    const original = { role: 'user', content: 'source', timestamp: 1 }
    const interview = { event: { messages: [original] }, procedures: bundle.value, stage: 'grilling', designed: false, wayfinderOffered: false, supplyToken: 'token', indexRef: 'index' }
    const projected = await projection.projectFramingContext(interview)
    if (!projected.ok) throw new Error('framing context projection rejected: ' + JSON.stringify(projected))
    if (projected.value.messages.length !== 2) throw new Error('framing context projection returned unexpected message count: ' + projected.value.messages.length)
    if (projected.value.messages[0] !== original) throw new Error('framing context projection did not preserve original message')
    if (!projected.value.messages[1].content.includes(procedures.framingProcedureText(bundle.value, 'grilling'))) throw new Error('framing context projection omitted procedure text')
    changed = true
    const drifted = await projection.projectFramingContext(interview)
    if (drifted.ok) throw new Error('changed installed procedure accepted')
    changed = false
    const corrupted = await procedures.loadFramingProcedures({ ...ports, readPinnedFile: async () => ({ ok: true, value: new Uint8Array([0]) }) })
    if (corrupted.ok) throw new Error('corrupt pinned procedure accepted')
    const missing = await procedures.loadFramingProcedures({ ...ports, plugin: { ...plugin, readInstalledFile: async () => ({ ok: false, diagnostics: [{ code: 'missing', message: 'missing installed procedure' }] }) } })
    if (missing.ok) throw new Error('missing installed procedure accepted')
    const malformedBytes = new TextEncoder().encode('# headings only')
    const malformed = await procedures.loadFramingProcedures({ plugin: { ...plugin, readInstalledFile: async () => ({ ok: true, value: malformedBytes }) }, readPinnedFile: async () => ({ ok: true, value: malformedBytes }) })
    if (malformed.ok) throw new Error('non-actionable procedure accepted')
  `
  try {
    execFileSync(process.execPath, ['--no-install', '--eval', smoke], {
      cwd: checkout,
      env: { PATH: process.env.PATH, HOME: owned, TMPDIR: owned, BUN_INSTALL_CACHE_DIR: join(owned, 'cache') },
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    })
  } catch (error) {
    const result = error as { stderr?: string; message?: string }
    throw new Error(`clean installed extension import failed: ${(result.stderr ?? result.message ?? '').trim()}`)
  }
  // Invoke the distributed CLI itself without arguments: its usage refusal
  // exercises the complete static import graph without reaching GitHub.
  const cli = spawnSync(
    process.execPath,
    ['--no-install', join(destination, 'skills/feature/head-authorization-cli.js')],
    {
      cwd: owned,
      env: { PATH: process.env.PATH, HOME: owned, TMPDIR: owned, BUN_INSTALL_CACHE_DIR: join(owned, 'cache') },
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  )
  if (cli.status !== 1 || cli.stderr.trim() !== 'invalid command or arguments' || cli.stdout !== '')
    throw new Error(
      `clean head authorization CLI did not return its usage refusal: status=${cli.status} stdout=${cli.stdout} stderr=${cli.error?.message ?? cli.stderr}`,
    )
}
