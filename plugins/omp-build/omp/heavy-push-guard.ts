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
const VARIABLE = /\$\{?([A-Za-z_]\w*)/g
const PREFIX = /^(?:[A-Za-z_]\w*=.*|time|timeout|env|command|exec|nohup|setsid|nice|-.*|\d.*)$/s
/** Git runs no pre-push hook for these, or the push only deletes remote refs. Git accepts `--delete` cut short. */
const LIGHT_FLAG = /^(?:--no-verify|--help|-h|-d|--de(?:l(?:e(?:te?)?)?)?)$/
/** Shell syntax that can skip, repeat or postpone the statements it holds. */
const CONTROL = /\b(?:if|for|while|until|case|select|function)\b|(?:^|[\s;&|(])\{(?:\s|$)|\(\s*\)/
const MOVE = /^(?:(?:command|builtin)\s+)?(?:cd|pushd|popd)(?:\s|$)/
/** The `git -c` settings that change which pre-push hook runs. */
const HOOK_SETTING = /^(?:core\.hookspath|hook\.)/i

type Node = { byteStart: number; byteEnd: number; text: string }
type Variables = Map<string, string | undefined>
/** Raw shell words, except `args`, whose quotes are removed. */
type Push = { directories: string[]; settings: string[]; args: string[] }
type Target = { directory: string; settings: string[] }
type Step = { word: string; certain: boolean }

async function nodes(source: string, pattern: string, selector?: string): Promise<Node[]> {
  // Loaded on the first push: only the Bun host can load the addon, and the plugin also loads under Node.
  const { astMatch } = await import('@oh-my-pi/pi-natives')
  return (await astMatch({ source, lang: 'bash', patterns: [pattern], selector, limit: 1000 })).matches
}

function variableNames(words: string[]): string[] {
  return words.flatMap((word) => [...word.matchAll(VARIABLE)].map(([, name = '']) => name))
}

/** The literal value of a shell word, or undefined when the text alone does not decide it. */
function literal(word: string, variables: Variables): string | undefined {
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

function parsePush(raw: string[]): Push | undefined {
  const words = raw.map((word) => literal(word, new Map()) ?? word)
  const git = words.findIndex((word) => !PREFIX.test(word))
  if (basename(words[git] ?? '') !== 'git') return
  const push: Push = { directories: [], settings: [], args: [] }
  let index = git + 1
  for (; words[index] !== 'push'; index += 1) {
    const option = words[index]
    if (option === '--no-pager' || option === '-P') continue
    if (option !== '-C' && option !== '-c') return
    index += 1
    const value = raw[index] ?? ''
    if (option === '-C') push.directories.push(value)
    else if (HOOK_SETTING.test(words[index] ?? '')) push.settings.push(value)
  }
  push.args = words.slice(index + 1)
  return push
}

function runsNoValidation(args: string[]): boolean {
  if (args.some((arg) => LIGHT_FLAG.test(arg))) return true
  const refspecs = args.filter((arg) => !arg.startsWith('-')).slice(1)
  return refspecs.length > 0 && refspecs.every((ref) => ref.startsWith(':'))
}

/** The directory after these steps, or undefined once one of them is not certain and no later one is absolute. */
function follow(cwd: string, steps: Step[], variables: Variables): string | undefined {
  let directory: string | undefined = cwd
  for (const { word, certain } of steps) {
    const target = certain && word !== '-' ? literal(word, variables) : undefined
    if (target === undefined) directory = undefined
    else if (target.startsWith('/')) directory = target
    else directory &&= resolve(directory, target)
  }
  return directory
}

/** Where each push of the command runs; a push whose directory or hook settings are not certain is left out. */
async function pushTargets(source: string, cwd: string): Promise<Target[]> {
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
  const bytes = Buffer.from(source)
  const inside = (node: Node, scope: Node) => scope.byteStart <= node.byteStart && node.byteEnd <= scope.byteEnd
  /** The statement comes first, in a shell the push shares. */
  const reaches = (node: Node, push: Node) =>
    node.byteStart < push.byteStart && subshells.every((scope) => !inside(node, scope) || inside(push, scope))
  const textOf = (start: number, end: number) => bytes.subarray(start, end).toString().replaceAll('\\\n', ' ')
  /**
   * The statement took effect in this shell if the push runs. True only in a plain sequence of statements: any
   * control flow before it leaves it uncertain, even when that flow has ended or is only quoted text.
   */
  const certain = (node: Node, push: Node) => {
    const before = textOf(0, node.byteStart).trimEnd()
    const after = textOf(node.byteEnd, push.byteStart).replace(/&&\s+/g, '&&')
    if (CONTROL.test(before) || before.endsWith('|') || /^[^;\n&|]*(?:\|(?!\|)|&(?!&))/.test(after)) return false
    return !before.endsWith('&&') || !/[;\n]|\|\|/.test(after)
  }

  async function variablesAt(push: Node, words: string[]): Promise<Variables> {
    const names = new Set(variableNames(words))
    const assignments: { node: Node; name: string; value: string }[] = []
    // The loop also visits the names it adds: a value can refer to another variable.
    for (const name of names) {
      const found = (await nodes(source, `${name}=$V`, 'variable_assignment'))
        // An assignment in front of a command lasts for that command only.
        .filter((node) => reaches(node, push) && !commands.some((command) => inside(node, command.node)))
        .map((node) => ({ node, name, value: node.text.slice(name.length + 1) }))
      assignments.push(...found)
      for (const nested of variableNames(found.map(({ value }) => value))) names.add(nested)
    }
    const variables: Variables = new Map([['HOME', homedir()]])
    for (const { node, name, value } of assignments.sort((a, b) => a.node.byteStart - b.node.byteStart))
      variables.set(name, certain(node, push) ? literal(value, variables) : undefined)
    return variables
  }

  const targets: Target[] = []
  for (const { node, push } of pushes) {
    const moves = commands
      .filter((command) => MOVE.test(command.node.text) && reaches(command.node, node))
      .map((command) => ({
        word: command.words.slice(1).find((word) => word !== '--') ?? '~',
        certain: command.words[0] === 'cd' && certain(command.node, node),
      }))
    const steps = [...moves, ...push.directories.map((word) => ({ word, certain: true }))]
    const variables = await variablesAt(node, [...steps.map(({ word }) => word), ...push.settings])
    const directory = follow(cwd, steps, variables)
    const settings = push.settings.map((word) => literal(word, variables))
    if (directory !== undefined && settings.every((setting) => setting !== undefined))
      targets.push({ directory, settings })
  }
  return targets
}

/** Heavy only on proof: Git finds a pre-push hook and `omp-heavy` itself does not class the push as light. */
async function runsHeavyHook({ directory, settings }: Target): Promise<boolean> {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')))
  const options = { cwd: directory, env, timeout: 5000 }
  const git = ['git', ...settings.flatMap((setting) => ['-c', setting])]
  try {
    await run('git', [...git.slice(1), 'hook', 'list', 'pre-push'], options)
    const wrapper = join(INSTALL_ROOT, 'bin/omp-heavy')
    const verdict = await run('python3', ['-I', wrapper, 'classify', ...git, 'push'], options)
    return verdict.stdout.trim() === 'heavy'
  } catch {
    // No repository, no hook or no verdict: not proven heavy, so the push goes ahead.
    return false
  }
}

export async function bypassesHeavyQueue(command: string, cwd: string): Promise<boolean> {
  if (!/\bgit\b/.test(command) || !command.includes('push') || process.env.OMP_HEAVY_LOCK_FD) return false
  const config = process.env.XDG_CONFIG_HOME || join(homedir(), '.config')
  if (!existsSync(join(config, 'omp/omp-heavy.enabled'))) return false
  let targets: Target[]
  try {
    targets = await pushTargets(command, cwd)
  } catch (error) {
    // The host refuses a tool call whose interceptor throws; a missing parser must not stop unrelated commands.
    console.warn(`omp-build: heavy push guard skipped, the shell parser failed: ${error}`)
    return false
  }
  for (const target of targets) if (await runsHeavyHook(target)) return true
  return false
}
