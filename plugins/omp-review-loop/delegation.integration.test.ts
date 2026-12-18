import { execFileSync, spawnSync } from 'node:child_process'
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'

it('keeps a confirmed blocks mandate scoped to its launcher and requires grouped reactivation after restart', () => {
  const dir = mkdtempSync(join(tmpdir(), 'review-delegation-'))
  try {
    const repos = [
      'first',
      'second',
      'foreign',
      'bounded',
      'healthy',
      'early',
      'late',
      'reused',
      'race-a',
      'race-b',
      'listed',
      'notified',
    ].map((name) => {
      const cwd = join(dir, name)
      execFileSync('git', ['init', '-q', cwd])
      const git = (...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
      const tree = git('mktree')
      const commit = (subject: string) =>
        git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit-tree', tree, '-m', subject)
      return { cwd, sha: commit('first'), next: commit('second'), third: commit('third') }
    })
    const plugin = join(dir, 'installed')
    cpSync(fileURLToPath(new URL('.', import.meta.url)), plugin, {
      recursive: true,
      filter: (file) => !file.endsWith('.test.ts'),
    })
    const runner = join(dir, 'scenario.ts')
    writeFileSync(
      runner,
      `
import assert from 'node:assert/strict'
import {createInterface} from 'node:readline'
import {readFileSync,renameSync,rmSync,truncateSync,writeFileSync} from 'node:fs'
import * as zod from '@oh-my-pi/omptype/zod'
import {validateToolArguments} from '@oh-my-pi/pi-ai'
import {installLegacyPiSpecifierShim,loadLegacyPiModule} from '@oh-my-pi/pi-coding-agent/extensibility/plugins/legacy-pi-compat'
import {journalPath,prepareJournal} from ${JSON.stringify(join(plugin, 'journal.ts'))}
const plugin=${JSON.stringify(plugin)}
const repos=${JSON.stringify(repos)}
const runner=${JSON.stringify(runner)}
installLegacyPiSpecifierShim()
const {default:extension}=await loadLegacyPiModule(plugin+'/index.ts')

if (process.env.TEST_ROLE === 'instance') {
  const cwd=process.env.TEST_CWD
  const sessionId=process.env.TEST_SESSION
  let ui=true, confirmation=process.env.TEST_CONFIRM!=='no', confirmations=0, entries=[], timers, hooks, wakes
  const open=async()=>{
    timers=new Set(); hooks={}; wakes=[]
    const ctx={cwd,agent:{kind:'main'},hasUI:ui,
      ui:{confirm:async()=>{confirmations++;return confirmation},notify:()=>{},formDialog:async()=>undefined},
      sessionManager:{getSessionId:()=>sessionId,getBranch:()=>entries,getHeader:()=>({id:sessionId,cwd})},
      setInterval:fn=>{timers.add(fn);return fn},clearTimer:fn=>timers.delete(fn)}
    extension({zod,registerLinkScheme:scheme=>hooks.scheme=scheme,
      events:{on:(channel,fn)=>{hooks[channel]=fn;return ()=>delete hooks[channel]}},
      on:(event,fn)=>{const prev=hooks[event];hooks[event]=prev?(...args)=>{prev(...args);return fn(...args)}:fn},
      registerTool:t=>hooks[t.name]=t,registerCommand:(key,c)=>hooks[key]=c,
      appendEntry:(customType,data)=>entries.push({type:'custom',customType,data}),
      sendMessage:(message,options)=>wakes.push({message,options})})
    await hooks.session_start?.({},ctx)
    return ctx
  }
  let ctx=await open()
  let consent,accept
  console.log(JSON.stringify({pid:process.pid,instance:process.env.OMP_REVIEW_DISPATCH_INSTANCE}))
  for await (const line of createInterface({input:process.stdin})) {
    try {
      const req=JSON.parse(line)
      let value
      if(req.op==='call') {
        const {kind,...args}=req.action
        const action={kind,argsJson:JSON.stringify(args)}
        value=(await hooks.review_loop.execute('test',{action},undefined,undefined,ctx)).details
      }
      else if(req.op==='splitAnalysis') {
        const {kind,action,...key}=req.key
        const tool=hooks.review_loop
        const input={kind,argsJson:JSON.stringify(key),action:'analyze',feedback:'Trace callers'}
        const params=validateToolArguments(tool,{name:tool.name,arguments:{action:input}})
        value=(await tool.execute('test',params,undefined,undefined,ctx)).details
      }
      else if(req.op==='removeAtConfirmation') ctx.ui.confirm=async()=>{
        renameSync(req.tree,req.tree+'-away')
        return true
      }
      else if(req.op==='holdConfirmation') {
        const opened=Promise.withResolvers()
        const response=Promise.withResolvers()
        accept=response.resolve
        ctx.ui.confirm=()=>{opened.resolve();return response.promise}
        consent=hooks.review_loop.execute('test',{action:{kind:'delegate-blocks',argsJson:'{}'}},undefined,undefined,ctx)
        await Promise.race([opened.promise,consent])
      }
      else if(req.op==='acceptConfirmation') {
        accept(true)
        value=(await consent).details
      }
      else if(req.op==='command') value=await hooks['review-loop'].handler(req.args,ctx)
      else if(req.op==='consent') value=process.env.OMP_REVIEW_DISPATCH_AUTONOMY
      else if(req.op==='ui') {ui=req.enabled;ctx.hasUI=ui;confirmation=req.confirm;value=confirmations}
      else if(req.op==='tick') {for(const fn of [...timers])fn();value=wakes}
      else if(req.op==='check') value=hooks.tool_call({toolName:'edit'},ctx)
      else if(req.op==='hot') {hooks.session_shutdown();ctx=await open();value=process.env.OMP_REVIEW_DISPATCH_INSTANCE}
      else if(req.op==='switchBack') {
        await hooks.session_switch({}, {...ctx,sessionManager:{...ctx.sessionManager,getSessionId:()=>sessionId+'-away'}})
        await hooks.session_switch({},ctx)
      }
      else if(req.op==='inbox') {
        const result=Bun.spawnSync([process.execPath,'--no-install',plugin+'/inbox.ts'],{env:{...process.env}})
        assert.equal(result.exitCode,0,new TextDecoder().decode(result.stderr))
        value=JSON.parse(new TextDecoder().decode(result.stdout))
      } else if(req.op==='close') {hooks.session_shutdown();console.log(JSON.stringify({value:true}));break}
      console.log(JSON.stringify({value:value??null}))
    } catch(error) {console.log(JSON.stringify({error:String(error)}))}
  }
} else {
  const decoder=new TextDecoder()
  async function instance(repo,session,dispatcher,budget,ternConfirm) {
    const env={...process.env,TEST_ROLE:'instance',TEST_CWD:repo.cwd,TEST_SESSION:session}
    delete env.TERN_PANE
    if(ternConfirm!==undefined) {
      env.TERN_PANE='1'
      env.TEST_CONFIRM=ternConfirm?'yes':'no'
    }
    delete env.OMP_REVIEW_BUDGET
    if(budget) env.OMP_REVIEW_BUDGET=budget
    delete env.OMP_REVIEW_COORDINATOR
    delete env.OMP_REVIEW_COORDINATOR_SESSION
    delete env.OMP_REVIEW_COORDINATOR_INSTANCE
    delete env.OMP_REVIEW_COORDINATOR_AUTONOMY
    if(dispatcher) {
      const consent=await dispatcher.request({op:'consent'})
      if(consent) env.OMP_REVIEW_COORDINATOR_AUTONOMY=consent
      env.OMP_REVIEW_COORDINATOR=String(dispatcher.pid)
      env.OMP_REVIEW_COORDINATOR_SESSION=dispatcher.session
      env.OMP_REVIEW_COORDINATOR_INSTANCE=dispatcher.instance
    }
    const proc=Bun.spawn([process.execPath,'--no-install','-e',readFileSync(runner,'utf8')],{env,stdin:'pipe',stdout:'pipe',stderr:'pipe'})
    const reader=proc.stdout.getReader()
    let buffer=''
    const read=async()=>{
      while(!buffer.includes('\\n')) {
        const part=await reader.read()
        if(part.done) throw Error('Process exited: '+await new Response(proc.stderr).text())
        buffer+=decoder.decode(part.value,{stream:true})
      }
      const end=buffer.indexOf('\\n'), line=buffer.slice(0,end)
      buffer=buffer.slice(end+1)
      return JSON.parse(line)
    }
    const ready=await read()
    async function request(req) {
      proc.stdin.write(JSON.stringify(req)+'\\n')
      const answer=await read()
      if(answer.error) throw Error(answer.error)
      return answer.value
    }
    return {...ready,session,request,call:action=>request({op:'call',action}),
      ui:(enabled,confirm)=>request({op:'ui',enabled,confirm}),
      command:args=>request({op:'command',args}),tick:()=>request({op:'tick'}),
      close:async()=>{await request({op:'close'});await proc.stdin.end();assert.equal(await proc.exited,0,await new Response(proc.stderr).text())}}
  }
  const finding={invariant:'Keep drafts',surface:'editor',mechanism:'remount'}
  const decision={invariant:'Keep drafts',assumption:'The panel survives refresh',choice:'redesign',plan:'Store drafts in the session',
    designReview:{likelihood:'unknown',basis:'No frequency data',failedApproach:'The panel owns the draft'},
    brief:{goal:'Keep drafts',risk:'Draft loss',severity:'medium',recommendation:'Keep the draft',tradeoff:'Keep state',likelihood:'unknown',basis:'No frequency data',cause:'confirmed',evidence:'Refresh removes the draft',level:'Draft lifetime',check:'Refresh the editor'},
    impact:{kind:'technical',criterion:'Draft survives',before:'Lost',after:'Retained',why:'Keep the session owner'}}
  async function queue(worker,repo,pr,budget,stream) {
    const start={kind:'begin',pr,tier:'S',stream,sha:repo.sha,budget}
    const first=await worker.call(start)
    assert.equal(first.budget,budget??'bounded')
    await worker.call({kind:'verdict',review:first.review,sha:repo.sha,verdict:'block',findings:[finding]})
    await worker.call({kind:'decision',review:first.review,decision})
    const second=await worker.call({...start,sha:repo.next})
    await worker.call({kind:'verdict',review:second.review,sha:repo.next,verdict:'block',findings:[finding]})
    const pending=await worker.call({kind:'decision',review:second.review,decision:{...decision,plan:'Keep the draft in the owning session entry'}})
    assert.equal(pending.phase,'operator')
    return {kind:'coordinate',action:'confirm',tree:repo.cwd,sha:repo.next,review:second.review,decisionId:pending.decisionId}
  }
  const preflight={kind:'prepare-dispatch'}
  const declined=await instance(repos[2],'declined',undefined,undefined,false)
  assert.equal((await declined.call(preflight)).state,'cancelled')
  await declined.request({op:'switchBack'})
  assert.equal((await declined.call(preflight)).state,'already-offered')
  assert.equal(await declined.ui(true,true),1)
  await assert.rejects(declined.call({kind:'revoke-blocks'}),/Aucun mandat/)
  await declined.close()
  const coord=await instance(repos[2],'orchestrator',undefined,undefined,true)
  const old=await instance(repos[0],'before-grant',coord)
  const oldKey=await queue(old,repos[0],80,'strict','before-grant')
  const original=await instance(repos[2],'unindexed')
  const baseline=await original.call({kind:'begin',pr:89,tier:'S',stream:'direct-grant',sha:repos[2].sha})
  await original.call({kind:'verdict',review:baseline.review,sha:repos[2].sha,verdict:'approve',findings:[]})
  await original.call({kind:'delegate',pr:89})
  await original.close()
  // Recreate the on-disk state after an interrupted registry initialization. Only the
  // previously committed clone binding survives; there is no registry owner index.
  truncateSync(process.env.OMP_REVIEW_LOOP_DIR+'/orchestrators.sqlite')
  // A concurrent first begin in another clone has only published its file. Recovery and
  // the live watcher must ignore it now and pick up the first decision once it is ready.
  prepareJournal(journalPath(repos[1].cwd+'/.git'))
  assert.ok((await coord.request({op:'inbox'})).some(x=>x.pr===80 && x.tree===oldKey.tree))
  // Retiring a completed clone leaves its historical index entry, not a live mandate.
  const retired=await instance(repos[7],'retired')
  const retiredKey=await queue(retired,repos[7],79,'strict','retirement')
  await retired.ui(true,true)
  await retired.command('stop '+retiredKey.review)
  await retired.close()
  const retiredPath=journalPath(repos[7].cwd+'/.git')
  renameSync(retiredPath,retiredPath+'.archive')
  const unindexed=await instance(repos[2],'unindexed',undefined,undefined,true)
  assert.equal(await unindexed.ui(true,true),1)
  const partial=await unindexed.call({kind:'delegated'})
  assert.deepEqual(partial.reactivation.prs,[])
  assert.equal(partial.unreadable,1)
  await assert.rejects(unindexed.call({kind:'revoke',pr:89,tree:repos[7].cwd}),/Aucune revue/)
  await assert.rejects(unindexed.call({kind:'revoke-blocks'}),/Aucun mandat/)
  // Restoring just a PR does not answer the first launch's separate consent question.
  await unindexed.ui(true,false)
  assert.equal((await unindexed.call(preflight)).state,'cancelled')
  assert.equal((await unindexed.call(preflight)).state,'already-offered')
  assert.equal(await unindexed.ui(true,true),2)
  assert.equal((await unindexed.call({kind:'revoke',pr:89,tree:repos[2].cwd})).state,'revoked')
  assert.equal((await unindexed.call({kind:'delegate',pr:89,tree:repos[2].cwd})).state,'delegated')
  await unindexed.close()
  renameSync(retiredPath+'.archive',retiredPath)
  // The PR journal outlives its checkout. It cannot be offered for recovery while absent.
  const removed=repos[2].cwd
  renameSync(removed,removed+'-away')
  const missing=await instance(repos[0],'unindexed',undefined,undefined,true)
  assert.equal(await missing.ui(true,true),0)
  assert.deepEqual((await missing.call({kind:'delegated'})).reactivation.prs,[])
  await missing.close()
  // An existing directory need not be a checkout. Git cannot resolve a tree in a bare repo.
  assert.equal(Bun.spawnSync(['git','init','--bare','-q',removed]).exitCode,0)
  const bare=await instance(repos[0],'unindexed',undefined,undefined,true)
  assert.equal(await bare.ui(true,true),0)
  assert.deepEqual((await bare.call({kind:'delegated'})).reactivation.prs,[])
  await bare.close()
  renameSync(removed,removed+'-bare')
  renameSync(removed+'-away',removed)
  // Session autonomy: one consent, restored with consent after a cold restart even outside Tern,
  // ended for good by revocation. A refusal is never re-offered.
  const solo=await instance(repos[2],'autonomy-solo')
  const beforeConsent=await instance(repos[2],'already-started',solo,'bounded')
  assert.equal((await solo.call(preflight)).state,'delegated')
  const early=await beforeConsent.call({kind:'begin',pr:97,stream:'already-started',tier:'L',sha:repos[2].sha})
  assert.equal(early.autonomy,undefined)
  await beforeConsent.call({kind:'verdict',review:early.review,sha:repos[2].sha,verdict:'approve',findings:[]})
  await beforeConsent.close()
  assert.equal((await solo.call(preflight)).state,'active')
  assert.equal(await solo.ui(true,true),1)
  const supervised=await instance(repos[2],'supervised',solo,'bounded')
  const work=await supervised.call({kind:'begin',pr:98,stream:'supervised',tier:'L',sha:repos[2].sha})
  assert.equal(work.autonomy.standalone,false)
  assert.equal(await supervised.ui(true,true),0)
  await supervised.call({kind:'verdict',review:work.review,sha:repos[2].sha,verdict:'block',findings:[finding]})
  const structural={...decision,assessment:{level:'structural',simplification:'Remove the panel copy',alternative:'Keep the panel alive',progress:'Refresh trace shows the loss on remount'}}
  const pendingStructure=await supervised.call({kind:'decision',review:work.review,decision:structural})
  assert.equal(pendingStructure.authority,'coordinator')
  assert.equal(supervised.pid!==solo.pid,true)
  const sessionKey={kind:'coordinate',action:'confirm',feedback:'The session survives panel refresh',tree:repos[2].cwd,review:work.review,sha:repos[2].sha,decisionId:pendingStructure.decisionId}
  await assert.rejects(supervised.call(sessionKey))
  await solo.close()
  assert.equal((await supervised.call({kind:'status'})).authority,'operator')
  const solo2=await instance(repos[2],'autonomy-solo')
  assert.equal(await solo2.ui(true,true),1)
  assert.equal((await solo2.call(preflight)).state,'active')
  assert.equal(await solo2.ui(true,true),1)
  assert.equal((await solo2.call({kind:'delegated'})).delegated.some(row=>row.pr===98),true)
  await solo2.call(sessionKey)
  assert.equal((await supervised.call({kind:'status'})).phase,'correction')
  await assert.rejects(solo2.call(sessionKey))
  const restoredSplit=await supervised.call({kind:'begin',pr:99,from:98,prerequisite:true,stream:'supervised',tier:'L',sha:repos[2].sha})
  assert.deepEqual(restoredSplit.autonomy,work.autonomy)
  await supervised.call({kind:'verdict',review:restoredSplit.review,sha:repos[2].sha,verdict:'approve',findings:[]})
  await supervised.close()
  assert.equal((await solo2.call({kind:'revoke-blocks'})).state,'revoked')
  assert.equal((await solo2.call(preflight)).state,'revoked')
  await solo2.close()
  const solo3=await instance(repos[2],'autonomy-solo')
  assert.equal(await solo3.ui(true,true),0)
  assert.equal((await solo3.call(preflight)).state,'revoked')
  await solo3.close()
  assert.equal((await coord.ui(true,false)),0)
  assert.equal((await coord.call({kind:'delegate-blocks'})).state,'cancelled')
  await coord.ui(false,true)
  await assert.rejects(coord.call({kind:'delegate-blocks'}))
  assert.equal((await coord.call(preflight)).state,'unavailable')
  const beforeLaunch=await coord.ui(true,true)
  // The preflight grants autonomy only. Blocks already launched need the explicit manual path.
  assert.equal((await coord.call({kind:'delegate-blocks'})).state,'delegated')
  assert.equal((await coord.call(preflight)).state,'active')
  assert.equal(await coord.ui(true,true),beforeLaunch+1)
  let listing=await coord.call({kind:'delegated'})
  assert.ok(listing.delegated.some(x=>x.decisionId===oldKey.decisionId && x.tree===oldKey.tree))
  assert.equal((await coord.request({op:'hot'})),coord.instance)
  assert.equal((await coord.call(preflight)).state,'active')
  assert.equal(await coord.ui(true,true),beforeLaunch+1)
  listing=await coord.call({kind:'delegated'})
  assert.ok(listing.delegated.some(x=>x.tree===oldKey.tree && x.decisionId===oldKey.decisionId))

  await coord.tick()
  const future=await instance(repos[1],'future-worker',coord)
  const futureKey=await queue(future,repos[1],80,'bounded','future')
  const stranger=await instance(repos[2],'stranger')
  await stranger.call({kind:'delegate',pr:89})
  await stranger.call({kind:'revoke',pr:89})
  const automatic=await instance(repos[2],'automatic-worker',stranger,'bounded')
  const automaticKey=await queue(automatic,repos[2],83,undefined,'automatic-analysis')
  await stranger.request({op:'switchBack'})
  const single=(await stranger.call({kind:'delegated'})).delegated.find(x=>x.tree===automaticKey.tree && x.decisionId===automaticKey.decisionId)
  assert.equal(single.arbitrationCount,1)
  assert.equal(single.arbitrationChain,false)
  await assert.rejects(stranger.request({op:'splitAnalysis',key:automaticKey}),/action/)
  await assert.rejects(stranger.call({...automaticKey,action:undefined}))
  assert.equal((await automatic.call({kind:'status'})).phase,'operator')
  assert.equal((await automatic.request({op:'check'})).block,true)
  await assert.rejects(stranger.call({...automaticKey,action:'analyze'}))
  await assert.rejects(stranger.call({...automaticKey,action:'analyze',feedback:' '}))
  const analysis='Trace the draft ownership through both current callers.'
  await stranger.call({...automaticKey,action:'analyze',feedback:analysis})
  await automatic.tick()
  assert.equal((await automatic.tick()).length,1)
  const analyzed=await automatic.call({kind:'status'})
  assert.equal(analyzed.phase,'diagnosis')
  assert.equal(analyzed.coordinatorAction,'analyze')
  assert.equal(analyzed.coordinatorFeedback,analysis)
  assert.equal((await automatic.request({op:'check'})).block,true)
  await assert.rejects(stranger.call({...automaticKey,action:'confirm'}))
  await assert.rejects(automatic.call({kind:'decision',review:automaticKey.review,decision:{...decision,
    plan:'Keep the draft with the common session owner'}}))
  const examined={...decision,plan:'Keep the draft with the common session owner',
    designReview:{...decision.designReview,codeSmell:'Two panels duplicate ownership',callers:'Both editor and preview use the session owner'}}
  const reproposed=await automatic.call({kind:'decision',review:automaticKey.review,decision:examined})
  assert.equal(reproposed.phase,'operator')
  assert.notEqual(reproposed.decisionId,automaticKey.decisionId)
  const freshKey={...automaticKey,decisionId:reproposed.decisionId}
  assert.ok((await stranger.call({kind:'delegated'})).delegated.some(x=>x.tree===freshKey.tree && x.decisionId===freshKey.decisionId))
  await stranger.call({...freshKey,action:'confirm'})
  assert.equal((await automatic.call({kind:'status'})).phase,'correction')
  await assert.rejects(automatic.call({kind:'begin',pr:83,tier:'S',stream:'automatic-analysis',sha:repos[2].third,budget:'strict'}))
  const frozen=await automatic.call({kind:'begin',pr:83,tier:'S',stream:'automatic-analysis',sha:repos[2].third})
  assert.equal(frozen.budget,'bounded')
  await automatic.call({kind:'verdict',review:frozen.review,sha:repos[2].third,verdict:'block',findings:[finding]})
  const exhausted=await automatic.call({kind:'decision',review:frozen.review,decision:{...decision,
    plan:'Bind both draft callers to one editor model'}})
  assert.equal(exhausted.authority,'operator')
  assert.equal(exhausted.delegatedConfirms,1)
  assert.equal(exhausted.delegatedConfirmLimit,1)
  assert.equal(exhausted.delegatedCapReached,true)
  const alerts=await stranger.call({kind:'delegated'})
  assert.equal(alerts.arbitrationAlerts.find(x=>x.pr===83).arbitrationCount,2)
  assert.deepEqual(alerts.arbitrationAlerts.find(x=>x.pr===83).previousArbitration,
    {review:freshKey.review,decisionId:freshKey.decisionId,plan:examined.plan})
  assert.ok(!alerts.delegated.some(x=>x.pr===83))
  await assert.rejects(stranger.call({...freshKey,sha:repos[2].third,review:frozen.review,decisionId:exhausted.decisionId}))
  await automatic.command('stop '+frozen.review)
  const strictKey=await queue(automatic,repos[2],84,'strict','explicit-strict')
  assert.equal((await automatic.call({kind:'status'})).budget,'strict')
  assert.ok(!(await stranger.call({kind:'delegated'})).delegated.some(x=>x.pr===84))
  await assert.rejects(stranger.call({...strictKey,feedback:'Strict budget'}))
  await automatic.command('stop '+strictKey.review)
  await automatic.close()
  const noLaunch=await instance(repos[2],'no-launch',undefined,'bounded')
  const strictStart={kind:'begin',pr:85,tier:'S',stream:'no-launch',sha:repos[2].sha}
  await assert.rejects(noLaunch.call(strictStart),/dispatcher identity/)
  await assert.rejects(noLaunch.call({...strictStart,budget:'bounded'}),/dispatcher identity/)
  await noLaunch.close()
  const strictWorker=await instance(repos[2],'strict-worker',stranger,'strict')
  await assert.rejects(strictWorker.call({...strictStart,budget:'bounded'}),/strict dispatch/)
  const pinned=await strictWorker.call(strictStart)
  assert.equal(pinned.budget,'strict')
  await strictWorker.call({kind:'verdict',review:pinned.review,sha:strictStart.sha,verdict:'approve',findings:[]})
  await strictWorker.close()
  const outsider=await instance(repos[2],'foreign-worker',stranger)
  const outsiderKey=await queue(outsider,repos[2],81,'strict','unrelated')
  // The wake comes first: a listing returned before the tick would legitimately suppress it.
  const signals=await coord.tick()
  listing=await coord.call({kind:'delegated'})
  assert.ok(listing.delegated.some(x=>x.tree===futureKey.tree && x.decisionId===futureKey.decisionId))
  assert.ok(!listing.delegated.some(x=>x.tree===outsiderKey.tree))
  assert.ok(listing.delegated.every(x=>x.delegationScope==='blocks' && Number.isInteger(x.delegationId)))
  const futureRef=listing.delegated.find(x=>x.tree===futureKey.tree && x.decisionId===futureKey.decisionId).reference
  assert.match(futureRef,/^D[0-9]{3,}$/)
  assert.equal(signals.filter(x=>x.message.content.includes(futureKey.tree) && x.message.content.includes('/review-loop open '+futureRef+' :')).length,1)
  await assert.rejects(coord.call({...futureKey,feedback:' '}))
  assert.equal((await coord.call({kind:'revoke',pr:80,tree:repos[0].cwd})).state,'revoked')
  await assert.rejects(coord.call({...oldKey,feedback:'Excluded'}))
  assert.ok((await coord.call({kind:'delegated'})).delegated.some(x=>x.tree===futureKey.tree))
  assert.equal((await coord.call({kind:'delegate',pr:81,tree:repos[2].cwd})).state,'delegated')
  listing=await coord.call({kind:'delegated'})
  assert.ok(listing.delegated.some(x=>x.tree===outsiderKey.tree && x.delegationScope==='pr'))
  await coord.close()

  const restored=await instance(repos[2],'orchestrator',undefined,undefined,false)
  assert.equal(await restored.ui(true,false),1)
  assert.equal((await restored.call(preflight)).state,'already-offered')
  await restored.request({op:'switchBack'})
  assert.equal(await restored.ui(true,false),1)
  assert.notEqual(restored.instance,coord.instance)
  const stale=await restored.call({kind:'delegated'})
  assert.deepEqual(stale.delegated,[])
  assert.equal(stale.reactivation.blocks,true)
  assert.ok(stale.reactivation.prs.some(x=>x.pr===81 && x.tree===repos[2].cwd))
  assert.ok(!stale.reactivation.prs.some(x=>x.pr===80))
  assert.ok(stale.unavailable.some(x=>x.tree===futureKey.tree && x.reactivationRequired===true && x.delegationScope==='blocks'))
  assert.ok(stale.unavailable.some(x=>x.tree===outsiderKey.tree && x.reactivationRequired===true && x.delegationScope==='pr'))
  const status=await future.call({kind:'status'})
  assert.equal(status.authority,'operator')
  assert.equal(status.reactivationRequired,true)
  assert.equal(status.delegationScope,'blocks')
  assert.ok(Number.isInteger(status.delegationId))
  const inbox=await restored.request({op:'inbox'})
  assert.ok(inbox.some(x=>x.tree===futureKey.tree && x.reactivationRequired===true))
  await assert.rejects(restored.call({...futureKey,feedback:'Before resume'}))
  const other=await instance(repos[2],'another-session')
  const notMine=await other.call({kind:'delegated'})
  assert.equal(notMine.reactivation.blocks,false)
  assert.deepEqual(notMine.reactivation.prs,[])
  await restored.ui(true,false)
  assert.equal((await restored.call({kind:'resume-delegations'})).state,'cancelled')
  await restored.ui(false,true)
  await assert.rejects(restored.call({kind:'resume-delegations'}))
  await restored.close()
  const resumed=await instance(repos[2],'orchestrator',undefined,undefined,true)
  assert.equal(await resumed.ui(true,true),1)
  assert.equal((await resumed.call(preflight)).state,'active')
  assert.equal(await resumed.ui(true,true),1)
  listing=await resumed.call({kind:'delegated'})
  assert.ok(listing.delegated.some(x=>x.tree===futureKey.tree && x.delegationScope==='blocks'))
  assert.ok(listing.delegated.some(x=>x.tree===outsiderKey.tree && x.delegationScope==='pr'))
  assert.ok(!listing.delegated.some(x=>x.tree===oldKey.tree))
  await assert.rejects(resumed.call({...oldKey,feedback:'Still excluded'}))
  await resumed.call({...futureKey,action:'confirm',feedback:'Keep the correction within the mandate'})
  await assert.rejects(resumed.call({...futureKey,action:'confirm',feedback:'No double answer'}))
  await future.tick()
  await future.tick()
  assert.equal((await future.call({kind:'status'})).phase,'correction')
  assert.equal((await resumed.call({kind:'revoke-blocks'})).state,'revoked')
  assert.equal((await resumed.call(preflight)).state,'revoked')
  listing=await resumed.call({kind:'delegated'})
  assert.ok(listing.delegated.some(x=>x.tree===outsiderKey.tree && x.delegationScope==='pr'))
  await resumed.tick()
  await resumed.call({...outsiderKey,action:'revise',feedback:'Reconsider the plan'})
  const revised=await outsider.call({kind:'decision',review:outsiderKey.review,decision:{...decision,
    plan:'Retain the draft with the common session owner'}})
  const revisedKey={...outsiderKey,decisionId:revised.decisionId}
  const chainNotices=await resumed.tick()
  const chain=(await resumed.call({kind:'delegated'})).delegated.find(x=>x.tree===revisedKey.tree && x.decisionId===revisedKey.decisionId)
  assert.equal(chain.arbitrationCount,2)
  assert.equal(chain.arbitrationChain,true)
  assert.equal(chain.analysisRequired,true)
  assert.ok(chainNotices.some(x=>x.message.content.includes('Arbitrages en chaîne') && x.message.content.includes('analyze')))
  await assert.rejects(resumed.call({...revisedKey,action:undefined,feedback:'Missing intent'}),/action/)
  for(const action of ['confirm','revise'])
    await assert.rejects(resumed.call({...revisedKey,action,feedback:'Decide without analysis'}),/Analyze/)
  await resumed.call({...revisedKey,action:'analyze',feedback:'Check both draft consumers and the previous plan'})
  assert.equal((await outsider.request({op:'check'})).block,true)
  const reply=await outsider.call({kind:'decision',review:revisedKey.review,decision:examined})
  assert.equal(reply.arbitrationCount,2)
  assert.equal(reply.analysisRequired,false)
  const replyKey={...revisedKey,decisionId:reply.decisionId}
  await assert.rejects(resumed.call({...revisedKey,action:'confirm',feedback:'Stale decision'}))
  await resumed.call({...replyKey,action:'confirm',feedback:'The common owner stays in scope'})
  const risk=await outsider.call({kind:'decision',review:outsiderKey.review,decision:{...decision,
    plan:'Add a safeguard for a hypothetical caller',
    impact:{...decision.impact,kind:'risk',after:'Accept a hypothetical failure',why:'A future caller may behave differently'}}})
  assert.equal(risk.authority,'operator')
  const riskKey={...outsiderKey,decisionId:risk.decisionId}
  await assert.rejects(resumed.call({...riskKey,action:'confirm',feedback:'Accept risk'}))
  await assert.rejects(resumed.call({...riskKey,action:'stop',feedback:'Stop on speculative risk'}))
  await assert.rejects(resumed.call({...riskKey,action:'analyze',feedback:'Technical questions only'}))
  await resumed.call({...riskKey,action:'revise',feedback:'No current caller reaches this risk'})
  const afterRevoke=await instance(repos[1],'after-revoke',resumed)
  const revokedKey=await queue(afterRevoke,repos[1],82,'strict','after-revoke')
  assert.ok(!(await resumed.call({kind:'delegated'})).delegated.some(x=>x.tree===revokedKey.tree && x.pr===82))
  await assert.rejects(resumed.call({...revokedKey,feedback:'Grant was revoked'}))
  await resumed.command('delegate blocks')
  await resumed.command('revoke blocks')
  await resumed.command('delegate blocks')
  await resumed.close()
  const commandResume=await instance(repos[2],'orchestrator')
  await commandResume.ui(true,true)
  await commandResume.command('resume')
  assert.ok((await commandResume.call({kind:'delegated'})).delegated.some(x=>x.pr===82))
  await commandResume.call({kind:'delegate',pr:82,tree:repos[1].cwd})
  await commandResume.close()
  // One checkout disappears while the grouped prompt is open. The other PR
  // remains actionable, while the missing grant must still require consent.
  const interrupted=await instance(repos[0],'orchestrator')
  await interrupted.request({op:'removeAtConfirmation',tree:removed})
  const result=await interrupted.call({kind:'resume-delegations'})
  assert.equal(result.state,'incomplete')
  assert.equal(result.prs,1)
  assert.deepEqual(result.failed.map(x=>x.pr),[81])
  const available=await interrupted.call({kind:'delegated'})
  assert.ok(available.delegated.some(x=>x.pr===82 && x.delegationScope==='pr'))
  assert.deepEqual(available.reactivation.prs,[])
  renameSync(removed+'-away',removed)
  const back=await interrupted.call({kind:'delegated'})
  assert.deepEqual(back.reactivation.prs,[{tree:removed,pr:81}])
  // A bounded launch without any grant: a refused prepare-dispatch still leaves the dispatcher
  // answerable. Its watch wakes it for the exact worker proposal, and its disappearance
  // leaves a proposal the operator can see, with nothing to resume.
  const launcher=await instance(repos[1],'legacy-dispatcher',undefined,undefined,false)
  assert.equal((await launcher.call(preflight)).state,'cancelled')
  const legacy=await instance(repos[3],'legacy-worker',launcher,'bounded')
  const legacyKey=await queue(legacy,repos[3],86,undefined,'legacy-launch')
  assert.equal((await legacy.call({kind:'status'})).authority,'coordinator')
  const legacyWakes=(await launcher.tick()).filter(x=>x.message.content.includes(legacyKey.tree) && x.message.content.includes('PR #86'))
  assert.equal(legacyWakes.length,1)
  assert.equal(legacyWakes[0].options.triggerTurn,true)
  assert.equal((await launcher.tick()).filter(x=>x.message.content.includes('PR #86')).length,1)
  await launcher.close()
  const lost=await legacy.call({kind:'status'})
  assert.equal(lost.authority,'operator')
  assert.equal(lost.reactivationRequired,undefined)
  const lostItem=(await legacy.request({op:'inbox'})).find(x=>x.pr===86 && x.tree===legacyKey.tree)
  assert.equal(lostItem.state,'awaiting_operator')
  assert.equal(lostItem.reactivationRequired,undefined)
  // A sibling journal that turns unreadable after startup must neither abort preparation nor blind
  // the healthy journals: the watch still wakes, delegated reports a partial read, and no grant exists.
  const broken=await instance(repos[1],'broken-dispatcher',undefined,undefined,false)
  writeFileSync(journalPath(repos[1].cwd+'/broken-sibling'),'not a database')
  assert.equal((await broken.call(preflight)).state,'cancelled')
  const brokenWorker=await instance(repos[4],'broken-worker',broken,'bounded')
  const brokenKey=await queue(brokenWorker,repos[4],87,undefined,'broken-sibling')
  assert.equal((await broken.tick()).filter(x=>x.message.content.includes('PR #87')).length,1)
  assert.equal((await broken.call({kind:'delegated'})).delegated.some(x=>x.pr===87 && x.tree===brokenKey.tree),true)
  // Without prepare-dispatch the delegated listing arms the watch. Its rows are not signalled again,
  // a later row and a repeated check still are, and the unreadable journal is reported.
  const late=await instance(repos[1],'late-dispatcher',undefined,undefined,false)
  const firstWorker=await instance(repos[5],'late-worker-1',late,'bounded')
  const firstKey=await queue(firstWorker,repos[5],88,undefined,'late-1')
  const firstList=await late.call({kind:'delegated'})
  assert.equal(firstList.delegated.some(x=>x.pr===88 && x.tree===firstKey.tree),true)
  assert.equal(firstList.unreadable,1)
  assert.match(firstList.next,/Lecture partielle/)
  assert.equal((await late.tick()).filter(x=>x.message.content.includes('PR #88')).length,0)
  const secondWorker=await instance(repos[6],'late-worker-2',late,'bounded')
  await queue(secondWorker,repos[6],89,undefined,'late-2')
  assert.equal((await late.tick()).filter(x=>x.message.content.includes('PR #89')).length,1)
  assert.equal((await late.call({kind:'delegated'})).delegated.filter(x=>x.pr===88 || x.pr===89).length,2)
  const afterRepeat=await late.tick()
  assert.equal(afterRepeat.filter(x=>x.message.content.includes('PR #89')).length,1)
  assert.equal(afterRepeat.filter(x=>x.message.content.includes('PR #88')).length,0)
  // The target journal and its assignment are authoritative, not the partial read.
  await assert.rejects(broken.call(firstKey),/No matching/)
  await assert.rejects(late.call({...firstKey,sha:repos[5].sha}),/No matching/)
  await late.call(firstKey)
  assert.equal((await firstWorker.call({kind:'status'})).phase,'correction')
  assert.equal((await secondWorker.call({kind:'status'})).phase,'operator')
  for(const p of [late,firstWorker,secondWorker,broken,brokenWorker,legacy,old,future,outsider,stranger,other,afterRevoke,interrupted]) await p.close()
  rmSync(journalPath(repos[1].cwd+'/broken-sibling'))
  // The watch restarts while worker decisions committed during the consent dialog are still unseen.
  const racer=await instance(repos[1],'race-dispatcher',undefined,undefined,true)
  await racer.call({kind:'delegated'})
  await racer.request({op:'holdConfirmation'})
  const raceWorkers=[]
  for(const [index,pr] of [90,91].entries()) {
    const repo=repos[8+index]
    const worker=await instance(repo,'race-worker-'+index,racer,'bounded')
    await queue(worker,repo,pr,undefined,'race-'+index)
    raceWorkers.push(worker)
  }
  assert.equal((await racer.request({op:'acceptConfirmation'})).state,'delegated')
  let raced=await racer.tick()
  for(const pr of [90,91]) assert.equal(raced.filter(x=>x.message.content.includes('PR #'+pr)).length,1)
  // Already watching: rows returned by delegated are not signalled again; a later row still is.
  const third=await instance(repos[10],'race-worker-2',racer,'bounded')
  await queue(third,repos[10],92,undefined,'race-2')
  assert.equal((await racer.call({kind:'delegated'})).delegated.some(x=>x.pr===92),true)
  raced=await racer.tick()
  assert.equal(raced.filter(x=>x.message.content.includes('PR #92')).length,0)
  const fourth=await instance(repos[11],'race-worker-3',racer,'bounded')
  await queue(fourth,repos[11],93,undefined,'race-3')
  raced=await racer.tick()
  assert.equal(raced.filter(x=>x.message.content.includes('PR #93')).length,1)
  assert.equal(raced.filter(x=>x.message.content.includes('PR #92')).length,0)
  // A checkout path reused with a fresh journal: same ids and shas as before, a distinct proposal.
  const reuse=repos.find(x=>x.cwd.endsWith('/reused'))
  const reuser=await instance(reuse,'reuse-dispatcher',undefined,undefined,false)
  assert.equal((await reuser.call(preflight)).state,'cancelled')
  const reusedFirst=await instance(reuse,'reuse-worker-1',reuser,'bounded')
  await queue(reusedFirst,reuse,95,undefined,'reuse-1')
  assert.equal((await reuser.tick()).filter(x=>x.message.content.includes('PR #95')).length,1)
  await reusedFirst.close()
  rmSync(journalPath(reuse.cwd+'/.git'))
  const reusedSecond=await instance(reuse,'reuse-worker-2',reuser,'bounded')
  await queue(reusedSecond,reuse,96,undefined,'reuse-2')
  assert.equal((await reuser.tick()).filter(x=>x.message.content.includes('PR #96')).length,1)
  for(const p of [reusedSecond,reuser,third,fourth,...raceWorkers,racer]) await p.close()
}
`,
    )
    const result = spawnSync('bun', ['--no-install', '-e', readFileSync(runner, 'utf8')], {
      encoding: 'utf8',
      env: { ...process.env, OMP_REVIEW_LOOP_DIR: join(dir, 'state') },
      timeout: 50000,
    })
    expect(result.status, result.error?.message ?? result.stderr).toBe(0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
