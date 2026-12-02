import { expect, it, vi } from 'vitest'
import type { Gh } from '../../adapters/github/types.ts'
import { readSim, writeSim } from '../../testing/sandbox/sandbox-repository.ts'
import { acceptedDigest, branch, invoke, pr, repository, seedLandingChecks, world } from './feature-cli.fixture.ts'

const checkWait = 'GraphQL: Required status check "review" is expected. (mergePullRequest)'
const baseDenial = 'GraphQL: Base branch was modified. Review and try the merge again. (mergePullRequest)'
const draftDenial = 'GraphQL: Pull Request is still a draft (mergePullRequest)'
const internalError = 'GraphQL: Something went wrong while executing your query. (mergePullRequest)'
const nativePolicy = `X Pull request ${repository}#${pr} is not mergeable: the base branch policy prohibits the merge.`
const nativeAuto = 'To have the pull request merged after all the requirements have been met, add the `--auto` flag.'
const nativeAdmin = 'To use administrator privileges to immediately merge the pull request, add the `--admin` flag.'
const nativePolicyBlock = `${nativePolicy}\n${nativeAuto}\n${nativeAdmin}\n`

function processFailure(stderr: string, command = 'gh pr merge', signal: string | null = null) {
  return Object.assign(new Error(`Command failed: ${command}\n${stderr}`), { code: signal ? null : 1, signal, stderr })
}

const cases: {
  name: string
  server: 'merges' | 'denies' | 'open'
  failure?: Error
  readback?: 'unavailable' | Record<string, unknown>
  status: 'merged' | 'refused' | 'waiting' | 'uncertain'
}[] = [
  { name: 'acknowledged merge', server: 'merges', status: 'merged' },
  { name: 'lost reply after merge', server: 'merges', failure: new Error('connection reset'), status: 'merged' },
  { name: 'denial text but merge is proven', server: 'merges', failure: processFailure(baseDenial), status: 'merged' },
  { name: 'lost reply while still open', server: 'open', failure: new Error('connection reset'), status: 'uncertain' },
  { name: 'acknowledgement while still open', server: 'open', status: 'uncertain' },
  {
    name: 'check words in the command echo',
    server: 'open',
    failure: processFailure('connection reset', 'gh pr merge checks pending'),
    status: 'uncertain',
  },
  {
    name: 'ambiguous stderr with a check message',
    server: 'open',
    failure: processFailure(`${checkWait}\nconnection reset`),
    status: 'uncertain',
  },
  {
    name: 'killed process with a check message',
    server: 'open',
    failure: processFailure(checkWait, 'gh pr merge', 'SIGTERM'),
    status: 'uncertain',
  },
  { name: 'explicit server check wait', server: 'denies', status: 'waiting' },
  { name: 'explicit server merge denial', server: 'open', failure: processFailure(baseDenial), status: 'refused' },
  { name: 'confirmed draft denial', server: 'open', failure: processFailure(draftDenial), status: 'refused' },
  {
    name: 'confirmed head modification denial',
    server: 'open',
    failure: processFailure('GraphQL: Head branch was modified. Review and try the merge again. (mergePullRequest)'),
    status: 'refused',
  },
  {
    name: 'confirmed integration access denial',
    server: 'open',
    failure: processFailure('GraphQL: Resource not accessible by integration (mergePullRequest)'),
    status: 'refused',
  },
  {
    name: 'confirmed not-mergeable wait',
    server: 'open',
    failure: processFailure('GraphQL: Pull Request is not mergeable (mergePullRequest)'),
    status: 'waiting',
  },
  {
    name: 'confirmed not-mergeable wait with lowercase and final period',
    server: 'open',
    failure: processFailure('GraphQL: Pull request is not mergeable. (mergePullRequest)'),
    status: 'waiting',
  },
  {
    name: 'unfamiliar GraphQL mutation error',
    server: 'open',
    failure: processFailure(internalError),
    status: 'uncertain',
  },
  {
    name: 'draft denial mixed with an internal error',
    server: 'open',
    failure: processFailure(`${draftDenial}\n${internalError}`),
    status: 'uncertain',
  },
  {
    name: 'draft denial with a mismatched PR on readback',
    server: 'open',
    failure: processFailure(draftDenial),
    readback: { number: pr + 1 },
    status: 'uncertain',
  },
  {
    name: 'native gh branch policy wait',
    server: 'open',
    failure: processFailure(nativePolicyBlock),
    status: 'waiting',
  },
  {
    name: 'native gh colored branch policy wait',
    server: 'open',
    failure: processFailure(nativePolicyBlock.replace('X ', '\u001b[0;31mX\u001b[0m ')),
    status: 'waiting',
  },
  {
    name: 'native gh outdated head refusal',
    server: 'open',
    failure: processFailure(
      nativePolicyBlock.replace(
        'the base branch policy prohibits the merge.',
        'the head branch is not up to date with the base branch.',
      ),
    ),
    status: 'refused',
  },
  {
    name: 'native gh conflict refusal',
    server: 'open',
    failure: processFailure(
      `X Pull request ${repository}#${pr} is not mergeable: the merge commit cannot be cleanly created.\n${nativeAuto}\n`,
    ),
    status: 'refused',
  },
  {
    name: 'native gh wait belongs to the wrong PR',
    server: 'open',
    failure: processFailure(nativePolicyBlock.replace(`#${pr} `, `#${pr + 1} `)),
    status: 'uncertain',
  },
  {
    name: 'native gh wait belongs to the wrong repository',
    server: 'open',
    failure: processFailure(nativePolicyBlock.replace(repository, 'acme/other')),
    status: 'uncertain',
  },
  {
    name: 'native gh policy line lacks the native period',
    server: 'open',
    failure: processFailure(`${nativePolicy.slice(0, -1)}\n${nativeAuto}\n${nativeAdmin}`),
    status: 'uncertain',
  },
  {
    name: 'native gh policy line followed by a network error',
    server: 'open',
    failure: processFailure(`${nativePolicy}\nconnection reset`),
    status: 'uncertain',
  },
  {
    name: 'native gh policy block also contains a command echo',
    server: 'open',
    failure: processFailure(`${nativePolicyBlock}gh pr merge ${pr}`),
    status: 'uncertain',
  },
  {
    name: 'native gh wait from an interrupted process',
    server: 'open',
    failure: processFailure(nativePolicyBlock, 'gh pr merge', 'SIGTERM'),
    status: 'uncertain',
  },
  {
    name: 'native gh wait with a retargeted PR on readback',
    server: 'open',
    failure: processFailure(nativePolicyBlock),
    readback: { baseRefName: 'staging' },
    status: 'uncertain',
  },
  { name: 'denial with unreadable PR', server: 'denies', readback: 'unavailable', status: 'uncertain' },
  { name: 'acknowledged merge with unreadable PR', server: 'merges', readback: 'unavailable', status: 'uncertain' },
  { name: 'merge on wrong PR', server: 'merges', readback: { number: pr + 1 }, status: 'uncertain' },
  { name: 'merge of wrong head', server: 'merges', readback: { headRefOid: 'a'.repeat(40) }, status: 'uncertain' },
  { name: 'merge into wrong base', server: 'merges', readback: { baseRefName: 'staging' }, status: 'uncertain' },
  {
    name: 'merge from wrong branch',
    server: 'merges',
    readback: { headRefName: 'feat/43-other' },
    status: 'uncertain',
  },
]

it.each(cases)('reconciles one land attempt: $name', async ({ server, failure, readback, status }) => {
  const f = world(true)
  seedLandingChecks(f.box, 'main', f.tip, 17)
  if (server === 'denies') {
    writeSim(f.box, (state) => {
      state.checks[f.tip] = state.checks[f.tip]?.filter((check) => check.name !== 'review') ?? []
    })
  }
  const submissions: string[][] = []
  const observed: string[][] = []
  const submit: Gh = async (cwd, args) => {
    submissions.push(args)
    const response = server === 'open' ? '' : await f.gh(cwd, args)
    if (failure) throw failure
    return response
  }
  const gh: Gh = async (cwd, args) => {
    if (args[0] === 'pr' && args[1] === 'merge') return submit(cwd, args)
    if (submissions.length === 0) return f.gh(cwd, args)
    observed.push(args)
    if (readback === 'unavailable') throw new Error('cannot read pull request')
    const response = await f.gh(cwd, args)
    return readback ? JSON.stringify({ ...JSON.parse(response), ...readback }) : response
  }

  const stderr = vi.spyOn(console, 'error').mockImplementation(() => {})
  try {
    const reply = await invoke(f, 'land', ['--pr', String(pr), '--head', f.tip, '--spec', acceptedDigest(f)], { gh })
    expect(reply).toMatchObject({
      code: status === 'merged' ? 0 : 1,
      status,
      repository,
      issue: 42,
      pr,
      head: f.tip,
      branch,
      base: 'main',
      url: `https://github.com/${repository}/pull/${pr}`,
    })
    const native = readSim(f.box).prs[String(pr)]
    if (server === 'merges') {
      const commit = f.bare('rev-parse', 'main')
      expect(native).toMatchObject({ state: 'MERGED', mergeCommit: { oid: commit } })
      expect(f.bare('rev-parse', 'main^2')).toBe(f.tip)
      if (status === 'merged') expect(reply.mergeCommit).toBe(commit)
    } else {
      expect(native).toMatchObject({ state: 'OPEN', mergeCommit: null })
      expect(f.bare('rev-parse', 'main')).toBe(f.base)
    }
    if (status !== 'merged') expect(reply.reason).toBe(status === 'uncertain' ? 'merge-unconfirmed' : 'merge-refused')
    expect(submissions).toEqual([
      ['pr', 'merge', String(pr), '--repo', repository, '--merge', '--match-head-commit', f.tip],
    ])
    expect(observed.map((args) => args.slice(0, 5))).toEqual([['pr', 'view', String(pr), '--repo', repository]])
  } finally {
    stderr.mockRestore()
  }
})
