import { spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'

it('inspects fresh native issue facts without changing the checkout or GitHub', () => {
  const dir = mkdtempSync(join(tmpdir(), 'inspect-issue-'))
  try {
    const cwd = join(dir, 'checkout')
    const bin = join(dir, 'bin')
    const response = join(dir, 'response.json')
    const status = join(dir, 'status')
    const calls = join(dir, 'calls')
    mkdirSync(cwd)
    mkdirSync(bin)
    symlinkSync(fileURLToPath(new URL('../../node_modules', import.meta.url)), join(dir, 'node_modules'), 'dir')
    writeFileSync(join(cwd, 'sentinel'), 'unchanged')
    writeFileSync(status, '0')
    writeFileSync(calls, '')
    const gh = join(bin, 'gh')
    writeFileSync(
      gh,
      `#!/bin/sh
printf '%s\\0' '---' "$@" >> "$INSPECTION_CALLS"
if [ "$1" != api ] || [ "$2" != graphql ]; then exit 90; fi
if printf '%s\\n' "$@" | grep -Eq '(^|[^[:alnum:]_])blocking[[:space:]]*[(\\{]'; then
  cat "$INSPECTION_RESPONSE"
else
  bun -e 'const fs = require("node:fs"); const data = JSON.parse(fs.readFileSync(process.env.INSPECTION_RESPONSE, "utf8")); if (data.data?.repository?.issue) delete data.data.repository.issue.blocking; process.stdout.write(JSON.stringify(data))'
fi
exit "$(cat "$INSPECTION_STATUS")"
`,
    )
    chmodSync(gh, 0o755)
    const plugin = fileURLToPath(new URL('./index.ts', import.meta.url))
    const fixture = fileURLToPath(new URL('./inspection-fixture.ts', import.meta.url))
    const result = spawnSync(
      'bun',
      [
        '--no-install',
        '-e',
        `
      import assert from 'node:assert/strict'
      import { readFileSync, readdirSync, writeFileSync } from 'node:fs'
      import * as zod from '@oh-my-pi/omptype/zod'
      import { installLegacyPiSpecifierShim, loadLegacyPiModule } from '@oh-my-pi/pi-coding-agent/extensibility/plugins/legacy-pi-compat'
      import { connection, inspectionFixture } from ${JSON.stringify(fixture)}
      installLegacyPiSpecifierShim()
      const { default: extension } = await loadLegacyPiModule(${JSON.stringify(plugin)})
      const tools = {}
      extension({ zod, registerTool: tool => { tools[tool.name] = tool } })
      const ctx = { cwd: ${JSON.stringify(cwd)} }
      const response = ${JSON.stringify(response)}
      const status = ${JSON.stringify(status)}
      let callCount = 0
      const call = async (data, exit = 0, issue = 'Acme/Books#42') => {
        callCount++
        writeFileSync(response, JSON.stringify(data))
        writeFileSync(status, String(exit))
        const result = await tools.inspect_issue.execute('test', { issue }, undefined, undefined, ctx)
        assert.deepEqual(JSON.parse(result.content[0].text), result.details)
        return result.details
      }
      const clean = inspectionFixture()
      const first = await call(clean)
      assert.equal(first.repo.toLowerCase(), 'acme/books')
      assert.equal(first.number, 42)
      assert.equal(first.localBranchHints, null)
      assert.deepEqual(first.issue, {
        url: clean.data.repository.issue.url,
        title: clean.data.repository.issue.title,
        body: clean.data.repository.issue.body,
        updatedAt: clean.data.repository.issue.updatedAt,
        state: 'OPEN',
      })
      assert.deepEqual(first.labels, ['size:M', 'enhancement'])
      assert.equal(first.size, 'M')
      assert.equal(first.parent, null)
      assert.equal(first.childCount, 0)
      assert.deepEqual(first.children, [])
      assert.equal(first.childrenComplete, true)
      assert.deepEqual(first.blockers, [])
      assert.equal(first.blockersComplete, true)
      assert.deepEqual(first.dependents, [])
      assert.equal(first.dependentsComplete, true)
      assert.equal(first.dependencies, 'clear')
      assert.deepEqual(first.linkedPRs, [])
      assert.deepEqual(first.mentionedPRs, [])
      assert.deepEqual(first.mentionedIssues, [])
      assert.deepEqual(first.linkedBranches, [])
      assert.deepEqual(first.comments, [])
      assert.deepEqual(first.limits, [])

      const blocker = { url: 'https://github.com/Acme/Books/issues/9', title: 'Prerequisite', state: 'OPEN' }
      const blocked = inspectionFixture()
      blocked.data.repository.issue.body = 'No blockers remain.'
      blocked.data.repository.issue.blockedBy = connection([blocker])
      blocked.data.repository.issue.issueDependenciesSummary = { blockedBy: 1, totalBlockedBy: 1, blocking: 0, totalBlocking: 0 }
      const b = await call(blocked)
      assert.equal(b.dependencies, 'blocked')
      assert.deepEqual(b.blockers, [blocker])
      assert.equal(b.issue.body, 'No blockers remain.')

      const failed = inspectionFixture()
      failed.data.repository.issue.blockedBy = null
      failed.data.repository.issue.issueDependenciesSummary = { blockedBy: 0, totalBlockedBy: 1, blocking: 0, totalBlocking: 0 }
      failed.errors = [{ message: 'Cannot read blockers', path: ['repository', 'issue', 'blockedBy'] }]
      const partial = await call(failed, 1)
      assert.equal(partial.dependencies, 'unknown')
      assert.deepEqual(partial.blockerCounts, { open: 0, total: 1 })
      assert.equal(partial.blockers, null)
      assert.equal(partial.blockersComplete, false)
      assert.equal(partial.issue.title, clean.data.repository.issue.title)
      assert.ok(partial.limits.some(limit => /blockedBy/i.test(limit)))
      const recovered = inspectionFixture()
      const closed = { ...blocker, state: 'CLOSED' }
      recovered.data.repository.issue.issueDependenciesSummary = { blockedBy: 0, totalBlockedBy: 1, blocking: 0, totalBlocking: 0 }
      recovered.data.repository.issue.blockedBy = connection([closed])
      const restored = await call(recovered)
      assert.equal(restored.dependencies, 'clear')
      assert.deepEqual(restored.issue, partial.issue)
      assert.deepEqual(restored.blockerCounts, partial.blockerCounts)
      assert.deepEqual(restored.blockers, [closed])
      assert.equal(restored.blockersComplete, true)
      assert.deepEqual(restored.limits, [])

      const decision = inspectionFixture()
      decision.data.repository.issue.body = 'Decision only: choose a direction before implementation.'
      const d = await call(decision)
      assert.equal(d.issue.body, decision.data.repository.issue.body)
      assert.equal(d.dependencies, 'clear')
      assert.deepEqual(d.linkedPRs, [])

      const parent = inspectionFixture()
      parent.data.repository.issue.labels = connection([{ name: 'size:XL' }])
      const child = { url: 'https://github.com/Acme/Books/issues/43', title: 'Index books', state: 'OPEN' }
      const crossRepoChild = { url: 'https://github.com/Other/Library/issues/7', title: 'Import books', state: 'CLOSED' }
      const mention = { url: 'https://github.com/Acme/Books/issues/99', title: 'Related discussion', state: 'OPEN' }
      parent.data.repository.issue.subIssuesSummary = { total: 2 }
      parent.data.repository.issue.subIssues = connection([child, crossRepoChild])
      parent.data.repository.issue.timelineItems = connection([{ source: { __typename: 'Issue', ...mention } }])
      parent.data.repository.issue.parent = { url: 'https://github.com/Acme/Books/issues/1', title: 'Roadmap', state: 'OPEN' }
      const p = await call(parent)
      assert.equal(p.size, 'XL')
      assert.equal(p.childCount, 2)
      assert.deepEqual(p.children, [child, crossRepoChild])
      assert.equal(p.childrenComplete, true)
      assert.deepEqual(p.mentionedIssues.map(issue => issue.url), [mention.url])
      assert.deepEqual(p.parent, parent.data.repository.issue.parent)
      assert.equal(p.parentKnown, true)

      const childDetail = inspectionFixture()
      childDetail.data.repository.issue = { ...childDetail.data.repository.issue, ...child, number: 43, body: 'Build the index.' }
      const inspectedChild = await call(childDetail, 0, child.url)
      assert.equal(inspectedChild.number, 43)
      assert.deepEqual(inspectedChild.issue, { ...child, body: 'Build the index.', updatedAt: childDetail.data.repository.issue.updatedAt })
      assert.deepEqual(inspectedChild.dependents, [])
      assert.equal(inspectedChild.dependentsComplete, true)

      // This summary has no mention or hierarchy link: only child #43's outgoing edge reveals it.
      const summary = { url: 'https://github.com/Acme/Books/issues/100', title: 'Summarize catalog work', state: 'OPEN' }
      childDetail.data.repository.issue.blocking = connection([summary])
      childDetail.data.repository.issue.issueDependenciesSummary = { blockedBy: 0, totalBlockedBy: 0, blocking: 1, totalBlocking: 1 }
      const outgoing = await call(childDetail, 0, child.url)
      assert.deepEqual(outgoing.mentionedIssues, [])
      assert.deepEqual(outgoing.children, [])
      assert.equal(outgoing.parent, null)
      assert.deepEqual(outgoing.dependents, [summary])
      assert.equal(outgoing.dependentsComplete, true)
      assert.deepEqual(outgoing.blockers, [])
      assert.equal(outgoing.blockersComplete, true)
      assert.equal(outgoing.dependencies, 'clear')

      const closedSummary = { ...summary, state: 'CLOSED' }
      childDetail.data.repository.issue.blocking = connection([closedSummary])
      childDetail.data.repository.issue.issueDependenciesSummary = { blockedBy: 0, totalBlockedBy: 0, blocking: 0, totalBlocking: 1 }
      const outgoingClosed = await call(childDetail, 0, child.url)
      assert.deepEqual(outgoingClosed.dependents, [closedSummary])
      assert.equal(outgoingClosed.dependentsComplete, true)
      assert.equal(outgoingClosed.dependencies, 'clear')

      childDetail.data.repository.issue.blocking = connection([summary])
      childDetail.data.repository.issue.issueDependenciesSummary = { blockedBy: 0, totalBlockedBy: 0, blocking: 2, totalBlocking: 2 }
      const staleOutgoing = await call(childDetail, 0, child.url)
      assert.deepEqual(staleOutgoing.dependents, [summary])
      assert.equal(staleOutgoing.dependentsComplete, false)
      assert.equal(staleOutgoing.dependencies, 'clear')

      childDetail.data.repository.issue.issueDependenciesSummary = { blockedBy: 0, totalBlockedBy: 0, blocking: 0, totalBlocking: 1 }
      const staleOpenCount = await call(childDetail, 0, child.url)
      assert.deepEqual(staleOpenCount.dependents, [summary])
      assert.equal(staleOpenCount.dependentsComplete, false)
      assert.equal(staleOpenCount.dependencies, 'clear')

      childDetail.data.repository.issue.issueDependenciesSummary = { blockedBy: 0, totalBlockedBy: 0, blocking: 2, totalBlocking: 2 }
      childDetail.data.repository.issue.blocking = { nodes: [summary], totalCount: 2, pageInfo: { hasNextPage: true } }
      const partialOutgoing = await call(childDetail, 0, child.url)
      assert.deepEqual(partialOutgoing.dependents, [summary])
      assert.equal(partialOutgoing.dependentsComplete, false)
      assert.deepEqual(partialOutgoing.blockers, [])
      assert.equal(partialOutgoing.blockersComplete, true)
      assert.equal(partialOutgoing.dependencies, 'clear')

      childDetail.data.repository.issue.blocking = null
      childDetail.errors = [{ message: 'Cannot read dependents', path: ['repository', 'issue', 'blocking'] }]
      const hiddenOutgoing = await call(childDetail, 1, child.url)
      assert.equal(hiddenOutgoing.dependents, null)
      assert.equal(hiddenOutgoing.dependentsComplete, false)
      assert.deepEqual(hiddenOutgoing.issue, outgoing.issue)
      assert.deepEqual(hiddenOutgoing.blockers, [])
      assert.equal(hiddenOutgoing.blockersComplete, true)
      assert.equal(hiddenOutgoing.dependencies, 'clear')

      delete childDetail.errors
      childDetail.data.repository.issue.blocking = connection([summary])
      childDetail.data.repository.issue.issueDependenciesSummary = { blockedBy: 0, totalBlockedBy: 0, blocking: 1, totalBlocking: 1 }
      const outgoingRestored = await call(childDetail, 0, child.url)
      assert.deepEqual(outgoingRestored.dependents, [summary])
      assert.equal(outgoingRestored.dependentsComplete, true)
      assert.deepEqual(outgoingRestored.blockers, [])
      assert.equal(outgoingRestored.blockersComplete, true)
      assert.equal(outgoingRestored.dependencies, 'clear')

      childDetail.data.repository.issue.issueDependenciesSummary = { blockedBy: 1, totalBlockedBy: 1, blocking: 1, totalBlocking: 1 }
      childDetail.data.repository.issue.blockedBy = connection([blocker])
      const outgoingWithBlocker = await call(childDetail, 0, child.url)
      assert.deepEqual(outgoingWithBlocker.dependents, [summary])
      assert.equal(outgoingWithBlocker.dependentsComplete, true)
      assert.deepEqual(outgoingWithBlocker.blockers, [blocker])
      assert.equal(outgoingWithBlocker.blockersComplete, true)
      assert.equal(outgoingWithBlocker.dependencies, 'blocked')

      const crossRepoDetail = inspectionFixture()
      crossRepoDetail.data.repository.nameWithOwner = 'Other/Library'
      crossRepoDetail.data.repository.issue = { ...crossRepoDetail.data.repository.issue, ...crossRepoChild, number: 7, body: 'Import completed.' }
      crossRepoDetail.data.repository.issue.subIssuesSummary = { total: 1 }
      crossRepoDetail.data.repository.issue.subIssues = { nodes: [], totalCount: 1, pageInfo: { hasNextPage: true } }
      const inspectedCrossRepoChild = await call(crossRepoDetail, 0, crossRepoChild.url)
      assert.equal(inspectedCrossRepoChild.repo, 'Other/Library')
      assert.equal(inspectedCrossRepoChild.number, 7)
      assert.deepEqual(inspectedCrossRepoChild.issue, { ...crossRepoChild, body: 'Import completed.', updatedAt: crossRepoDetail.data.repository.issue.updatedAt })
      assert.deepEqual(inspectedCrossRepoChild.children, [])
      assert.equal(inspectedCrossRepoChild.childCount, 1)
      assert.equal(inspectedCrossRepoChild.childrenComplete, false)
      assert.ok(inspectedCrossRepoChild.limits.some(limit => /subIssues.*incomplete/i.test(limit)))

      const incompleteChildren = inspectionFixture()
      incompleteChildren.data.repository.issue.subIssuesSummary = { total: 2 }
      incompleteChildren.data.repository.issue.subIssues = { nodes: [child], totalCount: 2, pageInfo: { hasNextPage: true } }
      const incomplete = await call(incompleteChildren)
      assert.deepEqual(incomplete.children, [child])
      assert.equal(incomplete.childrenComplete, false)
      assert.ok(incomplete.limits.some(limit => /subIssues.*incomplete/i.test(limit)))
      incompleteChildren.data.repository.issue.subIssues = connection([child])
      const mismatch = await call(incompleteChildren)
      assert.deepEqual(mismatch.children, [child])
      assert.equal(mismatch.childCount, 2)
      assert.equal(mismatch.childrenComplete, false)
      assert.ok(mismatch.limits.some(limit => /subIssues/i.test(limit)))

      const unreadableChildren = inspectionFixture()
      unreadableChildren.data.repository.issue.subIssuesSummary = { total: 2 }
      unreadableChildren.data.repository.issue.subIssues = null
      unreadableChildren.errors = [{ message: 'Cannot read children', path: ['repository', 'issue', 'subIssues'] }]
      const unreadable = await call(unreadableChildren, 1)
      assert.equal(unreadable.childCount, 2)
      assert.equal(unreadable.children, null)
      assert.equal(unreadable.childrenComplete, false)
      assert.ok(unreadable.limits.some(limit => /subIssues.*unreadable/i.test(limit)))
      const childrenRestored = await call(parent)
      assert.deepEqual(childrenRestored.children, [child, crossRepoChild])
      assert.equal(childrenRestored.childrenComplete, true)
      assert.deepEqual(childrenRestored.limits, [])

      const hiddenParent = inspectionFixture()
      hiddenParent.errors = [{ message: 'Cannot read parent', path: ['repository', 'issue', 'parent'] }]
      const uncertain = await call(hiddenParent, 1)
      assert.equal(uncertain.parent, null)
      assert.equal(uncertain.parentKnown, false)
      assert.equal(first.parentKnown, true)

      const pr = {
        url: 'https://github.com/Acme/Books/pull/55', title: 'Catalog changes', state: 'OPEN', isDraft: true,
        headRefName: 'feature/catalog', headRefOid: 'a'.repeat(40), baseRefName: 'main', mergedAt: null, mergeCommit: null,
      }
      const draft = inspectionFixture()
      draft.data.repository.issue.closedByPullRequestsReferences = connection([pr])
      draft.data.repository.issue.timelineItems = connection([{ source: { __typename: 'PullRequest', ...pr } }])
      const draftResult = await call(draft)
      assert.deepEqual(draftResult.linkedPRs, [pr])
      assert.deepEqual(draftResult.mentionedPRs, [])
      const merged = inspectionFixture()
      const mergedPR = { ...pr, state: 'MERGED', isDraft: false, mergedAt: '2026-02-01T00:00:00Z', mergeCommit: { oid: 'b'.repeat(40) } }
      merged.data.repository.issue.state = 'CLOSED'
      merged.data.repository.issue.closedByPullRequestsReferences = connection([mergedPR])
      const m = await call(merged)
      assert.equal(m.issue.state, 'CLOSED')
      assert.deepEqual(m.linkedPRs, [mergedPR])

      const mentioned = inspectionFixture()
      mentioned.data.repository.issue.timelineItems = connection([{ source: { __typename: 'PullRequest', ...pr } }])
      const a = await call(mentioned)
      assert.deepEqual(a.linkedPRs, [])
      assert.deepEqual(a.mentionedPRs.map(p => [p.url, p.headRefOid]), [[pr.url, pr.headRefOid]])

      const truncated = inspectionFixture()
      truncated.data.repository.issue.blockedBy = { nodes: [], totalCount: 1, pageInfo: { hasNextPage: true } }
      truncated.data.repository.issue.issueDependenciesSummary = { blockedBy: 0, totalBlockedBy: 1, blocking: 0, totalBlocking: 0 }
      truncated.data.repository.issue.comments = { nodes: [], totalCount: 1, pageInfo: { hasNextPage: true } }
      const t = await call(truncated)
      assert.equal(t.dependencies, 'unknown')
      assert.ok(t.limits.some(limit => /blockedBy/i.test(limit)))
      assert.ok(t.limits.some(limit => /comments/i.test(limit)))
      truncated.data.repository.issue.issueDependenciesSummary = { blockedBy: 1, totalBlockedBy: 1, blocking: 0, totalBlocking: 0 }
      const summaryBlocked = await call(truncated)
      assert.equal(summaryBlocked.dependencies, 'blocked')
      assert.ok(summaryBlocked.limits.some(limit => /blockedBy/i.test(limit)))
      truncated.data.repository.issue.blockedBy = { nodes: [blocker], totalCount: 2, pageInfo: { hasNextPage: true } }
      const knownBlocked = await call(truncated)
      assert.equal(knownBlocked.dependencies, 'blocked')
      assert.deepEqual(knownBlocked.blockers, [blocker])
      assert.equal(knownBlocked.blockersComplete, false)
      assert.ok(knownBlocked.limits.some(limit => /blockedBy/i.test(limit)))
      const completeBlocked = inspectionFixture()
      completeBlocked.data.repository.issue.blockedBy = connection([blocker])
      completeBlocked.data.repository.issue.issueDependenciesSummary = { blockedBy: 1, totalBlockedBy: 1, blocking: 0, totalBlocking: 0 }
      const blockedRestored = await call(completeBlocked)
      assert.equal(blockedRestored.dependencies, 'blocked')
      assert.deepEqual(blockedRestored.blockers, [blocker])
      assert.equal(blockedRestored.blockersComplete, true)
      assert.deepEqual(blockedRestored.limits, [])
      const unclear = inspectionFixture()
      unclear.data.repository.issue.labels = connection([{ name: 'size:S' }, { name: 'size:L' }])
      assert.equal((await call(unclear)).size, null)
      unclear.data.repository.issue.labels = connection([{ name: 'enhancement' }])
      assert.equal((await call(unclear)).size, null)

      const wrongRepo = inspectionFixture()
      wrongRepo.data.repository.nameWithOwner = 'Other/Books'
      await assert.rejects(call(wrongRepo))
      const wrongIssue = inspectionFixture()
      wrongIssue.data.repository.issue.number = 43
      await assert.rejects(call(wrongIssue))
      const wrongUrl = inspectionFixture()
      wrongUrl.data.repository.issue.url = 'https://github.com/Other/Books/issues/42'
      await assert.rejects(call(wrongUrl))
      await assert.rejects(call({ data: null }))

      assert.deepEqual(readdirSync(ctx.cwd), ['sentinel'])
      assert.equal(readFileSync(ctx.cwd + '/sentinel', 'utf8'), 'unchanged')
      const tokens = readFileSync(${JSON.stringify(calls)}, 'utf8').split('\\0').filter(Boolean)
      const invocations = []
      for (const token of tokens) {
        if (token === '---') invocations.push([])
        else invocations.at(-1).push(token)
      }
      assert.equal(invocations.length, callCount)
      for (const args of invocations) {
        assert.deepEqual(args.slice(0, 2), ['api', 'graphql'])
        assert.ok(args.includes('--hostname') && args.includes('github.com'))
        assert.ok(
          (args.includes('owner=Acme') && args.includes('name=Books') && (args.includes('number=42') || args.includes('number=43'))) ||
          (args.includes('owner=Other') && args.includes('name=Library') && args.includes('number=7')),
        )
        const query = args.find(arg => arg.startsWith('query='))
        assert.ok(query)
        assert.doesNotMatch(query, /\\bmutation\\b/i)
      }
    `,
      ],
      {
        cwd,
        encoding: 'utf8',
        env: {
          ...process.env,
          PATH: `${bin}${delimiter}${process.env.PATH ?? ''}`,
          INSPECTION_RESPONSE: response,
          INSPECTION_STATUS: status,
          INSPECTION_CALLS: calls,
        },
        timeout: 30000,
      },
    )
    expect(result.status, result.error?.message ?? result.stderr).toBe(0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
