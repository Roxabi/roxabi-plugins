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
      import { existsSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs'
      import { join } from 'node:path'
      import { Database } from 'bun:sqlite'
      import { decisionHistoryReport, decisionNumber, findDecision } from './decisions.ts'
      import { journalPath, openJournal, readEntries, repositoryPath, routeFile } from './journal.ts'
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
