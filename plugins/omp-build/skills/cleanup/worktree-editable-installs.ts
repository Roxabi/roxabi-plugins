import { readdirSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { absent, directUrlTargets, linkAt, pthTargets, readRecord } from './worktree-editable-records'
import { command, type EditableInstall, inside, message, printable, type Row } from './worktree-shared'

type Manager = EditableInstall['manager']
// One recorded import path of an editable install: every directory entry an import walks through to reach it, and the
// physical directory of its venv.
type Reference = { install: EditableInstall; traversed: string[]; venv: string }
type EditableScan = { references: Reference[]; errors: { path: string; message: string }[] }
type Root = { manager: Manager; root: string }
// One physical tool root and every spelling the configuration reaches it by.
type Store = { manager: Manager; physical: string; raws: string[] }
type Venv = { owner: Pick<EditableInstall, 'manager' | 'name'>; venv: string }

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

// Venv roots as uv and pipx choose them, kept unnormalized: both make a relative override absolute without collapsing
// `..`, so the scan resolves them as the kernel does. A tool installed before UV_TOOL_DIR, PIPX_HOME or XDG_DATA_HOME
// was exported still runs from its default store, so the defaults are read alongside each override; pipx keeps using
// a legacy ~/.local/pipx home when it exists, and on macOS its default lives under ~/Library. An exported
// PIPX_GLOBAL_HOME replaces /opt/pipx, the home of `pipx install --global`. A self-managed pipx that recovers an
// unexported custom home from its own venv is not followed.
function toolRoots(scan: EditableScan): Root[] {
  const home = homedir()
  const xdg = process.env.XDG_DATA_HOME
  const data = [...new Set([...(xdg && isAbsolute(xdg) ? [xdg] : []), `${home}/.local/share`])]
  const absolute = (path: string) => (isAbsolute(path) ? path : `${process.cwd()}/${path}`)
  const uvDir = process.env.UV_TOOL_DIR
  const uv = [...(uvDir ? [absolute(uvDir)] : []), ...data.map((dir) => `${dir}/uv/tools`)]
  const roots: Root[] = uv.map((root) => ({ manager: 'uv tool', root }))
  const pipxHomes = (variable: string, defaults: string[], replaced: boolean) => {
    const value = process.env[variable]
    const chosen: string[] = []
    try {
      if (value) chosen.push(absolute(expandUser(value, home)))
    } catch (e) {
      scan.errors.push({ path: value ?? '', message: message(e) })
    }
    for (const pipx of value && replaced ? chosen : [...chosen, ...defaults])
      roots.push({ manager: 'pipx', root: `${pipx}/venvs` })
  }
  const library = `${home}/Library/Application Support/pipx`
  pipxHomes('PIPX_HOME', [`${home}/.local/pipx`, ...data.map((dir) => `${dir}/pipx`), library], false)
  pipxHomes('PIPX_GLOBAL_HOME', ['/opt/pipx'], true)
  return roots
}

// Every directory entry an import walks through to reach `target`, before and after each symbolic link, with `..` in a
// link resolved after that link as the kernel does: removing the worktree breaks the import when any of them lies inside
// it, whether the recorded path enters the worktree through a link or leaves it through one. A missing component ends
// the walk with the rest of the path as recorded; a directory this user cannot search is an error, since it may hide a
// link into a worktree.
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

// One record's targets become references; a record that cannot be read or parsed is a scan error.
function collect(scan: EditableScan, at: Venv, source: string, targets: (text: string) => string[], pth = false) {
  try {
    const text = readRecord(source, pth)
    if (text === null) return
    for (const target of targets(text))
      scan.references.push({ install: { ...at.owner, source, target }, traversed: traversed(target), venv: at.venv })
  } catch (e) {
    scan.errors.push({ path: source, message: message(e) })
  }
}

// Names are read as bytes and decoded strictly, a leading BOM kept: a name that is not UTF-8 cannot be reopened from
// its decoded string, so it is reported with its bytes in hex rather than missed.
const NAME = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

function entries(dir: string, scan: EditableScan): string[] {
  let names: Buffer[]
  try {
    names = readdirSync(dir, { encoding: 'buffer' })
  } catch (e) {
    if (!absent(e)) scan.errors.push({ path: dir, message: message(e) })
    return []
  }
  const decoded: string[] = []
  for (const name of names) {
    try {
      decoded.push(NAME.decode(name))
    } catch {
      scan.errors.push({ path: join(dir, name.toString()), message: `file name is not UTF-8: ${name.toString('hex')}` })
    }
  }
  return decoded.sort()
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

// The site-packages directories of a venv, each read once, by device and inode, through its first spelling, with every
// spelling Python may join a relative `.pth` line to. `lib64/` holds platform packages beside `lib/` in Fedora's
// Python 3.15 venvs, and links to `lib/` in others. A spelled path is read as written: a canonical path decoded from a
// name that is not UTF-8 could not reopen it.
function sitePackages(scan: EditableScan, store: Store, name: string, venv: string) {
  const sites = new Map<string, { site: string; spellings: Set<string> }>()
  for (const lib of ['lib', 'lib64'])
    for (const python of entries(join(venv, lib), scan)) {
      const spelled = join(venv, lib, python, 'site-packages')
      let key: string
      try {
        const { dev, ino } = statSync(spelled, { bigint: true })
        key = `${dev}:${ino}`
      } catch (e) {
        if (!absent(e)) scan.errors.push({ path: spelled, message: message(e) })
        continue
      }
      const known = sites.get(key) ?? { site: spelled, spellings: new Set<string>() }
      known.spellings.add(spelled)
      for (const raw of store.raws) known.spellings.add(resolve(`${raw}/${name}/${lib}/${python}/site-packages`))
      sites.set(key, known)
    }
  return [...sites.values()]
}

// Every `*.pth` counts, dot-prefixed ones included: CPython releases before the hidden-file rule load them too.
// Dot-prefixed venv names are the tools' bookkeeping (uv's .lock, .gitignore, .cache); no distribution name starts
// with one.
function scanVenv(scan: EditableScan, store: Store, name: string) {
  if (name.startsWith('.')) return
  let venv: string
  try {
    venv = realpathSync.native(join(store.physical, name))
    if (!isVenv(venv)) return
  } catch (e) {
    if (!absent(e)) scan.errors.push({ path: join(store.physical, name), message: message(e) })
    return
  }
  const at = { owner: { manager: store.manager, name }, venv }
  for (const { site, spellings } of sitePackages(scan, store, name, venv)) {
    const sites = [...spellings]
    for (const file of entries(site, scan)) {
      if (file.endsWith('.pth')) collect(scan, at, join(site, file), (text) => pthTargets(text, sites), true)
      else if (file.endsWith('.dist-info')) collect(scan, at, join(site, file, 'direct_url.json'), directUrlTargets)
    }
  }
}

// Reads `<root>/<venv>/lib{,64}/<python>/site-packages/` of every uv tool and pipx venv: the `.pth` path lines Python
// loads and editable `direct_url.json` records. A root reached by several spellings is read once, with every spelling
// kept for relative `.pth` lines. Detection only: nothing in those environments is ever written.
function scanEditableInstalls(): EditableScan {
  const scan: EditableScan = { references: [], errors: [] }
  const stores = new Map<string, Store>()
  for (const { manager, root } of toolRoots(scan)) {
    let physical: string
    try {
      physical = realpathSync.native(root)
    } catch (e) {
      if (!absent(e)) scan.errors.push({ path: root, message: message(e) })
      continue
    }
    const known = stores.get(physical)
    if (known) known.raws.push(root)
    else stores.set(physical, { manager, physical, raws: [root] })
  }
  for (const store of stores.values()) for (const name of entries(store.physical, scan)) scanVenv(scan, store, name)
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

// One human wording for a dependent in the inventory and in the removal report; JSON keeps the raw fields.
function describeEditableInstall(install: EditableInstall): string {
  const { manager, name, source, target } = install
  return printable(`${manager} ${JSON.stringify(name)} via ${JSON.stringify(source)} -> ${JSON.stringify(target)}`)
}

export type { EditableScan }
export { applyEditableInstalls, describeEditableInstall, recheckEditableInstalls, scanEditableInstalls }
