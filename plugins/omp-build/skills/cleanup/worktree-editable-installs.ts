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
// One recorded import path of an editable install: every directory entry an import walks through to reach it, and
// the venv's directory, physical and as Python names it.
type Reference = { install: EditableInstall; traversed: string[]; venv: string[] }
type EditableScan = { references: Reference[]; errors: { path: string; message: string }[] }
type Root = { manager: Manager; root: string }
// One site-packages directory: the physical path read, and the spellings relative `.pth` lines are joined to.
type Site = { owner: Pick<EditableInstall, 'manager' | 'name'>; venv: string[]; physical: string; sites: string[] }

const absent = (e: unknown) => ['ENOENT', 'ENOTDIR'].includes((e as NodeJS.ErrnoException).code ?? '')
// Messages can quote recorded paths; escaped control characters cannot forge lines in the human output.
const note = (e: unknown) =>
  message(e).replace(/\p{Cc}/gu, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`)
const utf8 = new TextDecoder('utf-8', { fatal: true })
// CPython's str.isspace() and str.splitlines() sets, which differ from JavaScript's `\s` and line terminators.
const PY_SPACE = '[\\t-\\r\\x1c-\\x20\\x85\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000]'
const PY_BLANK = new RegExp(`^${PY_SPACE}*$`)
const PY_TRAILING = new RegExp(`${PY_SPACE}+$`)
// biome-ignore lint/suspicious/noControlCharactersInRegex: \x1c-\x1e are line boundaries for str.splitlines().
const PY_LINES = /\r\n|[\n\r\v\f\x1c-\x1e\x85\u2028\u2029]/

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
// exists, so both of its defaults are read unless PIPX_HOME chooses one.
function toolRoots(scan: EditableScan): Root[] {
  const home = homedir()
  const xdg = process.env.XDG_DATA_HOME
  const data = xdg && isAbsolute(xdg) ? xdg : `${home}/.local/share`
  const absolute = (path: string) => (isAbsolute(path) ? path : `${process.cwd()}/${path}`)
  const uvDir = process.env.UV_TOOL_DIR
  const roots: Root[] = [{ manager: 'uv tool', root: uvDir ? absolute(uvDir) : `${data}/uv/tools` }]
  const pipxDir = process.env.PIPX_HOME
  try {
    const homes = pipxDir ? [absolute(expandUser(pipxDir, home))] : [`${home}/.local/pipx`, `${data}/pipx`]
    for (const pipx of homes) roots.push({ manager: 'pipx', root: `${pipx}/venvs` })
  } catch (e) {
    scan.errors.push({ path: pipxDir ?? '', message: note(e) })
  }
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

// CPython 3.12+ site.addpackage: skip comment and blank lines, execute `import` lines, and add every other line,
// right-stripped and joined to the site-packages directory, when that path exists. Python joins relative lines to the
// directory as its interpreter path names it, which a symlinked root makes differ from the physical one: both count.
function pthTargets(text: string, sites: string[]): string[] {
  const targets = new Set<string>()
  for (const line of text.split(PY_LINES)) {
    if (line.startsWith('#') || PY_BLANK.test(line) || /^import[ \t]/.test(line)) continue
    for (const site of sites) targets.add(resolve(site, line.replace(PY_TRAILING, '')))
  }
  return [...targets].filter((target) => existsSync(target))
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

// PEP 610: a JSON object whose optional `dir_info.editable` Boolean marks an editable install of the project at `url`,
// an absolute file URL. Any other shape is malformed, so it cannot clear a row.
function directUrlTargets(text: string): string[] {
  const record: unknown = JSON.parse(text)
  if (!isObject(record)) throw new Error('direct_url.json is not a JSON object')
  const info = record.dir_info
  if (info === undefined) return []
  if (!isObject(info) || !['boolean', 'undefined'].includes(typeof info.editable))
    throw new Error('direct_url.json has a malformed dir_info')
  if (!info.editable) return []
  if (typeof record.url !== 'string' || !/^file:(\/\/[^/]*)?\//.test(record.url))
    throw new Error('editable install record has no absolute file URL')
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

function collectFile(scan: EditableScan, at: Site, file: string) {
  // CPython's site.addsitedir reads only `*.pth` names that do not start with a dot.
  const pth = file.endsWith('.pth') && !file.startsWith('.')
  if (!pth && !file.endsWith('.dist-info')) return
  const source = pth ? join(at.physical, file) : join(at.physical, file, 'direct_url.json')
  try {
    const text = readRecord(source, pth)
    if (text === null) return
    for (const target of pth ? pthTargets(text, at.sites) : directUrlTargets(text))
      scan.references.push({ install: { ...at.owner, source, target }, traversed: traversed(target), venv: at.venv })
  } catch (e) {
    scan.errors.push({ path: source, message: note(e) })
  }
}

function entries(dir: string, scan: EditableScan): string[] {
  try {
    return readdirSync(dir).sort()
  } catch (e) {
    if (!absent(e)) scan.errors.push({ path: dir, message: note(e) })
    return []
  }
}

// A directory is a venv when Python treats it as one: it holds a pyvenv.cfg file. Dot-prefixed names are the tools'
// bookkeeping (uv's .lock, .gitignore, .cache) and no distribution name starts with a dot.
function scanVenv(scan: EditableScan, manager: Manager, root: { physical: string; raw: string }, name: string) {
  if (name.startsWith('.')) return
  const named = resolve(`${root.raw}/${name}`)
  let physical: string
  try {
    physical = realpathSync.native(join(root.physical, name))
    if (!statSync(join(physical, 'pyvenv.cfg')).isFile()) return
  } catch (e) {
    if (!absent(e)) scan.errors.push({ path: join(root.physical, name), message: note(e) })
    return
  }
  const lib = join(physical, 'lib')
  for (const python of entries(lib, scan)) {
    const site = join(lib, python, 'site-packages')
    const sites = [...new Set([site, join(named, 'lib', python, 'site-packages')])]
    const at = { owner: { manager, name }, venv: [physical, named], physical: site, sites }
    for (const file of entries(site, scan)) collectFile(scan, at, file)
  }
}

function scanRoot(scan: EditableScan, { manager, root: raw }: Root) {
  let physical: string
  try {
    physical = realpathSync.native(raw)
  } catch (e) {
    if (!absent(e)) scan.errors.push({ path: raw, message: note(e) })
    return
  }
  for (const name of entries(physical, scan)) scanVenv(scan, manager, { physical, raw }, name)
}

// Reads `<root>/<venv>/lib/<python>/site-packages/` of every uv tool and pipx venv: the `.pth` path lines Python loads
// and editable `direct_url.json` records. Detection only: nothing in those environments is ever written.
function scanEditableInstalls(): EditableScan {
  const scan: EditableScan = { references: [], errors: [] }
  for (const root of toolRoots(scan)) scanRoot(scan, root)
  return scan
}

// The installs whose import walk enters `path`, from venvs outside it; `/wt/a` never matches `/wt/ab`. A venv inside
// the worktree is removed with it, under the worktree's own local-data checks.
function dependentsOf(path: string, scan: EditableScan): EditableInstall[] {
  return scan.references
    .filter((ref) => !ref.venv.some((venv) => inside(path, venv)) && ref.traversed.some((entry) => inside(path, entry)))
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
