import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

type Case = { command: string; repo?: string; env?: Record<string, string> }

const RUNNER = resolve(import.meta.dirname, '../../testing/heavy-push-guard-runner.ts')

describe('omp-build interceptor > heavy push outside the queue', () => {
  let root: string

  function repository(name: string, hookMode?: number) {
    const directory = join(root, name)
    execFileSync('git', ['init', '-q', '-b', 'main', directory], { stdio: 'ignore' })
    if (hookMode === undefined) return
    const hook = join(directory, '.git/hooks/pre-push')
    mkdirSync(join(directory, '.git/hooks'), { recursive: true })
    writeFileSync(hook, '#!/bin/sh\nexit 0\n')
    chmodSync(hook, hookMode)
  }

  /** The commands the interceptor refused, each checked to name the queued form. */
  function refused(cases: Case[], runnerArgs: string[] = []): string[] {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: root,
      XDG_CONFIG_HOME: join(root, 'config'),
      XDG_RUNTIME_DIR: join(root, 'runtime'),
    }
    delete env.OMP_HEAVY_LOCK_FD
    const input = cases.map(({ command, repo = 'heavy', env: extra = {} }) => ({
      command,
      cwd: join(root, repo),
      env: extra,
    }))
    const output = execFileSync('bun', ['--no-env-file', ...runnerArgs, RUNNER], { env, input: JSON.stringify(input) })
    const verdicts: (string | null)[] = JSON.parse(output.toString())
    expect(verdicts).toHaveLength(cases.length)
    for (const verdict of verdicts) if (verdict !== null) expect(verdict).toContain('omp-heavy git push')
    return cases.filter((_, index) => verdicts[index] !== null).map(({ command }) => command)
  }

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'omp-build-heavy-push-'))
    repository('heavy', 0o755)
    repository('listed', 0o755)
    repository('disabled', 0o644)
    repository('plain')
    repository('submodules')
    writeFileSync(join(root, 'submodules/.gitmodules'), '')
    repository('configured')
    execFileSync('git', ['-C', join(root, 'configured'), 'config', 'hook.check.event', 'pre-push'])
    execFileSync('git', ['-C', join(root, 'configured'), 'config', 'hook.check.command', 'true'])
    for (const directory of ['config/omp', 'config/omp-heavy', 'unmarked', 'runtime'])
      mkdirSync(join(root, directory), { recursive: true })
    writeFileSync(join(root, 'config/omp/omp-heavy.enabled'), '')
    writeFileSync(join(root, 'config/omp-heavy/light-push-repos'), 'listed\n', { mode: 0o600 })
  })
  afterAll(() => rmSync(root, { recursive: true, force: true }))

  it('refuses a push that would run a heavy hook', () => {
    const commands = [
      'git push',
      'git push -u origin feat/x > /tmp/push.log 2>&1; echo "exit $?"',
      'git push --dry-run origin main',
      'git push origin :old main',
      'git status && (git push origin HEAD) || exit 1',
      'VITEST_MAX_WORKERS=8 git push origin main',
      'time git push',
      'timeout 900 git push',
      'git --no-pager -c user.name=x push',
      'if true; then git push; fi',
      'out=$(git push 2>&1)',
      'omp-heavy git push; git push',
      "git 'push' origin main",
    ]
    expect(refused(commands.map((command) => ({ command })))).toEqual(commands)
    expect(refused([{ command: 'git push', repo: 'configured' }])).toHaveLength(1)
  })

  it('asks Git which hook the push runs, including its own settings', () => {
    const custom = 'git -c core.hooksPath=../heavy/.git/hooks push'
    expect(refused([{ command: custom, repo: 'plain' }])).toEqual([custom])
    expect(refused([{ command: 'git -c core.hooksPath=/dev/null push' }])).toEqual([])
  })

  it('judges the repository the push runs in, not the session directory', () => {
    const commands = [
      'cd ../heavy && git push',
      'cd "$HOME/heavy"; git push',
      'cd ~/heavy; git push',
      'W="$HOME/heavy"; cd "$W" && git push',
      'git -C ../heavy push',
      'top=$(cd ../plain && pwd); cd ../heavy; git push',
      'echo é; (cd ../plain && git push); cd ../heavy && git push',
      'R=../heavy; cat <<\'E\'\nR=../plain\nE\ncd "$R" && git push',
      'R=../heavy; R=../plain true; cd "$R"; git push',
      'B=..; R="$B/heavy"; git fetch; true && cd "$R" && git push',
      'git fetch && cd ../heavy && \\\n  git push',
      'cd ../heavy && if true; then git push; fi',
    ]
    expect(refused(commands.map((command) => ({ command, repo: 'plain' })))).toEqual(commands)
  })

  it('leaves queued pushes, deletions, light targets, unknown targets and plain text alone', () => {
    const commands = [
      'omp-heavy git push',
      'time omp-heavy --wait-timeout 60 git push -u origin x',
      'git push origin --delete old',
      'git push origin :old',
      'git push "--delete" origin old',
      'git push --del origin old',
      "git push origin ':old'",
      'git push --help',
      'pgrep -af "git push -u origin x"',
      "rg -n '^git |git push|curl' scripts",
      'echo git push # git push',
      "cat > note.md <<'E'\ngit push\nE",
      'git log --grep push',
      'git stash push',
      'cd ../plain && git push',
      '(cd ../plain && git push)',
      'git -C ../plain push',
      'cd "$ELSEWHERE" && git push',
      'cd "$(mktemp -d)" && git push',
      'cd ../missing && git push',
    ]
    expect(refused(commands.map((command) => ({ command })))).toEqual([])
  })

  it('lets a push go unless every change of directory before it is certain', () => {
    const commands = [
      'false && cd ../heavy; git push',
      'false && \\\n cd ../heavy\ngit push',
      'test -d x || cd ../heavy; git push',
      'true || cd ../heavy && git push',
      'if false; then cd ../heavy; fi; git push',
      'if false; then echo skipped; cd ../heavy; fi; git push',
      'false && { cd ../heavy; }; git push',
      'for d in; do echo; cd ../heavy; done; git push',
      'go() { cd ../heavy; }; git push',
      'cd ../heavy | cat; git push',
      'cd ../heavy & git push',
      'R=../plain; false && R=../heavy; cd "$R" && git push',
    ]
    expect(refused(commands.map((command) => ({ command, repo: 'plain' })))).toEqual([])
    expect(refused([{ command: 'pushd ../plain; git push' }, { command: 'command cd ../plain; git push' }])).toEqual([])
  })

  it('fetches nothing into a partial clone to reach its verdict', () => {
    const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: 'pipe' })
    const identity = ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid']
    git('init', '--quiet', 'source')
    writeFileSync(join(root, 'source/file'), 'content')
    git('-C', 'source', 'add', 'file')
    git('-C', 'source', ...identity, 'commit', '--quiet', '--no-verify', '-m', 'first')
    git('-C', 'source', 'config', 'uploadpack.allowFilter', 'true')
    git('clone', '--quiet', '--no-checkout', '--filter=tree:0', `file://${join(root, 'source')}`, 'partial')
    git('-C', 'partial', 'config', 'hook.check.event', 'pre-push')
    git('-C', 'partial', 'config', 'hook.check.command', 'true')
    const objects = git('-C', 'partial', 'count-objects', '-v')
    expect(refused([{ command: 'git push', repo: 'partial' }])).toHaveLength(1)
    expect(git('-C', 'partial', 'count-objects', '-v')).toBe(objects)
  })

  it('runs no program of the repository to reach its verdict', () => {
    const monitor = join(root, 'monitor')
    writeFileSync(monitor, `#!/bin/sh\ntouch ${join(root, 'monitored')}\n`, { mode: 0o755 })
    repository('monitored-repo', 0o755)
    execFileSync('git', ['-C', join(root, 'monitored-repo'), 'config', 'core.fsmonitor', monitor])
    expect(refused([{ command: 'git push', repo: 'monitored-repo' }])).toHaveLength(1)
    expect(existsSync(join(root, 'monitored'))).toBe(false)
  })

  it('lets commands through when the shell parser fails', () => {
    const preload = join(root, 'broken-parser.ts')
    writeFileSync(
      preload,
      `import * as natives from ${JSON.stringify(createRequire(import.meta.url).resolve('@oh-my-pi/pi-natives'))}
      const exports = { ...natives, astMatch() { throw new Error('no addon') } }
      Bun.plugin({ name: 'broken', setup(build) {
        build.module('@oh-my-pi/pi-natives', () => ({ loader: 'object', exports }))
      } })`,
    )
    expect(refused([{ command: 'git push' }, { command: 'echo "git push"' }], ['--preload', preload])).toEqual([])
  })

  it('leaves repositories without a heavy hook alone', () => {
    const repositories = ['plain', 'listed', 'disabled', 'submodules']
    expect(refused(repositories.map((repo) => ({ command: 'git push', repo })))).toEqual([])
  })

  it('stays off without the marker, inside a held slot or without a verdict from the queue', () => {
    const environments: Record<string, string>[] = [
      { XDG_CONFIG_HOME: join(root, 'unmarked') },
      { OMP_HEAVY_LOCK_FD: '4' },
      { XDG_RUNTIME_DIR: join(root, 'missing') },
    ]
    expect(refused(environments.map((env) => ({ command: 'git push', env })))).toEqual([])
  })
})
