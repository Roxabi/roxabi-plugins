import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'

const orchestrators = fileURLToPath(new URL('./orchestrators.ts', import.meta.url))

it('keeps one autonomy epoch across rebinds and never revives it after revocation', () => {
  const root = mkdtempSync(join(tmpdir(), 'review-autonomy-'))
  try {
    const child = spawnSync(
      'bun',
      [
        '-e',
        `
        import assert from 'node:assert/strict'
        import { dispatcher, registry, withRegistry } from ${JSON.stringify(orchestrators)}
        const first = dispatcher('session', 'instance-1', process.pid)
        const second = dispatcher('session', 'instance-2', process.pid)
        const stranger = dispatcher('other', 'instance-1', process.pid)
        const record = (kind, who) => withRegistry((_, add) => add(kind, who))

        // A rebind or revocation without a live epoch opens nothing.
        record('autonomy-resume', first)
        assert.equal(registry().resolve(first), undefined)
        record('autonomy-revoke', first)
        assert.equal(registry().resolve(first), undefined)

        record('delegate-blocks', first)
        record('revoke-blocks', first)
        const revokedManual = registry().resolve(first, false)
        record('autonomy', first)
        const opened = registry().resolve(first)
        assert.deepEqual(registry().resolve(first, false), revokedManual)
        assert.equal(registry().resolve(first, false).target, undefined)
        assert.ok(opened?.target && opened.autonomy === opened.id)
        assert.equal(registry().resolve(stranger), undefined)

        // Reactivation rebinds the holder but keeps the original consent identity.
        record('autonomy-resume', second)
        const rebound = registry().resolve(second)
        assert.equal(rebound.autonomy, opened.autonomy)
        assert.ok(rebound.id > opened.id)
        assert.equal(rebound.target.session, second.session)

        // Revocation ends the epoch: its id is closed and a rebind cannot revive it.
        record('autonomy-revoke', second)
        const revoked = registry().resolve(second)
        assert.equal(revoked.autonomy, opened.autonomy)
        assert.equal(revoked.target, undefined)
        record('autonomy-resume', first)
        assert.equal(registry().resolve(first).target, undefined)

        // A new opt-in is a new epoch; frozen reviews of the old one do not match it.
        record('autonomy', first)
        const reopened = registry().resolve(first)
        assert.ok(reopened.target)
        assert.notEqual(reopened.autonomy, opened.autonomy)

        // A manual block grant keeps its legacy shape and takes precedence while active.
        record('delegate-blocks', second)
        const manual = registry().resolve(first)
        assert.equal(manual.autonomy, undefined)
        assert.equal(manual.target.session, second.session)
        record('revoke-blocks', second)
        assert.equal(registry().resolve(first).autonomy, reopened.autonomy)
        record('autonomy-revoke', first)
        assert.equal(registry().resolve(first).target, undefined)
        `,
      ],
      { env: { ...process.env, OMP_REVIEW_LOOP_DIR: join(root, 'state') }, encoding: 'utf8', timeout: 20_000 },
    )
    expect(child.status, `${child.error ?? ''}\n${child.stderr}\n${child.stdout}`).toBe(0)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
