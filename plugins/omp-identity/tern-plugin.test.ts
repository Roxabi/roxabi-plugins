import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const repoRoot = resolve(import.meta.dirname, '../..')
const ternPluginDir = resolve(repoRoot, 'tern-plugins/omp-identity')
const manifestPath = resolve(ternPluginDir, 'plugin.toml')
const windowScriptPath = resolve(ternPluginDir, 'window.luau')
const ompPackagePath = resolve(repoRoot, 'plugins/omp-identity/package.json')

describe('tern-plugins/omp-identity contract', () => {
  it('declares a valid Tern v1 manifest matching the OMP plugin version', () => {
    expect(existsSync(manifestPath)).toBe(true)
    const manifest = readFileSync(manifestPath, 'utf8')
    const pkg = JSON.parse(readFileSync(ompPackagePath, 'utf8')) as { version: string }

    expect(manifest).toMatch(/^schema\s*=\s*1\b/m)
    expect(manifest).toMatch(/^id\s*=\s*"omp-identity"\s*$/m)
    expect(manifest).toMatch(new RegExp(`^version\\s*=\\s*"${pkg.version.replaceAll('.', '\\.')}"\\s*$`, 'm'))
    expect(manifest).toMatch(/^window\s*=\s*"window\.luau"\s*$/m)
  })

  it('ships window.luau registering tab_title, status, widget, command, and unload hooks without personal data', () => {
    expect(existsSync(windowScriptPath)).toBe(true)
    const source = readFileSync(windowScriptPath, 'utf8')

    expect(source).toContain('tern.chrome.tab_title(')
    expect(source).toContain('tern.chrome.status(')
    expect(source).toContain('tern.chrome.widget("orchestrators"')
    expect(source).toContain('tern.command({')
    expect(source).toContain('id = "focus-orchestrator"')
    expect(source).toContain('tern.on("widget_action"')
    expect(source).toContain('tern.on("unload"')
    // Safety invariants: bounded reads, exact integer pane formatting, no worktree path display
    expect(source).toContain('string.format("%.0f"')
    expect(source).toContain('MAX_STATE_BYTES')
    expect(source).not.toMatch(/\b(mickael|bouly)\b/i)
  })
})
