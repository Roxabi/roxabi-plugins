import { closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readFileSync, readlinkSync } from 'node:fs'
import { isAbsolute, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

// The records of one venv that name an editable project: `.pth` path lines, PEP 610 `direct_url.json` and the uv
// receipt. A malformed record throws a fixed message, never the parser's, which can quote what it read.

const absent = (e: unknown) => ['ENOENT', 'ENOTDIR'].includes((e as NodeJS.ErrnoException).code ?? '')
const utf8 = new TextDecoder('utf-8', { fatal: true })
// CPython's str.isspace() characters, and the line boundaries of str.splitlines() (3.13+) and of text-mode reads.
// biome-ignore lint/suspicious/noControlCharactersInRegex: \x1c-\x1f are whitespace for str.isspace().
const PY_SPACE = /[\t-\r\x1c-\x20\x85\xa0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]/
// biome-ignore lint/suspicious/noControlCharactersInRegex: \x1c-\x1e are line boundaries for str.splitlines().
const SPLITLINES = /\r\n|[\n\r\v\f\x1c-\x1e\x85\u2028\u2029]/
const TEXT_LINES = /\r\n|\r|\n/

// The payload of the symbolic link at `path`, null for any other existing entry, undefined for a missing one. An entry
// behind a directory this user cannot search, such as another user's private source tree, reads as missing too: the
// walk keeps the rest of the path as recorded rather than failing every row.
function linkAt(path: string): string | null | undefined {
  try {
    return lstatSync(path).isSymbolicLink() ? readlinkSync(path) : null
  } catch (e) {
    if (absent(e) || (e as NodeJS.ErrnoException).code === 'EACCES') return undefined
    throw e
  }
}

// str.rstrip() without a backtracking regex, so a long whitespace run inside a line stays linear.
function rstrip(line: string): string {
  let end = line.length
  while (end > 0 && PY_SPACE.test(line[end - 1])) end--
  return line.slice(0, end)
}

// The paths CPython's site.addpackage adds from a `.pth`, across releases: comment, blank and `import` lines are
// skipped; every other line is right-stripped, joined to site-packages and kept when that path exists. 3.13+ splits
// with str.splitlines(), older releases split text-mode lines, so both splittings count. Python joins a relative line
// to site-packages as its interpreter path names it, which a symlinked root makes differ from the physical path: every
// spelling counts.
function pthTargets(text: string, sites: string[]): string[] {
  const targets = new Set<string>()
  for (const line of new Set([...text.split(SPLITLINES), ...text.split(TEXT_LINES)])) {
    const path = rstrip(line)
    if (line.startsWith('#') || !path || /^import[ \t]/.test(line)) continue
    for (const site of sites) targets.add(resolve(site, path))
  }
  return [...targets].filter((target) => existsSync(target))
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

function parse(text: string, parser: (text: string) => unknown, record: string): unknown {
  try {
    return parser(text)
  } catch {
    throw new Error(`${record} does not parse`)
  }
}

// PEP 610: a JSON object with a string `url` and exactly one of vcs_info, archive_info and dir_info. A `dir_info` whose
// `editable` Boolean is true marks an editable install of the project at `url`, an absolute file URL. Any other shape
// is malformed, so it cannot clear a row.
function directUrlTargets(text: string): string[] {
  const record = parse(text, JSON.parse, 'direct_url.json')
  const kinds = isObject(record) ? ['vcs_info', 'archive_info', 'dir_info'].filter((key) => key in record) : []
  if (!isObject(record) || typeof record.url !== 'string' || kinds.length !== 1 || !isObject(record[kinds[0]]))
    throw new Error('direct_url.json is not a PEP 610 record')
  const info = record.dir_info
  if (!isObject(info)) return []
  if (!['boolean', 'undefined'].includes(typeof info.editable)) throw new Error('dir_info.editable is not a Boolean')
  if (!info.editable) return []
  if (!/^file:(\/\/[^/]*)?\//.test(record.url)) throw new Error('editable install record has no absolute file URL')
  return [fileURLToPath(record.url)]
}

// PEP 503 name normalization, for receipt requirements and `<name>-<version>.dist-info` directories alike.
const normalize = (name: string) => name.replace(/[-_.]+/g, '-').toLowerCase()

// uv records the tool's requirements, overrides and constraints, `--with-editable` ones included, in uv-receipt.toml,
// even when UV_NO_INSTALLER_METADATA leaves no direct_url.json; an editable one names its project's absolute path. A
// requirement whose marker excluded it from this venv installed nothing, so one counts only when its distribution is
// installed.
function receiptTargets(text: string, installed: Set<string>): string[] {
  const receipt = parse(text, Bun.TOML.parse, 'uv-receipt.toml')
  if (!isObject(receipt) || !isObject(receipt.tool)) throw new Error('uv-receipt.toml has no tool table')
  const lists = Object.values(receipt.tool).filter((value) => Array.isArray(value)) as unknown[][]
  return lists.flat().flatMap((requirement) => {
    if (!isObject(requirement) || requirement.editable === undefined) return []
    const { name, editable } = requirement
    if (typeof name !== 'string' || typeof editable !== 'string' || !isAbsolute(editable))
      throw new Error('uv-receipt.toml editable requirement is not a named absolute path')
    return installed.has(normalize(name)) ? [editable] : []
  })
}

// pipx records its main package and every injected one in pipx_metadata.json; `--editable` in a package's pip
// arguments marks an editable install of the absolute path pipx resolved, whichever backend installed it.
function pipxTargets(text: string): string[] {
  const metadata = parse(text, JSON.parse, 'pipx_metadata.json')
  if (!isObject(metadata)) throw new Error('pipx_metadata.json is not an object')
  const injected = isObject(metadata.injected_packages) ? Object.values(metadata.injected_packages) : []
  return [metadata.main_package, ...injected].flatMap((entry) => {
    if (!isObject(entry) || !Array.isArray(entry.pip_args)) return []
    if (!entry.pip_args.some((arg) => arg === '-e' || arg === '--editable')) return []
    const source = entry.package_or_url
    if (typeof source !== 'string' || !isAbsolute(source))
      throw new Error('pipx_metadata.json editable package is not an absolute path')
    return [source]
  })
}

// Opens without blocking, so a FIFO named like a record cannot hang the scan. Python skips a .pth it cannot open or that
// is a directory, and a venv lacking direct_url.json, uv-receipt.toml or pipx_metadata.json simply lacks that record:
// both read as null. A record that exists but is not a regular UTF-8 file is malformed.
function readRecord(path: string, pth: boolean): string | null {
  let fd: number
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK)
  } catch (e) {
    if (pth || (absent(e) && linkAt(path) === undefined)) return null
    throw e
  }
  try {
    const stat = fstatSync(fd)
    if (pth && stat.isDirectory()) return null
    if (!stat.isFile()) throw new Error('not a regular file')
    return utf8.decode(readFileSync(fd))
  } finally {
    closeSync(fd)
  }
}

export { absent, directUrlTargets, linkAt, normalize, pipxTargets, pthTargets, readRecord, receiptTargets }
