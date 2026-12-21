import { execFile, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { expect, it } from 'vitest'

const clone = fileURLToPath(new URL('./clone.ts', import.meta.url))
const gh = `#!/bin/sh
printf '%s\\n' "$*" >> "$GH_LOG"
if [ "$GH_MODE" = down ]; then echo 'connection refused' >&2; exit 1; fi
slug=$(printf '%s' "$4" | sed 's|^repos/||' | tr '[:upper:]' '[:lower:]')
id=$(awk -v s="$slug" 'tolower($1)==s { print $2; exit }' "$GH_MAP")
if [ -z "$id" ]; then echo 'HTTP 404: Not Found' >&2; exit 1; fi
printf '%s\\n' "$id"
`

function childSource(body: string) {
  return `import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, lstatSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { adoptClone, inspectClone, knownClone, resolveClone } from ${JSON.stringify(clone)}

const root = process.env.TEST_ROOT
const state = process.env.OMP_REVIEW_LOOP_DIR
const gitEnv = { ...process.env }
delete gitEnv.GIT_DIR
delete gitEnv.GIT_WORK_TREE

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', env: gitEnv }).trim()
}
function init(name, origin) {
  const cwd = join(root, name)
  execFileSync('git', ['init', '-q', '-b', 'main', cwd], { env: gitEnv })
  if (origin) execFileSync('git', ['remote', 'add', 'origin', origin], { cwd, env: gitEnv })
  return { cwd, common: realpathSync(join(cwd, '.git')) }
}
function map(slug, id) {
  const line = slug.toLowerCase() + ' ' + id + '\\n'
  writeFileSync(process.env.GH_MAP, readFileSync(process.env.GH_MAP, 'utf8') + line)
}
function calls() {
  if (!existsSync(process.env.GH_LOG)) return []
  return readFileSync(process.env.GH_LOG, 'utf8').trim().split('\\n').filter(Boolean)
}
function record(uuid) {
  return JSON.parse(readFileSync(join(state, 'clones', uuid + '.json'), 'utf8'))
}
function mode(path) {
  return lstatSync(path).mode & 0o777
}
function throws(pattern, fn) {
  let caught
  try {
    fn()
  } catch (error) {
    caught = error
  }
  assert.equal(caught instanceof Error, true)
  assert.match(caught.message, pattern)
  assert.equal(/secret-token|https?:|git@/i.test(caught.message + caught.stack), false)
}
${body}
`
}

function prepare() {
  const root = mkdtempSync(join(tmpdir(), 'clone-identity-'))
  const bin = join(root, 'bin')
  mkdirSync(bin)
  writeFileSync(join(bin, 'gh'), gh, { mode: 0o755 })
  writeFileSync(join(root, 'gh.map'), '')
  const env = {
    ...process.env,
    TEST_ROOT: root,
    OMP_REVIEW_LOOP_DIR: join(root, 'state'),
    GH_LOG: join(root, 'gh.log'),
    GH_MAP: join(root, 'gh.map'),
    PATH: `${bin}:${process.env.PATH}`,
    HOME: root,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GH_PROMPT_DISABLED: '1',
    GH_FORCE_TTY: '0',
  }
  return { root, env, cleanup: () => rmSync(root, { recursive: true, force: true }) }
}

function run(body: string, timeout = 20_000) {
  const fixture = prepare()
  try {
    const child = spawnSync('bun', ['-e', childSource(body)], { env: fixture.env, encoding: 'utf8', timeout })
    expect(child.status, `${child.stderr || ''}${child.stdout || ''}${child.error?.message || ''}`).toBe(0)
  } finally {
    fixture.cleanup()
  }
}

it('binds a stable repository key and refuses a silent identity change', () => {
  run(`
    const local = init('local')
    assert.equal(resolveClone(local.common, false), undefined)
    assert.equal(inspectClone(local.common).repository, undefined)
    assert.equal(existsSync(join(local.common, 'omp-review-loop.uuid')), false)
    const first = resolveClone(local.common, true)
    assert.match(first.repository, /^local:[0-9a-f-]{36}$/)
    assert.equal(first.uuid, first.repository.slice(6))
    assert.equal(readFileSync(join(local.common, 'omp-review-loop.uuid'), 'utf8'), first.uuid + '\\n')
    assert.equal(mode(join(local.common, 'omp-review-loop.uuid')), 0o600)
    assert.equal(mode(join(state, 'clones')), 0o700)
    assert.equal(mode(join(state, 'clones', first.uuid + '.json')), 0o600)
    assert.deepEqual(record(first.uuid), { repository: first.repository })
    assert.deepEqual(resolveClone(local.common, false), first)
    assert.deepEqual(knownClone(local.common), first)
    const before = readFileSync(join(state, 'clones', first.uuid + '.json'))
    assert.deepEqual(knownClone(local.common), first)
    assert.deepEqual(readFileSync(join(state, 'clones', first.uuid + '.json')), before)

    map('acme/widget', '42')
    const https = init('https', 'https://github.com/Acme/Widget.git')
    assert.equal(resolveClone(https.common, false), undefined)
    assert.equal(inspectClone(https.common).repository, 'github:42')
    assert.equal(existsSync(join(https.common, 'omp-review-loop.uuid')), false)
    const bound = resolveClone(https.common, true)
    assert.equal(bound.repository, 'github:42')
    assert.notEqual(bound.uuid, first.uuid)
    const stored = record(bound.uuid)
    assert.equal(stored.repository, 'github:42')
    assert.match(stored.remote, /^[0-9a-f]{64}$/)
    assert.equal(JSON.stringify(stored).includes('github.com'), false)
    const asked = calls().some((line) => {
      const host = /--hostname github\\.com/.test(line)
      const slug = /repos\\/acme\\/widget/i.test(line) && /--jq \\.id/.test(line)
      return host && slug
    })
    assert.equal(asked, true)
    const seen = calls().length
    assert.deepEqual(resolveClone(https.common, false), bound)
    assert.equal(calls().length, seen)
    process.env.GH_MODE = 'down'
    assert.deepEqual(resolveClone(https.common, true), bound)
    delete process.env.GH_MODE

    const ssh = init('ssh', 'git@github.com:acme/widget.git')
    const shared = resolveClone(ssh.common, true)
    assert.equal(shared.repository, 'github:42')
    assert.notEqual(shared.uuid, bound.uuid)
    const token = init('token', 'https://x-access-token:secret-token@github.com/acme/widget.git')
    const hidden = resolveClone(token.common, true)
    assert.equal(hidden.repository, 'github:42')
    assert.equal(JSON.stringify(record(hidden.uuid)).includes('secret-token'), false)
    assert.equal(readFileSync(process.env.GH_LOG, 'utf8').includes('secret-token'), false)

    map('acme/other', '99')
    const other = resolveClone(init('other', 'https://github.com/acme/other.git').common, true)
    assert.equal(other.repository, 'github:99')
    assert.notEqual(other.uuid, shared.uuid)

    git(https.cwd, ['remote', 'set-url', 'origin', 'ssh://git@github.com:443/acme/widget.git'])
    assert.deepEqual(resolveClone(https.common, false), bound)
    git(https.cwd, ['remote', 'set-url', 'origin', 'https://github.com/acme/renamed.git'])
    map('acme/renamed', '42')
    assert.deepEqual(resolveClone(https.common, true), bound)
    assert.equal(record(bound.uuid).repository, 'github:42')
    assert.notEqual(record(bound.uuid).remote, stored.remote)
    assert.equal(JSON.stringify(record(bound.uuid)).includes('renamed'), false)
    process.env.GH_MODE = 'down'
    git(https.cwd, ['remote', 'set-url', 'origin', 'https://github.com/acme/widget.git'])
    throws(/unavailable/i, () => resolveClone(https.common, true))
    assert.equal(record(bound.uuid).repository, 'github:42')
    delete process.env.GH_MODE

    const added = init('added')
    const localBound = resolveClone(added.common, true)
    git(added.cwd, ['remote', 'add', 'origin', 'https://github.com/acme/widget.git'])
    throws(/adopt/i, () => resolveClone(added.common, true))
    assert.deepEqual(record(localBound.uuid), { repository: localBound.repository })
    throws(/conflict/i, () => adoptClone(added.common, 'github:99'))
    assert.deepEqual(record(localBound.uuid), { repository: localBound.repository })
    const adopted = adoptClone(added.common, 'github:42')
    assert.deepEqual(adopted, { uuid: localBound.uuid, repository: 'github:42' })
    assert.equal(record(localBound.uuid).repository, 'github:42')
    const again = calls().length
    assert.deepEqual(adoptClone(added.common, 'github:42'), adopted)
    assert.equal(calls().length, again + 1)
  `)
})

it('keeps one UUID across worktrees and movement, and isolates a replacement', () => {
  run(`
    map('acme/widget', '42')
    const repo = init('repo', 'https://github.com/acme/widget.git')
    git(repo.cwd, [
      '-c', 'user.name=Test',
      '-c', 'user.email=t@example.invalid',
      'commit', '--allow-empty', '-m', 'init',
    ])
    const bound = resolveClone(repo.common, true)
    git(repo.cwd, ['worktree', 'add', '--detach', join(root, 'linked'), 'HEAD'])
    const linkedArgs = ['rev-parse', '--path-format=absolute', '--git-common-dir']
    const linked = realpathSync(git(join(root, 'linked'), linkedArgs))
    assert.equal(linked, repo.common)
    assert.deepEqual(knownClone(linked), bound)
    renameSync(repo.cwd, join(root, 'moved'))
    const moved = realpathSync(join(root, 'moved', '.git'))
    assert.deepEqual(resolveClone(moved, false), bound)
    assert.deepEqual(knownClone(moved), bound)

    rmSync(join(root, 'moved'), { recursive: true, force: true })
    const replaced = init('moved', 'https://github.com/acme/widget.git')
    const fresh = resolveClone(replaced.common, true)
    assert.equal(fresh.repository, 'github:42')
    assert.notEqual(fresh.uuid, bound.uuid)
    map('acme/other', '99')
    git(replaced.cwd, ['remote', 'set-url', 'origin', 'https://github.com/acme/other.git'])
    throws(/conflict/i, () => resolveClone(replaced.common, true))
    assert.equal(record(fresh.uuid).repository, 'github:42')
  `)
})

it('refuses a first lookup that is not a verified github.com repository', () => {
  run(`
    const foreign = init('foreign', 'https://user:secret-token@gitlab.example/acme/widget.git')
    throws(/unsupported/i, () => resolveClone(foreign.common, true))
    assert.equal(existsSync(join(state, 'clones')), false)
    const ambiguous = init('ambiguous', 'https://github.com/acme/widget.git')
    git(ambiguous.cwd, ['remote', 'rename', 'origin', 'upstream'])
    throws(/ambiguous/i, () => resolveClone(ambiguous.common, true))
    const mismatch = init('mismatch', 'https://github.com/acme/widget.git')
    git(mismatch.cwd, ['remote', 'set-url', '--push', 'origin', 'https://github.com/acme/other.git'])
    throws(/ambiguous/i, () => resolveClone(mismatch.common, true))
    const missing = init('missing', 'https://github.com/acme/missing.git')
    throws(/unavailable/i, () => resolveClone(missing.common, true))
    process.env.GH_MODE = 'down'
    const offline = init('offline', 'https://github.com/acme/widget.git')
    throws(/unavailable/i, () => resolveClone(offline.common, true))
    assert.equal(existsSync(join(state, 'clones')), false)
    assert.equal(existsSync(join(offline.common, 'omp-review-loop.uuid')), false)
  `)
})

it('never contacts GitHub or bootstraps unbound checkouts on read', () => {
  run(`
    const repo = init('fresh', 'https://github.com/acme/widget.git')
    assert.equal(resolveClone(repo.common, false), undefined)
    assert.equal(knownClone(repo.common), undefined)
    assert.deepEqual(calls(), [])
    assert.equal(existsSync(join(repo.common, 'omp-review-loop.uuid')), false)
    assert.equal(existsSync(join(state, 'clones')), false)
  `)
})

it('reuses a surviving UUID without inventing a local identity for a github remote', () => {
  run(`
    map('acme/widget', '42')
    const repo = init('repo', 'https://github.com/acme/widget.git')
    const bound = resolveClone(repo.common, true)
    rmSync(state, { recursive: true, force: true })
    assert.equal(resolveClone(repo.common, false), undefined)
    assert.equal(knownClone(repo.common), undefined)
    assert.deepEqual(inspectClone(repo.common), { repository: 'github:42', uuid: bound.uuid })
    const rebound = resolveClone(repo.common, true)
    assert.deepEqual(rebound, bound)
    assert.equal(record(bound.uuid).repository, 'github:42')
    rmSync(state, { recursive: true, force: true })
    process.env.GH_MODE = 'down'
    throws(/unavailable/i, () => resolveClone(repo.common, true))
    assert.equal(existsSync(join(state, 'clones')), false)
    assert.equal(readFileSync(join(repo.common, 'omp-review-loop.uuid'), 'utf8'), bound.uuid + '\\n')
  `)
})

it('converges competing creates and keeps known reads off git', async () => {
  const fixture = prepare()
  try {
    const setup = spawnSync(
      'bun',
      [
        '-e',
        childSource(`
        map('acme/widget', '42')
        const repo = init('repo', 'https://github.com/acme/widget.git')
        writeFileSync(join(root, 'common'), repo.common)
      `),
      ],
      { env: fixture.env, encoding: 'utf8', timeout: 20_000 },
    )
    expect(setup.status, setup.stderr).toBe(0)
    const common = readFileSync(join(fixture.root, 'common'), 'utf8')
    const source = `import { resolveClone } from ${JSON.stringify(clone)}
console.log(JSON.stringify(resolveClone(process.argv[1], true)))
`
    const worker = () => promisify(execFile)('bun', ['-e', source, '--', common], { env: fixture.env })
    const [a, b] = await Promise.all([worker(), worker()])
    expect(JSON.parse(a.stdout)).toEqual(JSON.parse(b.stdout))
    const probe = spawnSync(
      'bun',
      [
        '-e',
        childSource(`
      process.env.PATH = ''
      assert.deepEqual(knownClone(${JSON.stringify(common)}), ${a.stdout})
    `),
      ],
      { env: fixture.env, encoding: 'utf8' },
    )
    expect(probe.status, probe.stderr).toBe(0)
  } finally {
    fixture.cleanup()
  }
})

it('does not inherit a removed worktree and keeps a moved checkout reachable', () => {
  const plugin = fileURLToPath(new URL('.', import.meta.url))
  const fixture = prepare()
  const script = `
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, realpathSync } from 'node:fs'
import { basename, join } from 'node:path'
import { coordinate, inbox, showInbox } from ${JSON.stringify(join(plugin, 'inbox.ts'))}
import { dispatcher, registry, withRegistry } from ${JSON.stringify(join(plugin, 'orchestrators.ts'))}
import { inReviewedTree, reviewWorkspace } from ${JSON.stringify(join(plugin, 'workspace.ts'))}
import { detectReviewLoopPr } from ${JSON.stringify(join(plugin, '../omp-identity/state.ts'))}

const root = process.env.TEST_ROOT
const state = process.env.OMP_REVIEW_LOOP_DIR
const gitEnv = { ...process.env }
delete gitEnv.GIT_DIR
delete gitEnv.GIT_WORK_TREE
const finding = { invariant: 'One charge per purchase', surface: 'checkout submission', mechanism: 'duplicate insert' }
const scope = {
  kind: 'scope',
  problem: 'A retry can charge the same purchase twice',
  action: 'Persist a unique purchase key before charging',
  cost: 'Requires a storage constraint and does not resolve past duplicates',
  check: 'Retry the same purchase and verify one charge',
}
const technical = {
  kind: 'technical',
  problem: 'A retry can charge the same purchase twice',
  action: 'Persist a unique purchase key before charging',
  cost: 'Requires a storage constraint and does not resolve past duplicates',
  check: 'Retry the same purchase and verify one charge',
}
function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', env: gitEnv }).trim()
}
function init(name) {
  const cwd = join(root, name)
  execFileSync('git', ['init', '-q', '-b', 'main', cwd], { env: gitEnv })
  execFileSync('git', ['config', 'user.email', 'test@example.invalid'], { cwd, env: gitEnv })
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd, env: gitEnv })
  execFileSync('git', ['commit', '--allow-empty', '-m', 'init'], { cwd, env: gitEnv })
  return cwd
}
function marker(cwd) {
  return join(git(cwd, ['rev-parse', '--absolute-git-dir']), 'omp-review-loop.checkout')
}
const compare = async () => []

const repo = init('repo')
const linked = join(root, 'first', 'linked')
git(repo, ['worktree', 'add', '--detach', linked, 'HEAD'])
const sha = git(linked, ['rev-parse', 'HEAD'])
assert.equal(basename(git(linked, ['rev-parse', '--absolute-git-dir'])), 'linked')
const opened = reviewWorkspace()
const loop = opened.get(linked, true)
const review = (await loop.run({ kind: 'begin', stream: 'reuse', pr: 7, sha, tier: 'S' }, compare)).review
await loop.run({ kind: 'verdict', review, sha, verdict: 'block', findings: [finding] }, compare)
const proposed = await loop.run({ kind: 'decision', review, decision: scope }, compare)
assert.equal(proposed.phase, 'operator')
assert.equal(existsSync(marker(linked)), true)
opened.close()

git(repo, ['worktree', 'remove', '--force', linked])
const recreated = join(root, 'second', 'linked')
git(repo, ['worktree', 'add', '--detach', recreated, 'HEAD'])
assert.equal(basename(git(recreated, ['rev-parse', '--absolute-git-dir'])), 'linked')
const reused = reviewWorkspace()
const fresh = reused.get(recreated)
assert.ok(fresh)
assert.equal(fresh.status().phase, 'idle')
assert.equal(existsSync(marker(recreated)), false)
await assert.rejects(fresh.run({ kind: 'verdict', review, sha, verdict: 'approve', findings: [] }, compare))
assert.equal(existsSync(marker(recreated)), false)
reused.close()

const kept = join(root, 'keep', 'linked')
git(repo, ['worktree', 'add', '--detach', kept, 'HEAD'])
const owner = reviewWorkspace()
const owned = owner.get(kept, true)
const keptReview = (await owned.run({ kind: 'begin', stream: 'keep', pr: 8, sha, tier: 'S' }, compare)).review
await owned.run({ kind: 'verdict', review: keptReview, sha, verdict: 'block', findings: [finding] }, compare)
await owned.run({ kind: 'decision', review: keptReview, decision: scope }, compare)
owner.close()
const movedKeep = join(root, 'kept-renamed')
git(repo, ['worktree', 'move', kept, movedKeep])
assert.notEqual(basename(git(movedKeep, ['rev-parse', '--absolute-git-dir'])), 'linked')
const still = reviewWorkspace()
assert.equal(still.get(movedKeep).status().review, keptReview)
still.close()

const box = init('box')
const pending = join(root, 'pending', 'slot')
git(box, ['worktree', 'add', '--detach', pending, 'HEAD'])
const head = git(pending, ['rev-parse', 'HEAD'])
const pendingWs = reviewWorkspace()
const pendingLoop = pendingWs.get(pending, true)
const pendingReview = (await pendingLoop.run({ kind: 'begin', stream: 'box', pr: 9, sha: head, tier: 'S' }, compare)).review
await pendingLoop.run({ kind: 'verdict', review: pendingReview, sha: head, verdict: 'block', findings: [finding] }, compare)
await pendingLoop.run({ kind: 'decision', review: pendingReview, decision: scope }, compare)
const journal = pendingWs.journalPath(pending)
pendingWs.close()
const relocated = join(root, 'relocated')
git(box, ['worktree', 'move', pending, relocated])
const relocatedWs = reviewWorkspace()
assert.equal(relocatedWs.get(relocated).status().phase, 'operator')
relocatedWs.close()
const common = realpathSync(git(relocated, ['rev-parse', '--git-common-dir']))
assert.equal(detectReviewLoopPr(common, relocated, head, { OMP_REVIEW_LOOP_DIR: state }), 9)

execFileSync('git', ['init', '-q', '-b', 'main', pending], { env: gitEnv })
const foreignCommon = realpathSync(join(pending, '.git'))
assert.equal(detectReviewLoopPr(foreignCommon, pending, head, { OMP_REVIEW_LOOP_DIR: state }), undefined)
const foreignWs = reviewWorkspace()
assert.equal(foreignWs.get(pending, true).status().phase, 'idle')
foreignWs.close()
assert.throws(() => inReviewedTree(pending, journal, (next) => next.operator(pendingReview, 'stop', undefined)))
const answered = await showInbox({
  hasUI: true,
  mode: 'rpc',
  ui: { notify() {}, formDialog: async () => ({ data: { action0: 'stop' } }) },
}, 9)
assert.equal(answered.state, 'recorded')
assert.equal(answered.recorded[0].action, 'stop')
assert.equal(reviewWorkspace().get(pending).status().phase, 'idle')
assert.equal(detectReviewLoopPr(common, relocated, head, { OMP_REVIEW_LOOP_DIR: state }), undefined)

const sessionId = 'coord-session'
const who = dispatcher(sessionId)
withRegistry((_, record) => record('autonomy', who))
const mandateId = registry().mandates.get(who.owner).id
const coord = join(root, 'coord', 'slot')
git(box, ['worktree', 'add', '--detach', coord, 'HEAD'])
const coordWs = reviewWorkspace()
const coordLoop = coordWs.get(coord, true)
const first = await coordLoop.run({
  kind: 'begin', stream: 'delegated', pr: 10, sha: head, tier: 'S', budget: 'bounded',
  launch: who, autonomy: { id: mandateId, standalone: false },
  coordinator: who.pid, coordinatorSession: who.session,
}, compare)
await coordLoop.run({ kind: 'verdict', review: first.review, sha: head, verdict: 'block', findings: [finding] }, compare)
const local = await coordLoop.run({ kind: 'decision', review: first.review, decision: technical }, compare)
assert.equal(local.phase, 'correction')
git(coord, ['commit', '--allow-empty', '-m', 'next'])
const nextSha = git(coord, ['rev-parse', 'HEAD'])
const second = await coordLoop.run({
  kind: 'begin', stream: 'delegated', pr: 10, sha: nextSha, tier: 'S', budget: 'bounded',
  appliedDecision: local.decisionId, launch: who, autonomy: { id: mandateId, standalone: false },
  coordinator: who.pid, coordinatorSession: who.session,
}, compare)
await coordLoop.run({ kind: 'verdict', review: second.review, sha: nextSha, verdict: 'block', findings: [finding] }, compare)
const delegated = await coordLoop.run({
  kind: 'decision', review: second.review, decision: { ...technical, action: 'Charge once through a stored key' },
}, compare)
assert.equal(delegated.authority, 'coordinator')
coordWs.close()
const coordMoved = join(root, 'coord-moved')
git(box, ['worktree', 'move', coord, coordMoved])
const item = inbox().find((row) => row.pr === 10)
assert.ok(item)
const coordinated = coordinate({
  tree: item.tree, sha: item.sha, review: item.review, decisionId: item.decisionId,
  action: 'confirm', feedback: 'The extension is the right correction.',
}, sessionId)
assert.equal(coordinated.action, 'confirm')
assert.equal(reviewWorkspace().get(coordMoved).status().phase, 'correction')
assert.equal(reviewWorkspace().get(pending).status().pr, undefined)
`
  try {
    const child = spawnSync('bun', ['-e', script], { env: fixture.env, encoding: 'utf8', timeout: 60_000 })
    expect(child.status, `${child.stderr || ''}${child.stdout || ''}${child.error?.message || ''}`).toBe(0)
  } finally {
    fixture.cleanup()
  }
}, 90_000)
