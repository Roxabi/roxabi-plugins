import { spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { linkSync, lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { journalDirectory } from './journal.ts'

export type Clone = { uuid: string; repository: string }
type Binding = { repository: string; remote?: string }
const marker = 'omp-review-loop.uuid'
const conflict = 'Repository identity conflicts with the bound clone'
const unavailable = 'GitHub repository identity is unavailable'

function readPrivate(path: string) {
  const file = lstatSync(path, { throwIfNoEntry: false })
  if (!file) return
  if (!file.isFile() || file.size > 1024) throw new Error('Invalid review clone record')
  return readFileSync(path, 'utf8').trim()
}

function uuidOf(common: string) {
  const uuid = readPrivate(join(common, marker))
  if (uuid !== undefined && !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(uuid))
    throw new Error('Invalid review clone UUID')
  return uuid
}

function bindingPath(uuid: string) {
  return join(journalDirectory(), 'clones', `${uuid}.json`)
}

function bindingOf(uuid: string): Binding | undefined {
  const text = readPrivate(bindingPath(uuid))
  if (text === undefined) return
  const binding = JSON.parse(text)
  if (binding?.repository === `local:${uuid}` && binding.remote === undefined) return binding
  if (
    /^github:[1-9]\d*$/.test(binding?.repository) &&
    Number.isSafeInteger(Number(binding.repository.slice(7))) &&
    typeof binding.remote === 'string' &&
    /^[a-f0-9]{64}$/.test(binding.remote)
  )
    return binding
  throw new Error('Invalid review clone binding')
}

// Neither an incomplete record nor a losing first writer becomes visible.
// Only a verified rename or explicit adoption may replace an existing binding.
function publish(path: string, value: string, replace = false) {
  const tmp = `${path}.${randomUUID()}`
  writeFileSync(tmp, `${value}\n`, { flag: 'wx', mode: 0o600, flush: true })
  if (replace) return renameSync(tmp, path)
  try {
    linkSync(tmp, path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
  } finally {
    unlinkSync(tmp)
  }
}

function git(common: string, ...args: string[]) {
  return spawnSync('git', ['--git-dir', common, 'remote', ...args], {
    encoding: 'utf8',
    env: { ...process.env, LC_ALL: 'C' },
    timeout: 5000,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
}

// A URL selects the lookup target, never the journal. Keep credentials and
// command output out of storage and diagnostics. Refuse multiple destinations.
function githubSlug(url: string) {
  const match =
    /^(?:https:\/\/(?:[^@/\s]+@)?github\.com(?::443)?\/|(?:git@)?github\.com:|ssh:\/\/(?:git@)?(?:ssh\.)?github\.com(?::(?:22|443))?\/)([a-z0-9][a-z0-9-]*\/[a-z0-9_.-]+)\/?$/i.exec(
      url,
    )
  const slug = match?.[1].toLowerCase().replace(/\.git$/, '')
  if (!slug || /\/(?:\.{0,2})$/.test(slug)) throw new Error('Unsupported or ambiguous GitHub origin')
  return slug
}

function originOf(common: string) {
  const fetch = git(common, 'get-url', '--all', 'origin')
  if (fetch.status !== 0) {
    const names = git(common)
    if (names.status === 0 && !names.stdout.trim()) return
    throw new Error('Missing or ambiguous GitHub origin')
  }
  const push = git(common, 'get-url', '--push', '--all', 'origin')
  const slug = githubSlug(fetch.stdout.trim())
  if (push.status !== 0 || githubSlug(push.stdout.trim()) !== slug) throw new Error('Ambiguous GitHub origin')
  return { slug, hash: createHash('sha256').update(slug).digest('hex') }
}

function lookup(slug: string, offline?: string) {
  const result = spawnSync('gh', ['api', '--hostname', 'github.com', `repos/${slug}`, '--jq', '.id'], {
    encoding: 'utf8',
    timeout: 10_000,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1' },
  })
  if (result.status !== 0) {
    if (offline && !/HTTP 4\d\d|not found/i.test(result.stderr ?? '')) return offline
    throw new Error(unavailable)
  }
  const id = result.stdout.trim()
  if (!/^[1-9]\d*$/.test(id) || !Number.isSafeInteger(Number(id))) throw new Error(unavailable)
  return `github:${id}`
}

// Pane discovery can only observe an existing association, never bootstrap one.
export function knownClone(common: string): Clone | undefined {
  const uuid = uuidOf(common)
  const binding = uuid && bindingOf(uuid)
  if (uuid && binding) return { uuid, repository: binding.repository }
}

function identify(common: string, mode: 'read' | 'begin' | 'preview' | 'adopt', expected?: string) {
  let uuid = uuidOf(common)
  const previous = uuid ? bindingOf(uuid) : undefined
  if (!previous && mode === 'read') return
  const origin = originOf(common)
  const cached = origin && origin.hash === previous?.remote ? previous.repository : undefined
  let repository: string | undefined
  if (origin) {
    repository = mode === 'read' && cached ? cached : lookup(origin.slug, mode === 'begin' ? cached : undefined)
    if (previous?.repository.startsWith('local:') && mode !== 'preview' && mode !== 'adopt')
      throw new Error('Local review history requires explicit adoption with migrate.ts --adopt')
    if (previous?.repository.startsWith('github:') && previous.repository !== repository) throw new Error(conflict)
  } else {
    if (previous?.repository.startsWith('github:')) throw new Error(conflict)
    repository = previous?.repository
  }
  if (mode === 'read' || mode === 'preview') return { uuid, repository }
  if (mode === 'adopt' && (!previous || !origin || repository !== expected)) throw new Error(conflict)
  if (!uuid) {
    publish(join(common, marker), randomUUID())
    uuid = uuidOf(common)
    if (!uuid) throw new Error('Missing review clone UUID')
  }
  repository ??= `local:${uuid}`
  if (previous?.repository !== repository || previous.remote !== origin?.hash) {
    const path = bindingPath(uuid)
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    publish(path, JSON.stringify({ repository, remote: origin?.hash }), !!previous)
    if (bindingOf(uuid)?.repository !== repository) throw new Error(conflict)
  }
  return { uuid, repository }
}

export function resolveClone(common: string, create: boolean): Clone | undefined {
  const result = identify(common, create ? 'begin' : 'read')
  if (result?.uuid && result.repository) return { uuid: result.uuid, repository: result.repository }
}

export function inspectClone(common: string): Partial<Clone> {
  return identify(common, 'preview') ?? {}
}

export function adoptClone(common: string, expected: string): Clone {
  const result = identify(common, 'adopt', expected)
  if (!result?.uuid || !result.repository) throw new Error(conflict)
  return { uuid: result.uuid, repository: result.repository }
}
