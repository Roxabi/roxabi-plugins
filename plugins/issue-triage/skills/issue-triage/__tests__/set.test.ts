import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type * as ConfigHelpers from '../../shared/adapters/config-helpers'
import { EXTENDED_ISSUE_TYPES, ISSUE_TYPE_NAMES } from '../../shared/domain/issue-types'

// Provide base project config for tests
process.env.GITHUB_REPO = 'Test/test-repo'

// Keep the pure resolvers real; only the default repository is stubbed.
vi.mock('../../shared/adapters/config-helpers', async (importOriginal) => ({
  ...(await importOriginal<typeof ConfigHelpers>()),
  detectGitHubRepo: () => 'Test/test-repo',
}))

vi.mock('../../shared/adapters/github-infra', () => ({
  syncPriorityLabel: vi.fn(async () => true),
  syncSizeLabel: vi.fn(async () => true),
  syncLaneLabel: vi.fn(async () => true),
  syncStatusLabel: vi.fn(async () => true),
}))

vi.mock('../../shared/adapters/github-adapter', () => ({
  getNodeId: vi.fn(),
  getParentRef: vi.fn(),
  addBlockedBy: vi.fn(),
  removeBlockedBy: vi.fn(),
  addSubIssue: vi.fn(),
  removeSubIssue: vi.fn(),
  resolveIssueTypeId: vi.fn(),
  updateIssueIssueType: vi.fn(),
  updateIssueBody: vi.fn(),
}))

const github = await import('../../shared/adapters/github-adapter')
const mockGetNodeId = github.getNodeId as ReturnType<typeof vi.fn>
const mockAddBlockedBy = github.addBlockedBy as ReturnType<typeof vi.fn>
const mockRemoveBlockedBy = github.removeBlockedBy as ReturnType<typeof vi.fn>
const mockAddSubIssue = github.addSubIssue as ReturnType<typeof vi.fn>
const mockRemoveSubIssue = github.removeSubIssue as ReturnType<typeof vi.fn>
const mockGetParentRef = github.getParentRef as ReturnType<typeof vi.fn>
const mockResolveIssueTypeId = github.resolveIssueTypeId as ReturnType<typeof vi.fn>
const mockUpdateIssueIssueType = github.updateIssueIssueType as ReturnType<typeof vi.fn>
const mockUpdateIssueBody = github.updateIssueBody as ReturnType<typeof vi.fn>

const githubInfra = await import('../../shared/adapters/github-infra')
const mockSyncPriorityLabel = githubInfra.syncPriorityLabel as ReturnType<typeof vi.fn>
const mockSyncSizeLabel = githubInfra.syncSizeLabel as ReturnType<typeof vi.fn>
const mockSyncLaneLabel = githubInfra.syncLaneLabel as ReturnType<typeof vi.fn>
const mockSyncStatusLabel = githubInfra.syncStatusLabel as ReturnType<typeof vi.fn>

const { setIssue } = await import('../lib/set')

function setupMocks() {
  vi.clearAllMocks()
  // repo included in key so cross-repo calls return distinguishable node IDs
  mockGetNodeId.mockImplementation(async (num, repo?: string) =>
    repo && repo !== 'Test/test-repo' ? `node-${repo.replace('/', '-')}-${num}` : `node-${num}`,
  )
  mockResolveIssueTypeId.mockResolvedValue('type-id-feat')
  // clearAllMocks keeps implementations: a test that rejects the PATCH must not leak into the next one
  mockUpdateIssueBody.mockResolvedValue(undefined)
  vi.spyOn(console, 'log').mockImplementation(() => {})
  // console.error spy installed here — .mock.calls still accessible when impl is () => {}
  vi.spyOn(console, 'error').mockImplementation(() => {})
}

describe('issue-triage/set > field updates', () => {
  beforeEach(setupMocks)
  afterEach(() => vi.restoreAllMocks())

  it('updates size via label', async () => {
    await setIssue(['42', '--size', 'F-lite'])
    expect(mockSyncSizeLabel).toHaveBeenCalledWith(42, 'F-lite', 'Test/test-repo')
  })

  it('updates priority via label with alias', async () => {
    await setIssue(['42', '--priority', 'High'])
    expect(mockSyncPriorityLabel).toHaveBeenCalledWith(42, 'P1 - High', 'Test/test-repo')
  })

  it('exits 1 on --status (issues-only model)', async () => {
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(((code: number) => {
      throw new Error(`process.exit:${code}`)
    }) as never)
    await setIssue(['42', '--status', 'In Progress']).catch(() => {})
    expect(exitSpy).toHaveBeenCalledWith(1)
    expect(mockSyncStatusLabel).not.toHaveBeenCalled()
  })

  it('exits with error for invalid --size value', async () => {
    // Arrange — throw on exit so execution stops after the guard, matching real process.exit semantics
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(((code: number) => {
      throw new Error(`process.exit:${code}`)
    }) as never)
    // Act
    await setIssue(['42', '--size', 'bogus']).catch(() => {})
    // Assert
    expect(exitSpy).toHaveBeenCalledWith(1)
    const errCalls = (console.error as ReturnType<typeof vi.fn>).mock.calls.map((c: unknown[]) => String(c[0]))
    expect(errCalls.some((m) => m.includes('Invalid size'))).toBe(true)
  })

  it('exits with error for invalid --priority value', async () => {
    // Arrange — throw on exit so execution stops after the guard, matching real process.exit semantics
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(((code: number) => {
      throw new Error(`process.exit:${code}`)
    }) as never)
    const errors: string[] = []
    vi.spyOn(console, 'error').mockImplementation((...args) => errors.push(String(args[0])))
    // Act
    await setIssue(['42', '--priority', 'P3-nope']).catch(() => {})
    // Assert — an unrecognised value must not pass for a write that never happened
    expect(exitSpy).toHaveBeenCalledWith(1)
    expect(mockSyncPriorityLabel).not.toHaveBeenCalled()
    expect(errors.some((m) => m.includes('Invalid priority'))).toBe(true)
  })

  it('echoes the canonical priority on a successful write', async () => {
    // Arrange
    const logs: string[] = []
    vi.spyOn(console, 'log').mockImplementation((...args) => logs.push(String(args[0])))
    // Act
    await setIssue(['42', '--priority', 'Medium'])
    // Assert
    expect(logs).toContain('Priority=P2 - Medium #42')
  })

  it('accepts the label spelling the CLI itself writes', async () => {
    // #525's own reproduction: `P3-low` is what `gh issue view` displays.
    await setIssue(['42', '--priority', 'P3-low'])
    expect(mockSyncPriorityLabel).toHaveBeenCalledWith(42, 'P3 - Low', 'Test/test-repo')
  })

  it('folds case on a lane key instead of rejecting it', async () => {
    await setIssue(['42', '--lane', 'A1'])
    expect(mockSyncLaneLabel).toHaveBeenCalledWith(42, 'a1', 'Test/test-repo')
  })

  it('exits 1 when a flag is given no value', async () => {
    // Arrange — `--priority "$P"` with an unset variable used to skip every guard
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(((code: number) => {
      throw new Error(`process.exit:${code}`)
    }) as never)
    const errors: string[] = []
    vi.spyOn(console, 'error').mockImplementation((...args) => errors.push(String(args[0])))
    // Act
    await setIssue(['42', '--priority', '']).catch(() => {})
    // Assert
    expect(exitSpy).toHaveBeenCalledWith(1)
    expect(mockSyncPriorityLabel).not.toHaveBeenCalled()
    expect(errors.some((m) => m.includes('--priority requires a value'))).toBe(true)
  })

  it('still links the parent when a label write fails, then exits 1', async () => {
    // Arrange — a repo without the lane label makes syncLaneLabel return false
    mockSyncLaneLabel.mockResolvedValueOnce(false)
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(((code: number) => {
      throw new Error(`process.exit:${code}`)
    }) as never)
    // Act
    await setIssue(['42', '--lane', 'b', '--parent', '7']).catch(() => {})
    // Assert — the relationship queued behind the label must not be cancelled
    expect(mockAddSubIssue).toHaveBeenCalledWith('node-7', 'node-42')
    expect(exitSpy).toHaveBeenCalledWith(1)
  })

  it('logs Size= exactly once for --size (no duplicate)', async () => {
    // Arrange
    const logs: string[] = []
    vi.spyOn(console, 'log').mockImplementation((...args) => logs.push(String(args[0])))
    // Act
    await setIssue(['42', '--size', 'F-lite'])
    // Assert
    expect(logs.filter((l) => l.startsWith('Size=')).length).toBe(1)
  })
})

describe('issue-triage/set > dependencies', () => {
  beforeEach(setupMocks)
  afterEach(() => vi.restoreAllMocks())

  it('adds blocked-by dependency', async () => {
    await setIssue(['42', '--blocked-by', '100'])
    expect(mockGetNodeId).toHaveBeenCalledWith(42, 'Test/test-repo')
    expect(mockGetNodeId).toHaveBeenCalledWith(100, 'Test/test-repo')
    expect(mockAddBlockedBy).toHaveBeenCalledWith('node-42', 'node-100')
  })

  it('adds multiple comma-separated blocked-by deps', async () => {
    await setIssue(['42', '--blocked-by', '100,101,102'])
    expect(mockAddBlockedBy).toHaveBeenCalledTimes(3)
  })

  it('adds blocking dependency (reverse direction)', async () => {
    await setIssue(['42', '--blocks', '50'])
    expect(mockAddBlockedBy).toHaveBeenCalledWith('node-50', 'node-42')
  })

  it('removes blocked-by dependency', async () => {
    await setIssue(['42', '--rm-blocked-by', '100'])
    expect(mockRemoveBlockedBy).toHaveBeenCalledWith('node-42', 'node-100')
  })

  it('removes blocking dependency', async () => {
    await setIssue(['42', '--rm-blocks', '50'])
    expect(mockRemoveBlockedBy).toHaveBeenCalledWith('node-50', 'node-42')
  })

  it('adds cross-repo blocked-by dependency', async () => {
    await setIssue(['42', '--blocked-by', 'Roxabi/lyra#728'])
    expect(mockGetNodeId).toHaveBeenCalledWith(728, 'Roxabi/lyra')
    expect(mockAddBlockedBy).toHaveBeenCalledWith('node-42', 'node-Roxabi-lyra-728')
  })

  it('adds cross-repo blocks dependency', async () => {
    await setIssue(['42', '--blocks', 'Roxabi/voiceCLI#94'])
    expect(mockGetNodeId).toHaveBeenCalledWith(94, 'Roxabi/voiceCLI')
    expect(mockAddBlockedBy).toHaveBeenCalledWith('node-Roxabi-voiceCLI-94', 'node-42')
  })

  it('handles mixed local and cross-repo refs', async () => {
    await setIssue(['42', '--blocked-by', '100, Roxabi/lyra#728, #101'])
    expect(mockGetNodeId).toHaveBeenCalledWith(100, 'Test/test-repo')
    expect(mockGetNodeId).toHaveBeenCalledWith(728, 'Roxabi/lyra')
    expect(mockGetNodeId).toHaveBeenCalledWith(101, 'Test/test-repo')
    expect(mockAddBlockedBy).toHaveBeenCalledTimes(3)
  })
})

describe('issue-triage/set > parent-child relationships', () => {
  beforeEach(setupMocks)
  afterEach(() => vi.restoreAllMocks())

  it('sets parent relationship', async () => {
    await setIssue(['42', '--parent', '10'])
    expect(mockAddSubIssue).toHaveBeenCalledWith('node-10', 'node-42')
  })

  it('sets cross-repo parent relationship', async () => {
    await setIssue(['42', '--parent', 'Roxabi/lyra#100'])
    expect(mockGetNodeId).toHaveBeenCalledWith(100, 'Roxabi/lyra')
    expect(mockAddSubIssue).toHaveBeenCalledWith('node-Roxabi-lyra-100', 'node-42')
  })

  it('adds children', async () => {
    await setIssue(['42', '--add-child', '50,51'])
    expect(mockAddSubIssue).toHaveBeenCalledWith('node-42', 'node-50')
    expect(mockAddSubIssue).toHaveBeenCalledWith('node-42', 'node-51')
  })

  it('adds cross-repo children', async () => {
    await setIssue(['42', '--add-child', 'Roxabi/lyra#50'])
    expect(mockGetNodeId).toHaveBeenCalledWith(50, 'Roxabi/lyra')
    expect(mockAddSubIssue).toHaveBeenCalledWith('node-42', 'node-Roxabi-lyra-50')
  })

  it('removes children', async () => {
    await setIssue(['42', '--rm-child', '50'])
    expect(mockRemoveSubIssue).toHaveBeenCalledWith('node-42', 'node-50')
  })
})

describe('issue-triage/set > combined flags', () => {
  beforeEach(setupMocks)
  afterEach(() => vi.restoreAllMocks())

  it('handles multiple flags at once', async () => {
    await setIssue(['42', '--size', 'F-full', '--priority', 'Urgent', '--blocked-by', '99'])
    expect(mockSyncSizeLabel).toHaveBeenCalledWith(42, 'F-full', 'Test/test-repo')
    expect(mockSyncPriorityLabel).toHaveBeenCalledWith(42, 'P0 - Urgent', 'Test/test-repo')
    expect(mockAddBlockedBy).toHaveBeenCalledTimes(1)
  })

  it('strips # prefix from issue numbers', async () => {
    await setIssue(['42', '--blocked-by', '#100'])
    expect(mockGetNodeId).toHaveBeenCalledWith(100, 'Test/test-repo')
  })
})

describe('issue-triage/set > priority label sync', () => {
  beforeEach(setupMocks)
  afterEach(() => vi.restoreAllMocks())

  it('syncs priority label when --priority is provided', async () => {
    await setIssue(['42', '--priority', 'Medium'])
    expect(mockSyncPriorityLabel).toHaveBeenCalledWith(42, 'P2 - Medium', 'Test/test-repo')
  })

  it('does not sync priority label when --priority is not provided', async () => {
    await setIssue(['42', '--size', 'F-lite'])
    expect(mockSyncPriorityLabel).not.toHaveBeenCalled()
  })
})

describe('issue-triage/set > --lane flag', () => {
  beforeEach(setupMocks)
  afterEach(() => vi.restoreAllMocks())

  it('updates lane via label', async () => {
    await setIssue(['123', '--lane', 'c1'])
    expect(mockSyncLaneLabel).toHaveBeenCalledWith(123, 'c1', 'Test/test-repo')
  })

  it('exits with error for an invalid lane key', async () => {
    // Arrange
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(((code: number) => {
      throw new Error(`process.exit:${code}`)
    }) as never)
    const errors: string[] = []
    vi.spyOn(console, 'error').mockImplementation((...args) => errors.push(String(args[0])))
    // Act
    await setIssue(['123', '--lane', 'zzz']).catch(() => {})
    // Assert
    expect(exitSpy).toHaveBeenCalledWith(1)
    expect(mockSyncLaneLabel).not.toHaveBeenCalled()
    expect(errors.some((m) => m.includes('Invalid lane'))).toBe(true)
  })
})

describe('issue-triage/set > --type flag', () => {
  beforeEach(setupMocks)
  afterEach(() => vi.restoreAllMocks())

  it('resolves type id and calls updateIssueIssueType for valid type', async () => {
    // Arrange
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {}) as never)
    // Act
    await setIssue(['123', '--type', 'feat'])
    // Assert
    expect(mockResolveIssueTypeId).toHaveBeenCalledWith('Test', 'feat')
    expect(mockUpdateIssueIssueType).toHaveBeenCalledWith('node-123', 'type-id-feat')
    expect(exitSpy).not.toHaveBeenCalled()
  })

  it('writes nothing at all when the type is invalid', async () => {
    // Arrange — a throwing stub, because a no-op process.exit lets execution
    // continue past the guard and the test then passes on either ordering.
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(((code: number) => {
      throw new Error(`process.exit:${code}`)
    }) as never)
    const errors: string[] = []
    vi.spyOn(console, 'error').mockImplementation((...args) => errors.push(String(args[0])))
    // Act — a parent is queued behind the bad type
    await setIssue(['123', '--type', 'bogus', '--parent', '7']).catch(() => {})
    // Assert — the priced quantity is "nothing was written", not "it printed"
    expect(exitSpy).toHaveBeenCalledWith(1)
    expect(mockResolveIssueTypeId).not.toHaveBeenCalled()
    expect(mockUpdateIssueIssueType).not.toHaveBeenCalled()
    expect(mockAddSubIssue).not.toHaveBeenCalled()
    expect(errors.some((msg) => msg.includes('Invalid type'))).toBe(true)
  })
})

describe('issue-triage/set > cross-repo subject', () => {
  beforeEach(setupMocks)
  afterEach(() => vi.restoreAllMocks())

  it('resolves cross-repo subject for --blocked-by', async () => {
    await setIssue(['Roxabi/voiceCLI#144', '--blocked-by', 'Roxabi/lyra#1063,Roxabi/lyra#1064'])
    expect(mockGetNodeId).toHaveBeenCalledWith(144, 'Roxabi/voiceCLI')
    expect(mockGetNodeId).toHaveBeenCalledWith(1063, 'Roxabi/lyra')
    expect(mockGetNodeId).toHaveBeenCalledWith(1064, 'Roxabi/lyra')
    expect(mockAddBlockedBy).toHaveBeenCalledTimes(2)
  })

  it('resolves cross-repo subject for --blocks', async () => {
    await setIssue(['Roxabi/voiceCLI#144', '--blocks', 'Roxabi/lyra#200'])
    expect(mockGetNodeId).toHaveBeenCalledWith(144, 'Roxabi/voiceCLI')
    expect(mockGetNodeId).toHaveBeenCalledWith(200, 'Roxabi/lyra')
    expect(mockAddBlockedBy).toHaveBeenCalledWith('node-Roxabi-lyra-200', 'node-Roxabi-voiceCLI-144')
  })

  it('resolves cross-repo subject for --parent', async () => {
    await setIssue(['Roxabi/voiceCLI#144', '--parent', 'Roxabi/lyra#10'])
    expect(mockGetNodeId).toHaveBeenCalledWith(144, 'Roxabi/voiceCLI')
    expect(mockGetNodeId).toHaveBeenCalledWith(10, 'Roxabi/lyra')
    expect(mockAddSubIssue).toHaveBeenCalledWith('node-Roxabi-lyra-10', 'node-Roxabi-voiceCLI-144')
  })

  it('rejects an unrecognised value on a qualified subject before any write', async () => {
    // Arrange — skipping the write used to skip the guard, so #525's silent
    // success survived on the qualified-subject path (PR #528 review).
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(((code: number) => {
      throw new Error(`process.exit:${code}`)
    }) as never)
    const errors: string[] = []
    vi.spyOn(console, 'error').mockImplementation((...args) => errors.push(String(args[0])))
    // Act
    await setIssue(['Roxabi/lyra#144', '--priority', 'totally-bogus', '--parent', '#7']).catch(() => {})
    // Assert
    expect(exitSpy).toHaveBeenCalledWith(1)
    expect(mockAddSubIssue).not.toHaveBeenCalled()
    expect(errors.some((m) => m.includes('Invalid priority'))).toBe(true)
  })

  it('resolves cross-repo subject for --add-child', async () => {
    await setIssue(['Roxabi/voiceCLI#144', '--add-child', 'Roxabi/lyra#50'])
    expect(mockGetNodeId).toHaveBeenCalledWith(144, 'Roxabi/voiceCLI')
    expect(mockGetNodeId).toHaveBeenCalledWith(50, 'Roxabi/lyra')
    expect(mockAddSubIssue).toHaveBeenCalledWith('node-Roxabi-voiceCLI-144', 'node-Roxabi-lyra-50')
  })

  it('exits 1 on --status for cross-repo subject too', async () => {
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(((code: number) => {
      throw new Error(`process.exit:${code}`)
    }) as never)
    await setIssue(['Roxabi/voiceCLI#144', '--status', 'Backlog']).catch(() => {})
    expect(exitSpy).toHaveBeenCalledWith(1)
    expect(mockSyncStatusLabel).not.toHaveBeenCalled()
  })

  it('writes the size label in the qualified subject repository', async () => {
    const errors: string[] = []
    vi.spyOn(console, 'error').mockImplementation((...args) => errors.push(String(args[0])))
    await setIssue(['Roxabi/voiceCLI#144', '--size', 'S'])
    expect(mockSyncSizeLabel).toHaveBeenCalledWith(144, 'S', 'Roxabi/voiceCLI')
    expect(errors).toEqual([])
  })

  it('sets the type of a foreign subject from its own organization', async () => {
    const logs: string[] = []
    vi.spyOn(console, 'log').mockImplementation((...args) => logs.push(String(args[0])))
    await setIssue(['Other/voiceCLI#144', '--type', 'feat'])
    expect(mockResolveIssueTypeId).toHaveBeenCalledWith('Other', 'feat')
    expect(mockUpdateIssueIssueType).toHaveBeenCalledWith('node-Other-voiceCLI-144', 'type-id-feat')
    expect(logs).toContain('Type=feat Other/voiceCLI#144')
  })

  it('applies type and labels to a qualified subject naming the default repository', async () => {
    await setIssue(['Test/test-repo#42', '--type', 'fix', '--priority', 'High', '--lane', 'b'])
    expect(mockResolveIssueTypeId).toHaveBeenCalledWith('Test', 'fix')
    expect(mockUpdateIssueIssueType).toHaveBeenCalledWith('node-42', 'type-id-feat')
    expect(mockSyncPriorityLabel).toHaveBeenCalledWith(42, 'P1 - High', 'Test/test-repo')
    expect(mockSyncLaneLabel).toHaveBeenCalledWith(42, 'b', 'Test/test-repo')
  })

  it('writes nothing for a qualified subject whose organization lacks the type', async () => {
    const exitSpy = throwingExit()
    mockResolveIssueTypeId.mockRejectedValue(new Error('Issue type feat is not enabled for Roxabi'))
    await setIssue(['Roxabi/voiceCLI#144', '--type', 'feat', '--size', 'S', '--body', 'NEW']).catch(() => {})
    expect(exitSpy).toHaveBeenCalledWith(1)
    expectNoMutations()
  })

  it('exits with error for --rm-parent on cross-repo subject', async () => {
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {}) as never)
    await setIssue(['Roxabi/voiceCLI#144', '--rm-parent'])
    expect(exitSpy).toHaveBeenCalledWith(1)
    const errCalls = (console.error as ReturnType<typeof vi.fn>).mock.calls.map((c: unknown[]) => String(c[0]))
    expect(errCalls.some((m) => m.includes('--rm-parent') && m.includes('cross-repo'))).toBe(true)
  })

  it('log output shows cross-repo subject correctly', async () => {
    const logs: string[] = []
    vi.spyOn(console, 'log').mockImplementation((...args) => logs.push(String(args[0])))
    await setIssue(['Roxabi/voiceCLI#144', '--blocked-by', '100'])
    expect(logs.some((l) => l.includes('Roxabi/voiceCLI#144'))).toBe(true)
    expect(logs.some((l) => l.includes('#100'))).toBe(true)
  })

  it('removes blocked-by with cross-repo subject', async () => {
    await setIssue(['Roxabi/voiceCLI#144', '--rm-blocked-by', 'Roxabi/lyra#1063'])
    expect(mockGetNodeId).toHaveBeenCalledWith(144, 'Roxabi/voiceCLI')
    expect(mockGetNodeId).toHaveBeenCalledWith(1063, 'Roxabi/lyra')
    expect(mockRemoveBlockedBy).toHaveBeenCalledWith('node-Roxabi-voiceCLI-144', 'node-Roxabi-lyra-1063')
  })

  it('removes blocks with cross-repo subject', async () => {
    await setIssue(['Roxabi/voiceCLI#144', '--rm-blocks', 'Roxabi/lyra#200'])
    expect(mockGetNodeId).toHaveBeenCalledWith(144, 'Roxabi/voiceCLI')
    expect(mockGetNodeId).toHaveBeenCalledWith(200, 'Roxabi/lyra')
    expect(mockRemoveBlockedBy).toHaveBeenCalledWith('node-Roxabi-lyra-200', 'node-Roxabi-voiceCLI-144')
  })

  it('removes child with cross-repo subject', async () => {
    await setIssue(['Roxabi/voiceCLI#144', '--rm-child', 'Roxabi/lyra#50'])
    expect(mockGetNodeId).toHaveBeenCalledWith(144, 'Roxabi/voiceCLI')
    expect(mockGetNodeId).toHaveBeenCalledWith(50, 'Roxabi/lyra')
    expect(mockRemoveSubIssue).toHaveBeenCalledWith('node-Roxabi-voiceCLI-144', 'node-Roxabi-lyra-50')
  })
})

describe('issue-triage/set > additive regression', () => {
  beforeEach(setupMocks)
  afterEach(() => vi.restoreAllMocks())

  it('--size alone does not call lane or type mutations', async () => {
    await setIssue(['123', '--size', 'S'])
    expect(mockSyncSizeLabel).toHaveBeenCalledWith(123, 'S', 'Test/test-repo')
    expect(mockSyncLaneLabel).not.toHaveBeenCalled()
    expect(mockUpdateIssueIssueType).not.toHaveBeenCalled()
  })
})

describe('issue-triage/set > applyType accepts all 10 canonical values', () => {
  beforeEach(setupMocks)
  afterEach(() => vi.restoreAllMocks())

  const ALL_VALID_TYPES = [...ISSUE_TYPE_NAMES, ...EXTENDED_ISSUE_TYPES]

  it('accepts every value in the canonical set without calling process.exit', async () => {
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {}) as never)
    for (const t of ALL_VALID_TYPES) {
      vi.clearAllMocks()
      mockGetNodeId.mockResolvedValue(`node-123`)
      mockResolveIssueTypeId.mockResolvedValue(`type-id-${t}`)
      vi.spyOn(console, 'log').mockImplementation(() => {})
      vi.spyOn(console, 'error').mockImplementation(() => {})
      await setIssue(['123', '--type', t])
      expect(exitSpy).not.toHaveBeenCalled()
      expect(mockUpdateIssueIssueType).toHaveBeenCalledWith('node-123', `type-id-${t}`)
    }
  })

  it('rejects an unknown type before any write', async () => {
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(((code: number) => {
      throw new Error(`process.exit:${code}`)
    }) as never)
    const errors: string[] = []
    vi.spyOn(console, 'error').mockImplementation((...args) => errors.push(String(args[0])))
    await setIssue(['123', '--type', 'unknown-type']).catch(() => {})
    expect(exitSpy).toHaveBeenCalledWith(1)
    expect(mockUpdateIssueIssueType).not.toHaveBeenCalled()
    expect(errors.some((m) => m.includes('Invalid type'))).toBe(true)
  })
})

describe('issue-triage/set > combined --lane + --type + --size', () => {
  beforeEach(setupMocks)
  afterEach(() => vi.restoreAllMocks())

  it('applies all three mutations when combined flags provided', async () => {
    await setIssue(['123', '--lane', 'a1', '--type', 'feat', '--size', 'S'])
    // Assert — size label
    expect(mockSyncSizeLabel).toHaveBeenCalledWith(123, 'S', 'Test/test-repo')
    // Assert — lane label
    expect(mockSyncLaneLabel).toHaveBeenCalledWith(123, 'a1', 'Test/test-repo')
    // Assert — type mutation
    expect(mockUpdateIssueIssueType).toHaveBeenCalledWith('node-123', 'type-id-feat')
  })
})

function throwingExit() {
  return vi.spyOn(process, 'exit').mockImplementation(((code: number) => {
    throw new Error(`process.exit:${code}`)
  }) as never)
}

function expectNoMutations() {
  expect(mockUpdateIssueBody).not.toHaveBeenCalled()
  expect(mockUpdateIssueIssueType).not.toHaveBeenCalled()
  expect(mockSyncPriorityLabel).not.toHaveBeenCalled()
  expect(mockSyncSizeLabel).not.toHaveBeenCalled()
  expect(mockSyncLaneLabel).not.toHaveBeenCalled()
  expect(mockSyncStatusLabel).not.toHaveBeenCalled()
  expect(mockAddBlockedBy).not.toHaveBeenCalled()
  expect(mockRemoveBlockedBy).not.toHaveBeenCalled()
  expect(mockAddSubIssue).not.toHaveBeenCalled()
  expect(mockRemoveSubIssue).not.toHaveBeenCalled()
}

function bodyFile(text: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'set-body-'))
  const path = join(dir, 'body.md')
  writeFileSync(path, text)
  return path
}

describe('issue-triage/set > body replace', () => {
  beforeEach(setupMocks)
  afterEach(() => vi.restoreAllMocks())

  it('replaces the body and prints Body #N', async () => {
    const logs: string[] = []
    vi.spyOn(console, 'log').mockImplementation((...args) => logs.push(String(args[0])))
    await setIssue(['42', '--body', 'replaced spec'])
    expect(mockUpdateIssueBody).toHaveBeenCalledWith(42, 'replaced spec', 'Test/test-repo')
    expect(mockUpdateIssueBody).toHaveBeenCalledTimes(1)
    expect(logs).toContain('Body #42')
    expect(mockSyncSizeLabel).not.toHaveBeenCalled()
    expect(mockUpdateIssueIssueType).not.toHaveBeenCalled()
  })

  it('writes file bytes, including shell metacharacters, and last body flag wins', async () => {
    const path = bodyFile('keep $(curl)\n`tick`')
    await setIssue(['42', '--body', 'first', '--body-file', path])
    expect(mockUpdateIssueBody).toHaveBeenCalledWith(42, 'keep $(curl)\n`tick`', 'Test/test-repo')
  })

  it('clears the body only through --clear-body', async () => {
    const logs: string[] = []
    vi.spyOn(console, 'log').mockImplementation((...args) => logs.push(String(args[0])))
    await setIssue(['42', '--clear-body'])
    expect(mockUpdateIssueBody).toHaveBeenCalledWith(42, '', 'Test/test-repo')
    expect(logs).toContain('Body #42')
  })

  it('writes the labels of a qualified subject before patching its body', async () => {
    const logs: string[] = []
    vi.spyOn(console, 'log').mockImplementation((...args) => logs.push(String(args[0])))
    await setIssue(['Roxabi/voiceCLI#144', '--body', 'NEW', '--size', 'S', '--priority', 'High'])
    expect(mockSyncSizeLabel).toHaveBeenCalledWith(144, 'S', 'Roxabi/voiceCLI')
    expect(mockSyncPriorityLabel).toHaveBeenCalledWith(144, 'P1 - High', 'Roxabi/voiceCLI')
    expect(mockUpdateIssueBody).toHaveBeenCalledWith(144, 'NEW', 'Roxabi/voiceCLI')
    expect(mockSyncSizeLabel.mock.invocationCallOrder[0]).toBeLessThan(mockUpdateIssueBody.mock.invocationCallOrder[0])
    expect(logs).toContain('Body Roxabi/voiceCLI#144')
  })

  it('keeps the body of a qualified subject when its label is missing there', async () => {
    const exitSpy = throwingExit()
    const errors: string[] = []
    vi.spyOn(console, 'error').mockImplementation((...args) => errors.push(String(args[0])))
    mockSyncSizeLabel.mockResolvedValueOnce(false)
    await setIssue(['Roxabi/voiceCLI#144', '--body', 'NEW', '--size', 'S']).catch(() => {})
    expect(exitSpy).toHaveBeenCalledWith(1)
    expect(mockUpdateIssueBody).not.toHaveBeenCalled()
    expect(errors).toContain('Error: label not written for size on Roxabi/voiceCLI#144')
  })

  it('refuses a flag token taken as --body and does not apply the following flag', async () => {
    const exitSpy = throwingExit()
    await setIssue(['42', '--body', '--size', 'M']).catch(() => {})
    expect(exitSpy).toHaveBeenCalledWith(1)
    expect(mockSyncSizeLabel).not.toHaveBeenCalled()
    expectNoMutations()
  })

  it('refuses an empty or whitespace body and writes nothing', async () => {
    const exitSpy = throwingExit()
    await setIssue(['42', '--body', '', '--size', 'S']).catch(() => {})
    expect(exitSpy).toHaveBeenCalledWith(1)
    expectNoMutations()
    exitSpy.mockClear()
    await setIssue(['42', '--body', '   ', '--size', 'S']).catch(() => {})
    expect(exitSpy).toHaveBeenCalledWith(1)
    expectNoMutations()
    exitSpy.mockClear()
    await setIssue(['42', '--body-file', bodyFile('  \n'), '--size', 'S']).catch(() => {})
    expect(exitSpy).toHaveBeenCalledWith(1)
    expectNoMutations()
    exitSpy.mockClear()
    await setIssue(['42', '--body', 'keep', '--body-file', bodyFile('')]).catch(() => {})
    expect(exitSpy).toHaveBeenCalledWith(1)
    expectNoMutations()
  })

  it('refuses --clear-body combined with a body flag', async () => {
    const exitSpy = throwingExit()
    const errors: string[] = []
    vi.spyOn(console, 'error').mockImplementation((...args) => errors.push(String(args[0])))
    await setIssue(['42', '--clear-body', '--body', 'NEW', '--size', 'S']).catch(() => {})
    expect(exitSpy).toHaveBeenCalledWith(1)
    expect(errors.some((m) => m.includes('--clear-body') && m.includes('--body'))).toBe(true)
    expectNoMutations()
  })

  it('refuses a missing --body-file before any write', async () => {
    const exitSpy = throwingExit()
    await setIssue(['42', '--body-file', join(tmpdir(), 'missing-set-body.md'), '--size', 'S']).catch(() => {})
    expect(exitSpy).toHaveBeenCalledWith(1)
    expectNoMutations()
  })

  it.each([
    ['--type', 'bogus'],
    ['--size', 'bogus'],
    ['--priority', 'bogus'],
    ['--lane', 'bogus'],
    ['--status', 'Done'],
  ])('writes nothing when %s %s is rejected', async (flag, value) => {
    const exitSpy = throwingExit()
    await setIssue(['42', '--body', 'NEW', flag, value, '--parent', '7']).catch(() => {})
    expect(exitSpy).toHaveBeenCalledWith(1)
    expectNoMutations()
  })

  it('writes nothing when cross-repo --rm-parent is rejected', async () => {
    const exitSpy = throwingExit()
    await setIssue(['Roxabi/x#5', '--body', 'NEW', '--rm-parent', '--blocked-by', '9', '--size', 'S']).catch(() => {})
    expect(exitSpy).toHaveBeenCalledWith(1)
    expectNoMutations()
  })

  it('writes nothing when a relation token does not parse', async () => {
    const exitSpy = throwingExit()
    await setIssue(['42', '--body', 'NEW', '--blocked-by', 'nope', '--size', 'S']).catch(() => {})
    expect(exitSpy).toHaveBeenCalledWith(1)
    expectNoMutations()
  })

  it('writes nothing when the type lookup rejects', async () => {
    const exitSpy = throwingExit()
    mockResolveIssueTypeId.mockRejectedValue(new Error('type lookup down'))
    await setIssue(['42', '--body', 'NEW', '--size', 'S', '--type', 'feat']).catch(() => {})
    expect(exitSpy).toHaveBeenCalledWith(1)
    expectNoMutations()
  })

  it('writes nothing when the org lacks the type (#626)', async () => {
    const exitSpy = throwingExit()
    const orgTypes = ['Task', 'Bug', 'Feature']
    mockResolveIssueTypeId.mockRejectedValue(new Error(`Unknown issue type: fix. Valid: ${orgTypes.join(', ')}`))
    await setIssue(['42', '--type', 'fix', '--size', 'S', '--blocked-by', '7', '--parent', '9']).catch(() => {})
    expect(exitSpy).toHaveBeenCalledWith(1)
    expect(mockResolveIssueTypeId).toHaveBeenCalledWith('Test', 'fix')
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('Unknown issue type: fix'))
    expectNoMutations()
  })

  it('writes nothing when a ref lookup rejects after the subject resolves', async () => {
    const exitSpy = throwingExit()
    mockGetNodeId.mockImplementation(async (num: number) => {
      if (num === 7) throw new Error('ref lookup down')
      return `node-${num}`
    })
    await setIssue(['42', '--body', 'NEW', '--size', 'S', '--parent', '7']).catch(() => {})
    expect(exitSpy).toHaveBeenCalledWith(1)
    expectNoMutations()
  })

  it('writes nothing when the parent lookup rejects', async () => {
    const exitSpy = throwingExit()
    mockGetParentRef.mockRejectedValue(new Error('parent lookup down'))
    await setIssue(['42', '--body', 'NEW', '--size', 'S', '--rm-parent']).catch(() => {})
    expect(exitSpy).toHaveBeenCalledWith(1)
    expectNoMutations()
  })

  it('does not replace the body when a label write fails', async () => {
    const exitSpy = throwingExit()
    mockSyncSizeLabel.mockResolvedValueOnce(false)
    await setIssue(['42', '--body', 'NEW', '--size', 'S', '--parent', '7']).catch(() => {})
    expect(exitSpy).toHaveBeenCalledWith(1)
    expect(mockAddSubIssue).toHaveBeenCalledWith('node-7', 'node-42')
    expect(mockUpdateIssueBody).not.toHaveBeenCalled()
  })

  it.each(['--parent', '--blocked-by', '--add-child', '--rm-child'])(
    'writes nothing when %s is only commas',
    async (flag) => {
      const exitSpy = throwingExit()
      await setIssue(['42', '--body', 'NEW', '--size', 'S', flag, ',']).catch(() => {})
      expect(exitSpy).toHaveBeenCalledWith(1)
      expectNoMutations()
    },
  )

  it('exits non-zero and names the status when the body PATCH is rejected', async () => {
    const exitSpy = throwingExit()
    const errors: string[] = []
    vi.spyOn(console, 'error').mockImplementation((...args) => errors.push(String(args[0])))
    mockUpdateIssueBody.mockRejectedValue(new Error('Failed to update body for #42 (422): nope'))
    await setIssue(['42', '--body', 'NEW']).catch(() => {})
    expect(exitSpy).toHaveBeenCalledWith(1)
    expect(errors.some((m) => m.includes('422'))).toBe(true)
    expect(mockSyncSizeLabel).not.toHaveBeenCalled()
  })
})

// Every flag `set` documents. A recognised flag is never body text or a body path.
const SET_FLAG_TOKENS = [
  '--size',
  '--priority',
  '--status',
  '--lane',
  '--type',
  '--blocked-by',
  '--blocks',
  '--rm-blocked-by',
  '--rm-blocks',
  '--parent',
  '--add-child',
  '--rm-parent',
  '--rm-child',
  '--body',
  '--body-file',
  '--clear-body',
]

describe('issue-triage/set > flag tokens as body operands', () => {
  beforeEach(setupMocks)
  afterEach(() => vi.restoreAllMocks())

  it.each(SET_FLAG_TOKENS)('refuses %s as the --body value and writes nothing', async (token) => {
    const exitSpy = throwingExit()
    await setIssue(['42', '--body', token, '--size', 'S']).catch(() => {})
    expect(exitSpy).toHaveBeenCalledWith(1)
    expectNoMutations()
  })

  it.each(SET_FLAG_TOKENS)('refuses %s as the --body-file path and writes nothing', async (token) => {
    const exitSpy = throwingExit()
    const errors: string[] = []
    vi.spyOn(console, 'error').mockImplementation((...args) => errors.push(String(args[0])))
    await setIssue(['42', '--body-file', token, '--size', 'S']).catch(() => {})
    expect(exitSpy).toHaveBeenCalledWith(1)
    expect(errors).toContain(`Error: --body-file value looks like a flag (${token})`)
    expectNoMutations()
  })

  it.each(['constructor', 'toString', '__proto__', 'hasOwnProperty'])(
    'writes the ordinary word %s as body text',
    async (word) => {
      const exitSpy = throwingExit()
      await setIssue(['42', '--body', word])
      expect(exitSpy).not.toHaveBeenCalled()
      expect(mockUpdateIssueBody).toHaveBeenCalledWith(42, word, 'Test/test-repo')
    },
  )

  it('reads a --body-file path named like an object property instead of refusing it as a flag', async () => {
    const exitSpy = throwingExit()
    const errors: string[] = []
    vi.spyOn(console, 'error').mockImplementation((...args) => errors.push(String(args[0])))
    await setIssue(['42', '--body-file', 'constructor']).catch(() => {})
    expect(exitSpy).toHaveBeenCalledWith(1)
    expect(errors.some((m) => m.startsWith('Error: --body-file cannot read constructor'))).toBe(true)
    expectNoMutations()
  })
})
