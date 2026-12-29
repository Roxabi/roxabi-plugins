import { execFileSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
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
  function refused(cases: Case[]): string[] {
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
    const output = execFileSync('bun', ['--no-env-file', RUNNER], { env, input: JSON.stringify(input) })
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
    ]
    expect(refused(commands.map((command) => ({ command })))).toEqual(commands)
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
    ]
    expect(refused(commands.map((command) => ({ command, repo: 'plain' })))).toEqual(commands)
  })

  it('leaves queued pushes, deletions, light targets, unknown targets and plain text alone', () => {
    const commands = [
      'omp-heavy git push',
      'time omp-heavy --wait-timeout 60 git push -u origin x',
      'git push origin --delete old',
      'git push origin :old',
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
