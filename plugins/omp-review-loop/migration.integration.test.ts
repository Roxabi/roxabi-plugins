import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'

function scenario(body: string) {
  const root = mkdtempSync(join(tmpdir(), 'repository-reviews-'))
  try {
    const child = spawnSync(
      'bun',
      [
        '-e',
        `
      import assert from 'node:assert/strict'
      import { execFileSync } from 'node:child_process'
      import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
      import { join } from 'node:path'
      import { Database } from 'bun:sqlite'
      import { decisionHistoryReport, decisionNumber, findDecision } from './decisions.ts'
      import { journalPath, openJournal, readEntries, repositoryJournal, repositoryPath, repositoryRoute, routeFile } from './journal.ts'
      import { inbox } from './inbox.ts'
      import { adoptLocal, defer, inventory, migrate } from './migrate.ts'
      import { inReviewedTree, reviewWorkspace } from './workspace.ts'
      import { detectPendingOperatorDecisionIds, detectReviewLoopPr } from '../omp-identity/state.ts'
      const root = realpathSync(process.env.TEST_ROOT)
      writeFileSync(join(root, 'gh'), '#!/bin/sh\\nprintf "%s\\\\n" "$TEST_REPO"\\n', {mode:0o700})
      function init(name) {
        const tree = join(root, name)
        execFileSync('git',['init','-q',tree])
        execFileSync('git',['remote','add','origin','https://github.com/example/widget.git'],{cwd:tree})
        return tree
      }
      const tree = init('project')
      const other = init('other')
      const common = join(tree,'.git')
      const path = journalPath(common)
      const start = (pr, digit, extra = {}) => ({kind:'begin',pr,sha:digit.repeat(40),tier:'L',budget:'strict',stream:'editor',...extra})
      const approval = (review,sha) => ({kind:'verdict',review,sha,verdict:'approve',findings:[]})
      const before = reviewWorkspace()
      const peer = reviewWorkspace()
      const legacy = openJournal(common)
      const append = (event) => legacy.append(legacy.lastId(),tree,event).id
      try {
        ${body}
      } finally {
        peer.close()
        before.close()
      }
    `,
      ],
      {
        cwd: import.meta.dirname,
        env: {
          ...process.env,
          TEST_ROOT: root,
          TEST_REPO: '2002',
          PATH: `${root}:${process.env.PATH}`,
          OMP_REVIEW_LOOP_DIR: join(root, 'state'),
        },
        encoding: 'utf8',
        timeout: 20_000,
      },
    )
    expect(child.status, child.error?.message ?? child.stderr).toBe(0)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

it('separates interleaved reviews without changing the receipt, D-number, old PRs or shared hold', () => {
  scenario(`
    const old = [], current = []
    for (let pr=105;pr<=115;pr++) {
      const review = append(start(pr,'a'))
      old.push(review)
      if (pr<108) {
        const id = append(start(pr-5,'b'))
        current.push(id)
        append(approval(id))
      }
      append(approval(review))
    }
    const parent = append(start(103,'c'))
    current.push(parent)
    append({kind:'verdict',review:parent,verdict:'block',findings:[{surface:'save',invariant:'no loss',mechanism:'stale value',category:'A'}]})
    append({kind:'compared',review:parent,matches:[]})
    legacy.close()
    const db = new Database(path)
    const decision = {kind:'scope',problem:'Draft lost',action:'Change save',cost:'One more write',check:'Refresh'}
    const receipt = 4096
    db.run('INSERT INTO entries VALUES (?,?,?,?)',[receipt,Date.now(),tree,JSON.stringify({kind:'decision',review:parent,decision})])
    db.close()
    const writer = openJournal(common)
    const confirmed = writer.append(receipt,tree,{kind:'operator',review:parent,action:'confirm'})
    const first = writer.append(confirmed.id,tree,start(104,'d',{from:103,appliedDecision:receipt}))
    current.push(first.id)
    writer.append(first.id,tree,approval(first.id))
    writer.close()
    const ref = decisionNumber(path,receipt)
    assert.ok(ref)
    const original = readEntries(path)
    const initialBytes = readFileSync(path)
    const plan = {journal:inventory()[0].journal,groups:[
      {repository:'github:1001',reviews:old},
      {repository:'github:2002',reviews:current,checkouts:[tree]},
    ]}
    assert.throws(()=>before.get(tree,true),/migrat/i)
    assert.throws(()=>peer.get(other,true),/migrat/i)
    const split=structuredClone(plan)
    split.groups[0].reviews.push(split.groups[1].reviews.pop())
    assert.throws(()=>migrate(split))
    const preview = migrate(plan)
    assert.equal(preview.applied,false)
    assert.equal(existsSync(routeFile()),false)
    assert.deepEqual(readFileSync(path),initialBytes)
    assert.equal(migrate(plan,preview.digest).applied,true)
    assert.throws(()=>migrate(plan,preview.digest),/already assigned/)
    assert.deepEqual(readEntries(path).map(({id,at,tree,event})=>({id,at,tree,event})),original)
    const loop = before.get(tree,true)
    assert.equal(loop.hasPR(100),true)
    assert.equal(loop.hasPR(104),true)
    assert.equal(loop.hasPR(105),false)
    assert.equal(loop.hasPR(115),false)
    assert.equal(detectReviewLoopPr(common,tree,'d'.repeat(40)),104)
    assert.equal(detectReviewLoopPr(common,tree,'a'.repeat(40)),undefined)
    const next = start(105,'e',{from:103,appliedDecision:receipt})
    const opened = await loop.run(next)
    assert.equal(opened.phase,'reviewing')
    assert.equal(detectReviewLoopPr(common,tree),105)
    const second = peer.get(other,true)
    assert.equal(second.gate(),undefined)
    await assert.rejects(second.run(next),/pending review/)
    await assert.rejects(second.run(approval(opened.review,next.sha)),/active review/)
    await loop.run(approval(opened.review,next.sha))
    await assert.rejects(second.run(start(105,'f',{budget:'bounded'})),/budget/)
    assert.equal(decisionNumber(path,receipt),ref)
    assert.equal(findDecision(ref).outcome,'confirmed')
    assert.deepEqual(decisionHistoryReport().unreadable,[])
    assert.equal(decisionHistoryReport().records.length,1)
    assert.equal(opened.from,103)
    assert.deepEqual(opened.priorDecision,decision)
    await assert.rejects(second.run(start(106,'f',{from:103,appliedDecision:receipt-1})),/authorized correction/)
    process.env.TEST_REPO='1001'
    const archived=reviewWorkspace()
    const former=archived.get(init('archive'),true)
    for(let pr=105;pr<=115;pr++) assert.equal(former.approved(pr,'a'.repeat(40)),true)
    assert.equal(former.hasPR(103),false)
    assert.equal(former.approved(105,next.sha),false)
    await assert.rejects(former.run(start(116,'f',{from:103,appliedDecision:receipt})),/predecessor/)
    archived.close()
  `)
})

it('defers a second clone without rewriting it and pauses its PRs', () => {
  scenario(`
    const reviewA = append(start(3,'a',{stream:'notes'}))
    append({kind:'verdict',review:reviewA,sha:'a'.repeat(40),verdict:'block',findings:[{surface:'s',invariant:'i',mechanism:'m',category:'A'}]})
    append({kind:'compared',review:reviewA,matches:[]})
    const decision = {kind:'technical',problem:'Twice',action:'Store the key',cost:'A constraint',check:'Retry once'}
    const receipt = append({kind:'decision',review:reviewA,decision})
    append({kind:'operator',review:reviewA,action:'confirm'})
    legacy.close()
    const planA = {journal:inventory()[0].journal,groups:[{repository:'github:2002',reviews:[reviewA],checkouts:[tree]}]}
    migrate(planA, migrate(planA).digest)
    const bCommon = join(other,'.git')
    const bPath = journalPath(bCommon)
    const bJournal = openJournal(bCommon)
    const reviewB = bJournal.append(bJournal.lastId(), other, start(7,'b')).id
    bJournal.append(reviewB, other, {kind:'verdict',review:reviewB,sha:'b'.repeat(40),verdict:'block',findings:[{surface:'s',invariant:'i',mechanism:'m',category:'A'}]})
    bJournal.append(bJournal.lastId(), other, {kind:'compared',review:reviewB,matches:[]})
    const hold = {kind:'scope',problem:'Draft lost',action:'Change save',cost:'One more write',check:'Refresh'}
    const deferredDecision = bJournal.append(bJournal.lastId(), other, {kind:'decision',review:reviewB,decision:hold,arbitration:{actor:'operator',reason:'Needs a person'}}).id
    bJournal.close()
    assert.equal(receipt, deferredDecision)
    const bytes = readFileSync(bPath)
    const name = bPath.slice(bPath.lastIndexOf('/') + 1, -7)
    const planB = {journal:name, repository:'github:2002', reviews:[reviewB], checkouts:[other]}
    assert.throws(() => peer.get(other, true), /migrat/i)
    process.env.TEST_REPO = '3003'
    const blocked = reviewWorkspace()
    assert.throws(() => blocked.get(init('blocked'), true), /[Uu]nassigned/)
    blocked.close()
    process.env.TEST_REPO = '2002'
    assert.throws(() => defer({...planB, reviews:[reviewB, reviewB + 1]}), /mixed/)
    assert.throws(() => defer({...planB, repository:'github:1001'}), /another repository/)
    const preview = defer(planB)
    assert.equal(preview.applied, false)
    assert.deepEqual(preview.preview.paused.prs, [7])
    assert.deepEqual(preview.preview.paused.streams, ['editor'])
    assert.equal(preview.preview.paused.held[0].pr, 7)
    assert.equal(preview.preview.paused.budgets[0].budget, 'strict')
    assert.deepEqual(readFileSync(bPath), bytes)
    const extra = openJournal(bCommon)
    extra.append(extra.lastId(), other, {kind:'guard',review:reviewB,tool:'bash'})
    extra.close()
    assert.throws(() => defer(planB, preview.digest), /stale/)
    writeFileSync(bPath, bytes)
    const again = defer(planB)
    const primary = repositoryPath('github:2002')
    const primaryBytes = readFileSync(primary)
    const primaryDb = new Database(primary)
    const nextId = primaryDb.query('SELECT MAX(id) AS id FROM entries').get().id + 1
    primaryDb.run('INSERT INTO entries VALUES (?, ?, ?, ?)', [nextId, Date.now(), tree, JSON.stringify({kind:'guard',review:reviewA,tool:'bash'})])
    primaryDb.run('INSERT INTO review_identity VALUES (?, ?, ?)', [nextId, 'github:2002', 'unbound'])
    primaryDb.close()
    assert.throws(() => defer(planB, again.digest), /stale/)
    writeFileSync(primary, primaryBytes)
    const fresh = defer(planB)
    assert.equal(defer(planB, fresh.digest).applied, true)
    assert.deepEqual(readFileSync(bPath), bytes)
    assert.equal(inbox().some((item) => item.path === bPath), false)
    const ref = decisionNumber(bPath, deferredDecision)
    assert.ok(ref)
    assert.equal(findDecision(ref).path, bPath)
    assert.equal(findDecision(ref).decisionId, deferredDecision)
    const opened = openJournal(bCommon)
    assert.throws(() => opened.append(opened.lastId(), other, {kind:'guard',review:reviewB,tool:'write'}), /[Dd]eferred/)
    opened.close()
    assert.deepEqual(readFileSync(bPath), bytes)
    const loop = before.get(tree, true)
    const primaryCount = readEntries(primary).length
    await assert.rejects(loop.run(start(7,'c',{stream:'notes'})), /deferred/)
    await assert.rejects(loop.run(start(11,'c',{stream:'editor'})), /deferred/)
    await assert.rejects(loop.run(start(12,'c',{stream:'notes',from:7,appliedDecision:deferredDecision})), /deferred/)
    assert.equal(readEntries(primary).length, primaryCount)
    assert.equal(findDecision(ref).decisionId, deferredDecision)
    const next = await loop.run(start(8,'d',{stream:'notes',from:3,appliedDecision:receipt}))
    assert.equal(next.phase, 'reviewing')
    assert.equal(next.from, 3)
    assert.deepEqual(next.priorDecision, decision)
    const foreign = await peer.get(other, true).run(start(9,'e',{stream:'notes'}))
    assert.equal(foreign.phase, 'reviewing')
    process.env.TEST_REPO = '3003'
    const third = reviewWorkspace()
    const begun = await third.get(init('fresh'), true).run(start(1,'f',{stream:'notes'}))
    assert.equal(begun.phase, 'reviewing')
    third.close()
    assert.deepEqual(readFileSync(bPath), bytes)
  `)
})

it('keeps equal PR numbers, predecessors and receipts isolated in a shared journal', () => {
  scenario(`
    const decision = {kind:'technical',problem:'Twice',action:'Store the key',cost:'A constraint',check:'Retry once'}
    const finding = {surface:'s',invariant:'i',mechanism:'m',category:'A'}
    function lineage(pr, childPr, digit, childDigit, stream) {
      const parent = append(start(pr,digit,{stream}))
      append({kind:'verdict',review:parent,sha:digit.repeat(40),verdict:'block',findings:[finding]})
      append({kind:'compared',review:parent,matches:[]})
      const receipt = append({kind:'decision',review:parent,decision})
      append({kind:'operator',review:parent,action:'confirm'})
      const child = append(start(childPr,childDigit,{stream,from:pr,appliedDecision:receipt}))
      append(approval(child,childDigit.repeat(40)))
      return {parent, child, receipt}
    }
    const left = lineage(7,8,'a','b','alpha')
    const right = lineage(7,9,'c','d','beta')
    legacy.close()
    const plan = {journal:inventory()[0].journal,groups:[
      {repository:'github:1001',reviews:[left.parent,left.child]},
      {repository:'github:2002',reviews:[right.parent,right.child],checkouts:[tree]},
    ]}
    assert.equal(migrate(plan, migrate(plan).digest).applied, true)
    const owned = before.get(tree, true)
    assert.equal(owned.hasPR(7), true)
    assert.equal(owned.hasPR(8), false)
    assert.equal(owned.approved(7,'a'.repeat(40)), false)
    await assert.rejects(owned.run(start(11,'f',{stream:'beta',from:7,appliedDecision:left.receipt})), /authorized correction/)
    const continued = await owned.run(start(10,'e',{stream:'beta',from:7,appliedDecision:right.receipt}))
    assert.equal(continued.phase, 'reviewing')
    assert.equal(continued.from, 7)
    assert.deepEqual(continued.priorDecision, decision)
    process.env.TEST_REPO = '1001'
    const otherWs = reviewWorkspace()
    const former = otherWs.get(init('archive'), true)
    assert.equal(former.hasPR(7), true)
    assert.equal(former.hasPR(9), false)
    assert.equal(former.approved(7,'c'.repeat(40)), false)
    await assert.rejects(former.run(start(13,'d',{stream:'alpha',from:7,appliedDecision:right.receipt})), /authorized correction/)
    const otherNext = await former.run(start(12,'b',{stream:'alpha',from:7,appliedDecision:left.receipt}))
    assert.equal(otherNext.phase, 'reviewing')
    assert.equal(otherNext.from, 7)
    assert.deepEqual(otherNext.priorDecision, decision)
    otherWs.close()
  `)
})

it('reopens a cached status when another session creates the checkout marker', () => {
  scenario(`
    const review = append(start(3,'a'))
    append(approval(review,'a'.repeat(40)))
    legacy.close()
    const plan = {journal:inventory()[0].journal,groups:[{repository:'github:2002',reviews:[review],checkouts:[tree]}]}
    migrate(plan, migrate(plan).digest)
    rmSync(join(common,'omp-review-loop.checkout'))
    assert.equal(before.get(tree).status().phase, 'idle')
    const held = await peer.get(tree, true).run(start(7,'b'))
    assert.equal(held.phase, 'reviewing')
    const seen = before.get(tree).status()
    assert.equal(seen.pr, 7)
    assert.equal(seen.phase, 'reviewing')
    assert.equal(before.get(tree).gate('write').pr, 7)
  `)
})

it('refuses incomplete, conflicting or stale assignments and preserves a pending hold in its checkout', () => {
  scenario(`
    const review = append(start(4,'a'))
    const cli = (...args) => JSON.parse(execFileSync(process.execPath,['migrate.ts',...args],{encoding:'utf8'}))
    const plan = {journal:cli()[0].journal,groups:[{repository:'github:2002',reviews:[review],checkouts:[tree]}]}
    assert.throws(()=>migrate({...plan,groups:[{repository:'github:2002',reviews:[review]}]}))
    assert.throws(()=>migrate({...plan,groups:[{...plan.groups[0],repository:'github:999'}]}))
    assert.throws(()=>migrate({...plan,groups:[...plan.groups,...plan.groups]}))
    const preview = migrate(plan)
    append({kind:'guard',review,tool:'write'})
    legacy.close()
    assert.throws(()=>migrate(plan,preview.digest),/stale/)
    assert.equal(existsSync(routeFile()),false)
    const file = join(root,'plan.json')
    writeFileSync(file, JSON.stringify(plan))
    const freshPreview = cli(file)
    assert.equal(freshPreview.preview[0].reviews[0].review,review)
    assert.equal(cli(file,'--confirm',freshPreview.digest).applied,true)
    assert.equal(before.get(tree).gate().review,review)
    const originalPath = repositoryPath('github:2002')
    const moved = join(root,'moved')
    renameSync(tree,moved)
    const stale = before.get(moved)
    assert.equal(stale.gate().review,review)
    init('project')
    const fresh = peer.get(tree,true)
    assert.equal(fresh.gate(),undefined)
    assert.equal(detectReviewLoopPr(common,tree),undefined)
    await assert.rejects(fresh.run(start(4,'b')),/pending review/)
    assert.throws(()=>inReviewedTree(tree,originalPath,loop=>loop.operator(review,'stop',undefined)))
    await stale.run(approval(review,'a'.repeat(40)))
    assert.equal(fresh.approved(4,'a'.repeat(40)),true)
  `)
})

it('requires explicit adoption when a local-only repository acquires a GitHub origin', () => {
  scenario(`
    legacy.close()
    execFileSync('git',['remote','remove','origin'],{cwd:tree})
    const loop = before.get(tree,true)
    const held = await loop.run(start(6,'a'))
    const pathBefore = before.journalPath(tree)
    execFileSync('git',['remote','add','origin','git@github.com:example/widget.git'],{cwd:tree})
    assert.throws(()=>before.get(tree,true))
    const preview = adoptLocal(tree)
    assert.equal(preview.preview.repository,'github:2002')
    assert.equal(repositoryRoute('github:2002').path, journalPath('github:2002'))
    adoptLocal(tree,preview.digest)
    assert.equal(repositoryPath('github:2002'),pathBefore)
    assert.equal(detectReviewLoopPr(common,tree),6)
    const second = peer.get(other,true)
    await assert.rejects(second.run(start(6,'b')),/pending review/)
    assert.equal(before.get(tree,true).gate().review,held.review)
  `)
})

it('scopes the standalone PR and pending-decision readers after a same-path repository replacement', () => {
  scenario(`
    const original = append(start(7,'a'))
    append(approval(original))
    legacy.close()
    const plan = {journal:inventory()[0].journal,groups:[{repository:'github:2002',reviews:[original],checkouts:[tree]}]}
    migrate(plan,migrate(plan).digest)
    const loop = before.get(tree,true)
    const begin = await loop.run(start(8,'b'))
    await loop.run({kind:'verdict',review:begin.review,sha:begin.sha,verdict:'block',findings:[{surface:'save',invariant:'no loss',mechanism:'stale value',category:'A'}]}, async()=>[])
    const proposed = await loop.run({kind:'decision',review:begin.review,decision:{kind:'scope',problem:'Draft lost',action:'Change save',cost:'One more write',check:'Refresh'}})
    assert.equal(proposed.phase,'operator')
    assert.equal(detectPendingOperatorDecisionIds([common]).length,1)
    renameSync(tree,join(root,'previous'))
    process.env.TEST_REPO='3003'
    init('project')
    const replacement=before.get(tree,true)
    assert.equal(replacement.hasPR(7),false)
    assert.equal(detectReviewLoopPr(common,tree),undefined)
    assert.deepEqual(detectPendingOperatorDecisionIds([common]),[])
    assert.equal((await replacement.run(start(8,'b'))).phase,'reviewing')
    assert.equal(detectReviewLoopPr(common,tree),8)
    assert.equal(detectPendingOperatorDecisionIds([join(root,'previous','.git')]).length,1)
  `)
})

it('retries migration when the repository index was published without a schema', () => {
  for (const kind of ['file', 'schema']) {
    scenario(`
      const review = append(start(4,'a'))
      append(approval(review))
      legacy.close()
      const plan = {journal:inventory()[0].journal,groups:[{repository:'github:2002',reviews:[review]}]}
      mkdirSync(join(root,'state'),{recursive:true})
      const file = routeFile()
      if (${JSON.stringify(kind)} === 'file') {
        const foreign = new Database(file)
        foreign.run('CREATE TABLE meta (k TEXT)')
        foreign.close()
        assert.throws(() => repositoryRoute('github:2002'), /Review repository index is unavailable/)
        rmSync(file)
        writeFileSync(file, '')
      } else {
        const db = new Database(file)
        db.run('PRAGMA user_version = 1')
        db.close()
        const probe = new Database(file,{readonly:true})
        assert.equal(probe.query("SELECT name FROM sqlite_master WHERE type='table'").all().length, 0)
        probe.close()
      }
      assert.equal(repositoryRoute('github:2002').partition, 'github:2002')
      const planted = readFileSync(file)
      const preview = migrate(plan)
      assert.equal(preview.applied, false)
      assert.deepEqual(readFileSync(file), planted)
      assert.equal(migrate(plan, preview.digest).applied, true)
      const loop = before.get(tree, true)
      assert.equal(loop.hasPR(4), true)
      assert.equal(loop.approved(4, 'a'.repeat(40)), true)
      assert.equal(loop.gate(), undefined)
    `)
  }
})

it('binds a held review when its clone moved before migration', () => {
  scenario(`
    const review = append(start(4,'a'))
    const side = init('side')
    const extra = legacy.append(legacy.lastId(), side, start(8,'b')).id
    legacy.append(extra, side, approval(extra, 'b'.repeat(40)))
    legacy.close()
    const moved = join(root, 'moved')
    renameSync(tree, moved)
    const journal = inventory()[0].journal
    const group = {repository:'github:2002', reviews:[review, extra]}
    assert.throws(() => migrate({journal, groups:[{...group, checkouts:[moved]}]}), /original tree/)
    assert.throws(() => migrate({journal, groups:[group]}), /explicit original checkout/)
    const plan = {journal, groups:[{...group, checkouts:[{tree:moved, original:tree}, side]}]}
    assert.throws(() => migrate({journal, groups:[{...group, checkouts:[{tree:moved, original:tree}, {tree:moved, original:tree}]}]}), /once/)
    const preview = migrate(plan)
    assert.equal(preview.applied, false)
    assert.deepEqual(preview.preview[0].mappings, [{tree:moved, original:tree}, {tree:side, original:side}])
    const swapped = {journal, groups:[{...group, checkouts:[{tree:side, original:tree}, {tree:moved, original:side}]}]}
    const other = migrate(swapped)
    assert.notEqual(other.digest, preview.digest)
    assert.throws(() => migrate(swapped, preview.digest), /stale/)
    assert.equal(migrate(plan, preview.digest).applied, true)
    const loop = before.get(moved, true)
    assert.equal(loop.status().review, review)
    assert.equal(loop.gate().review, review)
    await loop.run(approval(review, 'a'.repeat(40)))
    assert.equal(loop.approved(4, 'a'.repeat(40)), true)
    assert.equal(peer.get(side, true).approved(8, 'b'.repeat(40)), true)
    assert.equal(peer.get(side).gate(), undefined)
  `)
})

it('keeps a cross-repository comparison without merging the cited review', () => {
  scenario(`
    const finding = {surface:'save', invariant:'no loss', mechanism:'stale value', category:'A'}
    const blocked = append(start(3,'a'))
    append({kind:'verdict', review:blocked, sha:'a'.repeat(40), verdict:'block', findings:[finding]})
    append({kind:'compared', review:blocked, matches:[]})
    const decision = {kind:'scope', problem:'Draft lost', action:'Change save', cost:'One more write', check:'Refresh'}
    append({kind:'decision', review:blocked, decision})
    append({kind:'operator', review:blocked, action:'confirm'})
    const later = append(start(9,'b'))
    append({kind:'verdict', review:later, sha:'b'.repeat(40), verdict:'block', findings:[finding]})
    append({kind:'compared', review:later, matches:[{current:0, review:blocked, previous:0, axis:'invariant', reason:'same invariant'}]})
    append({kind:'decision', review:later, decision})
    append({kind:'operator', review:later, action:'confirm'})
    legacy.close()
    const journal = inventory()[0].journal
    const plan = {journal, groups:[
      {repository:'github:1001', reviews:[blocked]},
      {repository:'github:2002', reviews:[later], checkouts:[tree]},
    ]}
    const db = new Database(path)
    const row = db.query('SELECT id, payload FROM entries WHERE instr(payload, ?)').get('same invariant')
    const event = JSON.parse(row.payload)
    event.matches[0].review = 99999
    db.run('UPDATE entries SET payload = ? WHERE id = ?', [JSON.stringify(event), row.id])
    assert.throws(() => migrate(plan), /prior blocker/)
    event.matches[0].review = blocked
    db.run('UPDATE entries SET payload = ? WHERE id = ?', [JSON.stringify(event), row.id])
    db.close()
    const preview = migrate(plan)
    assert.equal(preview.applied, false)
    assert.equal(migrate(plan, preview.digest).applied, true)
    const owned = readEntries(path).filter((entry) => entry.repository === 'github:1001')
    const loop = before.get(tree, true)
    const status = loop.status()
    assert.equal(status.review, later)
    assert.equal(status.matches[0].review, blocked)
    assert.equal(status.matches[0].axis, 'invariant')
    assert.equal(status.matches[0].pr, undefined)
    const opened = await loop.run(start(10,'c'))
    assert.equal(opened.phase, 'reviewing')
    let seen = []
    await loop.run({kind:'verdict', review:opened.review, sha:opened.sha, verdict:'block', findings:[finding]}, async (_current, history) => {
      seen = history.map((item) => item.review)
      return []
    })
    assert.equal(seen.includes(blocked), false)
    assert.equal(seen.includes(later), true)
    assert.deepEqual(readEntries(path).filter((entry) => entry.repository === 'github:1001'), owned)
    process.env.TEST_REPO = '1001'
    const archived = reviewWorkspace()
    const former = archived.get(init('archive'), true)
    assert.equal(former.hasPR(3), true)
    assert.equal(former.hasPR(9), false)
    assert.equal(former.hasPR(10), false)
    assert.equal(former.approved(10, 'c'.repeat(40)), false)
    archived.close()
  `)
})

it('pauses an adopted route by its partition from either clone', () => {
  scenario(`
    legacy.close()
    execFileSync('git',['remote','remove','origin'],{cwd:tree})
    const local = before.get(tree, true)
    const held = await local.run(start(3,'a',{stream:'notes'}))
    await local.run(approval(held.review, 'a'.repeat(40)))
    execFileSync('git',['remote','add','origin','git@github.com:example/widget.git'],{cwd:tree})
    adoptLocal(tree, adoptLocal(tree).digest)
    assert.equal(repositoryRoute('github:2002').partition.startsWith('local:'), true)
    const bCommon = join(other,'.git')
    const bJournal = openJournal(bCommon)
    const reviewB = bJournal.append(bJournal.lastId(), other, start(7,'b',{stream:'editor'})).id
    bJournal.close()
    const bPath = journalPath(bCommon)
    const planB = {journal:bPath.slice(bPath.lastIndexOf('/') + 1, -7), repository:'github:2002', reviews:[reviewB], checkouts:[other]}
    assert.equal(defer(planB, defer(planB).digest).applied, true)
    const loopA = before.get(tree, true)
    await assert.rejects(loopA.run(start(7,'c',{stream:'notes'})), /deferred/)
    await assert.rejects(loopA.run(start(11,'c',{stream:'editor'})), /deferred/)
    const loopB = peer.get(other, true)
    await assert.rejects(loopB.run(start(7,'d',{stream:'notes'})), /deferred/)
    await assert.rejects(loopB.run(start(11,'d',{stream:'editor'})), /deferred/)
  `)
})

it('refuses a begin prepared before the deferral was confirmed', () => {
  scenario(`
    const reviewA = append(start(3,'a',{stream:'notes'}))
    append(approval(reviewA))
    legacy.close()
    const planA = {journal:inventory()[0].journal,groups:[{repository:'github:2002',reviews:[reviewA],checkouts:[tree]}]}
    migrate(planA, migrate(planA).digest)
    const loop = before.get(tree, true)
    const bCommon = join(other,'.git')
    const bJournal = openJournal(bCommon)
    const reviewB = bJournal.append(bJournal.lastId(), other, start(7,'b')).id
    bJournal.close()
    const bPath = journalPath(bCommon)
    const planB = {journal:bPath.slice(bPath.lastIndexOf('/') + 1, -7), repository:'github:2002', reviews:[reviewB], checkouts:[other]}
    const primary = repositoryPath('github:2002')
    const bytes = readFileSync(primary)
    assert.equal(defer(planB, defer(planB).digest).applied, true)
    await assert.rejects(loop.run(start(7,'c',{stream:'notes'})), /deferred/)
    assert.deepEqual(readFileSync(primary), bytes)
  `)
})

it('refuses a deferral whose recorded checkout moved or belongs to another repository', () => {
  scenario(`
    writeFileSync(join(root,'gh'), ['#!/bin/sh','case "$4" in','repos/example/widget) printf "2002\\\\n";;','repos/example/other) printf "1001\\\\n";;','*) exit 1;;','esac',''].join('\\n'), {mode:0o700})
    execFileSync('git',['remote','set-url','origin','https://github.com/example/other.git'],{cwd:other})
    const reviewA = append(start(3,'a'))
    append(approval(reviewA))
    legacy.close()
    const planA = {journal:inventory()[0].journal,groups:[{repository:'github:2002',reviews:[reviewA],checkouts:[tree]}]}
    migrate(planA, migrate(planA).digest)
    const bCommon = join(other,'.git')
    const mixed = openJournal(bCommon)
    const onA = mixed.append(mixed.lastId(), tree, start(4,'b')).id
    const onB = mixed.append(mixed.lastId(), other, start(5,'c',{stream:'notes'})).id
    mixed.close()
    const mixedName = journalPath(bCommon).slice(journalPath(bCommon).lastIndexOf('/') + 1, -7)
    assert.throws(() => defer({journal:mixedName, repository:'github:2002', reviews:[onA, onB], checkouts:[{tree, original:other}]}), /another repository/)
    const third = init('third')
    const thirdCommon = join(third,'.git')
    const uncovered = openJournal(thirdCommon)
    const review = uncovered.append(uncovered.lastId(), third, start(7,'d')).id
    uncovered.close()
    renameSync(third, join(root,'third-moved'))
    const name = journalPath(thirdCommon).slice(journalPath(thirdCommon).lastIndexOf('/') + 1, -7)
    assert.throws(() => defer({journal:name, repository:'github:2002', reviews:[review]}), /#1175/)
  `)
})

it('refuses a begin whose route index appears before the append transaction', () => {
  scenario(`
    legacy.close()
    execFileSync('git',['remote','remove','origin'],{cwd:tree})
    const local = before.get(tree,true)
    const held = await local.run(start(3,'a',{stream:'notes'}))
    await local.run(approval(held.review,'a'.repeat(40)))
    const primary = before.journalPath(tree)
    execFileSync('git',['remote','add','origin','git@github.com:example/widget.git'],{cwd:tree})
    rmSync(routeFile())
    const bCommon = join(other,'.git')
    const bJournal = openJournal(bCommon)
    const reviewB = bJournal.append(bJournal.lastId(), other, start(7,'b',{stream:'editor'})).id
    bJournal.close()
    const bPath = journalPath(bCommon)
    const name = bPath.slice(bPath.lastIndexOf('/') + 1, -7)
    const bytes = readFileSync(primary)
    const identity = new Database(primary, {readonly:true})
    const partition = identity.query('SELECT repository FROM review_identity LIMIT 1').get().repository
    identity.close()
    const journal = repositoryJournal(primary, {
      repository: partition,
      checkout: 'unbound',
      verify() {
        execFileSync(process.execPath, ['-e',
          'import { adoptLocal, defer } from "./migrate.ts";' +
          'const tree = ' + JSON.stringify(tree) + ';' +
          'adoptLocal(tree, adoptLocal(tree).digest);' +
          'const plan = {journal:' + JSON.stringify(name) + ',repository:"github:2002",reviews:[' + reviewB + ']};' +
          'defer(plan, defer(plan).digest);'
        ])
      },
    }, false)
    assert.throws(() => journal.append(journal.lastId(), tree, start(7,'c',{stream:'notes'})), /deferred/)
    assert.deepEqual(readFileSync(primary), bytes)
    const holder = new Database(primary)
    holder.run('ATTACH DATABASE ? AS routing', [routeFile()])
    const blocked = new Database(routeFile())
    blocked.run('PRAGMA busy_timeout = 50')
    assert.throws(() => holder.transaction(() => {
      blocked.run('INSERT INTO deferred (journal, partition) VALUES (?, ?)', ['lock-witness', 'github:2002'])
    }).immediate(), /locked/)
    holder.close()
    blocked.close()
    journal.close()
  `)
})
