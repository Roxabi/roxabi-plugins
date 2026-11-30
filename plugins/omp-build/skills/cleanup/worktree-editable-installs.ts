import { lstatSync, readdirSync, readFileSync, readlinkSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { type EditableInstall, inside, message, type Row } from './worktree-shared'

// One recorded import path of an editable install, with every directory entry an import walks through to reach it.
type Reference = { install: EditableInstall; traversed: string[] }
type EditableScan = { references: Reference[]; errors: { path: string; message: string }[] }
type Owner = Pick<EditableInstall, 'manager' | 'name'>

const absent = (e: unknown) => ['ENOENT', 'ENOTDIR'].includes((e as NodeJS.ErrnoException).code ?? '')

// Venv roots as uv and pipx resolve them on Linux. pipx keeps using a legacy ~/.local/pipx home when it exists, so
// both of its default homes are read unless PIPX_HOME chooses one.
function toolRoots(): { manager: EditableInstall['manager']; root: string }[] {
  const xdg = process.env.XDG_DATA_HOME
  const data = xdg && isAbsolute(xdg) ? xdg : join(homedir(), '.local', 'share')
  const uv = process.env.UV_TOOL_DIR ? resolve(process.env.UV_TOOL_DIR) : join(data, 'uv', 'tools')
  const pipxHomes = process.env.PIPX_HOME
    ? [resolve(process.env.PIPX_HOME)]
    : [join(homedir(), '.local', 'pipx'), join(data, 'pipx')]
  return [
    { manager: 'uv tool', root: uv },
    ...pipxHomes.map((home) => ({ manager: 'pipx' as const, root: join(home, 'venvs') })),
  ]
}

// Every directory entry an import walks through to reach `target`, before and after each symbolic link: removing the
// worktree breaks the import when any of them lies inside it, whether the recorded path enters the worktree through a
// link or leaves it through one. A missing component ends the walk with the rest of the path as recorded.
function traversed(target: string): string[] {
  const entries: string[] = []
  let parts = target.split(sep).filter(Boolean)
  let current: string = sep
  let links = 0
  while (parts.length) {
    const [name, ...rest] = parts
    const next = join(current, name)
    entries.push(next)
    let link: string
    try {
      if (!lstatSync(next).isSymbolicLink()) {
        current = next
        parts = rest
        continue
      }
      link = readlinkSync(next)
    } catch (e) {
      if (!absent(e)) throw e
      entries.push(join(next, ...rest))
      return entries
    }
    if (++links > 40) throw new Error(`too many symbolic links resolving ${target}`)
    parts = [...resolve(current, link).split(sep).filter(Boolean), ...rest]
    current = sep
  }
  return entries
}

// Python's site.addpackage skips comment and blank lines and executes `import` lines; every other line, right-stripped,
// is a path joined to the site-packages directory.
function pthTargets(text: string, site: string): string[] {
  return text
    .split(/\r\n|\r|\n/)
    .filter((line) => !line.startsWith('#') && line.trim() && !/^import[ \t]/.test(line))
    .map((line) => resolve(site, line.trimEnd()))
}

// PEP 610: an editable install records `dir_info.editable` and the file URL of its project directory.
function directUrlTargets(text: string): string[] {
  const record = JSON.parse(text) as { url?: unknown; dir_info?: { editable?: unknown } } | null
  if (record?.dir_info?.editable !== true || typeof record.url !== 'string' || !record.url.startsWith('file:'))
    return []
  return [fileURLToPath(record.url)]
}

function collectFile(scan: EditableScan, owner: Owner, site: string, file: string) {
  const pth = file.endsWith('.pth')
  if (!pth && !file.endsWith('.dist-info')) return
  const source = pth ? join(site, file) : join(site, file, 'direct_url.json')
  try {
    const text = readFileSync(source, 'utf8').replace(/^\uFEFF/, '')
    for (const target of pth ? pthTargets(text, site) : directUrlTargets(text))
      scan.references.push({ install: { ...owner, source, target }, traversed: traversed(target) })
  } catch (e) {
    // A dist-info without direct_url.json is a registry install; Python skips a .pth it cannot open as a file.
    if (absent(e) || (e as NodeJS.ErrnoException).code === 'EISDIR') return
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

// Reads `<root>/<venv>/lib/<python>/site-packages/` of every uv tool and pipx venv: absolute or site-relative `.pth`
// lines and editable `direct_url.json` records. Detection only: nothing in those environments is ever written.
function scanEditableInstalls(): EditableScan {
  const scan: EditableScan = { references: [], errors: [] }
  for (const { manager, root } of toolRoots())
    for (const name of entries(root, scan)) {
      const lib = join(root, name, 'lib')
      for (const python of entries(lib, scan)) {
        const site = join(lib, python, 'site-packages')
        for (const file of entries(site, scan)) collectFile(scan, { manager, name }, site, file)
      }
    }
  return scan
}

// An install depends on the row when its import walk enters the row's directory; `/wt/a` never matches `/wt/ab`. An
// incomplete scan cannot clear any row, so every row is kept.
function applyEditableInstalls(row: Row, scan: EditableScan) {
  row.editableInstalls = scan.references
    .filter((reference) => reference.traversed.some((entry) => inside(row.path, entry)))
    .map((reference) => reference.install)
  row.requiresEditableInstallConfirmation = row.editableInstalls.length > 0
  if (scan.errors.length) row.reasons.push('editable-install inspection incomplete')
}

// One wording for a dependent in the inventory and in the removal report.
function describeEditableInstall(install: EditableInstall): string {
  const { manager, name, source, target } = install
  return `${manager} ${JSON.stringify(name)} via ${JSON.stringify(source)} -> ${JSON.stringify(target)}`
}

export type { EditableScan }
export { applyEditableInstalls, describeEditableInstall, scanEditableInstalls }
