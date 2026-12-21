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
      import { journalPath, openJournal, readEntries, repositoryPath, repositoryRoute, routeFile } from './journal.ts'
      import { adoptLocal, inventory, migrate } from './migrate.ts'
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
    assert.equal(existsSync(routeFile()),false)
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
      assert.equal(repositoryRoute('github:2002').members[0].partition, 'github:2002')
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

it('consolidates a second clone without rewriting either journal', () => {
  scenario(`
    const finding = {surface:'save', invariant:'hold', mechanism:'pending', category:'A'}
    const decision = {kind:'scope', problem:'Held', action:'Keep strict', cost:'None', check:'Budget'}
    const reviewA = append(start(3,'a'))
    append(approval(reviewA, 'a'.repeat(40)))
    legacy.close()
    const bCommon = join(other,'.git')
    const bPath = journalPath(bCommon)
    const bJournal = openJournal(bCommon)
    const bAppend = (event) => bJournal.append(bJournal.lastId(), other, event).id
    const reviewB = bAppend(start(7,'b'))
    bAppend({kind:'verdict', review:reviewB, verdict:'block', findings:[finding]})
    bAppend({kind:'compared', review:reviewB, matches:[]})
    const receipt = bAppend({kind:'decision', review:reviewB, decision})
    bJournal.close()
    const rows = (file) => readEntries(file).map(({id,at,tree,event})=>({id,at,tree,event}))
    const aBefore = rows(path)
    const bBefore = rows(bPath)
    const name = (file) => file.slice(file.lastIndexOf('/') + 1, -7)
    const planA = {journal:name(path), groups:[{repository:'github:2002', reviews:[reviewA], checkouts:[tree]}]}
    migrate(planA, migrate(planA).digest)
    const fresh = init('fresh')
    process.env.TEST_REPO = '3003'
    const blocked = reviewWorkspace()
    assert.throws(() => blocked.get(fresh, true), /Unassigned review history/)
    blocked.close()
    process.env.TEST_REPO = '2002'
    const planB = {journal:name(bPath), groups:[{repository:'github:2002', reviews:[reviewB], checkouts:[other]}]}
    const preview = migrate(planB)
    assert.equal(preview.applied, false)
    assert.deepEqual(preview.preview[0].shared.prs, [7])
    assert.equal(preview.preview[0].shared.held[0].pr, 7)
    assert.equal(preview.preview[0].shared.budgets[0].budget, 'strict')
    assert.equal(migrate(planB, preview.digest).applied, true)
    assert.deepEqual(rows(bPath), bBefore)
    assert.deepEqual(rows(path), aBefore)
    const loop = before.get(tree, true)
    assert.equal(loop.hasPR(7), true)
    await assert.rejects(loop.run(start(7,'c')), /pending review in another worktree/)
    before.close()
    const owner = peer.get(other, true)
    const foreign = 2 ** 40 + reviewB
    owner.operator(foreign, 'confirm', 2 ** 40 + receipt)
    peer.close()
    const resumed = before.get(tree, true)
    const held = resumed.status()
    assert.equal(held.phase, 'approved')
    await assert.rejects(resumed.run(start(7,'d',{budget:'bounded'})), /budget/)
    const head = await resumed.run(start(7,'d'))
    assert.equal(head.budget, 'strict')
    await resumed.run({kind:'verdict', review:head.review, sha:head.sha, verdict:'approve', findings:[]})
    const linked = await resumed.run(start(8,'e',{from:7}))
    assert.equal(linked.from, 7)
    assert.equal(linked.phase, 'reviewing')
    const ref = decisionNumber(bPath, receipt)
    const opened = findDecision(ref)
    assert.equal(opened.path, bPath)
    assert.equal(opened.decisionId, receipt)
    assert.deepEqual(opened.decision, decision)
    assert.deepEqual(rows(bPath), bBefore)
    assert.deepEqual(rows(path).slice(0, aBefore.length), aBefore)
    assert.ok(rows(path).length > aBefore.length)
    process.env.TEST_REPO = '3003'
    const again = reviewWorkspace()
    const begun = await again.get(fresh, true).run(start(1,'f'))
    assert.equal(begun.phase, 'reviewing')
    again.close()
  `)
})

it('refuses a shared PR, a replay that would change autonomy, and a stale consolidation', () => {
  scenario(`
    const reviewA = append(start(7,'a'))
    append(approval(reviewA, 'a'.repeat(40)))
    const launch = {pid:3, session:'a', owner:'owner'}
    const autonomy = {id:4, standalone:true}
    const opted = append(start(4,'d',{budget:'bounded', launch, autonomy}))
    legacy.close()
    const bCommon = join(other,'.git')
    const bPath = journalPath(bCommon)
    const bJournal = openJournal(bCommon)
    const reviewB = bJournal.append(bJournal.lastId(), other, start(7,'b')).id
    bJournal.close()
    const name = (file) => file.slice(file.lastIndexOf('/') + 1, -7)
    const planA = {journal:name(path), groups:[{repository:'github:2002', reviews:[reviewA, opted], checkouts:[tree]}]}
    migrate(planA, migrate(planA).digest)
    const planB = {journal:name(bPath), groups:[{repository:'github:2002', reviews:[reviewB], checkouts:[other]}]}
    assert.throws(() => migrate(planB), /appears in both/)
    const cTree = init('third')
    const cPath = journalPath(join(cTree,'.git'))
    const cJournal = openJournal(join(cTree,'.git'))
    const otherLaunch = {pid:9, session:'b', owner:'other'}
    cJournal.append(cJournal.lastId(), cTree, start(9,'c',{budget:'bounded', launch:otherLaunch, autonomy:{id:8, standalone:true}}))
    cJournal.close()
    const planC = {journal:name(cPath), groups:[{repository:'github:2002', reviews:[1], checkouts:[cTree]}]}
    assert.throws(() => migrate(planC), /would change review/)
    const dTree = init('fourth')
    const dPath = journalPath(join(dTree,'.git'))
    const dJournal = openJournal(join(dTree,'.git'))
    const reviewD = dJournal.append(dJournal.lastId(), dTree, start(11,'e')).id
    dJournal.close()
    const planD = {journal:name(dPath), groups:[{repository:'github:2002', reviews:[reviewD], checkouts:[dTree]}]}
    const preview = migrate(planD)
    const extra = openJournal(join(dTree,'.git'))
    extra.append(extra.lastId(), dTree, approval(reviewD, 'e'.repeat(40)))
    extra.close()
    assert.throws(() => migrate(planD, preview.digest), /stale/)
    const again = migrate(planD)
    const primary = new Database(path)
    const added = primary.query('INSERT INTO entries (at, tree, payload) VALUES (1, ?, ?) RETURNING id').get(tree, JSON.stringify({kind:'guard', review:reviewA, tool:'write'}))
    primary.run('INSERT INTO review_identity VALUES (?, ?, ?)', [added.id, 'github:2002', 'stale'])
    primary.close()
    assert.throws(() => migrate(planD, again.digest), /stale/)
  `)
})

it('keeps the second adapter usable after the first one closes', () => {
  scenario(`
    const reviewA = append(start(3,'a'))
    append(approval(reviewA, 'a'.repeat(40)))
    legacy.close()
    const bCommon = join(other,'.git')
    const bJournal = openJournal(bCommon)
    const reviewB = bJournal.append(bJournal.lastId(), other, start(5,'b')).id
    bJournal.close()
    const name = (file) => file.slice(file.lastIndexOf('/') + 1, -7)
    const planA = {journal:name(path), groups:[{repository:'github:2002', reviews:[reviewA], checkouts:[tree]}]}
    migrate(planA, migrate(planA).digest)
    const planB = {journal:name(journalPath(bCommon)), groups:[{repository:'github:2002', reviews:[reviewB], checkouts:[other]}]}
    migrate(planB, migrate(planB).digest)
    const left = before.get(tree, true)
    const right = peer.get(other, true)
    assert.equal(left.hasPR(5), true)
    assert.equal(right.hasPR(3), true)
    before.close()
    const owned = right.status()
    assert.equal(owned.pr, 5)
    const approved = await right.run({kind:'verdict', review:owned.review, sha:owned.sha, verdict:'approve', findings:[]})
    assert.equal(approved.phase, 'approved')
    peer.close()
  `)
})

it('translates a secondary delegation id through the consolidated journal', () => {
  scenario(`
    const reviewA = append(start(3,'a'))
    append(approval(reviewA, 'a'.repeat(40)))
    legacy.close()
    const name = (file) => file.slice(file.lastIndexOf('/') + 1, -7)
    const planA = {journal:name(path), groups:[{repository:'github:2002', reviews:[reviewA], checkouts:[tree]}]}
    migrate(planA, migrate(planA).digest)
    const bPath = journalPath(join(other,'.git'))
    const bJournal = openJournal(join(other,'.git'))
    const launch = {pid:7, session:'launch', owner:'owner'}
    const head = (digit) => ({kind:'begin', pr:7, sha:digit.repeat(40), tier:'S', stream:'editor', budget:'strict', launch})
    const blocked = bJournal.append(bJournal.lastId(), other, head('a')).id
    bJournal.append(bJournal.lastId(), other, {kind:'verdict', review:blocked, sha:'a'.repeat(40), verdict:'block', findings:[{surface:'s', invariant:'i', mechanism:'m', category:'A'}]})
    bJournal.append(bJournal.lastId(), other, {kind:'compared', review:blocked, matches:[]})
    const review = bJournal.append(bJournal.lastId(), other, head('b')).id
    bJournal.append(bJournal.lastId(), other, {kind:'verdict', review, sha:'b'.repeat(40), verdict:'block', findings:[{surface:'s', invariant:'i', mechanism:'m', category:'A'}]})
    bJournal.append(bJournal.lastId(), other, {kind:'compared', review, matches:[]})
    const decision = {kind:'technical', problem:'Twice', action:'Store the key', cost:'A constraint', check:'Retry once'}
    const receipt = bJournal.append(bJournal.lastId(), other, {kind:'decision', review, decision}).id
    const blockGrant = {id:100, target:{pid:8, session:'resumed', owner:'owner'}}
    const delegation = bJournal.append(bJournal.lastId(), other, {kind:'delegation', review, pr:7, expectedDelegationId:100, target:{pid:42, session:'held', owner:'owner'}, blockGrant}).id
    bJournal.append(bJournal.lastId(), other, {kind:'coordinator', review, decisionId:receipt, coordinator:42, delegationId:delegation, session:'held', action:'confirm', feedback:'Proceed'})
    bJournal.close()
    const planB = {journal:name(bPath), groups:[{repository:'github:2002', reviews:[blocked, review], checkouts:[other]}]}
    const preview = migrate(planB)
    assert.equal(migrate(planB, preview.digest).applied, true)
    const status = before.get(other, true).status()
    assert.equal(status.pr, 7)
    assert.equal(status.phase, 'correction')
    assert.equal(status.coordinatorConfirmed, true)
  `)
})
