import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  readlinkSync,
  statSync,
} from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

// The records of one venv that name an editable project: `.pth` path lines and PEP 610 `direct_url.json`. A malformed
// record throws a fixed message, never the parser's, which can quote what it read.

const absent = (e: unknown) => ['ENOENT', 'ENOTDIR'].includes((e as NodeJS.ErrnoException).code ?? '')
const denied = (e: unknown) => (e as NodeJS.ErrnoException).code === 'EACCES'
// The BOM is kept: CPython before 3.13 reads it as part of a `.pth`'s first line.
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
// CPython's str.isspace() characters, and the line boundaries of str.splitlines() (3.13+) and of text-mode reads.
// biome-ignore lint/suspicious/noControlCharactersInRegex: \x1c-\x1f are whitespace for str.isspace().
const PY_SPACE = /[\t-\r\x1c-\x20\x85\xa0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]/
// biome-ignore lint/suspicious/noControlCharactersInRegex: \x1c-\x1e are line boundaries for str.splitlines().
const SPLITLINES = /\r\n|[\n\r\v\f\x1c-\x1e\x85\u2028\u2029]/
const TEXT_LINES = /\r\n|\r|\n/

// Whether another user owns what denied this user access to `path`: `path` itself, or the nearest ancestor this user
// can stat, which is the directory it cannot search. That user may keep it private, as root's `pipx install --global`
// does under umask 077 and as a source tree under /root is: their choice, not a defect this user can repair. An entry
// this user owns and cannot read or search stays an error.
function foreign(path: string): boolean {
  for (let at = path; ; at = dirname(at)) {
    try {
      return statSync(at).uid !== process.getuid?.()
    } catch {
      if (at === dirname(at)) return false
    }
  }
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

// str.rstrip() without a backtracking regex, so a long whitespace run inside a line stays linear.
function rstrip(line: string): string {
  let end = line.length
  while (end > 0 && PY_SPACE.test(line[end - 1])) end--
  return line.slice(0, end)
}

// The paths CPython's site.addpackage adds from a `.pth`, across releases: comment, blank and `import` lines are
// skipped; every other line is right-stripped, joined to site-packages and kept when that path exists. 3.13+ drops a
// leading BOM and splits with str.splitlines(); older releases keep the BOM and split text-mode lines. Python joins a
// relative line to site-packages as its interpreter path names it, which a symlinked root makes differ from the
// physical path: every spelling counts.
function pthTargets(text: string, sites: string[]): string[] {
  const targets = new Set<string>()
  const lines = [...text.replace(/^\ufeff/, '').split(SPLITLINES), ...text.split(TEXT_LINES)]
  for (const line of new Set(lines)) {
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

// Opens without blocking, so a FIFO named like a record cannot hang the scan. Python skips a .pth it cannot open or that
// is a directory, a venv lacking a direct_url.json simply lacks it, and another user's private record is theirs
// (`foreign`): all read as null. A record that exists but is not a regular UTF-8 file is malformed.
function readRecord(path: string, pth = false): string | null {
  let fd: number
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK)
  } catch (e) {
    if (pth || (absent(e) && linkAt(path) === undefined) || (denied(e) && foreign(path))) return null
    throw e
  }
  try {
    const stat = fstatSync(fd)
    if (pth && stat.isDirectory()) return null
    if (!stat.isFile()) throw new Error('not a regular file')
    const text = utf8.decode(readFileSync(fd))
    return pth ? text : text.replace(/^\ufeff/, '')
  } finally {
    closeSync(fd)
  }
}

export { absent, denied, directUrlTargets, foreign, linkAt, pthTargets, readRecord }
