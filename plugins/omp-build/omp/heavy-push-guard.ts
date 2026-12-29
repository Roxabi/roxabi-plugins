import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { INSTALL_ROOT } from './install-root'

const run = promisify(execFile)

export const HEAVY_PUSH_REASON =
  'This push runs a heavy pre-push hook outside the shared queue. Nothing ran. ' +
  'Run the same command with `omp-heavy git push` in place of `git push`, and a timeout that covers the wait ' +
  '(`omp-heavy status` shows the queue).'

const WORD = /(?:'[^']*'|"(?:\\.|[^"\\])*"|\\.|[^\s'"\\])+/gs
const WORD_PART = /'([^']*)'|"((?:\\.|[^"\\])*)"|\\(.)|([^'"\\]+)/gs
const EXPANSION = /\$\{(\w+)\}|\$(\w+)|[$`*?]/g
const ASSIGNMENT = /(?:^|[\s;&|({])([A-Za-z_]\w*)=((?:'[^']*'|"(?:\\.|[^"\\])*"|\\.|[^\s'"\\;&|)])*)/gs
const PREFIX = /^(?:[A-Za-z_]\w*=.*|time|timeout|env|command|exec|nohup|setsid|nice|-.*|\d.*)$/s
/** Git runs no pre-push hook for these, or the push only deletes remote refs. */
const LIGHT_FLAG = /^(?:--no-verify|--help|-h|--delete|-d)$/

type Node = { byteStart: number; byteEnd: number; text: string }
type Push = { directories: string[]; args: string[] }

async function nodes(source: string, pattern: string, selector?: string): Promise<Node[]> {
  // Loaded on the first push: only the Bun host can load the addon, and the plugin also loads under Node.
  const { astMatch } = await import('@oh-my-pi/pi-natives')
  return (await astMatch({ source, lang: 'bash', patterns: [pattern], selector, limit: 1000 })).matches
}

/** The literal value of a shell word, or undefined when the text alone does not decide it. */
function literal(word: string, variables: Map<string, string | undefined>): string | undefined {
  let known = true
  const expand = (text: string) =>
    text.replace(EXPANSION, (_match, braced?: string, plain?: string) => {
      const value = variables.get(braced ?? plain ?? '')
      known &&= value !== undefined
      return value ?? ''
    })
  const value = word.replace(
    WORD_PART,
    (_match, single?: string, double?: string, escaped?: string, bare?: string) =>
      single ?? escaped ?? expand(double ?? bare ?? ''),
  )
  if (!known) return
  return /^~(?:\/|$)/.test(word) ? homedir() + value.slice(1) : value
}

function parsePush(words: string[]): Push | undefined {
  let index = 0
  while (PREFIX.test(words[index] ?? '')) index += 1
  if (basename(words[index] ?? '') !== 'git') return
  const directories: string[] = []
  for (index += 1; words[index] !== 'push'; index += 1) {
    const option = words[index]
    if (option === '--no-pager' || option === '-P') continue
    if (option !== '-C' && option !== '-c') return
    index += 1
    if (option === '-C') directories.push(words[index] ?? '')
  }
  return { directories, args: words.slice(index + 1) }
}

function runsNoValidation(args: string[]): boolean {
  if (args.some((arg) => LIGHT_FLAG.test(arg))) return true
  const refspecs = args.filter((arg) => !arg.startsWith('-')).slice(1)
  return refspecs.length > 0 && refspecs.every((ref) => /^["']?:/.test(ref))
}

function assignmentsBefore(source: string): Map<string, string | undefined> {
  const variables = new Map<string, string | undefined>([['HOME', homedir()]])
  for (const [, name = '', value = ''] of source.matchAll(ASSIGNMENT)) variables.set(name, literal(value, variables))
  return variables
}

/** Every directory from which the command pushes; a push whose directory is unknown is left out. */
async function pushDirectories(source: string, cwd: string): Promise<string[]> {
  const commands = (await nodes(source, '$C', 'command')).map((node) => ({ node, words: node.text.match(WORD) ?? [] }))
  const pushes = commands.flatMap(({ node, words }) => {
    const push = parsePush(words)
    return push && !runsNoValidation(push.args) ? [{ node, push }] : []
  })
  if (pushes.length === 0) return []
  const subshells = [
    ...(await nodes(source, '($$$B)', 'subshell')),
    ...(await nodes(source, 'echo $($$$B)', 'command_substitution')),
  ]
  const inside = (node: Node, scope: Node) => scope.byteStart <= node.byteStart && node.byteEnd <= scope.byteEnd
  const bytes = Buffer.from(source)
  return pushes.flatMap(({ node, push }) => {
    const variables = assignmentsBefore(bytes.subarray(0, node.byteStart).toString())
    const moves = commands
      .filter((other) => other.words[0] === 'cd' && other.node.byteStart < node.byteStart)
      .filter((other) => subshells.every((scope) => !inside(other.node, scope) || inside(node, scope)))
      .map((other) => other.words.slice(1).find((word) => word !== '--') ?? '~')
    let directory: string | undefined = cwd
    for (const move of [...moves, ...push.directories]) {
      const target = move === '-' ? undefined : literal(move, variables)
      if (target === undefined) directory = undefined
      else if (target.startsWith('/')) directory = target
      else directory &&= resolve(directory, target)
    }
    return directory === undefined ? [] : [directory]
  })
}

/** Heavy only on proof: an existing hook that `omp-heavy` itself does not class as light. */
async function runsHeavyHook(directory: string): Promise<boolean> {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')))
  const options = { cwd: directory, env, timeout: 5000 }
  try {
    const hook = await run('git', ['rev-parse', '--path-format=absolute', '--git-path', 'hooks/pre-push'], options)
    if (!existsSync(hook.stdout.trimEnd())) return false
    const wrapper = join(INSTALL_ROOT, 'bin/omp-heavy')
    const verdict = await run('python3', ['-I', wrapper, 'classify', 'git', 'push'], options)
    return verdict.stdout.trim() === 'heavy'
  } catch {
    // No repository there, or no verdict: not proven heavy, so the push goes ahead.
    return false
  }
}

function queueEnabled(): boolean {
  const config = process.env.XDG_CONFIG_HOME || join(homedir(), '.config')
  return !process.env.OMP_HEAVY_LOCK_FD && existsSync(join(config, 'omp/omp-heavy.enabled'))
}

export async function bypassesHeavyQueue(command: string, cwd: string): Promise<boolean> {
  if (!/\bgit\b.*\bpush\b/s.test(command) || !queueEnabled()) return false
  for (const directory of new Set(await pushDirectories(command, cwd))) {
    if (await runsHeavyHook(directory)) return true
  }
  return false
}
