import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  statSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { command, type EditableInstall, inside, message, type Row } from './worktree-shared'

type Manager = EditableInstall['manager']
// One recorded import path of an editable install: every directory entry an import walks through to reach it, and the
// physical directory of its venv.
type Reference = { install: EditableInstall; traversed: string[]; venv: string }
type EditableScan = { references: Reference[]; errors: { path: string; message: string }[] }
type Root = { manager: Manager; root: string }
// One site-packages directory: the physical path read, and the spellings relative `.pth` lines are joined to.
type Site = { owner: Pick<EditableInstall, 'manager' | 'name'>; venv: string; physical: string; sites: string[] }

const absent = (e: unknown) => ['ENOENT', 'ENOTDIR'].includes((e as NodeJS.ErrnoException).code ?? '')
const utf8 = new TextDecoder('utf-8', { fatal: true })
// CPython's str.isspace() characters, and the line boundaries of str.splitlines() (3.13+) and of text-mode reads.
// biome-ignore lint/suspicious/noControlCharactersInRegex: \x1c-\x1f are whitespace for str.isspace().
const PY_SPACE = /[\t-\r\x1c-\x20\x85\xa0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]/
// biome-ignore lint/suspicious/noControlCharactersInRegex: \x1c-\x1e are line boundaries for str.splitlines().
const SPLITLINES = /\r\n|[\n\r\v\f\x1c-\x1e\x85\u2028\u2029]/
const TEXT_LINES = /\r\n|\r|\n/

// pipx expands `~` and `~user` as Python's expanduser does: $HOME, or the account database. An unknown user is an
// error, as it is for pipx.
function expandUser(path: string, home: string): string {
  const match = /^~([^/]*)/.exec(path)
  if (!match) return path
  const user = match[1]
  const dir = user ? command('getent', ['passwd', user], process.cwd()).split(':')[5] : home
  if (!dir) throw new Error(`no home directory for ${JSON.stringify(`~${user}`)}`)
  return `${dir.replace(/\/+$/, '')}${path.slice(match[0].length)}` || sep
}

// Venv roots as uv and pipx choose them on Linux, kept unnormalized: both make a relative override absolute without
// collapsing `..`, so the scan resolves them as the kernel does. pipx keeps using a legacy ~/.local/pipx home when it
// exists, so both of its defaults are read unless PIPX_HOME chooses one; `pipx install --global` venvs live under
// PIPX_GLOBAL_HOME. A self-managed pipx that recovers an unexported custom home from its own venv is not followed.
function toolRoots(scan: EditableScan): Root[] {
  const home = homedir()
  const xdg = process.env.XDG_DATA_HOME
  const data = xdg && isAbsolute(xdg) ? xdg : `${home}/.local/share`
  const absolute = (path: string) => (isAbsolute(path) ? path : `${process.cwd()}/${path}`)
  const uvDir = process.env.UV_TOOL_DIR
  const roots: Root[] = [{ manager: 'uv tool', root: uvDir ? absolute(uvDir) : `${data}/uv/tools` }]
  const pipxHomes = (variable: string, defaults: string[]) => {
    const value = process.env[variable]
    try {
      for (const pipx of value ? [absolute(expandUser(value, home))] : defaults)
        roots.push({ manager: 'pipx', root: `${pipx}/venvs` })
    } catch (e) {
      scan.errors.push({ path: value ?? '', message: message(e) })
    }
  }
  pipxHomes('PIPX_HOME', [`${home}/.local/pipx`, `${data}/pipx`])
  pipxHomes('PIPX_GLOBAL_HOME', ['/opt/pipx'])
  return roots
}

// The payload of the symbolic link at `path`, null for any other existing entry, undefined for a missing one.
function linkAt(path: string): string | null | undefined {
  try {
    return lstatSync(path).isSymbolicLink() ? readlinkSync(path) : null
  } catch (e) {
    if (absent(e)) return undefined
    throw e
  }
}

// Every directory entry an import walks through to reach `target`, before and after each symbolic link, with `..` in a
// link resolved after that link as the kernel does: removing the worktree breaks the import when any of them lies inside
// it, whether the recorded path enters the worktree through a link or leaves it through one. A missing component ends
// the walk with the rest of the path as recorded.
function traversed(target: string): string[] {
  const entries: string[] = []
  let parts = target.split(sep).filter(Boolean)
  let current: string = sep
  let links = 0
  while (parts.length) {
    const [name, ...rest] = parts
    parts = rest
    if (name === '.') continue
    if (name === '..') {
      current = dirname(current)
      continue
    }
    const next = join(current, name)
    entries.push(next)
    const link = linkAt(next)
    if (link === undefined) return [...entries, join(next, ...parts)]
    if (link === null) {
      current = next
      continue
    }
    if (++links > 40) throw new Error('too many levels of symbolic links')
    if (isAbsolute(link)) current = sep
    parts = [...link.split(sep).filter(Boolean), ...parts]
  }
  return entries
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
// to site-packages as its interpreter path names it, which a symlinked root makes differ from the physical path: both
// count.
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

// PEP 610: a JSON object with a string `url` and exactly one of vcs_info, archive_info and dir_info. A `dir_info` whose
// `editable` Boolean is true marks an editable install of the project at `url`, an absolute file URL. Any other shape
// is malformed, so it cannot clear a row.
function directUrlTargets(text: string): string[] {
  const record: unknown = JSON.parse(text)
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

// Opens without blocking, so a FIFO named like a record cannot hang the scan. Python skips a .pth it cannot open or that
// is a directory, and a dist-info without direct_url.json is a registry install: both read as null. A direct_url.json
// that exists but is not a regular UTF-8 file is malformed.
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

// Every `*.pth` counts, dot-prefixed ones included: CPython releases before the hidden-file rule load them too.
function collectFile(scan: EditableScan, at: Site, file: string) {
  const pth = file.endsWith('.pth')
  if (!pth && !file.endsWith('.dist-info')) return
  const source = pth ? join(at.physical, file) : join(at.physical, file, 'direct_url.json')
  try {
    const text = readRecord(source, pth)
    if (text === null) return
    for (const target of pth ? pthTargets(text, at.sites) : directUrlTargets(text))
      scan.references.push({ install: { ...at.owner, source, target }, traversed: traversed(target), venv: at.venv })
  } catch (e) {
    scan.errors.push({ path: source, message: message(e) })
  }
}

function entries(dir: string, scan: EditableScan): string[] {
  try {
    return readdirSync(dir).sort()
  } catch (e) {
    if (!absent(e)) scan.errors.push({ path: dir, message: message(e) })
    return []
  }
}

// Python treats a directory as a venv when pyvenv.cfg sits beside its interpreter's directory or inside it.
function isVenv(dir: string): boolean {
  return ['pyvenv.cfg', join('bin', 'pyvenv.cfg')].some((cfg) => {
    try {
      return statSync(join(dir, cfg)).isFile()
    } catch (e) {
      if (absent(e)) return false
      throw e
    }
  })
}

// Dot-prefixed names are the tools' bookkeeping (uv's .lock, .gitignore, .cache); no distribution name starts with one.
function scanVenv(scan: EditableScan, manager: Manager, root: { physical: string; raw: string }, name: string) {
  if (name.startsWith('.')) return
  const named = resolve(`${root.raw}/${name}`)
  let venv: string
  try {
    venv = realpathSync.native(join(root.physical, name))
    if (!isVenv(venv)) return
  } catch (e) {
    if (!absent(e)) scan.errors.push({ path: join(root.physical, name), message: message(e) })
    return
  }
  const lib = join(venv, 'lib')
  for (const python of entries(lib, scan)) {
    const site = join(lib, python, 'site-packages')
    const sites = [...new Set([site, join(named, 'lib', python, 'site-packages')])]
    const at = { owner: { manager, name }, venv, physical: site, sites }
    for (const file of entries(site, scan)) collectFile(scan, at, file)
  }
}

// A root reached twice, such as a PIPX_HOME that is also the global home, is read once.
function scanRoot(scan: EditableScan, { manager, root: raw }: Root, seen: Set<string>) {
  let physical: string
  try {
    physical = realpathSync.native(raw)
  } catch (e) {
    if (!absent(e)) scan.errors.push({ path: raw, message: message(e) })
    return
  }
  if (seen.has(physical)) return
  seen.add(physical)
  for (const name of entries(physical, scan)) scanVenv(scan, manager, { physical, raw }, name)
}

// Reads `<root>/<venv>/lib/<python>/site-packages/` of every uv tool and pipx venv: the `.pth` path lines Python loads
// and editable `direct_url.json` records. Detection only: nothing in those environments is ever written.
function scanEditableInstalls(): EditableScan {
  const scan: EditableScan = { references: [], errors: [] }
  const seen = new Set<string>()
  for (const root of toolRoots(scan)) scanRoot(scan, root, seen)
  return scan
}

// The installs whose import walk enters `path`, from venvs physically outside it; `/wt/a` never matches `/wt/ab`. A
// venv inside the worktree is removed with it, under the worktree's own local-data checks; one the worktree only names
// through a symlink survives the removal and stays a dependent.
function dependentsOf(path: string, scan: EditableScan): EditableInstall[] {
  return scan.references
    .filter((ref) => !inside(path, ref.venv) && ref.traversed.some((entry) => inside(path, entry)))
    .map((ref) => ref.install)
}

// An incomplete scan cannot clear any row, so every row is kept.
function applyEditableInstalls(row: Row, scan: EditableScan) {
  row.editableInstalls = dependentsOf(row.path, scan)
  row.requiresEditableInstallConfirmation = row.editableInstalls.length > 0
  if (scan.errors.length) row.reasons.push('editable-install inspection incomplete')
}

// A venv can gain or lose an editable install while the worktree is inspected, so removal observes them again last.
// Nothing locks the venvs against uv or pipx, so an install written while Git removes the worktree goes unseen.
function recheckEditableInstalls(row: Row) {
  const scan = scanEditableInstalls()
  if (scan.errors.length) throw new Error('editable-install inspection incomplete; removal refused')
  if (JSON.stringify(dependentsOf(row.path, scan)) !== JSON.stringify(row.editableInstalls))
    throw new Error('editable installs changed during removal; inventory again and select the target afresh')
}

// One wording for a dependent in the inventory and in the removal report.
function describeEditableInstall(install: EditableInstall): string {
  const { manager, name, source, target } = install
  return `${manager} ${JSON.stringify(name)} via ${JSON.stringify(source)} -> ${JSON.stringify(target)}`
}

export type { EditableScan }
export { applyEditableInstalls, describeEditableInstall, recheckEditableInstalls, scanEditableInstalls }
