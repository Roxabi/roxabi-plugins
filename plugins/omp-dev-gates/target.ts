import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'

const exec = promisify(execFile)
const slugPattern = /^[a-z0-9][a-z0-9-]*\/(?!(?:\.|\.\.|\.git)$)[a-z0-9._-]{1,100}$/i
const explicitHint = 'Use an explicit OWNER/REPO#N issue reference.'

export type Target = {
  repo: string
  number: number
  resolvedBy: string
  localBranchHints: { name: string; oid: string }[] | null
}

async function git(cwd: string, signal: AbortSignal | undefined, ...args: string[]): Promise<string | null> {
  try {
    const { stdout } = await exec('git', ['-C', cwd, ...args], { encoding: 'utf8', signal })
    return stdout.trim()
  } catch (error) {
    if (signal?.aborted) throw error
    return null
  }
}

async function originRepo(root: string, signal?: AbortSignal): Promise<string | null> {
  const origin = await git(root, signal, 'remote', 'get-url', '--all', 'origin')
  if (!origin) return null
  const https = /^https:\/\/github\.com\/(.+?)\/?$/i.exec(origin)
  // SSH can remap even a literal host. Asking it for the effective host can run
  // Match exec helpers, so only use the literal fallback when SSH is absent.
  const path = https?.[1] ?? literalSshPath(origin)
  const repo = path?.replace(/\.git$/i, '')
  return repo && slugPattern.test(repo) ? repo : null
}

function literalSshPath(origin: string): string | undefined {
  const match = /^(?:(?:git@)?github\.com:|ssh:\/\/(?:git@)?(?:ssh\.)?github\.com(?::22|:443)?\/)(.+?)\/?$/i.exec(
    origin,
  )
  return match && !Bun.which('ssh') ? match[1] : undefined
}

async function configPin(root: string): Promise<string | null> {
  let content: string
  try {
    content = await readFile(join(root, '.dev', 'dev-core.yml'), 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw new Error(`Cannot read github_repo configuration. ${explicitHint}`)
  }
  let config: unknown
  try {
    config = Bun.YAML.parse(content)
  } catch {
    throw new Error(`Invalid github_repo configuration. ${explicitHint}`)
  }
  if (config === null || config === undefined) return null
  if (typeof config !== 'object' || Array.isArray(config)) {
    throw new Error(`Invalid github_repo configuration. ${explicitHint}`)
  }
  if (!('github_repo' in config)) return null

  // Bun keeps the last duplicate key. Require one top-level declaration, but
  // validate the value decoded by YAML, never a line or a prefix of that value.
  const keys = content.match(/^(?:github_repo|'github_repo'|"github_repo")[ \t]*:/gm)
  if (keys?.length !== 1) throw new Error(`Ambiguous github_repo configuration. ${explicitHint}`)
  const pin = config.github_repo
  if (typeof pin !== 'string' || !slugPattern.test(pin)) {
    throw new Error(`Invalid github_repo configuration. ${explicitHint}`)
  }
  return pin
}

export function parseReference(input: string) {
  const value = input.trim()
  const qualified = /^([^#]+)#(\d+)$/.exec(value)
  const url = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/issues\/(\d+)\/?$/i.exec(value)
  const shorthand = /^#?([0-9]+)$/.exec(value)
  const match = qualified ?? url
  const digits = match?.[2] ?? shorthand?.[1]
  const number = digits === undefined ? NaN : Number(digits)
  if (!Number.isInteger(number) || number < 1 || number > 2147483647 || (match && !slugPattern.test(match[1]))) {
    throw new Error(`Invalid issue reference. ${explicitHint}`)
  }

  return { repo: match?.[1] ?? null, number, resolvedBy: url ? 'url' : 'explicit' }
}

export async function resolveTarget(input: string, cwd: string, signal?: AbortSignal): Promise<Target> {
  const ref = parseReference(input)
  const { number } = ref
  let { repo, resolvedBy } = ref
  const root = await git(cwd, signal, 'rev-parse', '--show-toplevel')
  if (!repo && process.env.GITHUB_REPO !== undefined) {
    repo = process.env.GITHUB_REPO
    if (!slugPattern.test(repo)) throw new Error(`Invalid GITHUB_REPO pin. ${explicitHint}`)
    resolvedBy = 'GITHUB_REPO'
  }
  if (!repo && root) {
    repo = await configPin(root)
    resolvedBy = 'github_repo'
  }

  const origin = root ? await originRepo(root, signal) : null
  if (!repo) {
    if (!origin) throw new Error(`Cannot determine the GitHub repository. ${explicitHint}`)
    repo = origin
    resolvedBy = 'origin'
  }

  let localBranchHints: Target['localBranchHints'] = null
  if (root && origin && origin.toLowerCase() === repo.toLowerCase()) {
    const refs = await git(root, signal, 'for-each-ref', '--format=%(refname:short)%09%(objectname)', 'refs/heads/')
    if (refs !== null) {
      const token = new RegExp(`(?:^|/)${number}(?:$|[-_./])`)
      localBranchHints = []
      for (const line of refs.split('\n')) {
        const [name, oid] = line.split('\t')
        if (token.test(name)) localBranchHints.push({ name, oid })
      }
    }
  }
  return { repo, number, resolvedBy, localBranchHints: localBranchHints }
}
