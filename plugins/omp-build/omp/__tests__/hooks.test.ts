import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ExtensionAPI } from '@oh-my-pi/pi-coding-agent'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { createExtensionApiStub } from '../../testing/extension-api-stub'
import {
  evalGuard,
  extractWriteContent,
  hasProjectContract,
  isBunTestBlocked,
  PRINCIPAL_FREEZE_REASON,
  SECURITY_SCAN_MAX_BYTES,
  scanSecurityContent,
  shouldBlockPrincipalSwitch,
} from '../guards'
import ompBuildExtension from '../index'

describe('OMP omp-build hooks', () => {
  describe('project contract', () => {
    it('accepts .dev/stack.yml alone', () => {
      expect(hasProjectContract('/repo', (path) => path === '/repo/.dev/stack.yml')).toBe(true)
    })

    it('accepts .dev/dev-core.yml alone', () => {
      expect(hasProjectContract('/repo', (path) => path === '/repo/.dev/dev-core.yml')).toBe(true)
    })

    it('ignores .claude/stack.yml', () => {
      expect(hasProjectContract('/repo', (path) => path === '/repo/.claude/stack.yml')).toBe(false)
    })

    it('ignores the retired pre-.dev contract locations', () => {
      for (const rel of ['stack.yml', '.omp/stack.yml', 'dev-core.yml', '.omp/dev-core.yml']) {
        expect(hasProjectContract('/repo', (path) => path === `/repo/${rel}`)).toBe(false)
      }
    })

    it('is false when no contract exists', () => {
      expect(hasProjectContract('/repo', () => false)).toBe(false)
    })

    it('arms guards from a subdirectory when the contract is at the git top-level', () => {
      const exists = (path: string) => path === '/repo/.git' || path === '/repo/.dev/stack.yml'
      expect(hasProjectContract('/repo/src/lib', exists)).toBe(true)
    })
  })

  describe('bun-test guard', () => {
    it('blocks bare bun test', () => {
      expect(isBunTestBlocked('bun test')).toBe(true)
      expect(isBunTestBlocked('cd apps/api && bun test src')).toBe(true)
    })

    it('allows bun run test', () => {
      expect(isBunTestBlocked('bun run test')).toBe(false)
      expect(isBunTestBlocked('cd apps/api && bun run test')).toBe(false)
    })
  })

  describe('principal freeze pre', () => {
    it('denies git switch feat/foo on principal cwd', () => {
      const principalCwd = '/repo/principal'
      const denied = shouldBlockPrincipalSwitch(
        'git switch feat/foo',
        principalCwd,
        {},
        {
          isPrincipalCwd: (cwd) => cwd === principalCwd,
        },
      )
      expect(denied).toBe(true)
    })

    it('allows switch on non-principal cwd', () => {
      const denied = shouldBlockPrincipalSwitch(
        'git switch feat/foo',
        '/repo/feature-wt',
        {},
        {
          isPrincipalCwd: () => false,
        },
      )
      expect(denied).toBe(false)
    })

    it('honors DEV_CORE_ALLOW_PRINCIPAL_SWITCH escape hatch', () => {
      const principalCwd = '/repo/principal'
      const denied = shouldBlockPrincipalSwitch(
        'git switch feat/foo',
        principalCwd,
        { DEV_CORE_ALLOW_PRINCIPAL_SWITCH: '1' },
        { isPrincipalCwd: (cwd) => cwd === principalCwd },
      )
      expect(denied).toBe(false)
    })
  })

  describe('eval guard', () => {
    const principal = { isPrincipalCwd: (cwd: string) => cwd === '/repo' }

    it('blocks git switch main in eval code on the principal', () => {
      const verdict = evalGuard({ code: 'await Bun.$`git switch main`' }, '/repo', {}, principal)
      expect(verdict?.block).toBe(true)
      expect(verdict?.reason).toBe(PRINCIPAL_FREEZE_REASON)
      expect(verdict?.reason).toContain('/feature #N')
      expect(verdict?.reason).not.toContain('/R-setup-worktree')
    })

    it('blocks a hardcoded secret in eval code', () => {
      const verdict = evalGuard({ code: CREDENTIAL }, '/repo', {}, { isPrincipalCwd: () => false })
      expect(verdict?.block).toBe(true)
      expect(verdict?.reason).toContain(SECRET_REASON)
    })
  })

  // `rewriteHarnessPaths` is deliberately absent. `/feature` *does* inject a
  // SKILL.md body, so the justification is no longer "this plugin dumps none":
  // it is that nothing it dumps carries a `${CLAUDE_*}` path token to expand,
  // asserted over agent bodies and skill bodies alike by
  // `testing/agent-roster.test.ts` ("cites no plugin-root token").

  describe('extractWriteContent', () => {
    it('reads OMP edit hashline from input', () => {
      expect(extractWriteContent({ input: '+const api_key = "abcdefgh12345"' })).toContain('api_key')
    })
  })

  // Assembled rather than spelled out: a literal credential in this file would
  // trip the repo's own pre-write security hook before the test could run.
  const CREDENTIAL = `const api_key = ${JSON.stringify('hunter2-hunter2')}\n`
  const SECRET_REASON = 'BLOCKED: Potential hardcoded secret detected'

  describe('security scan ceiling', () => {
    it('catches a credential below the ceiling', () => {
      const payload = CREDENTIAL + 'x'.repeat(1024)
      expect(Buffer.byteLength(payload, 'utf8')).toBeLessThan(SECURITY_SCAN_MAX_BYTES)
      expect(scanSecurityContent(payload)).toBe(SECRET_REASON)
    })

    it('scans a payload sitting exactly on the ceiling', () => {
      const payload = CREDENTIAL + 'x'.repeat(SECURITY_SCAN_MAX_BYTES - Buffer.byteLength(CREDENTIAL, 'utf8'))
      expect(Buffer.byteLength(payload, 'utf8')).toBe(SECURITY_SCAN_MAX_BYTES)
      expect(scanSecurityContent(payload)).toBe(SECRET_REASON)
    })

    it('fails open one byte above the ceiling, carrying the same credential', () => {
      const payload = CREDENTIAL + 'x'.repeat(SECURITY_SCAN_MAX_BYTES + 1 - Buffer.byteLength(CREDENTIAL, 'utf8'))
      expect(Buffer.byteLength(payload, 'utf8')).toBe(SECURITY_SCAN_MAX_BYTES + 1)
      expect(scanSecurityContent(payload)).toBeNull()
    })
  })

  describe('SQL security scan', () => {
    const SQL_REASON = 'BLOCKED: Potential SQL injection via template literal interpolation'
    const id = '$' + '{id}'
    const name = '$' + '{name}'

    it.each([
      `db.prepare(\`SELECT * FROM users WHERE id = ${id}\`)`,
      `db.exec(\`DELETE FROM t WHERE name = '${name}'\`)`,
      `db.prepare(\`INSERT INTO users (id) VALUES (${id})\`)`,
      `db.prepare(\`INSERT OR REPLACE INTO users (id) VALUES (${id})\`)`,
      `db.prepare(\`UPDATE main.users SET name = ${name} WHERE id = ?\`)`,
      `db.prepare(\`UPDATE "legacy users" SET name = ${name}\`)`,
      `db.prepare(\`UPDATE OR REPLACE users AS u SET name = ${name}\`)`,
      `db.prepare(\`SELECT ${id}\nFROM users\`)`,
      `db.prepare(\`SELECT ${'$'}{flag ? \`a\` : \`b\`} FROM t WHERE id = ${id}\`)`,
      `// sql\ndb.prepare(\`SELECT * FROM t WHERE id = ${id}\`)`,
      `/* sql */ db.prepare(\`SELECT * FROM t WHERE id = ${id}\`)`,
      `sql.raw(\`SELECT * FROM t WHERE id = ${id}\`)`,
      `const q = "\`"; db.prepare(\`SELECT * FROM t WHERE id = ${id}\`)`,
    ])('blocks plain interpolated SQL: %s', (content) => {
      expect(scanSecurityContent(content)).toBe(SQL_REASON)
    })

    it('blocks interpolated SQL spread over hashline edit lines', () => {
      const content = `[src/q.ts#1A2B]\nPUT 3.=4:\n+db.prepare(\`\n+  SELECT * FROM t\n+  WHERE id = ${id}\`)`
      expect(scanSecurityContent(content)).toBe(SQL_REASON)
    })

    it.each([
      `    WHERE org_id = ?\n  \`).all(orgId)\ndb.prepare(\`SELECT * FROM t WHERE id = ${id}\`)`,
      `[src/p.ts#1A2B]\nPUT >4:\n++Run \\\`npm test\\\` first.\nPUT >9:\n++db.prepare(\`SELECT * FROM t WHERE id = ${id}\`)`,
      `const re = /'/\ndb.prepare(\`SELECT * FROM t WHERE id = ${id}\`)`,
      `<p>Matches /api/* routes</p>\ndb.prepare(\`SELECT * FROM t WHERE id = ${id}\`)`,
    ])('blocks a query after a fragment that throws the lexer off: %s', (content) => {
      expect(scanSecurityContent(content)).toBe(SQL_REASON)
    })

    it.each([
      `db.prepare(\n  // plain sql\n  \`SELECT * FROM t WHERE id = ${id}\`)`,
      `const q = sql + \`SELECT * FROM t WHERE id = ${id}\``,
      `if (sql < limit) run(() => \`SELECT * FROM t WHERE id = ${id}\`)`,
    ])('does not take sql-like text for a tag after a fragment that throws the lexer off: %s', (query) => {
      expect(scanSecurityContent(`    WHERE org_id = ?\n  \`).all(orgId)\n${query}`)).toBe(SQL_REASON)
    })

    it.each([
      `[src/q.ts#1A2B]\nPUT 3.=4:\n+const q = sql\n+  \`SELECT * FROM t WHERE id = ${id}\``,
      `const q = sql\n  \`SELECT * FROM t WHERE id = ${id}\``,
    ])('allows an sql tag split from its template across lines: %s', (content) => {
      expect(scanSecurityContent(content)).toBeNull()
    })

    it.each([
      `\`Updated ${id} rows\``,
      `\`selected ${id}\``,
      `sql\`SELECT * FROM t WHERE id = ${id}\``,
      `Prisma.sql \`SELECT * FROM t WHERE id = ${id}\``,
      `sql<number>\`SELECT count(*) FROM t WHERE id = ${id}\``,
      `sql<{ id: number; tags: Array<string> }>\`SELECT id, tags FROM t WHERE id = ${id}\``,
      `\`SELECT a value ${id}\``,
      `\`SELECT * FROM t\`; \`unrelated ${id}\``,
    ])('allows non-SQL or parameterized templates: %s', (content) => {
      expect(scanSecurityContent(content)).toBeNull()
    })

    it('still blocks a plain query following a tagged query', () => {
      const content = `sql\`SELECT * FROM t WHERE id = ${id}\`; db.prepare(\`SELECT * FROM t WHERE id = ${id}\`)`
      expect(scanSecurityContent(content)).toBe(SQL_REASON)
    })

    it('does not exempt unrelated tags', () => {
      expect(scanSecurityContent(`rawSql\`SELECT * FROM t WHERE id = ${id}\``)).toBe(SQL_REASON)
    })
  })

  describe('extension interceptor', () => {
    type ToolCallHandler = (
      event: { toolName: string; input: Record<string, unknown> },
      ctx: { cwd: string },
    ) => Promise<{ block?: boolean; reason?: string } | undefined>

    let handler: ToolCallHandler
    let contractCwd: string
    let bareCwd: string

    beforeAll(() => {
      contractCwd = mkdtempSync(join(tmpdir(), 'omp-build-contract-'))
      mkdirSync(join(contractCwd, '.dev'))
      writeFileSync(join(contractCwd, '.dev', 'stack.yml'), 'package_manager: bun\n')
      bareCwd = mkdtempSync(join(tmpdir(), 'omp-build-bare-'))

      let captured: ToolCallHandler | undefined
      ompBuildExtension(
        createExtensionApiStub({
          on: ((event: string, fn: unknown) => {
            if (event === 'tool_call') captured = fn as ToolCallHandler
          }) as ExtensionAPI['on'],
        }),
      )
      if (!captured) throw new Error('extension registered no tool_call handler')
      handler = captured
    })

    afterAll(() => {
      rmSync(contractCwd, { recursive: true, force: true })
      rmSync(bareCwd, { recursive: true, force: true })
    })

    it('blocks bare bun test', async () => {
      const verdict = await handler({ toolName: 'bash', input: { command: 'bun test' } }, { cwd: contractCwd })
      expect(verdict?.block).toBe(true)
      expect(verdict?.reason).toMatch(/bun test/i)
    })

    it('lets bun run test through', async () => {
      // The principal probe shells out to git. The escape hatch pins this
      // assertion to the bun-test branch, so the unit project never forks.
      vi.stubEnv('DEV_CORE_ALLOW_PRINCIPAL_SWITCH', '1')
      try {
        const verdict = await handler({ toolName: 'bash', input: { command: 'bun run test' } }, { cwd: contractCwd })
        expect(verdict).toBeUndefined()
      } finally {
        vi.unstubAllEnvs()
      }
    })

    it('blocks a write carrying a credential', async () => {
      const verdict = await handler({ toolName: 'write', input: { content: CREDENTIAL } }, { cwd: contractCwd })
      expect(verdict?.block).toBe(true)
      expect(verdict?.reason).toBe(`Security check: ${SECRET_REASON}`)
    })

    it('blocks an edit carrying a credential in new_string', async () => {
      // `edit` is the dominant tool in an agent loop; narrowing the branch to
      // `write` alone used to leave every test green (PR #531 review).
      const verdict = await handler({ toolName: 'edit', input: { new_string: CREDENTIAL } }, { cwd: contractCwd })
      expect(verdict?.block).toBe(true)
      expect(verdict?.reason).toBe(`Security check: ${SECRET_REASON}`)
    })

    it('blocks an edit carrying a credential in an OMP hashline', async () => {
      const verdict = await handler({ toolName: 'edit', input: { input: `+${CREDENTIAL}` } }, { cwd: contractCwd })
      expect(verdict?.block).toBe(true)
      expect(verdict?.reason).toBe(`Security check: ${SECRET_REASON}`)
    })

    it('blocks a bare bun test arriving under the cmd alias', async () => {
      const verdict = await handler({ toolName: 'bash', input: { cmd: 'bun test' } }, { cwd: contractCwd })
      expect(verdict?.block).toBe(true)
      expect(verdict?.reason).toMatch(/bun test/i)
    })

    it('lets a clean write through', async () => {
      const verdict = await handler(
        { toolName: 'write', input: { content: 'export const answer = 42\n' } },
        { cwd: contractCwd },
      )
      expect(verdict).toBeUndefined()
    })

    it('goes no-op, warning once, without a project contract', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      try {
        expect(await handler({ toolName: 'bash', input: { command: 'bun test' } }, { cwd: bareCwd })).toBeUndefined()
        expect(await handler({ toolName: 'bash', input: { command: 'bun test' } }, { cwd: bareCwd })).toBeUndefined()
        expect(warn).toHaveBeenCalledTimes(1)
        expect(warn.mock.calls[0]?.[0]).toContain('omp-build')
      } finally {
        warn.mockRestore()
      }
    })
  })
})
