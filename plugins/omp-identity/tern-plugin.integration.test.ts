import { execFileSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

const reader = resolve(import.meta.dirname, '../../tern-plugins/omp-identity/reader.sh')
const directories: string[] = []
const start =
  process.platform === 'linux'
    ? readFileSync(`/proc/${process.pid}/stat`, 'utf8')
        .replace(/^.*\) /, '')
        .split(' ')[19]
    : ''

function directory() {
  const path = mkdtempSync(join(tmpdir(), 'omp-identity-reader-'))
  directories.push(path)
  chmodSync(path, 0o700)
  return path
}

function run(path: string, ...pids: number[]) {
  return execFileSync('sh', [reader, path, ...pids.map(String)], { encoding: 'utf8' })
}

afterEach(() => {
  for (const path of directories.splice(0)) rmSync(path, { recursive: true, force: true })
})

describe.skipIf(process.platform !== 'linux')('Tern pane reader', () => {
  it('reads private records for a live exact process identity', () => {
    const path = directory()
    const name = `42-${process.pid}-${start}.json`
    writeFileSync(join(path, name), '{"pane":"42"}')
    writeFileSync(join(path, `43-${process.pid}-0.json`), '{"pane":"43"}')
    expect(run(path, process.pid)).toBe(`P ${process.pid} ${start}\nR ${name} {"pane":"42"}\n`)
  })

  it('rejects non-private and symlinked directories and files', () => {
    const path = directory()
    const name = `42-${process.pid}-${start}.json`
    writeFileSync(join(path, name), '{}')
    chmodSync(path, 0o755)
    expect(run(path)).toBe('')
    chmodSync(path, 0o700)
    const link = `${path}-link`
    directories.push(link)
    symlinkSync(path, link)
    expect(run(link)).toBe('')
    const nested = join(path, 'nested')
    mkdirSync(nested, { mode: 0o700 })
    writeFileSync(join(nested, name), '{}')
    expect(run(join(link, 'nested'))).toBe('')
    expect(run(`${path}/./nested`)).toBe('')
    expect(run(`${path}/nested/../nested`)).toBe('')
    expect(run(nested)).toBe(`R ${name} {}\n`)
    rmSync(join(path, name))
    symlinkSync('/dev/null', join(path, name))
    expect(run(path)).toBe('')
  })

  it('reads a literal dash directory without consulting CDPATH', () => {
    const root = directory()
    const cache = join(root, '-', 'cache')
    const cdpath = join(root, 'alternative')
    const alternateCache = join(cdpath, '-', 'cache')
    mkdirSync(cache, { recursive: true, mode: 0o700 })
    mkdirSync(alternateCache, { recursive: true, mode: 0o700 })
    const name = `42-${process.pid}-${start}.json`
    writeFileSync(join(cache, name), '{"repo":"selected"}')
    writeFileSync(join(alternateCache, name), '{"repo":"other"}')
    expect(
      execFileSync('sh', [reader, '-/cache'], {
        cwd: root,
        encoding: 'utf8',
        env: { ...process.env, CDPATH: cdpath },
      }),
    ).toBe(`R ${name} {"repo":"selected"}\n`)
  })

  it('passes a hostile-looking path as data and rejects oversized records', () => {
    const root = directory()
    const path = join(root, 'cache $(false)')
    mkdirSync(path, { mode: 0o700 })
    const name = `42-${process.pid}-${start}.json`
    writeFileSync(join(path, name), 'x'.repeat(16385))
    expect(run(path)).toBe('')
    writeFileSync(join(path, name), '{}')
    expect(run(path)).toBe(`R ${name} {}\n`)
  })
})
