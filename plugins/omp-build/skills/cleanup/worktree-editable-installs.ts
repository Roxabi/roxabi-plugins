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
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { type EditableInstall, inside, message, type Row } from './worktree-shared'

// One recorded import path of an editable install, with every directory entry an import walks through to reach it.
type Reference = { install: EditableInstall; traversed: string[] }
type EditableScan = { references: Reference[]; errors: { path: string; message: string }[] }
type Owner = Pick<EditableInstall, 'manager' | 'name'>

const absent = (e: unknown) => ['ENOENT', 'ENOTDIR'].includes((e as NodeJS.ErrnoException).code ?? '')

// Venv roots as uv and pipx choose them on Linux, kept unnormalized: both make a relative override absolute without
// collapsing `..` (pipx first expands a leading `~`), so the scan resolves them as the kernel does. pipx keeps using a
// legacy ~/.local/pipx home when it exists, so both of its defaults are read unless PIPX_HOME chooses one.
function toolRoots(): { manager: EditableInstall['manager']; root: string }[] {
  const home = homedir()
  const xdg = process.env.XDG_DATA_HOME
  const data = xdg && isAbsolute(xdg) ? xdg : `${home}/.local/share`
  const absolute = (path: string) => (isAbsolute(path) ? path : `${process.cwd()}/${path}`)
  const uvDir = process.env.UV_TOOL_DIR
  const pipxDir = process.env.PIPX_HOME?.replace(/^~(?=$|\/)/, home)
  const pipxHomes = pipxDir ? [absolute(pipxDir)] : [`${home}/.local/pipx`, `${data}/pipx`]
  return [
    { manager: 'uv tool', root: uvDir ? absolute(uvDir) : `${data}/uv/tools` },
    ...pipxHomes.map((pipx) => ({ manager: 'pipx' as const, root: `${pipx}/venvs` })),
  ]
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
    if (++links > 40) throw new Error(`too many symbolic links resolving ${target}`)
    if (isAbsolute(link)) current = sep
    parts = [...link.split(sep).filter(Boolean), ...parts]
  }
  return entries
}

// Python's site.addpackage skips comment and blank lines and executes `import` lines; every other line, right-stripped
// and joined to the site-packages directory, joins sys.path only when that path exists.
function pthTargets(text: string, site: string): string[] {
  return text
    .split(/\r\n|\r|\n/)
    .filter((line) => !line.startsWith('#') && line.trim() && !/^import[ \t]/.test(line))
    .map((line) => resolve(site, line.trimEnd()))
    .filter((target) => existsSync(target))
}

// PEP 610: an editable install records `dir_info.editable` and the file URL of its project directory.
function directUrlTargets(text: string): string[] {
  const record = JSON.parse(text) as { url?: unknown; dir_info?: { editable?: unknown } } | null
  if (record?.dir_info?.editable !== true) return []
  if (typeof record.url !== 'string' || !record.url.startsWith('file:'))
    throw new Error('editable install record has no file URL')
  return [fileURLToPath(record.url)]
}

// A non-blocking open keeps a FIFO named like a record from hanging the scan; the opened file's type decides the rest.
// A directory is reported as null.
function readRecord(path: string): string | null {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK)
  try {
    const stat = fstatSync(fd)
    if (stat.isDirectory()) return null
    if (!stat.isFile()) throw new Error('not a regular file')
    return readFileSync(fd, 'utf8').replace(/^\uFEFF/, '')
  } finally {
    closeSync(fd)
  }
}

function collectFile(scan: EditableScan, owner: Owner, site: string, file: string) {
  // CPython's site.addsitedir reads only `*.pth` names that do not start with a dot.
  const pth = file.endsWith('.pth') && !file.startsWith('.')
  if (!pth && !file.endsWith('.dist-info')) return
  const source = pth ? join(site, file) : join(site, file, 'direct_url.json')
  try {
    const text = readRecord(source)
    // Python skips a .pth it cannot open as a file; a direct_url.json that is a directory is malformed.
    if (text === null && pth) return
    if (text === null) throw new Error('not a regular file')
    for (const target of pth ? pthTargets(text, site) : directUrlTargets(text))
      scan.references.push({ install: { ...owner, source, target }, traversed: traversed(target) })
  } catch (e) {
    // A dist-info without direct_url.json is a registry install.
    if (!absent(e)) scan.errors.push({ path: source, message: message(e) })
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

function scanRoot(scan: EditableScan, manager: EditableInstall['manager'], raw: string) {
  let root: string
  try {
    root = realpathSync.native(raw)
  } catch (e) {
    if (!absent(e)) scan.errors.push({ path: raw, message: message(e) })
    return
  }
  for (const name of entries(root, scan)) {
    const lib = join(root, name, 'lib')
    for (const python of entries(lib, scan)) {
      const site = join(lib, python, 'site-packages')
      for (const file of entries(site, scan)) collectFile(scan, { manager, name }, site, file)
    }
  }
}

// Reads `<root>/<venv>/lib/<python>/site-packages/` of every uv tool and pipx venv: the `.pth` path lines Python loads
// and editable `direct_url.json` records. Detection only: nothing in those environments is ever written.
function scanEditableInstalls(): EditableScan {
  const scan: EditableScan = { references: [], errors: [] }
  for (const { manager, root } of toolRoots()) scanRoot(scan, manager, root)
  return scan
}

// The installs whose import walk enters `path`; `/wt/a` never matches `/wt/ab`.
function dependentsOf(path: string, scan: EditableScan): EditableInstall[] {
  return scan.references
    .filter((reference) => reference.traversed.some((entry) => inside(path, entry)))
    .map((reference) => reference.install)
}

// An incomplete scan cannot clear any row, so every row is kept.
function applyEditableInstalls(row: Row, scan: EditableScan) {
  row.editableInstalls = dependentsOf(row.path, scan)
  row.requiresEditableInstallConfirmation = row.editableInstalls.length > 0
  if (scan.errors.length) row.reasons.push('editable-install inspection incomplete')
}

// A venv can gain or lose an editable install while the worktree is inspected, so removal observes them again last.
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
