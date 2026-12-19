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
      import {realpathSync,readFileSync,writeFileSync,unlinkSync,existsSync} from 'node:fs'
      import * as zod from '@oh-my-pi/omptype/zod'
      import {resolveApproval} from '@oh-my-pi/pi-coding-agent/tools/approval'
      import { installLegacyPiSpecifierShim, loadLegacyPiModule } from '@oh-my-pi/pi-coding-agent/extensibility/plugins/legacy-pi-compat'
      import {journalPath,openJournal} from ${JSON.stringify(join(plugin, 'journal.ts'))}
      // This fixture exercises manual, non-Tern coordination, regardless of the parent terminal.
      delete process.env.TERN_PANE
      delete process.env.OMP_REVIEW_BUDGET
      delete process.env.OMP_REVIEW_COORDINATOR_SESSION
      delete process.env.OMP_REVIEW_COORDINATOR_INSTANCE
      delete process.env.OMP_REVIEW_COORDINATOR_AUTONOMY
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
          sessionManager:{getSessionId:()=>sessionId,getBranch:()=>entries,getHeader:()=>header},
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
        if(kind==='decision') assert.ok(argsSchema.properties.decision.properties.designReview)
        if(kind==='coordinate') assert.ok(argsSchema.required.includes('action'))
        if(kind==='respond') assert.deepEqual(argsSchema.required.sort(),['action','reference'])
      }
      assert.equal((await owner.wire({kind:'status'})).phase,'idle')
      await assert.rejects(child.wire({kind:'begin',help:true}))
      await assert.rejects(owner.wire({kind:'begin',argsJson:'{'}))
      await assert.rejects(owner.wire({kind:'begin',argsJson:JSON.stringify(start)}))
      await assert.rejects(owner.wire({kind:'status',argsJson:JSON.stringify(start)}))
      await assert.rejects(owner.wire({kind:'respond',argsJson:JSON.stringify({reference:'D001',action:'confirm',grant:true})}))
      await assert.rejects(owner.wire({kind:'respond',argsJson:JSON.stringify({reference:'D000',action:'confirm'})}))
      await assert.rejects(owner.wire({kind:'respond',argsJson:JSON.stringify({reference:'D001',action:'other'})}))
      await assert.rejects(owner.wire({kind:'respond',argsJson:JSON.stringify({reference:'D001',action:'confirm',reason:'x'.repeat(201)})}))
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
      assert.equal(recurring.matches[0].pr,10)
      replacement.close()
      const resume=session(next)
      for(const tool of ['edit','write','bash','eval','task','apply_patch']) assert.equal(resume.check(tool).block,true)
      assert.equal(resume.check('read'),undefined)
      assert.equal(resume.spawn('reviewer').block,true)
      const impact={kind:'technical',criterion:'A reload preserves drafts',before:'Draft lost',after:'Draft retained',why:'Give the draft a stable owner'}
      const brief={goal:'Resume an edit after refresh',risk:'Writers lose unsaved changes',severity:'medium',recommendation:'Retain the draft outside the panel',tradeoff:'A draft remains until cleared',likelihood:'unknown',basis:'No frequency data',cause:'confirmed',evidence:'Reopening the parent drops the draft in a reload test',level:'Draft lifetime',check:'Refresh twice with unsaved edits'}
      const designReview={likelihood:'unknown',basis:'No evidence yet distinguishes a lifetime flaw from a local remount defect',failedApproach:'Keeping the draft inside the remounted panel'}
      const decision={invariant:finding.invariant,assumption:'The panel outlives the refresh',choice:'redesign',plan:'Store drafts on the owner',impact,brief,designReview}
      const change={...decision,plan:'Store drafts in a cross-device account',brief:{...brief,recommendation:'Store drafts for all editors'},impact:{...impact,kind:'scope',after:'Store drafts for all editors',why:'Cross-device recovery needs wider storage'}}
      const choose={kind:'decision',review:b.review,decision}
      await assert.rejects(resume.call({...choose,decision:{...decision,assumption:' '}}))
      assert.equal(resume.check('edit').block,true)
      const assessment={level:'architecture',simplification:'Remove the panel copy',alternative:'Keep the parent alive across refresh',progress:'The reload trace isolates the loss to the remounted panel'}
      await assert.rejects(resume.call({...choose,decision:{...decision,assessment:{...assessment,progress:' '}}}))
      await assert.rejects(resume.call({...choose,decision:{...decision,assessment:{...assessment,level:'tradeoff'}}}),/tradeoff/)
      assert.equal(resume.check('edit').block,true)
      const resumed=await resume.call({...choose,decision:{...decision,assessment}})
      assert.equal(resumed.phase,'correction')
      assert.equal(resumed.convergence.level,'architecture')
      assert.equal(resumed.convergence.expertRequired,true)
      assert.equal((await resume.call({kind:'status'})).convergence.failures,0)
      assert.equal(resume.check('edit'),undefined)
      assert.equal(resumed.stats.crossPR,1)
      const c=await resume.call({...start,pr:12,from:11,sha})
      await resume.call({...block,review:c.review})
      const forms=[]
      resume.ctx.ui.formDialog=async html=>{forms.push(html)}
      await assert.rejects(resume.call({...choose,review:c.review,decision:{...decision,changesScope:true}}))
      await assert.rejects(resume.call({...choose,review:c.review,decision:{...change,brief:{...brief,likelihood:'95%'}}}))
      await assert.rejects(resume.call({...choose,review:c.review,decision:{...change,brief:undefined}}))
      await assert.rejects(resume.call({...choose,review:c.review,decision:{...change,brief:{...brief,recommendation:'x'.repeat(141)}}}))
      await assert.rejects(resume.call({...choose,review:c.review,decision:{...change,brief:{...brief,tradeoff:undefined}}}))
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
      assert.ok(resume.notices.at(-1).message.includes(brief.goal))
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
      assert.ok(forms.every(html=>html.includes('D001') && html.includes(change.plan)))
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
        assert.ok(forms.at(-1).includes(change.plan))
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
        assert.ok(forms.at(-1).includes(change.plan))
        resume.ctx.ui.select=async(_,options)=>options.find(x=>x.startsWith('D001'))
        await resume.command('history')
        assert.match(notice,/Historique incomplet/)
        assert.equal(forms.length,6)
        await resume.command('pending')
        assert.match(notice,/Liste incomplète.*1/)
        assert.equal(forms.length,7)
        assert.ok(forms.at(-1).includes(change.plan))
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
        assert.ok(html.includes(change.brief.recommendation) && html.includes(change.plan))
        assert.ok(html.includes(brief.evidence) && html.includes(brief.check))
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
      const revise=plan=>({...choose,review:c.review,decision:{...change,plan,brief:{...brief,recommendation:plan}}})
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
      assert.ok(stale.decision.plan.includes('shared store'))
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
      assert.equal(ui.length,1)
      assert.equal(fresh.check('write').block,true)
      assert.equal((await fresh.call({...choose,review:d.review})).phase,'correction')
      assert.equal(fresh.check('write'),undefined)
      const e=await fresh.call({...startSmall,sha:sha2})
      assert.equal((await fresh.call({...block,review:e.review,sha:sha2})).phase,'diagnosis')
      fresh.ctx.ui.formDialog=async html=>{ui.push(html);return {data:{action:'stop',feedback:'  Arrêt demandé.  '}}}
      assert.equal((await fresh.call({...choose,review:e.review,decision:{...decision,plan:'Store drafts in a durable session ledger'}})).phase,'operator')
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
      const key={kind:'coordinate',action:'confirm',tree:next,sha,review:right.review,decisionId:right.decisionId}
      await assert.rejects(dispatcher.call(key),/No matching technical/)
      assert.deepEqual((await dispatcher.call({kind:'delegated'})).delegated,[])
      dispatcher.ctx.ui.formDialog=async()=>assert.fail('never fall back to the full inbox when a PR is missing')
      await dispatcher.command('inbox 999')
      assert.match(dispatcher.notices.at(-1).message,/Aucun arbitrage.*999/)
      await assert.rejects(dispatcher.command('inbox 16 extra'))
      dispatcher.ctx.ui.formDialog=async html=>{
        assert.ok(html.includes('PR #16') && html.includes('PR #17'))
        assert.ok(html.includes(brief.goal) && html.includes(brief.tradeoff) && html.includes(brief.level))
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
      const sessionPlan={...decision,plan:'Keep the draft in the session history entry'}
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

      const coordinatorScript=
        "import {coordinate,delegated} from "+JSON.stringify(${JSON.stringify(join(plugin, 'inbox.ts'))})+
        ";import {dispatcherInstance} from "+JSON.stringify(${JSON.stringify(join(plugin, 'orchestrators.ts'))})+
        ";import assert from 'node:assert/strict';console.log(dispatcherInstance);for await(const line of console) {"+
        "const [prior,key]=JSON.parse(line);assert.throws(()=>coordinate(prior,'supervisor-a'),/No matching/);"+
        "assert.deepEqual(delegated('different-session').delegated,[]);const mine=delegated('supervisor-a').delegated;"+
        "assert.deepEqual(mine.map(x=>x.decisionId),[key.decisionId]);assert.ok(!('coordinatorSession' in mine[0])&&!('path' in mine[0]));"+
        "assert.throws(()=>coordinate(key,'different-session'),/No matching/);coordinate(key,'supervisor-a');"+
        "assert.deepEqual(delegated('supervisor-a').delegated,[]);break}"
      const coordinator=Bun.spawn([process.execPath,'--no-install','-e',coordinatorScript],{stdin:'pipe',stdout:'pipe',stderr:'pipe'})
      // Both workers have the same PID and session. Only the second was actually
      // launched by this instance, so the first still needs the operator.
      process.env.OMP_REVIEW_COORDINATOR=String(coordinator.pid)
      process.env.OMP_REVIEW_COORDINATOR_SESSION='supervisor-a'
      process.env.OMP_REVIEW_COORDINATOR_INSTANCE='previous-incarnation'
      const delegated=session(next)
      const startBounded={...startSmall,pr:18,budget:'bounded',stream:'stale-coordinator'}
      const initial=await delegated.call(startBounded)
      await delegated.call({...block,review:initial.review})
      await delegated.call({...choose,review:initial.review})
      const excess=await delegated.call({...startBounded,sha:sha2})
      await delegated.call({...block,sha:sha2,review:excess.review})
      const waiting=await delegated.call({...choose,review:excess.review,decision:{...decision,plan:'Store drafts in a durable session ledger'}})
      assert.equal(waiting.authority,'coordinator')
      assert.equal(list()[0].state,'awaiting_coordinator')
      assert.equal(delegated.check('write').block,true)
      const exact={...key,review:excess.review,decisionId:waiting.decisionId,sha:sha2}
      await assert.rejects(dispatcher.call({...exact,sha}),/No matching/)
      await assert.rejects(dispatcher.call(exact),/No matching/)
      await assert.rejects(delegated.call(exact),/No matching/)
      const instance=new TextDecoder().decode((await coordinator.stdout.getReader().read()).value).trim()
      assert.ok(instance)
      process.env.OMP_REVIEW_COORDINATOR_INSTANCE=instance
      const coordinatorOwner=session(cwd)
      const another={...startBounded,pr:21,stream:'delegated-correction'}
      const original=await coordinatorOwner.call(another)
      await coordinatorOwner.call({...block,review:original.review})
      await coordinatorOwner.call({...choose,review:original.review})
      const second=await coordinatorOwner.call({...another,sha:sha2})
      await coordinatorOwner.call({...block,sha:sha2,review:second.review})
      const beforeCoordination=coordinatorOwner.notices.length
      const extra=await coordinatorOwner.call({...choose,review:second.review,decision:{...decision,plan:'Store drafts in a durable session ledger'}})
      assert.equal(coordinatorOwner.notices.length,beforeCoordination)
      assert.match(extra.next,/silently/)
      const delegatedKey={...exact,review:extra.review,decisionId:extra.decisionId,tree:cwd}
      assert.ok(list().every(item=>!('coordinatorSession' in item)))
      coordinator.stdin.write(JSON.stringify([exact,delegatedKey])+'\\n')
      await coordinator.stdin.end()
      assert.equal(await coordinator.exited,0,await new Response(coordinator.stderr).text())
      coordinatorOwner.tick()
      assert.equal(coordinatorOwner.wakes.length,1)
      assert.equal((await coordinatorOwner.call({kind:'status'})).coordinatorConfirmed,true)
      assert.equal(coordinatorOwner.wakes[0].message.display,false)
      const delivered=await coordinatorOwner.call({...another,sha:merge})
      const recap=await coordinatorOwner.call({kind:'verdict',review:delivered.review,sha:merge,verdict:'approve',findings:[]})
      assert.equal(recap.delivery.count,1)
      assert.equal(recap.delivery.decisions[0].reference,extra.reference)
      assert.equal(recap.delivery.decisions[0].actor,'coordinator')
      assert.equal(recap.delivery.decisions[0].risk,brief.risk)
      assert.equal(recap.delivery.decisions[0].plan,extra.decision.plan)
      assert.equal((await coordinatorOwner.call({kind:'status'})).delivery,undefined)
      let closedDossier
      coordinatorOwner.ctx.ui.select=async(_,options)=>options.find(x=>x.startsWith(extra.reference))
      coordinatorOwner.ctx.ui.formDialog=async html=>{closedDossier=html}
      await coordinatorOwner.command('autonomous')
      assert.ok(closedDossier.includes(extra.decision.plan) && !closedDossier.includes('name="action'))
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
      const heldDetached=await restoredDispatcher.call({...choose,review:detachedNext.review,decision:{...decision,plan:'Store drafts in a durable session ledger'}})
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
        assert.ok(html.includes('PR #19') && html.includes(change.plan))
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
      const soloReview=await solo.call(bounded)
      assert.equal(offers,1)
      assert.equal(soloReview.autonomy.standalone,true)
      await solo.call({...block,review:soloReview.review})
      const structural={...choose,review:soloReview.review,decision:{...decision,assessment:{...assessment,level:'structural'}}}
      await assert.rejects(solo.call({...structural,arbitration:{actor:'independent',reason:'self'}}))
      // No configured model in this session: a missing independent assessment
      // must not be interpreted as agreement, even on the first review.
      const unanswered=await solo.call(structural)
      assert.equal(unanswered.phase,'operator')
      assert.equal(unanswered.authority,'operator')
      assert.equal(unanswered.arbitration.advice.verdict,'escalate')
      assert.equal(solo.check('edit').block,true)
      assert.deepEqual((await solo.call({kind:'delegated'})).delegated,[])
      await solo.command('stop '+soloReview.review)
      const secondSolo=await solo.call({...bounded,pr:25,stream:'second'})
      assert.equal(offers,2) // only the explicit stop required another confirmation
      assert.equal(secondSolo.autonomy.id,soloReview.autonomy.id)
      await solo.call({kind:'verdict',review:secondSolo.review,sha,verdict:'approve',findings:[]})
      await solo.command('revoke blocks')
      const linked=await solo.call({...bounded,pr:27,stream:'second',from:25,prerequisite:true,sha:sha2})
      await solo.call({...block,review:linked.review,sha:sha2})
      const excludedPlan=await solo.call({...structural,review:linked.review})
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
        assert.ok(html.includes(realpathSync(cwd)) && html.includes(change.plan))
        return {data:{action0:'revise',feedback0:'  '+comment+'  '}}
      }
      assert.deepEqual(await relay.call(present),{state:'recorded',recorded:[{pr:30,decisionId:present.decisionId,action:'revise'}]})
      requesting.tick()
      assert.equal(requesting.wakes.length,1)
      assert.ok(!requesting.wakes[0].message.content.includes(comment))
      const feedbackState=await requesting.call({kind:'status'})
      assert.equal(feedbackState.phase,'diagnosis')
      assert.equal(feedbackState.operatorFeedback,comment)
      assert.equal(feedbackState.rejectedDecisionId,present.decisionId)
      assert.equal(requesting.check('edit').block,true)
      await assert.rejects(relay.call(present),/no longer pending/)
      assert.equal(relay.wakes.length,0)
      assert.equal((await requesting.call({...choose,review:queued.review,decision:sessionPlan})).phase,'correction')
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
              assert.ok(html.includes(realpathSync(cwd)) && html.includes(change.plan))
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

      // Explicit delegation is granted by a human in the orchestrator's own
      // session, not by the worker or by claiming a coordinator in a tool call.
      process.env.OMP_REVIEW_LOOP_DIR=${JSON.stringify(join(dir, 'explicit-delegation'))}
      const orchestrator=session(independent,'main',[],'explicit-orchestrator')
      const impostor=session(independent,'main',[],'different-orchestrator-session')
      const explicitWorker=session(cwd,'main',[],'explicit-worker')
      const explicitStart={...startSmall,pr:70,stream:'explicit-technical'}
      const explicitFirst=await explicitWorker.call(explicitStart)
      await explicitWorker.call({...block,review:explicitFirst.review})
      await explicitWorker.call({...choose,review:explicitFirst.review})
      const explicitSecond=await explicitWorker.call({...explicitStart,sha:sha2})
      await explicitWorker.call({...block,review:explicitSecond.review,sha:sha2})
      const technicalPlan={...decision,plan:'Keep drafts in the session journal'}
      const technical=await explicitWorker.call({...choose,review:explicitSecond.review,decision:technicalPlan})
      assert.equal(technical.phase,'operator')
      assert.equal(technical.authority,'operator')
      const technicalKey={kind:'coordinate',action:'confirm',tree:realpathSync(cwd),sha:sha2,review:technical.review,decisionId:technical.decisionId}
      await assert.rejects(orchestrator.call(technicalKey))
      await assert.rejects(orchestrator.call({...technicalKey,coordinator:process.pid,session:'explicit-orchestrator'}))
      assert.deepEqual((await orchestrator.call({kind:'delegated'})).delegated,[])
      let confirmations=0
      orchestrator.ctx.ui.confirm=async()=>{confirmations++;return false}
      const cancelled=await orchestrator.call({kind:'delegate',pr:70})
      assert.equal(cancelled.state,'cancelled')
      assert.equal(confirmations,1)
      assert.deepEqual((await orchestrator.call({kind:'delegated'})).delegated,[])
      orchestrator.ctx.hasUI=false
      await assert.rejects(orchestrator.call({kind:'delegate',pr:70}))
      assert.equal(confirmations,1)
      assert.deepEqual((await orchestrator.call({kind:'delegated'})).delegated,[])
      orchestrator.ctx.hasUI=true
      explicitWorker.ctx.ui.confirm=async()=>true
      await assert.rejects(explicitWorker.call({kind:'delegate',pr:70}))

      // Same PR number in an unrelated repository must not pick a target.
      const collisionOwner=session(independent,'main',[],'collision-owner')
      await collisionOwner.call({...explicitStart,sha:independentSha})
      orchestrator.ctx.ui.confirm=async()=>{confirmations++;return true}
      await assert.rejects(orchestrator.call({kind:'delegate',pr:70}))
      assert.equal(confirmations,1)
      await orchestrator.call({kind:'delegate',pr:70,tree:realpathSync(cwd)})
      assert.equal(confirmations,2)
      const pendingExplicit=(await orchestrator.call({kind:'delegated'})).delegated
      assert.equal(pendingExplicit.length,1)
      assert.equal(pendingExplicit[0].decisionId,technical.decisionId)
      assert.equal(orchestrator.wakes.length,1)
      assert.ok(orchestrator.wakes[0].message.content.includes(technical.openCommand))
      assert.ok(!('coordinatorSession' in pendingExplicit[0]))
      assert.deepEqual((await impostor.call({kind:'delegated'})).delegated,[])
      await assert.rejects(impostor.call({...technicalKey,feedback:'Wrong session'}))
      await assert.rejects(explicitWorker.call({...technicalKey,feedback:'Worker cannot grant itself access'}))
      await assert.rejects(orchestrator.call({...technicalKey,feedback:' '}))
      await assert.rejects(orchestrator.call({...technicalKey,feedback:'x'.repeat(601)}))
      const feedback='Use the session journal; keep the lifetime local.'
      const receipt=await orchestrator.call({...technicalKey,action:'revise',feedback:'  '+feedback+'  '})
      assert.ok(!JSON.stringify(receipt).includes(feedback))
      explicitWorker.tick()
      assert.equal(explicitWorker.wakes.length,1)
      assert.equal(explicitWorker.wakes[0].message.display,false)
      assert.ok(!explicitWorker.wakes[0].message.content.includes(feedback))
      const revisedTechnical=await explicitWorker.call({kind:'status'})
      assert.equal(revisedTechnical.phase,'diagnosis')
      assert.equal(revisedTechnical.rejectedDecisionId,technical.decisionId)
      assert.equal(revisedTechnical.coordinatorAction,'revise')
      assert.equal(revisedTechnical.coordinatorFeedback,feedback)
      assert.equal(explicitWorker.check('edit').block,true)
      await assert.rejects(explicitWorker.call({...choose,review:technical.review,decision:technicalPlan}))
      const replanned=await explicitWorker.call({...choose,review:technical.review,decision:{...decision,plan:'Retain the draft in the owning session entry'}})
      assert.equal(replanned.phase,'operator')
      assert.equal(replanned.authority,'coordinator')
      orchestrator.tick()
      orchestrator.tick()
      assert.equal(orchestrator.wakes.length,2)
      const replanWake=orchestrator.wakes[1]
      assert.notEqual(replanned.openCommand,technical.openCommand)
      assert.ok(replanWake.message.content.includes(replanned.openCommand))
      assert.equal(replanWake.message.display,false)
      assert.equal(replanWake.options.triggerTurn,true)
      assert.match(replanWake.message.content,/delegated/)
      assert.match(replanWake.message.content,/analyse facultative/)
      assert.ok(!replanWake.message.content.includes(feedback))
      assert.equal((await explicitWorker.call({kind:'status'})).authority,'coordinator')
      const replanKey={...technicalKey,decisionId:replanned.decisionId}
      await assert.rejects(orchestrator.command('revoke 70'))
      await orchestrator.call({kind:'revoke',pr:70,tree:realpathSync(cwd)})
      assert.deepEqual((await orchestrator.call({kind:'delegated'})).delegated,[])
      await assert.rejects(orchestrator.call({...replanKey,feedback:'Revoked access'}))
      await orchestrator.command('delegate 70 '+realpathSync(cwd))
      const confirmed=await orchestrator.call({...replanKey,action:'confirm',feedback:'The revised plan stays within the mandate.'})
      assert.ok(!JSON.stringify(confirmed).includes('The revised plan stays within the mandate.'))
      const confirmedStatus=await explicitWorker.call({kind:'status'})
      assert.equal(confirmedStatus.phase,'correction')
      assert.equal(confirmedStatus.coordinatorConfirmed,true)
      assert.equal(confirmedStatus.coordinatorAction,'confirm')
      assert.equal(confirmedStatus.coordinatorFeedback,'The revised plan stays within the mandate.')
      assert.equal(explicitWorker.check('edit'),undefined)

      // An explicit grant never authorizes a change of mandate.
      const scopePending=await explicitWorker.call({...choose,review:technical.review,decision:change})
      assert.equal(scopePending.phase,'operator')
      assert.equal(scopePending.authority,'operator')
      assert.ok(explicitWorker.notices.at(-1).message.includes(scopePending.openCommand))
      await assert.rejects(orchestrator.call({...technicalKey,decisionId:scopePending.decisionId,feedback:'Approve scope'}))
      assert.equal((await explicitWorker.call({kind:'status'})).phase,'operator')
      await orchestrator.command('revoke 70 '+realpathSync(cwd))
      assert.deepEqual((await orchestrator.call({kind:'delegated'})).delegated,[])
      await assert.rejects(orchestrator.call({...technicalKey,decisionId:scopePending.decisionId,feedback:'After revocation'}))
      orchestrator.close()
      impostor.close()
      explicitWorker.close()
      collisionOwner.close()

      // Commands use the same confirmation gate as the tool.
      process.env.OMP_REVIEW_LOOP_DIR=${JSON.stringify(join(dir, 'explicit-command'))}
      const commandOwner=session(cwd,'main',[],'command-worker')
      const commandReview=await commandOwner.call({...startSmall,pr:71,stream:'command-grant'})
      await commandOwner.call({...block,review:commandReview.review})
      const commandCoordinator=session(independent,'main',[],'command-coordinator')
      commandCoordinator.ctx.ui.confirm=async()=>false
      await commandCoordinator.command('delegate 71')
      commandCoordinator.ctx.ui.confirm=async()=>true
      await commandCoordinator.command('delegate 71')
      await commandCoordinator.command('revoke 71')
      assert.deepEqual((await commandCoordinator.call({kind:'delegated'})).delegated,[])
      commandOwner.close()
      commandCoordinator.close()

      // A risk-only proposal stays operator-owned, but the delegate can send
      // it back for diagnosis when the risk has no reachable current trigger.
      process.env.OMP_REVIEW_LOOP_DIR=${JSON.stringify(join(dir, 'explicit-risk-review'))}
      const riskOwner=session(cwd,'main',[],'risk-worker')
      const riskCoordinator=session(independent,'main',[],'risk-coordinator')
      const wrongRiskSession=session(independent,'main',[],'wrong-risk-coordinator')
      const riskReview=await riskOwner.call({...startSmall,pr:72,stream:'hypothetical-risk'})
      await riskOwner.call({...block,review:riskReview.review})
      const riskChange={...decision,plan:'Add a safeguard for a hypothetical future caller',
        impact:{...impact,kind:'risk',after:'Accept a hypothetical future failure',why:'A future caller might behave differently'}}
      const riskProposal=await riskOwner.call({...choose,review:riskReview.review,decision:riskChange})
      assert.equal(riskProposal.phase,'operator')
      assert.equal(riskProposal.authority,'operator')
      riskCoordinator.ctx.ui.confirm=async()=>true
      await riskCoordinator.call({kind:'delegate',pr:72})
      const riskDelegated=(await riskCoordinator.call({kind:'delegated'})).delegated
      assert.equal(riskDelegated.length,1)
      assert.equal(riskDelegated[0].reviewRiskOnly,true)
      assert.equal(riskDelegated[0].authority,'operator')
      const riskKey={kind:'coordinate',action:'confirm',tree:realpathSync(cwd),sha,review:riskReview.review,decisionId:riskProposal.decisionId}
      const riskFeedback='No current caller can reach the proposed trigger.'
      await assert.rejects(riskCoordinator.call({...riskKey,feedback:riskFeedback}))
      await assert.rejects(riskCoordinator.call({...riskKey,action:'confirm',feedback:riskFeedback}))
      await assert.rejects(riskCoordinator.call({...riskKey,action:'stop',feedback:riskFeedback}))
      await assert.rejects(riskCoordinator.call({...riskKey,action:'revise',feedback:' '}))
      await assert.rejects(wrongRiskSession.call({...riskKey,action:'revise',feedback:riskFeedback}))
      const riskReceipt=await riskCoordinator.call({...riskKey,action:'revise',feedback:riskFeedback})
      assert.ok(!JSON.stringify(riskReceipt).includes(riskFeedback))
      riskOwner.tick()
      riskOwner.tick()
      assert.equal(riskOwner.wakes.length,1)
      assert.ok(!riskOwner.wakes[0].message.content.includes(riskFeedback))
      const riskReturned=await riskOwner.call({kind:'status'})
      assert.equal(riskReturned.phase,'diagnosis')
      assert.equal(riskReturned.coordinatorAction,'revise')
      assert.equal(riskReturned.coordinatorFeedback,riskFeedback)
      assert.equal(riskReturned.rejectedDecisionId,riskProposal.decisionId)
      assert.equal(riskOwner.check('edit').block,true)
      const riskReplanned=await riskOwner.call({...choose,review:riskReview.review,
        decision:{...decision,plan:'Retain the draft in the owning session entry'}})
      assert.equal(riskReplanned.phase,'correction')
      assert.equal(riskReplanned.decision.impact.kind,'technical')
      assert.equal(riskOwner.check('edit'),undefined)
      riskOwner.close()
      riskCoordinator.close()
      wrongRiskSession.close()

      // Worktree A can still raise a risk while worktree B reviews a new head.
      // Neither a revoked delegate nor the author in A may arbitrate it.
      process.env.OMP_REVIEW_LOOP_DIR=${JSON.stringify(join(dir, 'cross-tree-revocation'))}
      const earlierOwner=session(cwd,'main',[],'original-worker')
      const successor=session(next,'main',[],'successor-worker')
      const delegate=session(independent,'main',[],'cross-tree-orchestrator')
      delegate.ctx.ui.confirm=async()=>true
      const crossTree={...start,pr:73,stream:'cross-tree'}
      const originalReview=await earlierOwner.call(crossTree)
      const correcting=await earlierOwner.call({...block,review:originalReview.review})
      assert.equal(correcting.phase,'correction')
      await delegate.call({kind:'delegate',pr:73})
      await successor.call({...crossTree,sha:sha2})
      const revoked=await delegate.call({kind:'revoke',pr:73})
      assert.equal(revoked.tree,realpathSync(next))
      const lateRisk=await earlierOwner.call({...choose,review:originalReview.review,decision:riskChange})
      assert.equal(lateRisk.phase,'operator')
      assert.deepEqual((await delegate.call({kind:'delegated'})).delegated,[])
      await assert.rejects(delegate.call({...riskKey,review:originalReview.review,decisionId:lateRisk.decisionId,
        action:'revise',feedback:riskFeedback}),/No matching technical decision/)
      earlierOwner.ctx.ui.confirm=async()=>true
      await assert.rejects(earlierOwner.call({kind:'delegate',pr:73}),/not the proposing session/)
      assert.equal(earlierOwner.check('edit').block,true)
      earlierOwner.close()
      successor.close()
      delegate.close()

      // One PR can have two simultaneous decisions. Neither hides the other,
      // including when both appear between two journal observations.
      for (const order of ['risk-first','technical-first','together','revoked']) {
        process.env.OMP_REVIEW_LOOP_DIR=${JSON.stringify(join(dir, 'parallel-proposals-'))}+order
        const first=session(cwd,'main',[],'first-author')
        const second=session(next,'main',[],'second-author')
        const watcher=session(independent,'main',[],'watcher')
        const startPR={...startSmall,pr:74,stream:'parallel'}
        const a=await first.call(startPR)
        await first.call({...block,review:a.review})
        await first.call({...choose,review:a.review})
        const b=await second.call({...startPR,sha:sha2})
        await second.call({...block,review:b.review,sha:sha2})
        watcher.ctx.ui.confirm=async()=>true
        await watcher.call({kind:'delegate',pr:74})
        const risk=()=>first.call({...choose,review:a.review,decision:riskChange})
        const technical=()=>second.call({...choose,review:b.review,decision:technicalPlan})
        const reversed=order==='technical-first'
        const initial=await (reversed?technical:risk)()
        if(order!=='together') {
          watcher.tick()
          assert.equal(watcher.wakes.length,1)
          assert.ok(watcher.wakes[0].message.content.includes(initial.openCommand+' :'))
        }
        if(order==='revoked') {
          first.ctx.ui.confirm=async()=>true
          await first.call({kind:'revoke',pr:74})
        }
        const later=await (reversed?risk:technical)()
        watcher.tick()
        watcher.tick()
        const messages=watcher.wakes.map(w=>w.message.content)
        assert.equal(messages.length,order==='revoked'?1:2)
        assert.notEqual(initial.reference,later.reference)
        assert.equal(messages.filter(m=>m.includes(initial.openCommand+' :')).length,1)
        assert.equal(messages.filter(m=>m.includes(later.openCommand+' :')).length,order==='revoked'?0:1)
        assert.equal((await first.call({kind:'status'})).authority,'operator')
        if(order!=='revoked') {
          const proposal=reversed?initial:later
          await watcher.call({kind:'coordinate',action:'confirm',tree:realpathSync(next),sha:sha2,review:b.review,
            decisionId:proposal.decisionId,feedback:'Use the session journal.'})
          watcher.tick()
          assert.equal(watcher.wakes.length,2)
          assert.equal((await second.call({kind:'status'})).phase,'correction')
        }
        assert.equal(first.check('edit').block,true)
        first.close()
        second.close()
        watcher.close()
      }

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
      const sub=session(cwd,'sub',structuredClone(author.entries),'withdraw-author')
      for (const instance of [unrelated,copied,siblingOwner,sub]) await assert.rejects(instance.call(withdraw))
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
      for(const answer of ['confirm','keep']) {
        process.env.OMP_REVIEW_LOOP_DIR=${JSON.stringify(dir)}+'/legacy-'+answer
        const db=openJournal(realpathSync(cwd+'/.git'))
        for(const row of seeded)db.append(db.lastId(),row.tree,row.event)
        // Same pending receipt, but a completed 0.2 arbitration was already returned
        // in this branch. Refreshing the session must not trigger another agent turn.
        const delivered=structuredClone(legacyResult)
        delivered.message.toolCallId='legacy-answer'
        delivered.message.details.phase=answer==='keep'?'diagnosis':'correction'
        delivered.message.details.operator=answer
        if(answer==='keep'){
          delete delivered.message.details.decision
          delete delivered.message.details.decisionId
        }
        const entries=structuredClone([paddedCall,legacyResult])
        const restore=()=>session(canonicalTree,'main',entries,legacyId)
        const waiting=answer==='confirm'?restore():undefined
        waiting?.tick()
        if(waiting)assert.equal(waiting.wakes.length,0)
        db.append(db.lastId(),canonicalTree,{kind:'operator',action:answer,review:legacyStart.id})
        db.close()
        const seen=session(canonicalTree,'main',structuredClone([paddedCall,legacyResult,delivered]),legacyId)
        seen.tick()
        assert.equal(seen.wakes.length,0)
        seen.close()
        const recipient=waiting??restore()
        recipient.tick()
        recipient.tick()
        assert.equal(recipient.wakes.length,1)
        assert.match(recipient.wakes[0].message.content,answer==='keep'?/original mandate/:/correction authorized/)
        recipient.close()
        const consumed=restore()
        consumed.tick()
        assert.equal(consumed.wakes.length,0)
        consumed.close()
      }
    `,
      ],
      { encoding: 'utf8', env: { ...process.env, OMP_REVIEW_LOOP_DIR: join(dir, 'state') }, timeout: 45000 },
    )
    expect(result.status, result.error?.message ?? result.stderr).toBe(0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
