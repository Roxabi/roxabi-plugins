import { execFileSync, spawnSync } from 'node:child_process'
import { cpSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'

it('holds owner and child edits until the pinned review is decided, including after reload and across a split', () => {
  const dir = mkdtempSync(join(tmpdir(), 'review-loop-'))
  try {
    const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim()
    git('init', '-q')
    const tree = git('mktree')
    const commit = (subject: string) =>
      git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit-tree', tree, '-m', subject)
    const first = commit('first')
    const second = commit('second')
    const merged = git(
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.invalid',
      'commit-tree',
      tree,
      '-p',
      first,
      '-p',
      second,
      '-m',
      'integrate',
    )
    const sibling = join(dir, 'sibling')
    git('worktree', 'add', '-q', '--detach', sibling, second)
    const independent = join(dir, 'independent')
    execFileSync('git', ['init', '-q', independent])
    const independentGit = (...args: string[]) =>
      execFileSync('git', args, { cwd: independent, encoding: 'utf8' }).trim()
    const independentTree = independentGit('mktree')
    const independentCommit = independentGit(
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.invalid',
      'commit-tree',
      independentTree,
      '-m',
      'independent',
    )
    const plugin = join(dir, 'installed')
    cpSync(fileURLToPath(new URL('.', import.meta.url)), plugin, {
      recursive: true,
      filter: (file) => !file.endsWith('.test.ts'),
    })
    const result = spawnSync(
      'bun',
      [
        '--no-install',
        '-e',
        `
      import assert from 'node:assert/strict'
      import {Database} from 'bun:sqlite'
      import {realpathSync,readFileSync,writeFileSync,unlinkSync,existsSync} from 'node:fs'
      import * as zod from '@oh-my-pi/omptype/zod'
      import {resolveApproval} from '@oh-my-pi/pi-coding-agent/tools/approval'
      import { installLegacyPiSpecifierShim, loadLegacyPiModule } from '@oh-my-pi/pi-coding-agent/extensibility/plugins/legacy-pi-compat'
      import {journalPath,openJournal} from ${JSON.stringify(join(plugin, 'journal.ts'))}
      // This fixture exercises manual, non-Tern coordination, regardless of the parent terminal.
      delete process.env.TERN_PANE
      delete process.env.OMP_REVIEW_BUDGET
      delete process.env.OMP_REVIEW_COORDINATOR
      delete process.env.OMP_REVIEW_COORDINATOR_SESSION
      delete process.env.OMP_REVIEW_COORDINATOR_INSTANCE
      delete process.env.OMP_REVIEW_COORDINATOR_AUTONOMY
      delete process.env.OMP_REVIEW_DISPATCH_AT
      delete process.env.OMP_REVIEW_DISPATCH_AUTONOMY
      installLegacyPiSpecifierShim()
      const {default:extension}=await loadLegacyPiModule(${JSON.stringify(join(plugin, 'index.ts'))})
      const cwd=${JSON.stringify(dir)}
      const next=${JSON.stringify(sibling)}
      const independent=${JSON.stringify(independent)}
      const independentSha=${JSON.stringify(independentCommit)}
      const sha=${JSON.stringify(first)}
      const sha2=${JSON.stringify(second)}
      const merge=${JSON.stringify(merged)}
      function session(cwd,kind='main',entries=[],sessionId=cwd,header={id:sessionId,cwd}) {
        const handlers={}, timers=new Set(), wakes=[], notices=[]
        const ctx={cwd,agent:{kind},hasUI:true,ui:{confirm:async()=>false,notify:(message,level)=>notices.push({message,level})},
          sessionManager:{getSessionId:()=>sessionId,getSessionFile:()=>undefined,getBranch:()=>entries,getHeader:()=>header},
          setInterval:fn=>{timers.add(fn);return fn}, clearTimer:fn=>timers.delete(fn)}
        extension({zod,registerLinkScheme:scheme=>handlers.scheme=scheme,
          events:{on:(channel,fn)=>{handlers[channel]=fn;return ()=>delete handlers[channel]}},
          on:(event,fn)=>{
          const previous=handlers[event]
          handlers[event]=previous ? (...args)=>{previous(...args);return fn(...args)} : fn
        },registerTool:t=>handlers[t.name]=t,registerCommand:(key,c)=>handlers[key]=c,
          appendEntry:(customType,data)=>entries.push({type:'custom',customType,data}),
          sendMessage:(message,options)=>wakes.push({message,options})})
        handlers.session_start?.({},ctx)
        return {
          wakes,entries,notices,tick:()=>{for(const fn of timers)fn()},
          hooks:handlers,
          wire:async action=>(await handlers.review_loop.execute('test',{action},undefined,undefined,ctx)).details,
          call:async ({kind,...args})=>(await handlers.review_loop.execute('test',{action:{kind,argsJson:JSON.stringify(args)}},undefined,undefined,ctx)).details,
          check:toolName=>handlers.tool_call({toolName},ctx),
          spawn:agent=>handlers.before_subagent_spawn({agent},ctx),
          command:args=>handlers['review-loop'].handler(args,ctx),
          close:()=>handlers.session_shutdown(),ctx,
        }
      }
      process.env.OMP_REVIEW_LOOP='0'
      assert.deepEqual(Object.keys(session(cwd).hooks),[])
      delete process.env.OMP_REVIEW_LOOP
      delete process.env.OMP_REVIEW_COORDINATOR
      const owner=session(cwd)
      const child=session(cwd,'sub')
      assert.equal(owner.spawn('reviewer').block,true)
      assert.equal(child.check('edit'),undefined)
      const start={kind:'begin',pr:10,tier:'L',stream:'editor',sha,budget:'strict'}
      const catalog=owner.hooks.review_loop.parameters.toJsonSchema()
      assert.ok(JSON.stringify(catalog).length<1024)
      for(const kind of catalog.properties.action.properties.kind.enum) {
        const approval=action=>resolveApproval(owner.hooks.review_loop,{action},'always-ask').policy
        assert.equal(approval({kind,help:true}),'allow')
        assert.equal(approval({kind}),'prompt')
        assert.equal(approval({kind,argsJson:'{}'}),'prompt')
        assert.equal(approval({kind,help:true,argsJson:'{}'}),'prompt')
        const {argsSchema}=await owner.wire({kind,help:true})
        assert.equal(argsSchema.type,'object')
        assert.equal(argsSchema.properties?.kind,undefined)
        if(kind==='begin') {
          assert.deepEqual(argsSchema.required.sort(),['pr','sha','stream','tier'])
          assert.equal(argsSchema.properties.decision,undefined)
          assert.match(argsSchema.properties.sha.description,/40 or 64/)
        }
        if(kind==='decision') {
          const fields=argsSchema.properties.decision.properties
          assert.deepEqual(Object.keys(fields).sort(),['action','check','cost','kind','problem'])
          assert.equal(fields.designReview,undefined)
          assert.equal(fields.invariant,undefined)
          assert.equal(fields.kind.enum.includes('integration'),false)
        }
        if(kind==='coordinate') {
          assert.ok(argsSchema.required.includes('action'))
          assert.ok(argsSchema.required.includes('feedback'))
        }
      }
      for (const removed of ['delegate','delegate-blocks','revoke-blocks'])
        assert.equal(catalog.properties.action.properties.kind.enum.includes(removed),false)
      assert.equal((await owner.wire({kind:'status'})).phase,'idle')
      await assert.rejects(child.wire({kind:'begin',help:true}))
      await assert.rejects(owner.wire({kind:'begin',argsJson:'{'}))
      await assert.rejects(owner.wire({kind:'begin',argsJson:JSON.stringify(start)}))
      await assert.rejects(owner.wire({kind:'status',argsJson:JSON.stringify(start)}))
      await assert.rejects(owner.wire({kind:'begin',help:true,argsJson:'{}'}))
      await assert.rejects(owner.wire(start))
      assert.equal((await owner.wire({kind:'status'})).phase,'idle')
      await assert.rejects(owner.call({...start,sha:'a'.repeat(40)}))
      const a=await owner.call(start)
      assert.equal(a.phase,'reviewing')
      assert.equal(owner.spawn('reviewer'),undefined)
      assert.equal(owner.spawn('task').block,true)
      assert.equal(child.check('write').block,true)
      assert.equal(child.check('read'),undefined)
      await assert.rejects(child.call({kind:'verdict',review:a.review,sha,verdict:'approve',findings:[]}))
      const finding={invariant:'Keep a draft during refresh',surface:'reload editor',mechanism:'parent remount'}
      const block={kind:'verdict',review:a.review,sha,verdict:'block',findings:[finding]}
      await assert.rejects(owner.call({...block,findings:[]}))
      assert.equal((await owner.call(block)).phase,'correction')
      assert.equal(child.check('edit'),undefined)
      owner.close();child.close()
      const replacement=session(next)
      const b=await replacement.call({...start,pr:11,from:10,sha:sha2})
      const recurring=await replacement.call({...block,review:b.review,sha:sha2})
      assert.equal(recurring.phase,'diagnosis')
      assert.match(recurring.next,/five short fields: kind, problem/)
      assert.match(recurring.next,/action/)
      assert.match(recurring.next,/cost/)
      assert.match(recurring.next,/check/)
      assert.equal(recurring.matches[0].pr,10)
      replacement.close()
      const resume=session(next)
      for(const tool of ['edit','write','bash','eval','task','apply_patch']) assert.equal(resume.check(tool).block,true)
      assert.equal(resume.check('read'),undefined)
      assert.equal(resume.spawn('reviewer').block,true)
      const decision={kind:'technical',problem:'A reload drops the draft when the parent remounts',action:'Store drafts on the owner',cost:'A draft remains on this device until cleared',check:'Refresh twice with unsaved edits'}
      const change={kind:'scope',problem:'A second device cannot recover the dropped draft',action:'Store drafts in a cross-device account',cost:'Drafts leave this device',check:'Open the recovered draft on another device'}
      const choose={kind:'decision',review:b.review,decision}
      const legacyShape={invariant:finding.invariant,assumption:'The panel outlives the refresh',choice:'redesign',plan:'Store drafts on the owner',impact:{kind:'technical',criterion:'A reload preserves drafts',before:'Draft lost',after:'Draft retained',why:'Give the draft a stable owner'},brief:{goal:'Resume an edit after refresh',cause:'confirmed',basis:'b',evidence:'e',level:'l',check:'c',risk:'r',likelihood:'low'}}
      await assert.rejects(resume.call({...choose,decision:legacyShape}))
      await assert.rejects(resume.call({...choose,decision:{...decision,problem:' '}}))
      await assert.rejects(resume.call({...choose,decision:{...decision,kind:'integration'}}))
      await assert.rejects(resume.call({...choose,decision:{...decision,action:'x'.repeat(601)}}))
      assert.equal(resume.check('edit').block,true)
      assert.match(resume.check('edit').reason,/five short fields/)
      const resumed=await resume.call(choose)
      assert.equal(resumed.phase,'correction')
      assert.equal('convergence' in resumed,false)
      assert.equal(resume.check('edit'),undefined)
      assert.equal(resumed.stats.crossPR,1)
      const c=await resume.call({...start,pr:12,from:11,sha})
      await resume.call({...block,review:c.review})
      const forms=[]
      resume.ctx.ui.formDialog=async html=>{forms.push(html)}
      await assert.rejects(resume.call({...choose,review:c.review,decision:{...decision,changesScope:true}}))
      await assert.rejects(resume.call({...choose,review:c.review,decision:{...change,check:' '}}))
      await assert.rejects(resume.call({...choose,review:c.review,decision:{...change,cost:undefined}}))
      await assert.rejects(resume.call({...choose,review:c.review,decision:{...change,action:'x'.repeat(601)}}))
      resume.ctx.ui.getLinkClicksAvailable=()=>true
      const held=await resume.call({...choose,review:c.review,decision:change})
      assert.equal(held.phase,'operator')
      assert.equal(held.state,'awaiting_operator')
      assert.equal(forms.length,0)
      assert.equal(held.reference,'D001')
      assert.equal(held.openCommand,'/review-loop open D001')
      const decisionUrl=held.display.slice('[D001]('.length,-1)
      assert.ok(decisionUrl.startsWith(resume.hooks.scheme+':D001/'))
      const binding=decisionUrl.split('/')[1]
      assert.match(binding,/^[a-f0-9]{32}$/)
      assert.ok(resume.notices.at(-1).message.includes(held.openCommand))
      assert.ok(resume.notices.at(-1).message.includes(change.action))
      resume.tick()
      assert.equal(resume.wakes.length,0)
      await assert.rejects(resume.call({kind:'operator',review:c.review,action:'confirm'}))
      await assert.rejects(resume.command('confirm '+c.review))
      assert.equal(resume.check('edit').block,true)
      let notice
      resume.ctx.ui.notify=text=>notice=text
      await resume.command('status')
      assert.match(notice,/PR #12.*Arbitrage/)
      assert.equal(forms.length,0)
      assert.ok(notice.includes(held.openCommand))
      for(const invalid of ['open D-001','open D000','open 1','open D001 confirm'])
        await assert.rejects(resume.command(invalid),/open D001/)
      const click=url=>resume.hooks.link_activate({url,scheme:resume.hooks.scheme},resume.ctx)
      await click('review-decision:D001/confirm')
      await resume.hooks['omp-review-loop:open']({reference:'stop '+c.review})
      assert.equal(forms.length,0)
      await click('review-decision:D001')
      const wrongBinding=(binding[0]==='0'?'1':'0')+binding.slice(1)
      await click('review-decision:D001/'+wrongBinding)
      await resume.hooks['omp-review-loop:open']({reference:held.reference,binding:wrongBinding})
      assert.equal(forms.length,0)
      await click(decisionUrl)
      await resume.hooks['omp-review-loop:open']({reference:held.reference,binding})
      await resume.command('open D001')
      assert.equal(forms.length,3)
      assert.ok(forms.every(html=>html.includes('D001') && html.includes(change.action)))
      const registry=process.env.OMP_REVIEW_LOOP_DIR+'/decisions.sqlite'
      const registryBytes=readFileSync(registry)
      try {
        writeFileSync(registry,'unavailable')
        const withoutNumber=await resume.call({kind:'status'})
        assert.equal(withoutNumber.phase,'operator')
        assert.equal(withoutNumber.reference,undefined)
        await resume.command('open D001')
        assert.match(notice,/Numérotation indisponible/)
        await resume.command('inbox')
        assert.equal(forms.length,4)
        assert.ok(forms.at(-1).includes(change.action))
        assert.equal(resume.check('edit').block,true)
      } finally {
        writeFileSync(registry,registryBytes)
      }
      // An interrupted worker left a journal entry but no index. The already-open UI
      // requests reconciliation without another command or restart, even with a bad sibling.
      const damaged=process.env.OMP_REVIEW_LOOP_DIR+'/'+'0'.repeat(64)+'.sqlite'
      writeFileSync(damaged,'broken sibling')
      try {
        unlinkSync(registry)
        await resume.hooks['omp-review-loop:reconcile']()
        assert.ok(existsSync(registry))
        await click(decisionUrl)
        assert.equal(forms.length,5)
        assert.ok(forms.at(-1).includes(change.action))
        resume.ctx.ui.select=async(_,options)=>options.find(x=>x.startsWith('D001'))
        await resume.command('history')
        assert.match(notice,/Historique incomplet/)
        assert.equal(forms.length,6)
        await resume.command('pending')
        assert.match(notice,/Liste incomplète.*1/)
        assert.equal(forms.length,7)
        assert.ok(forms.at(-1).includes(change.action))
        assert.equal((await resume.call({kind:'status'})).phase,'operator')
      } finally {
        unlinkSync(damaged)
      }
      resume.close()

      const restart=session(next,'main',resume.entries)
      const reopen={kind:'arbitrate',review:c.review}
      await assert.rejects(restart.call({...reopen,review:b.review}))
      restart.ctx.hasUI=false
      assert.equal((await restart.call(reopen)).phase,'operator')
      assert.equal(restart.check('edit').block,true)
      restart.ctx.hasUI=true
      restart.ctx.ui.formDialog=async html=>{
        assert.ok(html.includes(change.action) && html.includes(change.cost) && html.includes(change.check))
        assert.ok(html.includes('Changement de périmètre'))
        assert.ok(!html.includes('"bindings"'))
        return {data:{action:'confirm',feedback:'  Accord limité à ce dossier.  '}}
      }
      const accepted=await restart.call(reopen)
      assert.equal(accepted.phase,'correction')
      assert.equal(accepted.verdict,'block')
      assert.equal(accepted.operator,'confirm')
      assert.equal(accepted.operatorFeedback,'Accord limité à ce dossier.')
      const archived=[]
      restart.ctx.ui.formDialog=async html=>{archived.push(html);return {data:{action0:'stop'}}}
      restart.ctx.ui.select=async(_,options)=>options.find(x=>x.startsWith('D001'))
      await restart.command('history')
      await restart.command('open D001')
      const indexBytes=readFileSync(registry)
      try {
        writeFileSync(registry,'unavailable')
        restart.ctx.ui.select=async(_,options)=>options.find(x=>x.startsWith('Sans numéro') && x.includes('PR #12'))
        await restart.command('history')
      } finally {
        writeFileSync(registry,indexBytes)
      }
      assert.equal(archived.length,3)
      assert.ok(archived.every(html=>html.includes('Accord limité à ce dossier.') && !html.includes('name="action')))
      assert.equal((await restart.call({kind:'status'})).operator,'confirm')
      assert.equal(restart.check('edit'),undefined)
      await assert.rejects(restart.call(reopen))
      restart.tick()
      assert.equal(restart.wakes.length,0)
      const revise=action=>({...choose,review:c.review,decision:{...change,action}})
      const parallel=session(next)
      const pending=[]
      parallel.ctx.ui.formDialog=async html=>{
        pending.push(html)
        return pending.length===1 ? {data:{action:'confirm'}} : undefined
      }
      restart.ctx.ui.formDialog=async()=>{
        assert.equal((await parallel.call(reopen)).phase,'correction')
        assert.equal((await parallel.call(revise('Move the drafts to a shared store'))).phase,'operator')
        return {data:{action:'confirm'}}
      }
      await restart.call(revise('Move the drafts to a user account'))
      const stale=await restart.call(reopen)
      assert.equal(stale.phase,'operator')
      assert.equal(restart.check('edit').block,true)
      assert.equal(pending.length,1)
      assert.ok(pending[0].includes('user account'))
      assert.ok(stale.decision.action.includes('shared store'))
      restart.ctx.ui.formDialog=async()=>({data:{action:'confirm',feedback:'Réponse pendant la sélection'}})
      parallel.ctx.ui.select=async(_,options)=>{
        const selected=options.find(x=>x.startsWith(stale.reference+' · '))
        assert.ok(selected.includes('En attente'))
        assert.equal((await restart.call(reopen)).phase,'correction')
        return selected
      }
      await parallel.command('history')
      assert.equal(pending.length,2)
      assert.ok(pending[1].includes('Réponse pendant la sélection'))
      assert.ok(pending[1].includes('Dossier clos') && !pending[1].includes('name="action'))
      parallel.close()
      restart.close()

      const fresh=session(cwd)
      const ui=[]
      fresh.ctx.ui.formDialog=async html=>{ui.push(html);return {data:{action:'keep',feedback:'  Garder le mandat initial.  '}}}
      const startSmall={...start,pr:13,tier:'S',stream:'duration'}
      const d=await fresh.call(startSmall)
      assert.equal((await fresh.call({...block,review:d.review})).phase,'diagnosis')
      const revised={...choose,review:d.review,decision:change}
      assert.equal((await fresh.call(revised)).phase,'operator')
      const kept=await fresh.call({kind:'arbitrate',review:d.review})
      assert.equal(kept.phase,'diagnosis')
      assert.equal(kept.operator,'keep')
      assert.equal(kept.operatorFeedback,'Garder le mandat initial.')
      assert.equal(kept.originalMandateOnly,true)
      await assert.rejects(fresh.call({...revised,decision:{...change,action:'Limit cross-device recovery to one day'}}),/original mandate/)
      assert.equal(ui.length,1)
      assert.equal(fresh.check('write').block,true)
      const tried=await fresh.call({...choose,review:d.review})
      assert.equal(tried.phase,'correction')
      assert.equal(fresh.check('write'),undefined)
      // A five-field plan counts as applied only through its receipt.
      const e=await fresh.call({...startSmall,sha:sha2,appliedDecision:tried.decisionId})
      assert.equal((await fresh.call({...block,review:e.review,sha:sha2})).phase,'diagnosis')
      fresh.ctx.ui.formDialog=async html=>{ui.push(html);return {data:{action:'stop',feedback:'  Arrêt demandé.  '}}}
      assert.equal((await fresh.call({...choose,review:e.review,decision:{...decision,action:'Store drafts in a durable session ledger'}})).phase,'operator')
      const stopped=await fresh.call({kind:'arbitrate',review:e.review})
      assert.equal(stopped.phase,'stopped')
      assert.equal(stopped.operator,'stop')
      assert.equal(stopped.operatorFeedback,'Arrêt demandé.')
      assert.equal(ui.length,2)
      assert.ok(!ui[1].includes('value="keep"'))

      const startMedium={...start,pr:14,tier:'M',stream:'compatibility'}
      for (const [index,pin] of [sha,sha2].entries()) {
        const {review}=await fresh.call({...startMedium,sha:pin})
        const result=await fresh.call({...block,review,sha:pin})
        if (index===0) assert.equal(result.phase,'correction')
        else {
          assert.equal(result.phase,'diagnosis')
          assert.equal((await fresh.call({...choose,review})).phase,'correction')
        }
        assert.equal(fresh.check('edit'),undefined)
      }
      assert.equal(ui.length,2)
      const f=await fresh.call({...startSmall,pr:15,stream:'recovery'})
      await fresh.call({...block,review:f.review})
      const other=session(cwd)
      other.ctx.ui.confirm=async()=>true
      fresh.ctx.ui.formDialog=async()=>{
        await other.command('stop '+f.review)
        return {data:{action:'confirm'}}
      }
      assert.equal((await fresh.call({...revised,review:f.review})).phase,'operator')
      assert.equal((await fresh.call({kind:'arbitrate',review:f.review})).phase,'stopped')
      other.close()
      fresh.close()

      const dispatcher=session(cwd)
      const worker=session(next)
      const queue=async (owner,pr)=>{
        const {review}=await owner.call({...startSmall,pr})
        await owner.call({...block,review})
        return owner.call({...revised,review})
      }
      const left=await queue(dispatcher,16)
      const right=await queue(worker,17)
      const list=()=>JSON.parse(Bun.spawnSync([process.execPath,'--no-install',${JSON.stringify(join(plugin, 'inbox.ts'))}],{env:{...process.env}}).stdout.toString())
      assert.deepEqual(list().map(item=>item.pr),[16,17])
      const key={kind:'coordinate',action:'confirm',tree:next,sha,review:right.review,decisionId:right.decisionId,feedback:'Not delegated to this session'}
      await assert.rejects(dispatcher.call({...key,feedback:undefined}),/feedback/)
      await assert.rejects(dispatcher.call({...key,feedback:' '}))
      await assert.rejects(dispatcher.call({...key,feedback:'x'.repeat(601)}))
      await assert.rejects(dispatcher.call(key),/No matching/)
      assert.deepEqual((await dispatcher.call({kind:'delegated'})).delegated,[])
      dispatcher.ctx.ui.formDialog=async()=>assert.fail('never fall back to the full inbox when a PR is missing')
      await dispatcher.command('inbox 999')
      assert.match(dispatcher.notices.at(-1).message,/Aucun arbitrage.*999/)
      await assert.rejects(dispatcher.command('inbox 16 extra'))
      dispatcher.ctx.ui.formDialog=async html=>{
        assert.ok(html.includes('PR #16') && html.includes('PR #17'))
        assert.ok(html.includes(change.action) && html.includes(change.cost) && html.includes('Changement de périmètre'))
        return {data:{action1:'keep',feedback1:'  Réserver au mandat initial.  ',feedback0:'Ne pas enregistrer'}}
      }
      const batch=dispatcher.ctx.ui.formDialog
      dispatcher.ctx.ui.formDialog=async html=>{
        assert.ok(!html.includes('PR #16') && html.includes('PR #17'))
        return {data:{action0:'pending'}}
      }
      await dispatcher.command('inbox 17')
      assert.deepEqual(list().map(item=>item.pr),[16,17])
      dispatcher.ctx.ui.formDialog=batch
      worker.close()
      const restored=session(next,'main',worker.entries)
      await dispatcher.command('inbox')
      restored.tick()
      restored.tick()
      assert.equal(restored.wakes.length,1)
      assert.equal(restored.wakes[0].options.triggerTurn,true)
      assert.match(restored.wakes[0].message.content,/original mandate/)
      const keptInbox=await restored.call({kind:'status'})
      assert.equal(keptInbox.phase,'diagnosis')
      assert.equal(keptInbox.operator,'keep')
      assert.equal(keptInbox.operatorFeedback,'Réserver au mandat initial.')
      assert.equal((await dispatcher.call({kind:'status'})).operatorFeedback,undefined)
      assert.ok(!restored.wakes[0].message.content.includes('Réserver au mandat initial.'))
      // The duration stream already tried the owner-store plan on PR 13.
      await assert.rejects(restored.call({...choose,review:right.review}),/already failed/)
      assert.equal(restored.check('edit').block,true)
      const sessionPlan={...decision,action:'Keep the draft in the session history entry'}
      assert.equal((await restored.call({...choose,review:right.review,decision:sessionPlan})).phase,'correction')
      assert.deepEqual(list().map(item=>item.pr),[16])
      dispatcher.ctx.ui.formDialog=async()=>({data:{action0:'confirm'}})
      await dispatcher.command('inbox')
      dispatcher.tick()
      assert.equal(dispatcher.wakes.length,1)
      assert.equal((await dispatcher.call({kind:'status'})).review,left.review)
      assert.equal(dispatcher.check('edit'),undefined)
      assert.deepEqual(list(),[])
      restored.close()

      // A bounded launch may name a coordinator. Without a session mandate that was
      // already live at dispatch, the extension stays with the operator.
      // Above any Linux PID: a neighbour PID may be a live process, which then counts as the launcher.
      process.env.OMP_REVIEW_COORDINATOR='99999999'
      process.env.OMP_REVIEW_COORDINATOR_SESSION='supervisor-a'
      process.env.OMP_REVIEW_COORDINATOR_INSTANCE='previous-incarnation'
      const delegated=session(next)
      const startBounded={...startSmall,pr:18,budget:'bounded',stream:'stale-coordinator'}
      const initial=await delegated.call(startBounded)
      await delegated.call({...block,review:initial.review})
      await delegated.call({...choose,review:initial.review})
      const excess=await delegated.call({...startBounded,sha:sha2})
      await delegated.call({...block,sha:sha2,review:excess.review})
      const waiting=await delegated.call({...choose,review:excess.review,decision:{...decision,action:'Store drafts in a durable session ledger'}})
      assert.equal(waiting.phase,'operator')
      assert.equal(waiting.authority,'operator')
      assert.equal(waiting.autonomy,undefined)
      assert.equal(list()[0].state,'awaiting_operator')
      assert.equal(delegated.check('write').block,true)
      const exact={...key,review:excess.review,decisionId:waiting.decisionId,sha:sha2}
      await assert.rejects(dispatcher.call({...exact,sha}),/No matching/)
      await assert.rejects(dispatcher.call(exact),/No matching/)
      await assert.rejects(delegated.call(exact),/No matching/)
      process.env.OMP_REVIEW_COORDINATOR_INSTANCE='live-instance'
      const coordinatorOwner=session(cwd)
      const another={...startBounded,pr:21,stream:'delegated-correction'}
      const original=await coordinatorOwner.call(another)
      await coordinatorOwner.call({...block,review:original.review})
      await coordinatorOwner.call({...choose,review:original.review})
      const second=await coordinatorOwner.call({...another,sha:sha2})
      await coordinatorOwner.call({...block,sha:sha2,review:second.review})
      const beforeCoordination=coordinatorOwner.notices.length
      const extra=await coordinatorOwner.call({...choose,review:second.review,decision:{...decision,action:'Store drafts in a durable session ledger'}})
      assert.ok(coordinatorOwner.notices.length>beforeCoordination)
      assert.equal(extra.authority,'operator')
      assert.equal(extra.next.includes('silently'),false)
      assert.match(extra.next,/Hold this checkout/)
      assert.ok(list().every(item=>!('coordinatorSession' in item)))
      assert.deepEqual((await coordinatorOwner.call({kind:'delegated'})).delegated,[])
      await assert.rejects(coordinatorOwner.call({...exact,review:extra.review,decisionId:extra.decisionId,tree:realpathSync(cwd)}),/No matching/)
      coordinatorOwner.ctx.ui.formDialog=async()=>({data:{action:'confirm',feedback:'Operator confirms the extension.'}})
      assert.equal((await coordinatorOwner.call({kind:'arbitrate',review:extra.review})).operator,'confirm')
      coordinatorOwner.close()
      dispatcher.ctx.ui.formDialog=async()=>({data:{action0:'confirm'}})
      await dispatcher.command('inbox')
      delegated.tick()
      assert.equal(delegated.wakes.length,1)
      assert.equal((await delegated.call({kind:'status'})).operator,'confirm')
      assert.equal(delegated.check('edit'),undefined)
      delegated.close()
      // Restoring the same session with the same PID must not inherit a prior dispatch.
      process.env.OMP_REVIEW_COORDINATOR=String(process.pid)
      process.env.OMP_REVIEW_COORDINATOR_INSTANCE='previous-incarnation'
      const restoredDispatcher=session(next,'main',[],'supervisor-a')
      const detached={...startBounded,pr:25,stream:'detached-dispatch'}
      const detachedFirst=await restoredDispatcher.call(detached)
      await restoredDispatcher.call({...block,review:detachedFirst.review})
      await restoredDispatcher.call({...choose,review:detachedFirst.review})
      const detachedNext=await restoredDispatcher.call({...detached,sha:sha2})
      await restoredDispatcher.call({...block,sha:sha2,review:detachedNext.review})
      const heldDetached=await restoredDispatcher.call({...choose,review:detachedNext.review,decision:{...decision,action:'Store drafts in a durable session ledger'}})
      assert.equal(heldDetached.phase,'operator')
      assert.deepEqual((await restoredDispatcher.call({kind:'delegated'})).delegated,[])
      await assert.rejects(restoredDispatcher.call({...exact,review:detachedNext.review,decisionId:heldDetached.decisionId}),/No matching/)
      dispatcher.ctx.ui.formDialog=async()=>({data:{action0:'confirm'}})
      await dispatcher.command('inbox')
      restoredDispatcher.close()
      const originalOwner=session(next,'main',[],'first-author')
      const replaceOwner=session(next,'main',[],'second-author')
      const originalProposal=await queue(originalOwner,24)
      originalOwner.close()
      replaceOwner.ctx.ui.formDialog=async()=>({data:{action:'confirm'}})
      await replaceOwner.call({kind:'arbitrate',review:originalProposal.review})
      const newProposal=await replaceOwner.call({...revised,review:originalProposal.review})
      assert.notEqual(newProposal.decisionId,originalProposal.decisionId)
      dispatcher.ctx.ui.formDialog=async()=>({data:{action0:'keep'}})
      await dispatcher.command('inbox')
      const lateOwner=session(next,'main',originalOwner.entries,'first-author')
      lateOwner.tick()
      replaceOwner.tick()
      assert.equal(lateOwner.wakes.length,0)
      assert.equal(replaceOwner.wakes.length,1)
      assert.match(replaceOwner.wakes[0].message.content,/original mandate/)
      await replaceOwner.call({...choose,review:originalProposal.review,decision:sessionPlan})
      lateOwner.close()
      replaceOwner.close()

      const integrate={...startSmall,pr:19,stream:'integration'}
      const approved=await dispatcher.call(integrate)
      await dispatcher.call({kind:'verdict',review:approved.review,sha,verdict:'approve',findings:[]})
      const afterMerge=await dispatcher.call({...integrate,sha:merge})
      assert.equal(afterMerge.integrationParent,sha)
      const blocked=await dispatcher.call({...block,review:afterMerge.review,sha:merge})
      assert.equal(blocked.cause,'integration')
      const pendingMerge=await dispatcher.call({...revised,review:afterMerge.review})
      dispatcher.ctx.ui.formDialog=async html=>{
        assert.ok(html.includes('PR #19') && html.includes(change.action))
        dispatcher.ctx.ui.confirm=async()=>true
        await dispatcher.command('stop '+pendingMerge.review)
        return {data:{action0:'confirm',feedback0:'Ne doit pas être enregistré'}}
      }
      await dispatcher.command('inbox #19')
      dispatcher.tick()
      const stoppedMerge=await dispatcher.call({kind:'status'})
      assert.equal(stoppedMerge.phase,'stopped')
      assert.equal(stoppedMerge.operatorFeedback,undefined)
      assert.equal(dispatcher.notices.at(-1).level,'error')
      assert.equal(dispatcher.wakes.length,1)
      const differentPR=await dispatcher.call({...integrate,pr:20,sha:merge})
      assert.equal(differentPR.integrationParent,undefined)
      dispatcher.close()

      delete process.env.OMP_REVIEW_COORDINATOR
      delete process.env.OMP_REVIEW_COORDINATOR_SESSION
      delete process.env.OMP_REVIEW_COORDINATOR_INSTANCE
      process.env.OMP_REVIEW_LOOP_DIR=${JSON.stringify(dir)}+'/standalone'
      const solo=session(cwd,'main',[],'solo')
      let offers=0
      solo.ctx.ui.confirm=async()=>{offers++;return true}
      const bounded={...start,pr:24,stream:'standalone',budget:'bounded'}
      await assert.rejects(solo.call({...bounded,autonomy:{id:1,standalone:true}}))
      const strict=await solo.call({...start,pr:23,stream:'strict',budget:'strict'})
      assert.equal(offers,0)
      await solo.call({kind:'verdict',review:strict.review,sha,verdict:'approve',findings:[]})
      const seed=await solo.call({...bounded,pr:22})
      assert.equal(offers,1)
      await solo.call({...block,review:seed.review})
      const soloReview=await solo.call({...bounded,sha:sha2,from:22,prerequisite:true})
      assert.equal(offers,1)
      assert.equal(soloReview.autonomy.standalone,true)
      assert.equal(soloReview.autonomy.id,seed.autonomy.id)
      const recurred=await solo.call({...block,review:soloReview.review,sha:sha2})
      assert.equal(recurred.phase,'diagnosis')
      assert.equal(recurred.matches[0].axis,'invariant')
      const structural={...choose,review:soloReview.review,decision}
      await assert.rejects(solo.call({...structural,arbitration:{actor:'independent',reason:'self'}}))
      // Recurrence makes the plan structural. A standalone session has no technical decider.
      const unanswered=await solo.call(structural)
      assert.equal(unanswered.phase,'operator')
      assert.equal(unanswered.authority,'operator')
      assert.equal(unanswered.arbitration.actor,'operator')
      assert.equal(solo.check('edit').block,true)
      assert.deepEqual((await solo.call({kind:'delegated'})).delegated,[])
      await solo.command('stop '+soloReview.review)
      const secondSolo=await solo.call({...bounded,pr:25,stream:'second'})
      assert.equal(offers,2) // only the explicit stop required another confirmation
      assert.equal(secondSolo.autonomy.id,soloReview.autonomy.id)
      await solo.call({kind:'verdict',review:secondSolo.review,sha,verdict:'approve',findings:[]})
      const secondSeed=await solo.call({...bounded,pr:28,stream:'second',from:25,prerequisite:true})
      await solo.call({...block,review:secondSeed.review})
      await solo.command('revoke session')
      const linked=await solo.call({...bounded,pr:27,stream:'second',from:25,prerequisite:true,sha:sha2})
      await solo.call({...block,review:linked.review,sha:sha2})
      const excludedPlan=await solo.call({...choose,review:linked.review,decision})
      assert.equal(excludedPlan.phase,'operator')
      assert.equal(excludedPlan.authority,'operator')
      await solo.command('stop '+linked.review)
      assert.equal((await solo.call({...bounded,pr:26,stream:'after-revoke'})).autonomy,undefined)
      assert.equal(offers,4)
      solo.close()
      // Only a fresh standalone stream gets the default. Consent remains a separate decision.
      {
        process.env.OMP_REVIEW_LOOP_DIR=${JSON.stringify(dir)}+'/default-bounded'
        const bare={kind:'begin',pr:40,tier:'S',stream:'bare-default',sha}
        const manual=session(cwd,'main',[],'manual')
        let offers=0
        manual.ctx.ui.confirm=async()=>{offers++;return true}
        const approve=(owner,result,commit=sha)=>owner.call({
          kind:'verdict',review:result.review,sha:commit,verdict:'approve',findings:[]
        })
        const first=await manual.call(bare)
        assert.equal(first.budget,'bounded')
        assert.equal(offers,1)
        assert.equal(first.autonomy.standalone,true)
        await approve(manual,first)
        const head=await manual.call({...bare,sha:sha2})
        assert.equal(head.budget,'bounded')
        assert.equal(head.autonomy.id,first.autonomy.id)
        await approve(manual,head,sha2)

        const strict=await manual.call({...bare,pr:43,stream:'strict',budget:'strict'})
        assert.equal(strict.budget,'strict')
        assert.equal(strict.autonomy,undefined)
        await approve(manual,strict)
        for(const link of [{pr:42,from:43,prerequisite:true},{pr:47}]) {
          const next=await manual.call({...bare,...link,stream:'strict',sha:sha2})
          assert.equal(next.budget,'strict')
          assert.equal(next.autonomy,undefined)
          await approve(manual,next,sha2)
        }
        assert.equal(offers,1)
        manual.close()

        for(const [pr,stream,hasUI] of [[44,'refused',true],[45,'headless',false]]) {
          const owner=session(cwd,'main',[],stream)
          owner.ctx.hasUI=hasUI
          owner.ctx.ui.confirm=async()=>{assert.ok(hasUI);return false}
          const result=await owner.call({...bare,pr,stream})
          assert.equal(result.budget,'bounded')
          assert.equal(result.autonomy,undefined)
          await approve(owner,result)
          owner.close()
        }
        // The confirmation yields: a strict PR of the same stream opened and closed elsewhere meanwhile
        // makes the stream known, so the implicit default must not be written.
        {
          const racer=session(cwd,'main',[],'racer')
          const peer=session(next,'main',[],'racer-peer')
          let offered=0
          racer.ctx.ui.confirm=async()=>{
            offered++
            const rival=await peer.call({...bare,pr:51,stream:'raced',sha:sha2,budget:'strict'})
            await approve(peer,rival,sha2)
            return true
          }
          const result=await racer.call({...bare,pr:50,stream:'raced'})
          assert.equal(offered,1)
          assert.equal(result.budget,'strict')
          assert.equal(result.autonomy,undefined)
          await approve(racer,result)
          racer.close()
          peer.close()
        }
        for(const [pr,key] of [[46,'OMP_REVIEW_COORDINATOR_SESSION'],[48,'OMP_REVIEW_COORDINATOR_AUTONOMY']]) {
          process.env[key]='1'
          const worker=session(cwd,'main',[],key)
          worker.ctx.ui.confirm=async()=>assert.fail('never offer autonomy on a partial launch')
          const result=await worker.call({...bare,pr,stream:key})
          assert.equal(result.budget,'strict')
          assert.equal(result.autonomy,undefined)
          await approve(worker,result)
          worker.close()
          delete process.env[key]
        }
      }
      // An interactive relay can present an exact pending request but cannot supply a vote.
      process.env.OMP_REVIEW_LOOP_DIR=${JSON.stringify(dir)}+'/present'
      const requesting=session(cwd)
      const relay=session(independent)
      const queued=await queue(requesting,30)
      const retiring=session(independent)
      const former=await retiring.call({...startSmall,pr:29,sha:independentSha})
      await retiring.call({...block,review:former.review,sha:independentSha})
      const priorHold=await retiring.call({...revised,review:former.review})
      assert.ok(priorHold.reference)
      retiring.ctx.ui.confirm=async()=>true
      await retiring.command('stop '+former.review)
      retiring.close()
      unlinkSync(journalPath(realpathSync(independent+'/.git')))
      const selected=list().find(item=>item.pr===30)
      assert.match(selected.binding,/^[0-9a-f]{32}$/)
      assert.equal(selected.binding,queued.binding)
      const present={kind:'present',tree:realpathSync(cwd),pr:30,sha,review:queued.review,decisionId:queued.decisionId,binding:selected.binding}
      relay.ctx.ui.formDialog=async()=>assert.fail('never show a mismatched request')
      await assert.rejects(relay.call({...present,binding:undefined}),/binding/)
      await assert.rejects(relay.call({...present,binding:priorHold.binding}),/no longer pending/)
      await assert.rejects(relay.call({...present,action:'confirm'}))
      await assert.rejects(relay.call({...present,tree:independent}),/no longer pending/)
      await assert.rejects(relay.call({...present,decisionId:present.decisionId+1}),/no longer pending/)
      relay.ctx.hasUI=false
      await assert.rejects(relay.call(present),/interactive/)
      relay.ctx.hasUI=true
      const relayForms=[]
      relay.ctx.ui.formDialog=async html=>{relayForms.push(html)}
      await relay.command('inbox 30')
      assert.equal((await relay.call(present)).state,'not_recorded')
      assert.equal(relayForms.length,2)
      assert.ok(relayForms.every(html=>html.includes('PR #30') && !html.includes('PR #29')))
      assert.equal((await requesting.call({kind:'status'})).phase,'operator')
      const comment='Limiter la conservation à cette session.'
      relay.ctx.ui.formDialog=async html=>{
        assert.ok(html.includes('PR #30') && html.includes('value="revise"'))
        assert.ok(html.includes(realpathSync(cwd)) && html.includes(change.action))
        return {data:{action0:'revise',feedback0:'  '+comment+'  '}}
      }
      assert.deepEqual(await relay.call(present),{state:'recorded',recorded:[{pr:30,decisionId:present.decisionId,action:'revise'}]})
      requesting.tick()
      assert.equal(requesting.wakes.length,1)
      assert.ok(!requesting.wakes[0].message.content.includes(comment))
      const feedbackState=await requesting.call({kind:'status'})
      assert.equal(feedbackState.phase,'diagnosis')
      assert.equal(feedbackState.operator,'revise')
      assert.equal(feedbackState.originalMandateOnly,undefined)
      assert.match(requesting.wakes[0].message.content,/different plan/)
      assert.equal(feedbackState.operatorFeedback,comment)
      assert.equal(feedbackState.rejectedDecisionId,present.decisionId)
      assert.equal(requesting.check('edit').block,true)
      await assert.rejects(relay.call(present),/no longer pending/)
      assert.equal(relay.wakes.length,0)
      const newScope=await requesting.call({...choose,review:queued.review,decision:{...change,action:'Limit recovery to the current session'}})
      assert.equal(newScope.state,'awaiting_operator')
      assert.notEqual(newScope.decisionId,present.decisionId)
      assert.equal(requesting.check('edit').block,true)
      await assert.rejects(relay.call(present),/no longer pending/)
      relay.ctx.ui.formDialog=async()=>({data:{action0:'confirm'}})
      await relay.command('open '+newScope.reference)
      assert.equal((await requesting.call({kind:'status'})).phase,'correction')
      const anotherQueued=await queue(requesting,34)
      const anotherPresent={...present,pr:34,review:anotherQueued.review,decisionId:anotherQueued.decisionId,binding:anotherQueued.binding}
      relay.ctx.ui.formDialog=async()=>({data:{action0:'pending',feedback0:'Ne pas conserver'}})
      assert.equal((await relay.call(anotherPresent)).state,'not_recorded')
      assert.equal((await requesting.call({kind:'status'})).operatorFeedback,undefined)
      relay.ctx.ui.formDialog=async()=>({data:{action0:'confirm',feedback0:'x'.repeat(601)}})
      assert.equal((await relay.call(anotherPresent)).state,'not_recorded')
      assert.equal((await requesting.call({kind:'status'})).phase,'operator')
      const keepComment='Conserver le périmètre actuel.'
      relay.ctx.ui.formDialog=async()=>({data:{action0:'keep',feedback0:'  '+keepComment+'  '}})
      assert.deepEqual(await relay.call(anotherPresent),{state:'recorded',recorded:[{pr:34,decisionId:anotherPresent.decisionId,action:'keep'}]})
      await relay.command('inbox')
      assert.match(relay.notices.at(-1).message,/Liste incomplète.*1/)
      const emptyPartial=Bun.spawnSync([process.execPath,'--no-install',${JSON.stringify(join(plugin, 'inbox.ts'))}],{env:{...process.env}})
      assert.equal(emptyPartial.exitCode,0)
      assert.deepEqual(JSON.parse(emptyPartial.stdout.toString()),[])
      assert.match(emptyPartial.stderr.toString(),/Liste incomplète.*1/)
      const keptPresent=await requesting.call({kind:'status'})
      assert.equal(keptPresent.phase,'diagnosis')
      assert.equal(keptPresent.operator,'keep')
      assert.equal(keptPresent.operatorFeedback,keepComment)
      requesting.tick()
      assert.ok(!requesting.wakes.at(-1).message.content.includes(keepComment))
      requesting.close()
      relay.close()
      // Separate repositories, not worktrees sharing a journal, can have the same PR number.
      for (const mode of ['form','tui']) {
        for (const surface of ['arbitrate','inbox','present','open']) {
          process.env.OMP_REVIEW_LOOP_DIR=${JSON.stringify(dir)}+'/collision-'+mode+'-'+surface
          const one=session(cwd)
          const two=session(independent)
          const submit=async (owner,pin)=>{
            const {review}=await owner.call({...startSmall,pr:31,sha:pin})
            await owner.call({...block,review,sha:pin})
            return owner.call({...revised,review})
          }
          const otherPending=await submit(two,independentSha)
          const firstPending=await submit(one,sha)
          assert.notEqual(otherPending.reference,firstPending.reference)
          const targetIndex=surface==='inbox' ? list().findIndex(item=>item.tree===realpathSync(cwd)) : 0
          assert.ok(targetIndex>=0)
          const exactRequest={kind:'present',tree:realpathSync(cwd),pr:31,sha,review:firstPending.review,decisionId:firstPending.decisionId,binding:firstPending.binding}
          const open=()=>{
            if(surface==='open') return one.command('open '+firstPending.reference)
            if(surface==='present') return one.call(exactRequest)
            if(surface==='arbitrate') return one.call({kind:'arbitrate',review:firstPending.review})
            return one.command('inbox')
          }
          one.ctx.ui.formDialog=async()=>assert.fail('never guess which PR to open')
          if(surface==='present') await assert.rejects(one.call({...exactRequest,sha:independentSha}),/no longer pending/)
          await one.command('inbox 31')
          assert.match(one.notices.at(-1).message,/Plusieurs.*#31/)
          const note='Note uniquement pour le premier dépôt.'
          if (mode==='tui') {
            one.ctx.mode='tui'
            one.ctx.ui.formDialog=async()=>assert.fail('not a feedback request')
            const votes=surface!=='inbox' ? [{key:'confirm',feedback:note}] :
              targetIndex===0 ? [{key:'confirm',feedback:note},{key:'pending',feedback:'Ne pas enregistrer'}] :
                [{key:'pending',feedback:'Ne pas enregistrer'},{key:'confirm',feedback:note}]
            one.ctx.ui.custom=async()=>votes.shift()
          } else {
            one.ctx.ui.formDialog=async html=>{
              assert.ok(html.includes(realpathSync(cwd)) && html.includes(change.action))
              if(surface==='inbox') assert.ok(html.includes(realpathSync(independent)))
              else assert.ok(!html.includes(realpathSync(independent)))
              return {data:{[surface==='arbitrate'?'action':'action'+targetIndex]:'confirm',
                [surface==='arbitrate'?'feedback':'feedback'+targetIndex]:'  '+note+'  ',
                ...(surface==='inbox'?{['feedback'+(1-targetIndex)]:'Ne pas enregistrer'}:{})}}
            }
          }
          const receipt=await open()
          if(surface==='present') {
            assert.deepEqual(receipt,{state:'recorded',recorded:[{pr:31,decisionId:firstPending.decisionId,action:'confirm'}]})
            assert.ok(!JSON.stringify(receipt).includes(note))
          }
          const decided=await one.call({kind:'status'})
          assert.equal(decided.phase,'correction')
          assert.equal(decided.operator,'confirm')
          assert.equal(decided.operatorFeedback,note)
          const untouched=await two.call({kind:'status'})
          assert.equal(untouched.phase,'operator')
          assert.equal(untouched.operatorFeedback,undefined)
          one.close()
          two.close()
        }

        // A unique dossier may be answered directly.
        process.env.OMP_REVIEW_LOOP_DIR=${JSON.stringify(dir)}+'/unique-'+mode
        const unique=session(cwd)
        const uniqueReview=await queue(unique,32)
        if (mode==='tui') {
          unique.ctx.mode='tui'
          unique.ctx.ui.custom=async()=>({key:'confirm'})
        } else {
          unique.ctx.ui.formDialog=async html=>{
            assert.ok(html.includes('value="confirm"'))
            return {data:{action:'confirm'}}
          }
        }
        assert.equal((await unique.call({kind:'arbitrate',review:uniqueReview.review})).phase,'correction')
        unique.close()

        // Another repository can queue the same PR while the full dossier is open.
        for (const surface of ['arbitrate','inbox']) {
          process.env.OMP_REVIEW_LOOP_DIR=${JSON.stringify(dir)}+'/late-collision-'+mode+'-'+surface
          const firstOwner=session(cwd)
          const lateOwner=session(independent)
          const firstReview=await queue(firstOwner,33)
          const addCollision=async()=>{
            const {review}=await lateOwner.call({...startSmall,pr:33,sha:independentSha})
            await lateOwner.call({...block,review,sha:independentSha})
            await lateOwner.call({...revised,review})
          }
          if (mode==='tui') {
            firstOwner.ctx.mode='tui'
            firstOwner.ctx.ui.formDialog=async()=>assert.fail('not a feedback request')
            firstOwner.ctx.ui.custom=async()=>{
              await addCollision()
              return {key:'confirm',feedback:'Pour le dossier affiché.'}
            }
          } else {
            firstOwner.ctx.ui.formDialog=async html=>{
              assert.ok(html.includes('value="confirm"'))
              await addCollision()
              return {data:{action:'confirm',action0:'confirm',feedback:'Pour le dossier affiché.',feedback0:'Pour le dossier affiché.'}}
            }
          }
          if (surface==='arbitrate') await firstOwner.call({kind:'arbitrate',review:firstReview.review})
          else await firstOwner.command('inbox')
          const firstStatus=await firstOwner.call({kind:'status'})
          assert.equal(firstStatus.phase,'correction')
          assert.equal(firstStatus.operatorFeedback,'Pour le dossier affiché.')
          const lateStatus=await lateOwner.call({kind:'status'})
          assert.equal(lateStatus.phase,'operator')
          assert.equal(lateStatus.operatorFeedback,undefined)
          firstOwner.close()
          lateOwner.close()
        }
      }

      // The session mandate is the only delegation. A worker inherits it from the
      // registry when its launch instant is after consent; revoke <PR> is the only override.
      process.env.OMP_REVIEW_LOOP_DIR=${JSON.stringify(join(dir, 'session-mandate'))}
      delete process.env.OMP_REVIEW_DISPATCH_AUTONOMY
      const orchestrator=session(cwd,'main',[],'mandate-orchestrator')
      const headless=session(cwd,'main',[],'headless-grant')
      headless.ctx.hasUI=false
      await assert.rejects(headless.command('delegate session'),/confirmation/)
      headless.close()
      for (const removed of ['delegate 70','delegate blocks','revoke blocks'])
        await assert.rejects(orchestrator.command(removed),/delegate session|revoke session/)
      let confirms=0
      orchestrator.ctx.ui.confirm=async()=>{confirms++;return false}
      await orchestrator.command('delegate session')
      assert.equal(confirms,1)
      assert.match(orchestrator.notices.at(-1).message,/annulée/)
      orchestrator.ctx.ui.confirm=async()=>{confirms++;return true}
      await orchestrator.command('delegate session')
      assert.equal(confirms,2)
      assert.match(orchestrator.notices.at(-1).message,/Autonomie activée/)
      const epoch=(()=>{
        const db=new Database(process.env.OMP_REVIEW_LOOP_DIR+'/orchestrators.sqlite',{readonly:true})
        try { return db.query("SELECT id, at FROM events WHERE kind='autonomy' ORDER BY id DESC LIMIT 1").get() }
        finally { db.close() }
      })()
      assert.equal(typeof epoch.id,'number')
      const dispatchAt=String(Date.now())
      const installedIndex=${JSON.stringify(join(plugin, 'index.ts'))}
      const workerSource=[
        "import * as zod from '@oh-my-pi/omptype/zod'",
        "import { installLegacyPiSpecifierShim, loadLegacyPiModule } from '@oh-my-pi/pi-coding-agent/extensibility/plugins/legacy-pi-compat'",
        "installLegacyPiSpecifierShim()",
        "const {default:extension}=await loadLegacyPiModule(process.env.WORKER_INDEX)",
        "const entries=[]",
        "function session(cwd,sessionId,file='worker.jsonl',parentSession='source.jsonl'){",
        "  const handlers={},timers=new Set(),wakes=[],notices=[]",
        "  const ctx={cwd,agent:{kind:'main'},hasUI:true,ui:{confirm:async()=>false,notify:(message,level)=>notices.push({message,level})},",
        "    sessionManager:{getSessionId:()=>sessionId,getSessionFile:()=>file,getBranch:()=>entries,getHeader:()=>({id:sessionId,cwd,parentSession})},",
        "    setInterval:fn=>{timers.add(fn);return fn},clearTimer:fn=>timers.delete(fn)}",
        "  extension({zod,registerLinkScheme:()=>{},events:{on:()=>()=>{}},on:(event,fn)=>{",
        "    const previous=handlers[event]",
        "    handlers[event]=previous?(...args)=>{previous(...args);return fn(...args)}:fn",
        "  },registerTool:t=>handlers[t.name]=t,registerCommand:(key,c)=>handlers[key]=c,",
        "    appendEntry:(customType,data)=>entries.push({type:'custom',customType,data}),sendMessage:(message,options)=>wakes.push({message,options})})",
        "  handlers.session_start?.({},ctx)",
        "  return {wakes,notices,tick:()=>{for(const fn of timers)fn()},",
        "    call:async ({kind,...args})=>(await handlers.review_loop.execute('test',{action:{kind,argsJson:JSON.stringify(args)}},undefined,undefined,ctx)).details,",
        "    check:toolName=>handlers.tool_call({toolName},ctx),",
        "    command:args=>handlers['review-loop'].handler(args,ctx),",
        "    close:()=>handlers.session_shutdown?.()}}",
        "const sessionId=process.env.WORKER_SESSION||'mandate-worker'",
        "let owner=session(process.env.WORKER_CWD,sessionId)",
        "for await (const line of console) {",
        "  const req=JSON.parse(line)",
        "  if(req.op==='close'){owner.close();break}",
        "  let value, error",
        "  try {",
        "    if(req.op==='call') value={details:await owner.call(req.args),notices:owner.notices.length}",
        "    else if(req.op==='resume'){owner.close();owner=session(process.env.WORKER_CWD,req.sessionId||sessionId,req.file,req.parent)}",
        "    else if(req.op==='command') value=await owner.command(req.args)",
        "    else if(req.op==='tick'){owner.tick();value={wakes:owner.wakes.map(w=>({display:w.message.display,content:w.message.content,trigger:!!(w.options&&w.options.triggerTurn)}))}}",
        "    else if(req.op==='check') value=owner.check(req.tool)??null",
        "    else throw new Error('unknown op')",
        "  } catch(e) { error=e instanceof Error?e.message:String(e) }",
        "  console.log(JSON.stringify({id:req.id,value,error}))",
        "}",
      ].join('\\n')
      function launchWorker(workerCwd, extra={}) {
        const env={...process.env,
          OMP_REVIEW_COORDINATOR:String(process.pid),
          OMP_REVIEW_COORDINATOR_SESSION:'mandate-orchestrator',
          OMP_REVIEW_COORDINATOR_INSTANCE:process.env.OMP_REVIEW_DISPATCH_INSTANCE,
          OMP_REVIEW_BUDGET:'bounded',
          OMP_REVIEW_DISPATCH_AT:dispatchAt,
          WORKER_CWD:workerCwd,
          WORKER_INDEX:installedIndex,
          WORKER_SESSION:'mandate-worker'}
        delete env.OMP_REVIEW_DISPATCH_AUTONOMY
        delete env.OMP_REVIEW_COORDINATOR_AUTONOMY
        Object.assign(env, extra)
        const child=Bun.spawn([process.execPath,'--no-install','-e',workerSource],{env,stdin:'pipe',stdout:'pipe',stderr:'pipe'})
        const reader=child.stdout.getReader()
        const decoder=new TextDecoder()
        let buffer='', nextId=1
        const pending=new Map()
        async function send(op, extraArgs={}, expectError) {
          const id=nextId++
          child.stdin.write(JSON.stringify({id,op,...extraArgs})+'\\n')
          while(!pending.has(id)) {
            const chunk=await reader.read()
            if(chunk.done) throw new Error('worker exited: '+await new Response(child.stderr).text())
            buffer+=decoder.decode(chunk.value)
            let nl
            while((nl=buffer.indexOf('\\n'))>=0) {
              const row=buffer.slice(0,nl).trim()
              buffer=buffer.slice(nl+1)
              if(!row.startsWith('{')) continue
              const msg=JSON.parse(row)
              pending.set(msg.id,msg)
            }
          }
          const msg=pending.get(id)
          pending.delete(id)
          if(expectError) { assert.match(msg.error??'', expectError); return msg }
          if(msg.error) throw new Error(msg.error)
          return msg.value
        }
        return {send, close:async()=>{
          child.stdin.write(JSON.stringify({id:0,op:'close'})+'\\n')
          await child.stdin.end()
          assert.equal(await child.exited,0,await new Response(child.stderr).text())
        }}
      }
      async function approveBegin(worker, pr, stream, extra) {
        const begun=await worker.send('call',{args:{...startSmall,pr,stream,budget:'bounded',...extra}})
        await worker.send('call',{args:{kind:'verdict',review:begun.details.review,sha:begun.details.sha,verdict:'approve',findings:[]}})
        return begun.details
      }
      const early=launchWorker(cwd,{OMP_REVIEW_DISPATCH_AT:'1'})
      assert.equal((await approveBegin(early,80,'before-consent')).autonomy,undefined)
      await early.close()
      const wrongConsent=launchWorker(cwd,{OMP_REVIEW_COORDINATOR_AUTONOMY:'999999'})
      assert.equal((await approveBegin(wrongConsent,81,'wrong-consent')).autonomy,undefined)
      await wrongConsent.close()
      const matchedConsent=launchWorker(cwd,{OMP_REVIEW_COORDINATOR_AUTONOMY:String(epoch.id)})
      const matched=await approveBegin(matchedConsent,82,'matched-consent')
      assert.equal(matched.autonomy.id,epoch.id)
      assert.equal(matched.autonomy.standalone,false)
      await matchedConsent.close()
      const mandateWorker=launchWorker(cwd)
      await mandateWorker.send('command',{args:'delegate session'},/pas dans un bloc/)
      const first=await mandateWorker.send('call',{args:{...startSmall,pr:83,stream:'mandate-technical',budget:'bounded'}})
      assert.equal(first.details.autonomy.id,epoch.id)
      assert.equal(first.details.autonomy.standalone,false)
      await mandateWorker.send('call',{args:{...block,review:first.details.review}})
      await mandateWorker.send('call',{args:{...choose,review:first.details.review}})
      const technicalSecond=await mandateWorker.send('call',{args:{...startSmall,pr:83,stream:'mandate-technical',budget:'bounded',sha:sha2}})
      const technicalBlock=await mandateWorker.send('call',{args:{...block,review:technicalSecond.details.review,sha:sha2}})
      const technicalPlan={...decision,action:'Keep drafts in the session journal'}
      const technical=await mandateWorker.send('call',{args:{...choose,review:technicalSecond.details.review,decision:technicalPlan}})
      assert.equal(technical.notices,technicalBlock.notices)
      assert.equal(technical.details.phase,'operator')
      assert.equal(technical.details.authority,'coordinator')
      assert.equal(technical.details.delegationId!==undefined,true)
      const technicalKey={kind:'coordinate',tree:realpathSync(cwd),sha:sha2,review:technical.details.review,decisionId:technical.details.decisionId}
      orchestrator.tick();orchestrator.tick()
      assert.equal(orchestrator.wakes.length,1)
      assert.ok(orchestrator.wakes[0].message.content.includes(technical.details.openCommand))
      assert.match(orchestrator.wakes[0].message.content,/delegated/)
      assert.equal(orchestrator.wakes[0].message.display,false)
      assert.equal(orchestrator.wakes[0].options.triggerTurn,true)
      const listed=(await orchestrator.call({kind:'delegated'})).delegated
      assert.equal(listed.some(item=>item.decisionId===technical.details.decisionId),true)
      assert.equal('coordinatorSession' in listed.find(item=>item.decisionId===technical.details.decisionId),false)
      await mandateWorker.send('call',{args:{...technicalKey,action:'revise',feedback:'Worker cannot grant itself access'}},/No matching/)
      const impostor=session(cwd,'main',[],'mandate-impostor')
      await assert.rejects(impostor.call({...technicalKey,action:'revise',feedback:'Wrong session'}),/No matching/)
      const feedback='Use the session journal; keep the lifetime local.'
      const receipt=await orchestrator.call({...technicalKey,action:'revise',feedback:'  '+feedback+'  '})
      assert.ok(!JSON.stringify(receipt).includes(feedback))
      const ticked=await mandateWorker.send('tick')
      assert.equal(ticked.wakes.length,1)
      assert.equal(ticked.wakes[0].display,false)
      assert.equal(ticked.wakes[0].trigger,true)
      assert.ok(!ticked.wakes[0].content.includes(feedback))
      const revisedTechnical=await mandateWorker.send('call',{args:{kind:'status'}})
      assert.equal(revisedTechnical.details.phase,'diagnosis')
      assert.equal(revisedTechnical.details.coordinatorAction,'revise')
      assert.equal(revisedTechnical.details.originalMandateOnly,undefined)
      assert.match(ticked.wakes[0].content,/different plan/)
      assert.equal(revisedTechnical.details.coordinatorFeedback,feedback)
      assert.equal((await mandateWorker.send('check',{tool:'edit'})).block,true)
      const replanned=await mandateWorker.send('call',{args:{...choose,review:technical.details.review,decision:{...decision,action:'Retain the draft in the owning session entry'}}})
      assert.equal(replanned.details.phase,'operator')
      assert.equal(replanned.details.authority,'operator')
      assert.equal(replanned.details.exitGate,true)
      await assert.rejects(orchestrator.call({...technicalKey,decisionId:replanned.details.decisionId,action:'confirm',feedback:'The spent extension cannot stay with the coordinator.'}),/No matching/)
      await orchestrator.command('stop '+replanned.details.review)
      const deliveryStart=await mandateWorker.send('call',{args:{...startSmall,pr:89,stream:'mandate-delivery',budget:'bounded'}})
      await mandateWorker.send('call',{args:{...block,review:deliveryStart.details.review}})
      await mandateWorker.send('call',{args:{...choose,review:deliveryStart.details.review}})
      const deliverySecond=await mandateWorker.send('call',{args:{...startSmall,pr:89,stream:'mandate-delivery',budget:'bounded',sha:sha2}})
      await mandateWorker.send('call',{args:{...block,review:deliverySecond.details.review,sha:sha2}})
      const deliveryPlan={...decision,action:'Keep the delivered draft in the session journal'}
      const deliveryDecision=await mandateWorker.send('call',{args:{...choose,review:deliverySecond.details.review,decision:deliveryPlan}})
      assert.equal(deliveryDecision.details.authority,'coordinator')
      const deliveryConfirmed=await orchestrator.call({kind:'coordinate',action:'confirm',tree:realpathSync(cwd),sha:sha2,review:deliveryDecision.details.review,decisionId:deliveryDecision.details.decisionId,feedback:'The delivered plan stays within the mandate.'})
      assert.ok(!JSON.stringify(deliveryConfirmed).includes('The delivered plan stays within the mandate.'))
      const confirmedStatus=await mandateWorker.send('call',{args:{kind:'status'}})
      assert.equal(confirmedStatus.details.phase,'correction')
      assert.equal(confirmedStatus.details.coordinatorConfirmed,true)
      assert.equal(await mandateWorker.send('check',{tool:'edit'}),null)
      const delivered=await mandateWorker.send('call',{args:{...startSmall,pr:89,stream:'mandate-delivery',budget:'bounded',sha:merge}})
      const recap=await mandateWorker.send('call',{args:{kind:'verdict',review:delivered.details.review,sha:merge,verdict:'approve',findings:[]}})
      assert.equal(recap.details.delivery.count,1)
      assert.equal(recap.details.delivery.decisions[0].actor,'coordinator')
      assert.equal(recap.details.delivery.decisions[0].plan,deliveryPlan.action)
      assert.equal(recap.details.delivery.decisions[0].cost,deliveryPlan.cost)
      let closedDossier
      orchestrator.ctx.ui.select=async(_,options)=>options.find(x=>x.startsWith(deliveryDecision.details.reference))
      orchestrator.ctx.ui.formDialog=async html=>{closedDossier=html}
      await orchestrator.command('autonomous')
      assert.ok(closedDossier.includes(deliveryPlan.action) && !closedDossier.includes('name="action"'))
      const launcher=Bun.spawn(['sleep','60'])
      const attended=launchWorker(cwd,{OMP_REVIEW_COORDINATOR:String(launcher.pid),OMP_REVIEW_COORDINATOR_SESSION:'leaving-orchestrator',OMP_REVIEW_BUDGET:'strict',WORKER_SESSION:'attended-worker'})
      const attendedStart=await attended.send('call',{args:{...startSmall,pr:90,stream:'attended-scope',budget:'strict'}})
      await attended.send('call',{args:{...block,review:attendedStart.details.review}})
      const awaiting=await attended.send('call',{args:{...choose,review:attendedStart.details.review,decision:change}})
      assert.equal(awaiting.details.state,'awaiting_operator')
      assert.match(awaiting.details.next,/presented by the live launching orchestrator/)
      assert.equal(awaiting.notices,attendedStart.notices)
      const attendedWakes=(await attended.send('tick')).wakes.length
      launcher.kill()
      await launcher.exited
      const abandoned=await attended.send('tick')
      assert.equal(abandoned.wakes.length,attendedWakes+1)
      assert.match(abandoned.wakes.at(-1).content,/launching orchestrator is gone/)
      assert.equal((await attended.send('tick')).wakes.length,attendedWakes+1)
      assert.doesNotMatch((await attended.send('call',{args:{kind:'status'}})).details.next,/presented by the live launching orchestrator/)
      await attended.send('call',{args:{kind:'withdraw',tree:realpathSync(cwd),review:awaiting.details.review,sha,decisionId:awaiting.details.decisionId}})
      assert.equal((await attended.send('call',{args:{...choose,review:awaiting.details.review}})).details.phase,'correction')
      await attended.close()
      const scopeStart=await mandateWorker.send('call',{args:{...startSmall,pr:84,stream:'mandate-scope',budget:'bounded'}})
      await mandateWorker.send('call',{args:{...block,review:scopeStart.details.review}})
      const scope=await mandateWorker.send('call',{args:{...choose,review:scopeStart.details.review,decision:change}})
      assert.equal(scope.details.phase,'operator')
      assert.equal(scope.details.authority,'operator')
      assert.equal(scope.details.analysisRequired,true)
      assert.equal(scope.details.reviewRiskOnly,false)
      assert.equal(scope.details.state,'awaiting_coordinator')
      assert.equal(scope.notices,scopeStart.notices)
      const scopeQueued=(await orchestrator.call({kind:'delegated'})).delegated.find(item=>item.decisionId===scope.details.decisionId)
      assert.equal(scopeQueued.authority,'operator')
      assert.equal(scopeQueued.state,'awaiting_coordinator')
      assert.equal(scopeQueued.analysisRequired,true)
      const scopeKey={kind:'coordinate',tree:realpathSync(cwd),sha,review:scope.details.review,decisionId:scope.details.decisionId}
      const scopeFeedback='Reuse the session journal; do not add an account.'
      await mandateWorker.send('call',{args:{...scopeKey,action:'analyze',feedback:'Worker cannot analyze its own exception'}},/No matching/)
      await assert.rejects(impostor.call({...scopeKey,action:'analyze',feedback:'Wrong session'}),/No matching/)
      for (const stale of [
        {...scopeKey,decisionId:scope.details.decisionId+1},
        {...scopeKey,sha:sha2},
        {...scopeKey,review:scope.details.review+1},
      ]) await assert.rejects(orchestrator.call({...stale,action:'analyze',feedback:'Stale identity'}),/No matching/)
      for (const action of ['confirm','revise','stop'])
        await assert.rejects(orchestrator.call({...scopeKey,action,feedback:'A mandate change stays with the operator'}),/No matching/)
      orchestrator.ctx.ui.select=async()=>assert.fail('an exception under analysis is not a human proposal')
      await orchestrator.command('pending')
      assert.match(orchestrator.notices.at(-1).message,/Aucune décision/)
      let pendingScopeForm
      orchestrator.ctx.ui.formDialog=async html=>{
        pendingScopeForm=html
        return {data:{action0:'pending'}}
      }
      await orchestrator.command('inbox')
      assert.ok(pendingScopeForm.includes(change.action))
      assert.ok(pendingScopeForm.includes('Accepter ce changement de mandat'))
      assert.match(pendingScopeForm,/Analyse en cours par l’orchestrateur/)
      assert.doesNotMatch(pendingScopeForm,/À vous de décider/)
      assert.equal((await mandateWorker.send('call',{args:{kind:'status'}})).details.decisionId,scope.details.decisionId)
      const quiet=await mandateWorker.send('tick')
      const wakesBefore=quiet.wakes.length
      const scopeReceipt=await orchestrator.call({...scopeKey,action:'analyze',feedback:'  '+scopeFeedback+'  '})
      assert.ok(!JSON.stringify(scopeReceipt).includes(scopeFeedback))
      const otherReply={...choose,review:scope.details.review,decision:{...change,kind:'technical',action:change.action+'.'}}
      await assert.rejects(orchestrator.call(otherReply),/original proposing session/)
      await assert.rejects(impostor.call(otherReply),/original proposing session/)
      const scopeTicked=await mandateWorker.send('tick')
      assert.equal(scopeTicked.wakes.length,wakesBefore+1)
      const scopeWake=scopeTicked.wakes.at(-1)
      assert.equal(scopeWake.display,false)
      assert.equal(scopeWake.trigger,true)
      assert.ok(!scopeWake.content.includes(scopeFeedback))
      assert.match(scopeWake.content,/analysis requested/)
      const analyzed=await mandateWorker.send('call',{args:{kind:'status'}})
      assert.equal(analyzed.details.phase,'diagnosis')
      assert.equal(analyzed.details.coordinatorAction,'analyze')
      assert.equal(analyzed.details.coordinatorFeedback,scopeFeedback)
      assert.equal(analyzed.notices,scope.notices)
      assert.equal((await mandateWorker.send('check',{tool:'edit'})).block,true)
      assert.equal((await orchestrator.call({kind:'delegated'})).delegated.some(item=>item.decisionId===scope.details.decisionId),false)
      const criteria={...decision,kind:'criteria',action:'Drop cross-device recovery from this review',cost:'A second device still loses the draft',check:'Refresh on this device only'}
      for (const inherited of [
        {sessionId:'fork-of-worker'},
        {file:'copy.jsonl',parent:'worker.jsonl'},
        {file:'copy.jsonl'},
        {parent:'worker.jsonl'},
      ]) {
        await mandateWorker.send('resume',inherited)
        await mandateWorker.send('call',{args:otherReply},/original proposing session/)
      }
      await mandateWorker.send('resume')
      assert.equal((await mandateWorker.send('tick')).wakes.length,0)
      const restoredBeforeReply=await mandateWorker.send('call',{args:{kind:'status'}})
      assert.equal(restoredBeforeReply.details.analyzedDecisionId,scope.details.decisionId)
      const replied=await mandateWorker.send('call',{args:{...choose,review:scope.details.review,decision:criteria}})
      assert.equal(replied.details.review,scope.details.review)
      assert.notEqual(replied.details.decisionId,scope.details.decisionId)
      assert.equal(replied.details.phase,'operator')
      assert.equal(replied.details.authority,'operator')
      assert.equal(replied.details.analysisRequired,false)
      assert.equal(replied.details.state,'awaiting_operator')
      assert.match(replied.details.next,/presented by the live launching orchestrator/)
      const orphan=launchWorker(cwd,{OMP_REVIEW_COORDINATOR:'99999999',WORKER_SESSION:'orphan-worker'})
      const orphaned=await orphan.send('call',{args:{kind:'status'}})
      assert.equal(orphaned.details.decisionId,replied.details.decisionId)
      assert.equal(orphaned.details.state,'awaiting_operator')
      assert.doesNotMatch(orphaned.details.next,/presented by the live launching orchestrator/)
      await orphan.close()
      assert.equal(replied.details.decision.kind,'criteria')
      assert.equal(replied.details.arbitrationCount,scope.details.arbitrationCount)
      assert.equal(replied.details.analyzedDecisionId,scope.details.decisionId)
      assert.equal(replied.notices,restoredBeforeReply.notices)
      assert.equal((await mandateWorker.send('call',{args:{kind:'status'}})).notices,replied.notices)
      assert.equal((await mandateWorker.send('check',{tool:'edit'})).block,true)
      let humanProposal
      orchestrator.ctx.ui.select=async(_,options)=>{humanProposal=options;return undefined}
      await orchestrator.command('pending')
      assert.equal(humanProposal.length,1)
      assert.ok(humanProposal[0].includes(criteria.action))
      await assert.rejects(orchestrator.call({...scopeKey,action:'analyze',feedback:'The analyzed proposal is spent'}),/No matching/)
      await assert.rejects(orchestrator.call({...scopeKey,decisionId:replied.details.decisionId,action:'analyze',feedback:'An analysis reply is not analyzed again'}),/No matching/)
      await assert.rejects(orchestrator.call({...scopeKey,decisionId:replied.details.decisionId,action:'confirm',feedback:'The coordinator cannot accept a mandate change'}),/No matching/)
      assert.equal((await orchestrator.call({kind:'delegated'})).delegated.some(item=>item.decisionId===replied.details.decisionId),false)
      await orchestrator.command('stop '+scope.details.review)
      const riskStart=await mandateWorker.send('call',{args:{...startSmall,pr:85,stream:'mandate-risk',budget:'bounded'}})
      await mandateWorker.send('call',{args:{...block,review:riskStart.details.review}})
      const riskChange={...decision,kind:'risk',action:'Add a safeguard for a hypothetical future caller',cost:'Accept a hypothetical future failure'}
      const risk=await mandateWorker.send('call',{args:{...choose,review:riskStart.details.review,decision:riskChange}})
      assert.equal(risk.details.authority,'operator')
      assert.equal(risk.details.reviewRiskOnly,true)
      assert.equal(risk.details.analysisRequired,true)
      assert.equal(risk.details.state,'awaiting_coordinator')
      assert.equal(risk.notices,riskStart.notices)
      const riskListed=(await orchestrator.call({kind:'delegated'})).delegated
      const riskItem=riskListed.find(item=>item.decisionId===risk.details.decisionId)
      assert.equal(riskItem.reviewRiskOnly,true)
      assert.equal(riskItem.analysisRequired,true)
      assert.equal(riskItem.authority,'operator')
      assert.equal(riskItem.state,'awaiting_coordinator')
      const riskKey={kind:'coordinate',tree:realpathSync(cwd),sha,review:risk.details.review,decisionId:risk.details.decisionId}
      const riskFeedback='No current caller can reach the proposed trigger.'
      await assert.rejects(orchestrator.call({...riskKey,action:'confirm',feedback:riskFeedback}),/No matching/)
      await assert.rejects(orchestrator.call({...riskKey,action:'stop',feedback:riskFeedback}),/No matching/)
      await assert.rejects(impostor.call({...riskKey,action:'revise',feedback:riskFeedback}),/No matching/)
      const riskReceipt=await orchestrator.call({...riskKey,action:'revise',feedback:riskFeedback})
      assert.ok(!JSON.stringify(riskReceipt).includes(riskFeedback))
      const riskStatus=await mandateWorker.send('call',{args:{kind:'status'}})
      assert.equal(riskStatus.details.phase,'diagnosis')
      assert.equal(riskStatus.details.coordinatorAction,'revise')
      assert.equal(riskStatus.details.originalMandateOnly,true)
      assert.equal(riskStatus.details.coordinatorFeedback,riskFeedback)
      const riskReplanned=await mandateWorker.send('call',{args:{...choose,review:risk.details.review,decision:{...decision,action:'Retain the draft after the hypothetical risk'}}})
      assert.equal(riskReplanned.details.phase,'correction')
      assert.equal(riskReplanned.details.decision.kind,'technical')
      const excludeStart=await mandateWorker.send('call',{args:{...startSmall,pr:86,stream:'mandate-exclude',budget:'bounded'}})
      await mandateWorker.send('call',{args:{...block,review:excludeStart.details.review}})
      await mandateWorker.send('call',{args:{...choose,review:excludeStart.details.review}})
      const excludeNext=await mandateWorker.send('call',{args:{...startSmall,pr:86,stream:'mandate-exclude',budget:'bounded',sha:sha2}})
      await mandateWorker.send('call',{args:{...block,review:excludeNext.details.review,sha:sha2}})
      const excluded=await mandateWorker.send('call',{args:{...choose,review:excludeNext.details.review,decision:{...decision,action:'Keep the excluded draft in the session journal'}}})
      assert.equal(excluded.details.authority,'coordinator')
      orchestrator.ctx.ui.confirm=async()=>{confirms++;return false}
      await orchestrator.command('revoke 86 '+realpathSync(cwd))
      assert.equal((await orchestrator.call({kind:'delegated'})).delegated.some(item=>item.decisionId===excluded.details.decisionId),true)
      orchestrator.ctx.ui.confirm=async()=>{confirms++;return true}
      const revoked=await orchestrator.call({kind:'revoke',pr:86,tree:realpathSync(cwd)})
      assert.equal(revoked.state,'revoked')
      assert.equal(revoked.tree,realpathSync(cwd))
      assert.equal((await orchestrator.call({kind:'delegated'})).delegated.some(item=>item.decisionId===excluded.details.decisionId),false)
      await assert.rejects(orchestrator.call({kind:'coordinate',action:'confirm',tree:realpathSync(cwd),sha:sha2,review:excluded.details.review,decisionId:excluded.details.decisionId,feedback:'Revoked access'}),/No matching/)
      assert.equal((await mandateWorker.send('call',{args:{kind:'status'}})).details.authority,'operator')
      await orchestrator.command('stop '+excluded.details.review)
      const cross=await mandateWorker.send('call',{args:{...startSmall,pr:87,stream:'mandate-cross',budget:'bounded'}})
      await mandateWorker.send('call',{args:{...block,review:cross.details.review}})
      assert.equal((await mandateWorker.send('call',{args:{...choose,review:cross.details.review}})).details.phase,'correction')
      const collision=session(independent,'main',[],'collision-owner')
      await collision.call({...startSmall,pr:87,sha:independentSha,stream:'other-repo'})
      await assert.rejects(orchestrator.command('revoke 87'),/Plusieurs/)
      const successor=launchWorker(next)
      const newer=await successor.send('call',{args:{...startSmall,pr:87,stream:'mandate-cross',budget:'bounded',sha:sha2}})
      assert.equal(newer.details.autonomy.id,epoch.id)
      const crossRevoke=await orchestrator.call({kind:'revoke',pr:87,tree:realpathSync(next)})
      assert.equal(crossRevoke.tree,realpathSync(next))
      await successor.send('call',{args:{kind:'verdict',review:newer.details.review,sha:sha2,verdict:'approve',findings:[]}})
      await successor.close()
      collision.close()
      await orchestrator.command('revoke session')
      assert.match(orchestrator.notices.at(-1).message,/révoqué/)
      const afterRevoke=launchWorker(cwd)
      assert.equal((await approveBegin(afterRevoke,88,'after-revoke-session')).autonomy,undefined)
      await afterRevoke.close()
      await mandateWorker.close()
      impostor.close()
      orchestrator.close()

      process.env.OMP_REVIEW_LOOP_DIR=${JSON.stringify(join(dir, 'withdraw-state'))}
      const author=session(cwd,'main',[],'withdraw-author')
      const withdrawalReview=await author.call({...startSmall,pr:22,stream:'withdrawal'})
      await author.call({...block,review:withdrawalReview.review})
      const proposal=await author.call({...revised,review:withdrawalReview.review})
      assert.equal(proposal.tree,cwd)
      const withdraw={kind:'withdraw',tree:cwd,review:proposal.review,sha:proposal.sha,decisionId:proposal.decisionId}
      assert.equal(author.entries.at(-1).customType,'review-loop-wait')
      author.close()

      const unrelated=session(cwd,'main',[],'unrelated')
      const copied=session(cwd,'main',structuredClone(author.entries),'copied-session')
      const siblingOwner=session(next,'main',structuredClone(author.entries),'withdraw-author')
      const forkOwner=session(cwd,'main',structuredClone(author.entries),'withdraw-author',{id:'withdraw-author',cwd,parentSession:'source'})
      const sub=session(cwd,'sub',structuredClone(author.entries),'withdraw-author')
      for (const instance of [unrelated,copied,siblingOwner,forkOwner,sub]) await assert.rejects(instance.call(withdraw))
      forkOwner.close()
      const restoredAuthor=session(cwd,'main',author.entries,'withdraw-author')
      for (const wrong of [
        {...withdraw,tree:next},
        {...withdraw,review:withdraw.review+1},
        {...withdraw,sha:sha2},
        {...withdraw,decisionId:withdraw.decisionId+1},
      ]) await assert.rejects(restoredAuthor.call(wrong))
      let withdrawalDialogs=0
      restoredAuthor.ctx.ui.formDialog=async()=>{withdrawalDialogs++;return {data:{action:'confirm'}}}
      const withdrawn=await restoredAuthor.call(withdraw)
      assert.equal(withdrawn.phase,'diagnosis')
      assert.equal(withdrawn.withdrawn,proposal.decisionId)
      assert.equal(withdrawn.decision,undefined)
      assert.equal(withdrawn.decisionId,undefined)
      assert.equal(withdrawn.operator,undefined)
      for (const field of ['tree','review','sha','tier','budget','blocks','limit','matches']) {
        assert.deepEqual(withdrawn[field],proposal[field])
      }
      assert.equal(withdrawalDialogs,0)
      assert.equal(restoredAuthor.entries.at(-1).customType,'review-loop-wait')
      assert.equal(restoredAuthor.entries.at(-1).data,null)
      for (const instance of [restoredAuthor,unrelated,copied,siblingOwner,sub]) {
        instance.tick()
        assert.equal(instance.wakes.length,0)
        instance.close()
      }
      const afterWithdraw=session(cwd,'main',author.entries,'withdraw-author')
      afterWithdraw.tick()
      assert.equal(afterWithdraw.wakes.length,0)
      await assert.rejects(afterWithdraw.call(withdraw))
      await assert.rejects(afterWithdraw.call({...revised,review:withdraw.review}))
      assert.equal((await afterWithdraw.call({...choose,review:withdraw.review})).phase,'correction')
      afterWithdraw.close()

      // Seed a 0.2.0 proposal into a separate disposable journal; never reset the first one.
      process.env.OMP_REVIEW_LOOP_DIR=${JSON.stringify(join(dir, 'legacy-state'))}
      const canonicalTree=realpathSync(cwd)
      const journal=openJournal(realpathSync(cwd+'/.git'))
      const append=event=>journal.append(journal.lastId(),canonicalTree,event)
      const legacyStart=append({kind:'begin',stream:'legacy-withdrawal',pr:23,tier:'S',sha,budget:'strict'})
      append({kind:'verdict',review:legacyStart.id,verdict:'block',findings:[finding]})
      append({kind:'compared',review:legacyStart.id,matches:[]})
      const legacy={invariant:finding.invariant,assumption:'The panel outlives the refresh',choice:'redesign',plan:'Store drafts on the owner',changesScope:true}
      const legacyProposal=append({kind:'decision',review:legacyStart.id,decision:legacy})
      const seeded=journal.read()
      journal.close()
      const legacyKey={kind:'withdraw',tree:canonicalTree,review:legacyStart.id,sha,decisionId:legacyProposal.id}
      const legacyDirectory=process.env.OMP_REVIEW_LOOP_DIR
      process.env.OMP_REVIEW_LOOP_DIR=${JSON.stringify(join(dir, 'colliding-inbox'))}
      for(const path of [canonicalTree,next]){
        const db=openJournal(path)
        for(const row of seeded)db.append(db.lastId(),path,row.event)
        db.close()
      }
      const ambiguous=session(canonicalTree)
      ambiguous.ctx.ui.formDialog=async()=>assert.fail('never guess which PR to open')
      await ambiguous.command('inbox 23')
      assert.match(ambiguous.notices.at(-1).message,/Plusieurs.*#23/)
      ambiguous.ctx.ui.formDialog=async html=>{
        assert.ok(html.includes('PR #23'))
        assert.ok(html.includes('name="action0"') && html.includes('name="action1"'))
        assert.ok(html.includes('value="confirm"'))
        assert.ok(html.includes(canonicalTree) && html.includes(next))
        assert.ok(html.includes(legacy.plan))
        return {data:{action0:'pending',action1:'pending'}}
      }
      await ambiguous.command('inbox')
      assert.equal(list().length,2)
      ambiguous.close()
      process.env.OMP_REVIEW_LOOP_DIR=legacyDirectory
      const callId='legacy-decision-call'
      const legacyCall={type:'message',message:{role:'assistant',content:[{type:'toolCall',id:callId,name:'review_loop',arguments:{action:{kind:'decision',review:legacyStart.id,decision:legacy}}}]}}
      const legacyResult={type:'message',message:{role:'toolResult',toolName:'review_loop',toolCallId:callId,isError:false,details:{phase:'operator',review:legacyStart.id,decisionId:legacyProposal.id,sha,decision:legacy}}}
      const paddedCall=structuredClone(legacyCall)
      paddedCall.message.content[0].arguments.action.decision.plan='  '+legacy.plan+'  '
      const legacyEntries=[paddedCall,legacyResult]
      const legacyId='legacy-original'
      const inherited=session(canonicalTree,'main',structuredClone(legacyEntries),legacyId,{id:legacyId,cwd:canonicalTree,parentSession:'parent'})
      const previous=session(canonicalTree,'main',structuredClone(legacyEntries),legacyId,{id:legacyId,cwd:canonicalTree,previousSessionFiles:['parent.jsonl']})
      const statusOnly=session(canonicalTree,'main',[{type:'message',message:{role:'toolResult',toolName:'review_loop',toolCallId:'status',isError:false,details:legacyResult.message.details}}],legacyId)
      const mismatched=session(canonicalTree,'main',[legacyCall,{...legacyResult,message:{...legacyResult.message,toolCallId:'another-call'}}],legacyId)
      const failed=session(canonicalTree,'main',[legacyCall,{...legacyResult,message:{...legacyResult.message,isError:true}}],legacyId)
      const arbitrateCall={...legacyCall,message:{...legacyCall.message,content:[{...legacyCall.message.content[0],arguments:{action:{kind:'arbitrate',review:legacyStart.id}}}]}}
      const arbitrateOnly=session(canonicalTree,'main',[arbitrateCall,legacyResult],legacyId)
      for (const instance of [inherited,previous,statusOnly,mismatched,failed,arbitrateOnly]) {
        await assert.rejects(instance.call(legacyKey))
        instance.close()
      }
      const legacyAuthor=session(canonicalTree,'main',legacyEntries,legacyId,{id:legacyId,cwd:canonicalTree})
      let legacyDialogs=0
      legacyAuthor.ctx.ui.formDialog=async()=>{legacyDialogs++;return {data:{action:'confirm'}}}
      const legacyWithdrawn=await legacyAuthor.call(legacyKey)
      assert.equal(legacyWithdrawn.phase,'diagnosis')
      assert.equal(legacyWithdrawn.withdrawn,legacyProposal.id)
      assert.equal(legacyWithdrawn.decision,undefined)
      assert.equal(legacyWithdrawn.operator,undefined)
      assert.equal(legacyDialogs,0)
      legacyAuthor.tick()
      assert.equal(legacyAuthor.wakes.length,0)
      legacyAuthor.close()
      const persisted=openJournal(realpathSync(cwd+'/.git'))
      const events=persisted.read()
      persisted.close()
      assert.deepEqual(events.slice(0,seeded.length),seeded)
      assert.deepEqual(events.at(-1).event,{kind:'withdraw',review:legacyStart.id,decisionId:legacyProposal.id})
      assert.equal(events.length,seeded.length+1)

      // A 0.2 author may still be offline when the inbox answers the restored proposal.
      for(const answer of ['confirm','keep','revise']) {
        process.env.OMP_REVIEW_LOOP_DIR=${JSON.stringify(dir)}+'/legacy-'+answer
        const db=openJournal(realpathSync(cwd+'/.git'))
        for(const row of seeded)db.append(db.lastId(),row.tree,row.event)
        // Same pending receipt, but a completed 0.2 arbitration was already returned
        // in this branch. Refreshing the session must not trigger another agent turn.
        const delivered=structuredClone(legacyResult)
        delivered.message.toolCallId='legacy-answer'
        delivered.message.details.phase=answer==='confirm'?'correction':'diagnosis'
        delivered.message.details.operator=answer
        if(answer!=='confirm'){
          delete delivered.message.details.decision
          delete delivered.message.details.decisionId
        }
        const entries=structuredClone([paddedCall,legacyResult])
        const restore=()=>session(canonicalTree,'main',entries,legacyId)
        const waiting=answer==='confirm'?restore():undefined
        waiting?.tick()
        if(waiting)assert.equal(waiting.wakes.length,0)
        db.append(db.lastId(),canonicalTree,{kind:'operator',action:answer,review:legacyStart.id,...(answer==='revise'&&{feedback:'Propose a smaller scope'})})
        db.close()
        const seen=session(canonicalTree,'main',structuredClone([paddedCall,legacyResult,delivered]),legacyId)
        seen.tick()
        assert.equal(seen.wakes.length,0)
        seen.close()
        const recipient=waiting??restore()
        recipient.tick()
        recipient.tick()
        assert.equal(recipient.wakes.length,1)
        assert.match(recipient.wakes[0].message.content,answer==='keep'?/original mandate/:answer==='revise'?/different plan/:/correction authorized/)
        recipient.close()
        const consumed=restore()
        consumed.tick()
        assert.equal(consumed.wakes.length,0)
        consumed.close()
      }
    `,
      ],
      { encoding: 'utf8', env: { ...process.env, OMP_REVIEW_LOOP_DIR: join(dir, 'state') }, timeout: 80000 },
    )
    expect(result.status, result.error?.message ?? result.stderr).toBe(0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}, 90_000)

// Extension sessions on one real repository, for what happens to their checkout between two calls.
function onRepository(source: string) {
  const dir = mkdtempSync(join(tmpdir(), 'review-checkout-'))
  try {
    const result = spawnSync(
      'bun',
      [
        '-e',
        `
      import assert from 'node:assert/strict'
      import {Database} from 'bun:sqlite'
      import {execFileSync} from 'node:child_process'
      import {createHash} from 'node:crypto'
      import {appendFileSync,chmodSync,existsSync,mkdirSync,readFileSync,readdirSync,renameSync,writeFileSync} from 'node:fs'
      import * as zod from '@oh-my-pi/omptype/zod'
      import {installLegacyPiSpecifierShim,loadLegacyPiModule} from '@oh-my-pi/pi-coding-agent/extensibility/plugins/legacy-pi-compat'
      installLegacyPiSpecifierShim()
      const {default:extension}=await loadLegacyPiModule(${JSON.stringify(fileURLToPath(new URL('./index.ts', import.meta.url)))})
      const root=${JSON.stringify(dir)},repo=root+'/repo',tree=root+'/tree'
      const git=(...args)=>execFileSync('git',args,{cwd:repo,encoding:'utf8'}).trim()
      function init(message,dir=repo){
        execFileSync('git',['init','-q',dir])
        execFileSync('git',['-c','user.name=t','-c','user.email=t@t','commit','-q','--allow-empty','-m',message],{cwd:dir})
      }
      let sessions=0
      function session(cwd,confirm=async()=>false){
        const id='s'+(++sessions)
        const handlers={}
        const ctx={cwd,agent:{kind:'main'},hasUI:true,ui:{confirm,notify(){}},setInterval:fn=>fn,clearTimer(){},
          sessionManager:{getSessionId:()=>id,getSessionFile:()=>undefined,getBranch:()=>[],getHeader:()=>({id,cwd})}}
        extension({zod,registerLinkScheme(){},events:{on:()=>()=>{}},on:(event,fn)=>{handlers[event]??=fn},
          registerTool:t=>handlers[t.name]=t,registerCommand(){},appendEntry(){},sendMessage(){}})
        return {
          call:async ({kind,...args})=>(await handlers.review_loop.execute('test',{action:{kind,argsJson:JSON.stringify(args)}},undefined,undefined,ctx)).details,
          check:toolName=>handlers.tool_call({toolName},ctx),
        }
      }
      init('first')
      const addTree=()=>git('worktree','add','-q','--detach',tree)
      const begin={kind:'begin',pr:1,stream:'s',sha:git('rev-parse','HEAD'),tier:'S',budget:'strict'}
      ${source}
    `,
      ],
      { encoding: 'utf8', env: { ...process.env, OMP_REVIEW_LOOP_DIR: join(dir, 'state') }, timeout: 30_000 },
    )
    expect(result.status, result.error?.message ?? result.stderr).toBe(0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

it('frees a session whose worktree is gone and holds it again once recreated, failing closed on anything else', () => {
  onRepository(`
      addTree()
      const {call,check}=session(tree)
      const {review}=await call(begin)
      // The session cannot drop its own hold: the command that removes the worktree is held too.
      assert.equal(check('bash').block,true)

      git('worktree','remove',tree)
      assert.equal(check('bash'),undefined)
      assert.equal((await call({kind:'status'})).phase,'idle')
      await assert.rejects(call(begin),/Open the reviewed Git checkout/)

      addTree()
      assert.equal(check('bash').block,true)
      assert.equal((await call({kind:'status'})).review,review)

      process.env.GIT_DIR=root+'/nothing'
      assert.throws(()=>check('bash'),/Cannot resolve the review checkout/)
      delete process.env.GIT_DIR
      const path=process.env.PATH
      process.env.PATH=root+'/nothing'
      assert.throws(()=>check('bash'),/Executable not found/)
      process.env.PATH=path
      if (process.getuid()!==0) {
        chmodSync(root,0o000)
        assert.throws(()=>check('bash'),/EACCES/)
        chmodSync(root,0o700)
      }
      appendFileSync(repo+'/.git/config','[broken')
      assert.throws(()=>check('bash'),/Cannot resolve the review checkout/)
  `)
}, 35_000)

it('keeps a linked worktree held when its main checkout moves, until the pointer is repaired', () => {
  onRepository(`
      addTree()
      const owner=session(tree)
      const {review}=await owner.call(begin)
      const moved=root+'/moved'
      renameSync(repo,moved)
      assert.throws(()=>owner.check('edit'),/Cannot resolve the review checkout/)
      assert.throws(()=>session(tree).check('edit'),/Cannot resolve the review checkout/)

      execFileSync('git',['-C',moved,'worktree','repair',tree])
      assert.equal(owner.check('edit').block,true)
      assert.equal((await owner.call({kind:'status'})).review,review)

      mkdirSync(root+'/none')
      assert.equal(session(root+'/none').check('edit'),undefined)
  `)
}, 35_000)

it('refuses a begin whose repository is replaced while the consent dialog is open', () => {
  onRepository(`
      const state=process.env.OMP_REVIEW_LOOP_DIR
      const journals=()=>readdirSync(state).filter(file=>/^[0-9a-f]{64}\\.sqlite$/.test(file))
        .map(file=>[file,readFileSync(state+'/'+file,'base64')])
      const label=repo+'/.git/omp-review-loop-journal'
      let away=0
      // A begin whose checkout is swapped for \`other\` while the session mandate is offered: without a
      // budget, a standalone begin offers it before it records anything.
      async function swapped(other,next,refusal) {
        let before
        const owner=session(repo,async()=>{
          before=journals()
          renameSync(repo,root+'/away'+(++away))
          renameSync(other,repo)
          return true
        })
        await assert.rejects(owner.call({...begin,...next,budget:undefined}),refusal)
        assert.ok(before.length)
        assert.deepEqual(journals(),before)
        assert.equal(existsSync(label),false)
      }
      const sha=()=>git('rev-parse','HEAD')
      async function review(next) {
        const {review}=await session(repo).call({...begin,sha:sha(),...next})
        await session(repo).call({kind:'verdict',review,sha:sha(),verdict:'approve',findings:[]})
      }
      // A first review, its journal still empty: a fork holding the pinned commit, then another repository.
      execFileSync('git',['clone','-q',repo,root+'/fork'])
      await swapped(root+'/fork',{},/checkout changed during confirmation/)
      init('unrelated',root+'/other')
      await swapped(root+'/other',{sha:sha()},/checkout changed during confirmation/)
      // A journal that already holds a review.
      await review({})
      init('third',root+'/third')
      await swapped(root+'/third',{pr:2,stream:'t',sha:sha()},/checkout changed during confirmation/)
      // A journal from before labels, taken over by an older copy that lacks the pinned commit.
      writeFileSync(label,createHash('sha256').update(repo+'/.git').digest('hex')+'\\n')
      await review({})
      execFileSync('git',['clone','-q',repo,root+'/stale'])
      git('-c','user.name=t','-c','user.email=t@t','commit','-q','--allow-empty','-m','next')
      await swapped(root+'/stale',{pr:2,stream:'t',sha:sha()},/bad object/)
  `)
}, 35_000)

it('keeps apart a clone whose first begin was refused and the repository that takes its path', () => {
  onRepository(`
      // Refused once the clone is labelled: it leaves an empty journal behind.
      await assert.rejects(session(repo).call({...begin,sha:'f'.repeat(40)}))
      assert.equal(readdirSync(process.env.OMP_REVIEW_LOOP_DIR).filter(file=>/^[0-9a-f]{64}\\.sqlite$/.test(file)).length,1)
      assert.ok(existsSync(repo+'/.git/omp-review-loop-journal'))
      const moved=root+'/moved'
      renameSync(repo,moved)
      init('unrelated')
      const sha=git('rev-parse','HEAD')
      await session(repo).call({...begin,sha})
      await session(moved).call(begin)

      const state=process.env.OMP_REVIEW_LOOP_DIR
      const label=dir=>readFileSync(dir+'/.git/omp-review-loop-journal','utf8').trim()
      const reviewed=dir=>new Database(state+'/'+label(dir)+'.sqlite',{readonly:true})
        .query("SELECT payload ->> '$.sha' AS sha FROM entries WHERE payload ->> '$.kind'='begin'").all().map(row=>row.sha)
      assert.notEqual(label(repo),label(moved))
      assert.deepEqual(reviewed(repo),[sha])
      assert.deepEqual(reviewed(moved),[begin.sha])
      assert.equal((await session(repo).call({kind:'status'})).sha,sha)
      assert.equal((await session(moved).call({kind:'status'})).sha,begin.sha)
  `)
}, 35_000)
