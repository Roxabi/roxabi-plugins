import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'
import { addCommits, commit } from '../omp-oversight/commits-test-fixture.ts'

const plugin = (path: string) => fileURLToPath(new URL(path, import.meta.url))

// One OMP session of the author, with both plugins on the event bus of OMP. A click in Tern is the file that its
// reader creates.
const script = `
  import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
  import { join } from 'node:path'
  import { loadExtensions } from '@oh-my-pi/pi-coding-agent/extensibility/extensions/loader'
  import { EventBus } from ${JSON.stringify(plugin('../../node_modules/@oh-my-pi/pi-coding-agent/src/utils/event-bus.ts'))}
  const cwd = process.env.TEST_REPO
  const { extensions, errors, runtime } = await loadExtensions(JSON.parse(process.env.TEST_PLUGINS), cwd, new EventBus())
  if (errors.length > 0) throw new Error(JSON.stringify(errors))
  const out = { dialogs: [], told: [] }
  runtime.sendMessage = ({ content }) => out.told.push(content)
  const ui = {
    setStatus() {},
    notify(text) { out.dialogs.push(text) },
    async select(title) { out.dialogs.push(title); return 'Accept' },
  }
  const ctx = { cwd, hasUI: true, ui, agent: { id: 'Main', kind: 'main' }, sessionManager: { getSessionId: () => 'worker' } }
  const run = async (name) => {
    for (const { handlers } of extensions) for (const handler of handlers.get(name) ?? []) await handler({}, ctx)
  }
  const act = (action, checkout) =>
    extensions.find(({ tools }) => tools.has('oversight')).tools.get('oversight').definition.execute('id', { action, checkout }, undefined, undefined, ctx)
  const panes = process.env.OMP_IDENTITY_DIR
  const pane = async () => {
    await run('turn_end')
    const file = readdirSync(panes).find((name) => name.endsWith('.json'))
    return { file, ...JSON.parse(readFileSync(join(panes, file), 'utf8')) }
  }
  const review = { kind: 'review', pr: 12, workstream: 'export', goal: 'Export', answers: [], applies: [] }
  const verdict = { kind: 'verdict', reviewers: ['Reviewer'], findings: [], reason: 'Read' }
  await run('session_start')
  out.before = await pane()
  await act({ kind: 'decision', workstream: 'early', decision: 'Before any PR', nature: 'scope' })
  await act({ ...review, sha: process.env.TEST_SHA })
  await act({ ...verdict, review: 2, sha: process.env.TEST_SHA, verdict: 'refused' })
  await act({ kind: 'decision', workstream: 'export', decision: 'Drop the export', nature: 'scope', review: 2 })
  out.waiting = await pane()
  const [card] = out.waiting.decisions
  writeFileSync(join(panes, out.waiting.file.replace(/json$/, 'open-' + out.waiting.openToken + '-' + card.reference + '-' + card.binding)), '')
  await run('turn_end')
  await Bun.sleep(0)
  out.answered = await pane()
  // The same session then works in another clone.
  const checkout = process.env.TEST_OTHER
  await act({ ...review, pr: 40, sha: process.env.TEST_SHA }, checkout)
  await act({ kind: 'decision', workstream: 'export', decision: 'Drop the other export', nature: 'scope' }, checkout)
  out.elsewhere = await pane()
  await run('session_shutdown')
  console.log(JSON.stringify(out))
`

it('shows the pull request and the waiting decisions of omp-oversight, and opens one from Tern', () => {
  const home = mkdtempSync(join(tmpdir(), 'identity-oversight-'))
  try {
    const [repo, other] = ['app', 'other'].map((name) => {
      const cwd = join(home, name)
      mkdirSync(cwd)
      execFileSync('git', ['init', '--quiet', '--initial-branch', 'feat/42-export'], { cwd, stdio: 'pipe' })
      addCommits(cwd)
      return cwd
    })
    const result = spawnSync('bun', ['--no-install', '-e', script], {
      cwd: plugin('../..'),
      encoding: 'utf8',
      env: {
        ...process.env,
        HOME: home,
        TERN_PANE: '7',
        OMP_IDENTITY: '1',
        OMP_IDENTITY_DIR: join(home, 'panes'),
        OMP_IDENTITY_PANE_OWNER: '',
        OMP_ORCHESTRATORS_REGISTRY: join(home, 'orchestrators.json'),
        OMP_REVIEW_COORDINATOR: '',
        OMP_REVIEW_COORDINATOR_SESSION: 'lead',
        OMP_REVIEW_LOOP: '0',
        OMP_REVIEW_LOOP_DIR: '',
        TEST_REPO: repo,
        TEST_OTHER: other,
        TEST_SHA: commit(1),
        TEST_PLUGINS: JSON.stringify([plugin('./index.ts'), plugin('../omp-oversight/index.ts')]),
      },
    })
    expect(result.status, result.stderr).toBe(0)
    const { before, waiting, answered, elsewhere, dialogs, told } = JSON.parse(result.stdout)
    expect(before).toMatchObject({ issue: 42, openToken: expect.stringMatching(/^[0-9a-f]{32}$/) })
    expect(before).not.toHaveProperty('pr')
    // The decision taken before any pull request has no card.
    expect(waiting).toMatchObject({ pr: 12, pendingDecisions: 2 })
    expect(waiting.decisions).toEqual([
      {
        reference: 'R002',
        pr: 12,
        goal: 'Drop the export',
        at: expect.any(Number),
        binding: expect.any(String),
        project: 'app',
        delegated: false,
      },
    ])
    expect(dialogs[0]).toContain('Decision: Drop the export')
    expect(told).toEqual([expect.stringContaining('Operator answer to R002, accepted')])
    expect(answered).toMatchObject({ pr: 12, pendingDecisions: 1 })
    expect(answered).not.toHaveProperty('decisions')
    // Its pull request number would be read as one of this repository.
    expect(elsewhere).toMatchObject({
      repo: 'app',
      pr: 12,
      pendingDecisions: 2,
      decisions: [{ reference: 'R003', pr: 40, project: 'other', goal: 'Drop the other export' }],
    })
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})
