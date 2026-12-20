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
        import { Database } from 'bun:sqlite'
        import { join } from 'node:path'
        import { dispatcher, registry, withRegistry } from ${JSON.stringify(orchestrators)}
        const first = dispatcher('session', 'instance-1', process.pid)
        const second = dispatcher('session', 'instance-2', process.pid)
        const stranger = dispatcher('other', 'instance-1', process.pid)
        const manual = dispatcher('manual', 'instance-1', process.pid)
        withRegistry(() => {})
        const db = new Database(join(process.env.OMP_REVIEW_LOOP_DIR, 'orchestrators.sqlite'))
        const insert = (at, kind, who) =>
          db.run('INSERT INTO events (at,kind,owner,pid,session) VALUES (?,?,?,?,?)', [
            at,
            kind,
            who.owner,
            who.pid,
            who.session,
          ])

        insert(1, 'delegate-blocks', first)
        insert(2, 'revoke-blocks', first)
        insert(3, 'delegate-blocks', manual)
        insert(4, 'revoke-blocks', manual)
        assert.equal(registry().mandates.get(first.owner), undefined)
        assert.equal(registry().mandates.get(manual.owner), undefined)
        assert.equal(registry().resolve(first), undefined)
        assert.equal(registry().resolve(manual), undefined)
        assert.equal(registry().activeAt(first, 4), undefined)
        assert.equal(registry().activeAt(manual, 4), undefined)

        insert(10, 'autonomy-resume', first)
        insert(11, 'autonomy-revoke', first)
        assert.equal(registry().resolve(first), undefined)
        assert.equal(registry().mandates.get(first.owner), undefined)

        insert(100, 'autonomy', first)
        const opened = registry().resolve(first)
        assert.equal(opened.autonomy, opened.id)
        assert.equal(opened.target.session, first.session)
        assert.equal(registry().mandates.get(first.owner).id, opened.autonomy)
        assert.equal(registry().mandates.get(first.owner).event, opened.id)
        assert.equal(registry().mandates.get(first.owner).target.session, first.session)
        assert.equal(registry().resolve(stranger), undefined)
        assert.equal(registry().activeAt(first, 99), undefined)
        assert.equal(registry().activeAt(first, 100), undefined, 'a grant at T is not held at T')
        assert.equal(registry().activeAt(second, 101), undefined)
        assert.equal(registry().activeAt({ ...first, pid: first.pid + 1 }, 101), undefined)
        assert.equal(registry().activeAt(first, 101), opened.autonomy)
        assert.equal(registry().activeAt(first, 150), opened.autonomy)
        assert.equal(registry().activeAt(stranger, 150), undefined)

        insert(200, 'autonomy-resume', second)
        insert(250, 'offline', first)
        const rebound = registry().resolve(second)
        assert.equal(rebound.autonomy, opened.autonomy)
        assert.ok(rebound.id > opened.id)
        assert.equal(rebound.target.session, second.session)
        assert.equal(registry().mandates.get(first.owner).id, opened.autonomy)
        assert.equal(registry().mandates.get(first.owner).event, rebound.id)
        assert.equal(registry().mandates.get(first.owner).target.session, second.session)
        assert.equal(
          registry().activeAt(first, 150),
          opened.autonomy,
          'a clean shutdown after dispatch keeps the superseded holder',
        )
        assert.equal(
          registry().activeAt(first, 200),
          opened.autonomy,
          'a rebind at T still leaves the previous instance holding at T when it shuts down after T',
        )
        assert.equal(registry().activeAt(second, 200), undefined, 'a rebind at T is not held by the new instance at T')
        assert.equal(registry().activeAt(first, 201), undefined)
        assert.equal(registry().activeAt(second, 201), opened.autonomy)
        insert(260, 'online', first)

        insert(300, 'autonomy-revoke', second)
        const revoked = registry().resolve(second)
        assert.equal(revoked.autonomy, opened.autonomy)
        assert.equal(revoked.target, undefined)
        assert.equal(registry().mandates.get(first.owner).target, undefined)
        assert.equal(registry().activeAt(second, 299), opened.autonomy)
        assert.equal(registry().activeAt(first, 299), undefined)
        assert.equal(registry().activeAt(second, 300), undefined, 'a revoke at T ends the epoch at T')
        assert.equal(registry().activeAt(first, 300), undefined)
        assert.equal(registry().activeAt(second, 301), undefined)
        insert(310, 'autonomy-resume', first)
        assert.equal(registry().resolve(first).target, undefined)
        assert.equal(registry().activeAt(first, 310), undefined)
        assert.equal(registry().activeAt(second, 310), undefined)

        insert(400, 'autonomy', first)
        const reopened = registry().resolve(first)
        assert.ok(reopened.target)
        assert.notEqual(reopened.autonomy, opened.autonomy)
        assert.equal(registry().activeAt(first, 150), opened.autonomy)
        assert.notEqual(registry().activeAt(first, 150), reopened.autonomy)
        assert.equal(registry().activeAt(first, 399), undefined)
        assert.equal(registry().activeAt(first, 400), undefined, 'a new grant at T is not held at T')
        assert.equal(registry().activeAt(first, 401), reopened.autonomy)
        assert.notEqual(registry().activeAt(first, 401), opened.autonomy)
        assert.equal(registry().activeAt(second, 401), undefined)
        assert.equal(registry().mandates.get(manual.owner), undefined)
        assert.equal(registry().resolve(manual), undefined)

        insert(500, 'offline', first)
        insert(700, 'autonomy-resume', second)
        assert.equal(
          registry().activeAt(first, 550),
          undefined,
          'a launch naming the old instance inside the offline interval gets none',
        )
        insert(600, 'online', first)
        insert(680, 'offline', first)
        assert.equal(
          registry().activeAt(first, 550),
          undefined,
          'an instant inside the offline interval stays ineligible after the holder returns',
        )
        assert.equal(
          registry().activeAt(first, 650),
          reopened.autonomy,
          'an online return keeps a superseded holder only when shutdown is recorded after that instant',
        )
        assert.equal(registry().activeAt(first, 600), undefined, 'an online event at T is not held at T')
        assert.equal(registry().activeAt(first, 750), undefined)
        assert.equal(registry().activeAt(second, 750), reopened.autonomy)
        db.close()
        `,
      ],
      { env: { ...process.env, OMP_REVIEW_LOOP_DIR: join(root, 'state') }, encoding: 'utf8', timeout: 20_000 },
    )
    expect(child.status, `${child.error ?? ''}\n${child.stderr}\n${child.stdout}`).toBe(0)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

it('counts a superseded holder only after that session records offline past the dispatch', () => {
  const root = mkdtempSync(join(tmpdir(), 'review-autonomy-'))
  try {
    const child = spawnSync(
      'bun',
      [
        '-e',
        `
        import assert from 'node:assert/strict'
        import { Database } from 'bun:sqlite'
        import { join } from 'node:path'
        import { dispatcher, registry, withRegistry } from ${JSON.stringify(orchestrators)}
        const first = dispatcher('session', 'instance-1', process.pid)
        const second = dispatcher('session', 'instance-2', process.pid)
        withRegistry(() => {})
        const db = new Database(join(process.env.OMP_REVIEW_LOOP_DIR, 'orchestrators.sqlite'))
        const insert = (at, kind, who) =>
          db.run('INSERT INTO events (at,kind,owner,pid,session) VALUES (?,?,?,?,?)', [
            at,
            kind,
            who.owner,
            who.pid,
            who.session,
          ])

        insert(100, 'autonomy', first)
        const epoch = registry().resolve(first).autonomy
        assert.equal(registry().activeAt(first, 120), epoch, 'a holder that is still current needs no presence row')
        insert(400, 'autonomy-resume', second)
        assert.equal(
          registry().activeAt(first, 120),
          undefined,
          'a superseded holder with no offline row after dispatch gets none',
        )
        assert.equal(registry().activeAt(second, 450), epoch, 'the current holder needs no presence row')
        insert(450, 'offline', second)
        assert.equal(registry().activeAt(second, 450), undefined, 'an offline event at the dispatch instant grants none')
        insert(200, 'offline', first)
        insert(250, 'offline', first)
        assert.equal(
          registry().activeAt(first, 200),
          undefined,
          'an offline event exactly at dispatch grants none even when a later shutdown exists',
        )
        assert.equal(
          registry().activeAt(first, 150),
          epoch,
          'a superseded holder that recorded offline after dispatch keeps the epoch',
        )
        db.close()
        `,
      ],
      { env: { ...process.env, OMP_REVIEW_LOOP_DIR: join(root, 'state') }, encoding: 'utf8', timeout: 20_000 },
    )
    expect(child.status, `${child.error ?? ''}\n${child.stderr}\n${child.stdout}`).toBe(0)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
