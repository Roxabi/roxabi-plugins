import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  applyApprovedPlan,
  buildPlan,
  canonicalPlan,
  classifyVocabulary,
  contractAction,
  contractFile,
  contractReader,
  type InitDeps,
  initIssues,
  parseContractLabels,
  planDigest,
  readContractFile,
  relabelTargetsOutside,
  repoToplevel,
  secondPassIsNoop,
} from '../lib/init'

/** Preview is default; mutate only with digest + operator reply. */
async function approvedInit(args: string[], deps: InitDeps) {
  const repoFlag = args.includes('--repo') ? args[args.indexOf('--repo') + 1] : deps.cwdRepo
  const { plan, contractText } = await buildPlan(repoFlag, deps.cwdRepo, deps)
  const digest = planDigest(plan, contractText)
  return initIssues([...args, '--approve', digest, '--operator-approval', 'operator yes'], deps)
}

const CANONICAL = [
  'size:S',
  'size:M',
  'size:L',
  'size:XL',
  'P0-critical',
  'P1-high',
  'P2-medium',
  'P3-low',
  'reviewed',
  'epic',
]

describe('init', () => {
  it('reports the label discovery failure before the issue discovery failure', async () => {
    const deps = {
      listLabelNames: async () => {
        throw new Error('labels down')
      },
      listIssueLabelSets: async () => {
        throw new Error('issues down')
      },
      readContract: () => null,
    }
    await expect(buildPlan('Acme/app', 'Acme/app', deps)).rejects.toThrow('labels down')
  })

  it('uses the canonical tier colors when no tracker contract exists', async () => {
    const { plan } = await buildPlan('Acme/app', 'Acme/app', {
      listLabelNames: async () => [],
      listIssueLabelSets: async () => [],
      readContract: () => null,
    })
    expect(plan.labelColors).toMatchObject({
      'size:S': 'bfd4f2',
      'size:M': 'fbca04',
      'size:L': 'd93f0b',
      'size:XL': 'b60205',
    })
  })

  it('dry-run lists the plan and calls no writer', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {})
    const writes = { ensure: 0, update: 0, contract: 0 }
    const plan = await initIssues(['--dry-run', '--repo', 'go-silex/extern-client-metalyde'], {
      cwdRepo: 'Roxabi/roxabi-plugins',
      listLabelNames: async () => ['bug', 'size: XS'],
      listIssueLabelSets: async () => [{ number: 12, labels: ['size: M', 'ready-for-agent'], body: 'Blocked by: #4' }],
      ensureLabel: async () => {
        writes.ensure += 1
        return 'created'
      },
      updateLabels: async () => {
        writes.update += 1
      },
      readContract: () => null,
      writeContract: () => {
        writes.contract += 1
      },
    })
    expect(writes).toEqual({ ensure: 0, update: 0, contract: 0 })
    expect(plan.repo).toBe('go-silex/extern-client-metalyde')
    expect(plan.createLabels).toEqual([])
    expect(plan.createLabels).not.toContain('epic')
    expect(plan.createLabels).not.toContain('reviewed')
    expect(plan.vocabulary).toBe('none')
    expect(plan.relabels).toEqual([{ number: 12, add: ['size:M'], remove: ['size: M', 'ready-for-agent'] }])
    expect(plan.proseBlockedBy).toEqual([12])
    expect(plan.contract).toBe('skip-other-repo')
    expect(plan.refused.join('\n')).toContain('refusing without an explicit vocabulary')
    vi.restoreAllMocks()
  })

  describe('org issue types (#626)', () => {
    const writes = { ensure: 0, update: 0, contract: 0 }
    const orgCalls: string[] = []

    function depsWithOrg(listOrgIssueTypeNames: InitDeps['listOrgIssueTypeNames']): InitDeps {
      return {
        cwdRepo: 'Acme/app',
        listLabelNames: async () => ['bug'],
        listIssueLabelSets: async () => [],
        listOrgIssueTypeNames,
        ensureLabel: async () => {
          writes.ensure += 1
          return 'created'
        },
        updateLabels: async () => {
          writes.update += 1
        },
        readContract: () => null,
        writeContract: () => {
          writes.contract += 1
        },
      }
    }

    function captureLog(): string[] {
      const lines: string[] = []
      vi.spyOn(console, 'log').mockImplementation((line) => {
        lines.push(String(line))
      })
      return lines
    }

    afterEach(() => {
      writes.ensure = 0
      writes.update = 0
      writes.contract = 0
      orgCalls.length = 0
      vi.restoreAllMocks()
    })

    it('dry-run names the canonical types the org lacks and calls no writer', async () => {
      const lines = captureLog()
      await initIssues(
        ['--dry-run', '--repo', 'Acme/app'],
        depsWithOrg(async (org) => {
          orgCalls.push(org)
          return ['Task', 'Bug', 'Feature', 'FEAT']
        }),
      )
      expect(orgCalls).toEqual(['Acme'])
      expect(lines).toContain('missing org issue types (9): fix, docs, test, chore, ci, perf, refactor, epic, research')
      expect(writes).toEqual({ ensure: 0, update: 0, contract: 0 })
    })

    it('dry-run reports no missing types when the org carries them all, case-insensitively', async () => {
      const lines = captureLog()
      await initIssues(
        ['--dry-run', '--repo', 'Acme/app'],
        depsWithOrg(async () => ['feat', 'FIX', 'docs', 'test', 'chore', 'ci', 'perf', 'refactor', 'epic', 'research']),
      )
      expect(lines).toContain('missing org issue types: (none)')
    })

    it('a missing org type does not refuse label adoption', async () => {
      captureLog()
      const plan = await initIssues(
        ['--dry-run', '--repo', 'Acme/app'],
        depsWithOrg(async () => ['Task']),
      )
      expect(plan.refused).toEqual([])
    })

    it('an unreachable org is reported, not fatal', async () => {
      const lines = captureLog()
      const plan = await initIssues(
        ['--dry-run', '--repo', 'Acme/app'],
        depsWithOrg(async () => {
          throw new Error('org down')
        }),
      )
      expect(lines).toContain('org issue types: unavailable (org down)')
      expect(plan.refused).toEqual([])
      expect(writes).toEqual({ ensure: 0, update: 0, contract: 0 })
    })

    it('the default preview does not query the org', async () => {
      captureLog()
      await initIssues(
        ['--repo', 'Acme/app'],
        depsWithOrg(async (org) => {
          orgCalls.push(org)
          return []
        }),
      )
      expect(orgCalls).toEqual([])
    })
  })

  it('refuses digest-only, wrong-digest, and digest-as-operator-approval before writers', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {})
    const writes = { ensure: 0, update: 0, contract: 0 }
    const deps: InitDeps = {
      cwdRepo: 'Acme/app',
      listLabelNames: async () => ['bug'],
      listIssueLabelSets: async () => [],
      ensureLabel: async () => {
        writes.ensure += 1
        return 'created'
      },
      updateLabels: async () => {
        writes.update += 1
      },
      readContract: () => null,
      writeContract: () => {
        writes.contract += 1
      },
    }
    const { plan, contractText } = await buildPlan('Acme/app', 'Acme/app', deps)
    const digest = planDigest(plan, contractText)
    await expect(initIssues(['--repo', 'Acme/app', '--approve', digest], deps)).rejects.toThrow(
      'explicit operator approval is required',
    )
    await expect(
      initIssues(['--repo', 'Acme/app', '--approve', '0'.repeat(64), '--operator-approval', 'ship it'], deps),
    ).rejects.toThrow('approval digest does not match the preview')
    await expect(
      initIssues(['--repo', 'Acme/app', '--approve', digest, '--operator-approval', digest], deps),
    ).rejects.toThrow('explicit operator approval is required')
    await expect(
      initIssues(['--repo', 'Acme/app', '--approve', digest, '--operator-approval', `${digest}\n`], deps),
    ).rejects.toThrow('explicit operator approval is required')
    await expect(
      initIssues(['--repo', 'Acme/app', '--approve', digest, '--operator-approval', ` ${digest} `], deps),
    ).rejects.toThrow('explicit operator approval is required')
    await expect(
      initIssues(['--repo', 'Acme/app', '--approve', digest, '--operator-approval', `${digest}\u200B`], deps),
    ).rejects.toThrow('explicit operator approval is required')
    await expect(
      initIssues(['--repo', 'Acme/app', '--approve', digest, '--operator-approval', `\u200C${digest}`], deps),
    ).rejects.toThrow('explicit operator approval is required')
    expect(writes).toEqual({ ensure: 0, update: 0, contract: 0 })
    vi.restoreAllMocks()
  })

  it('preview without approval writes nothing', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {})
    const writes = { ensure: 0, update: 0, contract: 0 }
    const plan = await initIssues(['--repo', 'Acme/app'], {
      cwdRepo: 'Acme/app',
      listLabelNames: async () => ['bug'],
      listIssueLabelSets: async () => [{ number: 3, labels: ['priority: low'], body: '' }],
      ensureLabel: async () => {
        writes.ensure += 1
        return 'created'
      },
      updateLabels: async () => {
        writes.update += 1
      },
      readContract: () => null,
      writeContract: () => {
        writes.contract += 1
      },
    })
    expect(writes).toEqual({ ensure: 0, update: 0, contract: 0 })
    expect(plan.contract).toBe('write')
    vi.restoreAllMocks()
  })

  it('a real run writes through the adapter, and the second run writes nothing', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {})
    const labels = ['bug']
    const issues = [{ number: 3, labels: ['priority: low'], body: '' }]
    let contract: string | null = null
    const writes = { ensure: 0, update: 0 }
    const deps = {
      cwdRepo: 'Acme/app',
      listLabelNames: async () => [...labels],
      listIssueLabelSets: async () => issues.map((issue) => ({ ...issue, labels: [...issue.labels] })),
      ensureLabel: async (name: string) => {
        writes.ensure += 1
        labels.push(name)
        return 'created' as const
      },
      updateLabels: async (number: number, add: string[], remove: string[]) => {
        writes.update += 1
        const issue = issues.find((row) => row.number === number)
        if (!issue) throw new Error(`missing ${number}`)
        const drop = new Set(remove)
        issue.labels = [...issue.labels.filter((label) => !drop.has(label)), ...add]
      },
      readContract: () => contract,
      writeContract: (text: string) => {
        contract = text
      },
    }
    const first = await approvedInit(['--repo', 'Acme/app'], deps)
    expect(writes.ensure).toBe(CANONICAL.length)
    expect(writes.update).toBe(1)
    expect(contract).toContain('Acme/app')
    expect(first.contract).toBe('write')

    writes.ensure = 0
    writes.update = 0
    const second = await approvedInit(['--repo', 'Acme/app'], deps)
    expect(writes).toEqual({ ensure: 0, update: 0 })
    expect(second.relabels).toEqual([])
    expect(second.createLabels).toEqual([])
    expect(second.contract).toBe('unchanged')
    vi.restoreAllMocks()
  })
})

describe('approved tracker plan', () => {
  it('canonicalizes mutations and refuses before every writer', async () => {
    const writes = { ensure: 0, relabel: 0, contract: 0 }
    const plan = {
      repo: 'Acme/app',
      createLabels: ['P1-high', 'size:S'],
      labelColors: { 'size:S': 'one', 'P1-high': 'two' },
      relabels: [{ number: 8, add: ['size:S'], remove: ['size: XS'] }],
      proseBlockedBy: [],
      contract: 'write' as const,
      vocabulary: 'canonical' as const,
      refused: [],
    }
    expect(canonicalPlan(plan, 'contract')).toContain('"contractTextSha256"')
    await applyApprovedPlan(plan, 'contract', {
      cwdRepo: 'Acme/app',
      listLabelNames: async () => [],
      listIssueLabelSets: async () => [],
      readContract: () => null,
      ensureLabel: async () => {
        writes.ensure++
        return 'created'
      },
      updateLabels: async () => {
        writes.relabel++
      },
      writeContract: () => {
        writes.contract++
      },
    })
    expect(writes).toEqual({ ensure: 2, relabel: 1, contract: 1 })

    await expect(
      applyApprovedPlan({ ...plan, refused: ['vocabulary unknown'] }, 'contract', {
        cwdRepo: 'Acme/app',
        listLabelNames: async () => [],
        listIssueLabelSets: async () => [],
        readContract: () => null,
        ensureLabel: async () => {
          writes.ensure++
          return 'created'
        },
        updateLabels: async () => {
          writes.relabel++
        },
        writeContract: () => {
          writes.contract++
        },
      }),
    ).rejects.toThrow('vocabulary unknown')
    expect(writes).toEqual({ ensure: 2, relabel: 1, contract: 1 })
  })
})

const KIT_CONTRACT = `# Issue tracker: GitHub

\`reviewed\` and \`epic\` are merge-gate labels, not triage.

| Label | τ | What it costs |
|---|---|---|
| \`size:S\` | S | No matrix |

| Role | Label | Colour |
|---|---|---|
| Size / tier | \`size:S\` | \`bfd4f2\` |
| Size / tier | \`size:M\` | \`fbca04\` |
| Size / tier | \`size:L\` | \`d93f0b\` |
| Priority | \`P0-critical\` | \`b60205\` |
| Priority | \`P1-high\` | \`d93f0b\` |
| Priority | \`P2-medium\` | \`fbca04\` |
| Priority | \`P3-low\` | \`0e8a16\` |
`

const KIT_LABELS = [
  { name: 'size:S', color: 'bfd4f2' },
  { name: 'size:M', color: 'fbca04' },
  { name: 'size:L', color: 'd93f0b' },
  { name: 'P0-critical', color: 'b60205' },
  { name: 'P1-high', color: 'd93f0b' },
  { name: 'P2-medium', color: 'fbca04' },
  { name: 'P3-low', color: '0e8a16' },
]

describe('contractAction', () => {
  it('writes when the contract is absent', () => {
    expect(contractAction('Acme/app', 'Acme/app', null, 'rendered')).toBe('write')
  })

  it('leaves a byte-identical template unchanged', () => {
    expect(contractAction('Acme/app', 'Acme/app', 'rendered', 'rendered')).toBe('unchanged')
  })

  it('keeps an authored contract that differs from the template', () => {
    expect(contractAction('Acme/app', 'Acme/app', KIT_CONTRACT, 'rendered')).toBe('keep-existing')
  })
})

describe('parseContractLabels', () => {
  it('reads the kit Label | Colour table and ignores prose epic/reviewed', () => {
    expect(parseContractLabels(KIT_CONTRACT)).toEqual(KIT_LABELS)
  })

  it('reads the template bullet list as canonical names only', () => {
    const template =
      '## Labels in use\n\n- `size:S`\n- `size:M`\n- `size:L`\n- `size:XL`\n- `bug`\n- `wontfix`\n- `epic`\n'
    expect(parseContractLabels(template)).toEqual([
      { name: 'size:S', color: 'bfd4f2' },
      { name: 'size:M', color: 'fbca04' },
      { name: 'size:L', color: 'd93f0b' },
      { name: 'size:XL', color: 'b60205' },
      { name: 'epic', color: 'ededed' },
    ])
  })
})

describe('init keeps an authored contract', () => {
  it('creates canonical targets before relabelling a repository with an old tier contract', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {})
    const ensured: { name: string; color?: string }[] = []
    const updated: unknown[] = []
    const contract =
      '| Label | Colour |\n|---|---|\n| `size:S` | `bfd4f2` |\n| `size:F-lite` | `fbca04` |\n| `size:F-full` | `d93f0b` |\n'
    const plan = await approvedInit(['--repo', 'Acme/app'], {
      cwdRepo: 'Acme/app',
      listLabelNames: async () => ['size:S', 'size:F-lite', 'size:F-full'],
      listIssueLabelSets: async () => [
        { number: 1, labels: ['size:F-lite'], body: '' },
        { number: 2, labels: ['size:F-full'], body: '' },
      ],
      ensureLabel: async (name, _repo, color) => {
        ensured.push({ name, color })
        return 'created'
      },
      updateLabels: async (...args) => {
        updated.push(args)
      },
      readContract: () => contract,
      writeContract: () => {
        throw new Error('authored contract must not be written')
      },
    })
    expect(plan.refused).toEqual([])
    expect(ensured).toEqual([
      { name: 'size:M', color: 'fbca04' },
      { name: 'size:L', color: 'd93f0b' },
    ])
    expect(updated).toHaveLength(2)
    expect(plan.relabels).toEqual([
      { number: 1, add: ['size:M'], remove: ['size:F-lite'] },
      { number: 2, add: ['size:L'], remove: ['size:F-full'] },
    ])
    vi.restoreAllMocks()
  })

  it('dry-run prints contract: keep-existing and calls no writer', async () => {
    const logs: string[] = []
    vi.spyOn(console, 'log').mockImplementation((line?: unknown) => {
      logs.push(String(line))
    })
    const writes = { ensure: 0, contract: 0 }
    const plan = await initIssues(['--dry-run', '--repo', 'Acme/app'], {
      cwdRepo: 'Acme/app',
      listLabelNames: async () => ['size:S', 'bug'],
      listIssueLabelSets: async () => [],
      ensureLabel: async () => {
        writes.ensure += 1
        return 'created'
      },
      updateLabels: async () => {},
      readContract: () => KIT_CONTRACT,
      writeContract: () => {
        writes.contract += 1
      },
    })
    expect(writes).toEqual({ ensure: 0, contract: 0 })
    expect(plan.contract).toBe('keep-existing')
    expect(logs.join('\n')).toContain('contract: keep-existing')
    expect(plan.createLabels).toEqual(KIT_LABELS.map((row) => row.name).filter((name) => name !== 'size:S'))
    expect(plan.createLabels).not.toContain('epic')
    expect(plan.createLabels).not.toContain('reviewed')
    vi.restoreAllMocks()
  })

  it('creates only missing contract labels in their colours and does not recolour', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {})
    const ensured: { name: string; color?: string }[] = []
    const plan = await approvedInit(['--repo', 'Acme/app'], {
      cwdRepo: 'Acme/app',
      listLabelNames: async () => ['size:S', 'bug'],
      listIssueLabelSets: async () => [],
      ensureLabel: async (name: string, _repo: string, color?: string) => {
        ensured.push({ name, color })
        return 'created'
      },
      updateLabels: async () => {},
      readContract: () => KIT_CONTRACT,
      writeContract: () => {
        throw new Error('authored contract must not be written')
      },
    })
    expect(plan.contract).toBe('keep-existing')
    expect(ensured).toEqual(
      KIT_LABELS.filter((row) => row.name !== 'size:S').map((row) => ({ name: row.name, color: row.color })),
    )
    expect(ensured.some((row) => row.name === 'size:S')).toBe(false)
    expect(ensured.some((row) => row.color === 'ededed')).toBe(false)
    vi.restoreAllMocks()
  })
})

describe('init vocabulary refusals', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('reads the contract from the git toplevel when cwd is a subdirectory', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'init-sub-'))
    const sub = path.join(root, 'apps')
    mkdirSync(sub, { recursive: true })
    mkdirSync(path.dirname(contractFile(root)), { recursive: true })
    writeFileSync(contractFile(root), KIT_CONTRACT)
    expect(repoToplevel(sub, () => root)).toBe(root)
    expect(readContractFile(repoToplevel(sub, () => root))).toBe(KIT_CONTRACT)
    vi.spyOn(console, 'log').mockImplementation(() => {})
    const plan = await initIssues(['--dry-run', '--repo', 'Acme/app'], {
      cwdRepo: 'Acme/app',
      listLabelNames: async () => ['size:S'],
      listIssueLabelSets: async () => [],
      ensureLabel: async () => 'created',
      updateLabels: async () => {},
      readContract: contractReader(sub, () => root),
      writeContract: () => {
        throw new Error('subdirectory must not write a contract')
      },
    })
    expect(plan.contract).toBe('keep-existing')
    expect(plan.createLabels).not.toContain('epic')
    expect(plan.createLabels).not.toContain('reviewed')
    expect(plan.vocabulary).toBe('table')
    rmSync(root, { recursive: true, force: true })
  })

  it('refuses --repo for another repository without using the local contract', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {})
    let read = 0
    const plan = await initIssues(['--dry-run', '--repo', 'Acme/other'], {
      cwdRepo: 'Acme/app',
      listLabelNames: async () => [],
      listIssueLabelSets: async () => [],
      ensureLabel: async () => 'created',
      updateLabels: async () => {},
      readContract: () => {
        read += 1
        return KIT_CONTRACT
      },
      writeContract: () => {
        throw new Error('other repo must not write')
      },
    })
    expect(read).toBe(0)
    expect(plan.vocabulary).toBe('none')
    expect(plan.createLabels).toEqual([])
    const otherDeps = {
      cwdRepo: 'Acme/app',
      listLabelNames: async () => [],
      listIssueLabelSets: async () => [],
      ensureLabel: async () => 'created' as const,
      updateLabels: async () => {},
      readContract: () => KIT_CONTRACT,
      writeContract: () => {
        throw new Error('other repo must not write')
      },
    }
    const preview = await initIssues(['--repo', 'Acme/other'], otherDeps)
    expect(preview.refused.join('\n')).toMatch(/refusing without an explicit vocabulary/)
    await expect(approvedInit(['--repo', 'Acme/other'], otherDeps)).rejects.toThrow(
      /refusing without an explicit vocabulary/,
    )
  })

  it('refuses a contract that parses to no vocabulary instead of canonical labels', async () => {
    const logs: string[] = []
    vi.spyOn(console, 'log').mockImplementation((line?: unknown) => {
      logs.push(String(line))
    })
    const plan = await initIssues(['--dry-run', '--repo', 'Acme/app'], {
      cwdRepo: 'Acme/app',
      listLabelNames: async () => [],
      listIssueLabelSets: async () => [],
      ensureLabel: async () => 'created',
      updateLabels: async () => {},
      readContract: () => 'prose only, no label table\n',
      writeContract: () => {
        throw new Error('unparsed contract must not be written')
      },
    })
    expect(plan.vocabulary).toBe('none')
    expect(plan.createLabels).toEqual([])
    expect(plan.createLabels).not.toContain('epic')
    expect(logs.join('\n')).toContain('vocabulary: none parsed from docs/agents/issue-tracker.md')
    const emptyDeps = {
      cwdRepo: 'Acme/app',
      listLabelNames: async () => [],
      listIssueLabelSets: async () => [],
      ensureLabel: async () => 'created' as const,
      updateLabels: async () => {},
      readContract: () => 'prose only\n',
      writeContract: () => {
        throw new Error('unparsed contract must not be written')
      },
    }
    const preview = await initIssues(['--repo', 'Acme/app'], emptyDeps)
    expect(preview.refused.join('\n')).toMatch(/vocabulary: none parsed/)
    await expect(approvedInit(['--repo', 'Acme/app'], emptyDeps)).rejects.toThrow(/vocabulary: none parsed/)
  })

  it('refuses a relabel target that is neither defined nor in the contract vocabulary', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {})
    const onlySize = `| Label | Colour |\n|---|---|\n| \`size:S\` | \`bfd4f2\` |\n`
    const deps = {
      cwdRepo: 'Acme/app',
      listLabelNames: async () => ['size:S'],
      listIssueLabelSets: async () => [{ number: 3, labels: ['priority: high'], body: '' }],
      ensureLabel: async () => 'created' as const,
      updateLabels: async () => {
        throw new Error('must not relabel before the target exists')
      },
      readContract: () => onlySize,
      writeContract: () => {
        throw new Error('must not write')
      },
    }
    const preview = await initIssues(['--repo', 'Acme/app'], deps)
    expect(preview.refused.join('\n')).toMatch(/P1-high: not in contract vocabulary, not on repo/)
    await expect(approvedInit(['--repo', 'Acme/app'], deps)).rejects.toThrow(
      /P1-high: not in contract vocabulary, not on repo/,
    )
  })

  it('reports a case mismatch instead of creating a second label', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {})
    const ensured: string[] = []
    const plan = await initIssues(['--dry-run', '--repo', 'Acme/app'], {
      cwdRepo: 'Acme/app',
      listLabelNames: async () => ['p1-high'],
      listIssueLabelSets: async () => [],
      ensureLabel: async (name: string) => {
        ensured.push(name)
        return 'created'
      },
      updateLabels: async () => {},
      readContract: () => '| Label | Colour |\n|---|---|\n| `P1-high` | `d93f0b` |\n',
      writeContract: () => {
        throw new Error('must not write')
      },
    })
    expect(plan.createLabels).not.toContain('P1-high')
    expect(plan.refused.join('\n')).toContain('label case mismatch: P1-high: repo has p1-high')
    expect(ensured).toEqual([])
  })

  it('parses a GFM table whose columns are not indexes 1 and 2', () => {
    const gfm = 'Colour | Note | Label\n--- | --- | ---\n`bfd4f2` | tier | `size:S`\n'
    expect(parseContractLabels(gfm)).toEqual([{ name: 'size:S', color: 'bfd4f2' }])
  })

  it('a second run on the kit contract creates nothing and keeps the file', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {})
    const defined = KIT_LABELS.map((row) => row.name)
    let writes = 0
    let ensures = 0
    const deps = {
      cwdRepo: 'Acme/app',
      listLabelNames: async () => defined,
      listIssueLabelSets: async () => [],
      ensureLabel: async () => {
        ensures += 1
        return 'created' as const
      },
      updateLabels: async () => {},
      readContract: () => KIT_CONTRACT,
      writeContract: () => {
        writes += 1
      },
    }
    const first = await approvedInit(['--repo', 'Acme/app'], deps)
    const second = await approvedInit(['--repo', 'Acme/app'], deps)
    expect(first.contract).toBe('keep-existing')
    expect(second.contract).toBe('keep-existing')
    expect(second.createLabels).toEqual([])
    expect(writes).toBe(0)
    expect(ensures).toBe(0)
    expect(secondPassIsNoop([], defined, [], [], defined)).toBe(true)
    expect(secondPassIsNoop([], defined, [], [])).toBe(false)
  })

  it('refuses an empty Label | Colour table and an empty Labels in use list', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {})
    const emptyTable = '| Label | Colour |\n|---|---|\n'
    const emptyList = '## Labels in use\n\n(none)\n'
    for (const contract of [emptyTable, emptyList]) {
      const plan = await initIssues(['--dry-run', '--repo', 'Acme/app'], {
        cwdRepo: 'Acme/app',
        listLabelNames: async () => [],
        listIssueLabelSets: async () => [],
        ensureLabel: async () => 'created',
        updateLabels: async () => {},
        readContract: () => contract,
        writeContract: () => {
          throw new Error('empty vocabulary must not be written')
        },
      })
      expect(plan.vocabulary).toBe('none')
      expect(plan.createLabels).toEqual([])
      const emptyDeps = {
        cwdRepo: 'Acme/app',
        listLabelNames: async () => [],
        listIssueLabelSets: async () => [],
        ensureLabel: async () => 'created' as const,
        updateLabels: async () => {},
        readContract: () => contract,
        writeContract: () => {
          throw new Error('empty vocabulary must not be written')
        },
      }
      const preview = await initIssues(['--repo', 'Acme/app'], emptyDeps)
      expect(preview.refused.join('\n')).toMatch(/vocabulary: none parsed/)
      await expect(approvedInit(['--repo', 'Acme/app'], emptyDeps)).rejects.toThrow(/vocabulary: none parsed/)
    }
  })

  it('treats inline-backtick label prose as none parsed', () => {
    const prose = [
      '# Issue tracker',
      '',
      '## Labels in use',
      '',
      'Tier: `size:S` `size:M` `size:L` · `epic`',
      'Priority: `P0-critical` `P1-high` `P2-medium` `P3-low`',
      '',
    ].join('\n')
    expect(classifyVocabulary(prose)).toEqual({ source: 'none', labels: [] })
  })

  it('reads this repository contract as a vocabulary table', () => {
    const contract = readFileSync(
      path.resolve(import.meta.dirname, '../../../../../docs/agents/issue-tracker.md'),
      'utf8',
    )
    const vocab = classifyVocabulary(contract)
    expect(vocab.source).toBe('table')
    expect(vocab.labels.map((l) => l.name)).toEqual(expect.arrayContaining(['size:S', 'P1-high', 'epic', 'reviewed']))
  })

  it('matches relabel targets case-insensitively', () => {
    expect(relabelTargetsOutside(['P1-high'], [], [{ number: 1, add: ['p1-high'], remove: [] }])).toEqual([])
    expect(relabelTargetsOutside(['size:S'], [], [{ number: 1, add: ['P1-high'], remove: [] }])).toEqual(['P1-high'])
  })
})
