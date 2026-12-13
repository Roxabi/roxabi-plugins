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
  const ssh = /^ssh:\/\/((?:git@)?(?:ssh\.)?github\.com)(?::(22|443))?\/(.+?)\/?$/i.exec(origin)
  const scp = /^((?:git@)?github\.com):(.+?)\/?$/i.exec(origin)
  const repo = (https?.[1] ?? ssh?.[3] ?? scp?.[2])?.replace(/\.git$/i, '')
  if (!repo || !slugPattern.test(repo)) return null
  const destination = ssh?.[1] ?? scp?.[1]
  if (!destination) return repo

  // As in issue-triage, consult OpenSSH directly, never a checkout's core.sshCommand.
  const args = ['-G']
  if (ssh?.[2]) args.push('-p', ssh[2])
  args.push('--', destination)
  try {
    const { stdout } = await exec('ssh', args, { encoding: 'utf8', signal, timeout: 5000 })
    return /^hostname[ \t]+(?:ssh\.)?github\.com$/im.test(stdout) ? repo : null
  } catch (error) {
    if (signal?.aborted) throw error
    // Without an SSH client only literal GitHub endpoints are accepted above.
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? repo : null
  }
}

async function configPin(root: string): Promise<string | null> {
  let content: string
  try {
    content = await readFile(join(root, '.dev', 'dev-core.yml'), 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw new Error(`Cannot read github_repo configuration. ${explicitHint}`)
  }
  const matches = [...content.matchAll(/^github_repo[ \t]*:(?:[ \t]*(?:#.*)?\r?\n[ \t]+)?(.*)$/gm)]
  if (matches.length === 0) return null
  if (matches.length !== 1) throw new Error(`Ambiguous github_repo configuration. ${explicitHint}`)
  const pin = matches[0][1]
    .replace(/\s+#.*$/, '')
    .trim()
    .replace(/^(['"])(.*)\1$/, '$2')
  if (!slugPattern.test(pin)) throw new Error(`Invalid github_repo configuration. ${explicitHint}`)
  return pin
}

export async function resolveTarget(input: string, cwd: string, signal?: AbortSignal): Promise<Target> {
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

  const root = await git(cwd, signal, 'rev-parse', '--show-toplevel')
  const origin = root ? await originRepo(root, signal) : null
  let repo: string
  let resolvedBy: string
  if (match) {
    repo = match[1]
    resolvedBy = url ? 'url' : 'explicit'
  } else if (process.env.GITHUB_REPO !== undefined) {
    repo = process.env.GITHUB_REPO
    if (!slugPattern.test(repo)) throw new Error(`Invalid GITHUB_REPO pin. ${explicitHint}`)
    resolvedBy = 'GITHUB_REPO'
  } else {
    const pin = root ? await configPin(root) : null
    if (pin) {
      repo = pin
      resolvedBy = 'github_repo'
    } else if (origin) {
      repo = origin
      resolvedBy = 'origin'
    } else {
      throw new Error(`Cannot determine the GitHub repository. ${explicitHint}`)
    }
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
