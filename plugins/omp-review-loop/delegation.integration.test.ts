import { execFileSync, spawnSync } from 'node:child_process'
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'

type Repo = { cwd: string; sha: string; next: string }

function makeRepos(dir: string): Repo[] {
  return ['a', 'b', 'c', 'd'].map((name) => {
    const cwd = join(dir, name)
    execFileSync('git', ['init', '-q', cwd])
    const git = (...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
    const tree = git('mktree')
    const commit = (subject: string) =>
      git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit-tree', tree, '-m', subject)
    return { cwd, sha: commit('first'), next: commit('second') }
  })
}

// The child script is the real extension, driven by JSON lines. Only TEST_ROLE=instance loads it,
// so a parent shell can keep the pre-consent coordinator env without clobbering the instance id.
function script(plugin: string, repos: Repo[], body: string) {
  return `
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {execFileSync} from 'node:child_process'
import {createInterface} from 'node:readline'
import {existsSync, readFileSync, realpathSync} from 'node:fs'
import {Database} from 'bun:sqlite'
import {journalPath, prepareJournal} from ${JSON.stringify(join(plugin, 'journal.ts'))}
const plugin=${JSON.stringify(plugin)}
const repos=${JSON.stringify(repos)}
const runner=${JSON.stringify(join(plugin, '..', 'scenario.ts'))}

function attach(proc) {
  const decoder=new TextDecoder()
  let stderr=''
  const stderrTask=(async()=>{
    for await (const chunk of proc.stderr) stderr+=decoder.decode(chunk)
  })()
  const reader=proc.stdout.getReader()
  let buffer=''
  async function read() {
    while(!buffer.includes('\\n')) {
      const part=await reader.read()
      if(part.done) throw new Error('Process exited: '+stderr)
      buffer+=decoder.decode(part.value,{stream:true})
    }
    const end=buffer.indexOf('\\n')
    const line=buffer.slice(0,end)
    buffer=buffer.slice(end+1)
    return JSON.parse(line)
  }
  async function request(req) {
    proc.stdin.write(JSON.stringify(req)+'\\n')
    const answer=await read()
    if(answer.error) throw new Error(answer.error)
    return answer.value
  }
  return {read, request, stderr:()=>stderr, stderrTask, proc}
}

if (process.env.TEST_ROLE==='instance') {
  // Role-gated plugin boundary: the shell process must not load the extension (it would replace the coordinator instance id).
  const {installLegacyPiSpecifierShim,loadLegacyPiModule}=await import('@oh-my-pi/pi-coding-agent/extensibility/plugins/legacy-pi-compat')
  installLegacyPiSpecifierShim()
  const {default:extension}=await loadLegacyPiModule(plugin+'/index.ts')
  const cwd=process.env.TEST_CWD
  const sessionId=process.env.TEST_SESSION
  let ui=true, confirmation=process.env.TEST_CONFIRM!=='no', confirmations=0, entries=[]
  const open=async()=>{
    const hooks={}
    const ctx={cwd,agent:{kind:'main'},hasUI:ui,
      ui:{confirm:async()=>{confirmations++;return confirmation},notify:()=>{},formDialog:async()=>undefined},
      sessionManager:{getSessionId:()=>sessionId,getBranch:()=>entries,getHeader:()=>({id:sessionId,cwd,timestamp:process.env.TEST_HEADER_AT})},
      setInterval:fn=>fn,clearTimer:()=>{}}
    extension({zod:(await import('@oh-my-pi/omptype/zod')),
      registerLinkScheme:()=>{},
      events:{on:(channel,fn)=>{hooks[channel]=fn;return ()=>delete hooks[channel]}},
      on:(event,fn)=>{const prev=hooks[event];hooks[event]=prev?(...args)=>{prev(...args);return fn(...args)}:fn},
      registerTool:t=>hooks[t.name]=t,registerCommand:(key,c)=>hooks[key]=c,
      appendEntry:(customType,data)=>entries.push({type:'custom',customType,data}),
      sendMessage:()=>{}})
    await hooks.session_start?.({},ctx)
    return {hooks,ctx}
  }
  const {hooks,ctx}=await open()
  console.log(JSON.stringify({pid:process.pid,instance:process.env.OMP_REVIEW_DISPATCH_INSTANCE}))
  for await (const line of createInterface({input:process.stdin})) {
    try {
      const req=JSON.parse(line)
      let value
      if(req.op==='call') {
        const {kind,...args}=req.action
        const action={kind,argsJson:JSON.stringify(args)}
        value=(await hooks.review_loop.execute('test',{action},undefined,undefined,ctx)).details
      } else if(req.op==='command') value=await hooks['review-loop'].handler(req.args,ctx)
      else if(req.op==='ui') {ui=req.enabled;ctx.hasUI=ui;confirmation=req.confirm;value=confirmations}
      else if(req.op==='env') value={
        autonomy:process.env.OMP_REVIEW_DISPATCH_AUTONOMY??null,
        coordinatorAutonomy:process.env.OMP_REVIEW_COORDINATOR_AUTONOMY??null,
        dispatchAt:process.env.OMP_REVIEW_DISPATCH_AT??null,
        budget:process.env.OMP_REVIEW_BUDGET??null,
        coordinator:process.env.OMP_REVIEW_COORDINATOR??null,
        instance:process.env.OMP_REVIEW_COORDINATOR_INSTANCE??null}
      else if(req.op==='inbox') {
        const result=Bun.spawnSync([process.execPath,'--no-install',plugin+'/inbox.ts'],{env:{...process.env}})
        assert.equal(result.exitCode,0,new TextDecoder().decode(result.stderr))
        value=JSON.parse(new TextDecoder().decode(result.stdout))
      } else if(req.op==='close') {hooks.session_shutdown?.();console.log(JSON.stringify({value:true}));break}
      console.log(JSON.stringify({value:value??null}))
    } catch(error) {console.log(JSON.stringify({error:String(error)}))}
  }
} else if (process.env.TEST_ROLE==='shell') {
  const children=new Map()
  const killAll=()=>{for(const child of children.values()) child.proc.kill()}
  process.on('exit',killAll)
  console.log(JSON.stringify({pid:process.pid,role:'shell'}))
  for await (const line of createInterface({input:process.stdin})) {
    try {
      const req=JSON.parse(line)
      let value
      if(req.op==='spawn') {
        const env={...process.env,TEST_ROLE:'instance',TEST_CWD:req.cwd,TEST_SESSION:req.session}
        delete env.OMP_REVIEW_DISPATCH_AUTONOMY
        delete env.OMP_REVIEW_COORDINATOR_AUTONOMY
        delete env.OMP_REVIEW_DISPATCH_AT
        delete env.TEST_CONFIRM
        delete env.TEST_HEADER_AT
        if(req.dispatchAt!==undefined) env.OMP_REVIEW_DISPATCH_AT=String(req.dispatchAt)
        if(req.headerAt!==undefined) env.TEST_HEADER_AT=String(req.headerAt)
        if(req.budget) env.OMP_REVIEW_BUDGET=req.budget
        const proc=Bun.spawn([process.execPath,'--no-install','-e',readFileSync(runner,'utf8')],{env,stdin:'pipe',stdout:'pipe',stderr:'pipe'})
        const io=attach(proc)
        const ready=await io.read()
        children.set(req.id,{...io,proc})
        value={pid:ready.pid,instance:ready.instance}
      } else if(req.op==='worker') value=await children.get(req.id).request(req.req)
      else if(req.op==='close') {
        for(const child of children.values()) {
          try{await child.request({op:'close'})}catch{}
          try{await child.proc.stdin.end()}catch{}
          await child.proc.exited
        }
        console.log(JSON.stringify({value:true}))
        break
      }
      console.log(JSON.stringify({value:value??null}))
    } catch(error) {console.log(JSON.stringify({error:String(error)}))}
  }
} else {
  const dropped=['OMP_REVIEW_COORDINATOR','OMP_REVIEW_COORDINATOR_SESSION','OMP_REVIEW_COORDINATOR_INSTANCE','OMP_REVIEW_COORDINATOR_AUTONOMY','OMP_REVIEW_DISPATCH_AUTONOMY','OMP_REVIEW_DISPATCH_AT','OMP_REVIEW_BUDGET','TERN_PANE','TEST_CONFIRM']
  function cleanEnv(extra) {
    const env={...process.env,...extra}
    for(const key of dropped) if(!(key in extra)) delete env[key]
    return env
  }
  async function start(env) {
    const proc=Bun.spawn([process.execPath,'--no-install','-e',readFileSync(runner,'utf8')],{env,stdin:'pipe',stdout:'pipe',stderr:'pipe'})
    const io=attach(proc)
    const ready=await io.read()
    if(ready.error) throw new Error(ready.error)
    return {...io,...ready,async close(){
      try{await io.request({op:'close'})}catch{}
      try{await proc.stdin.end()}catch{}
      const code=await proc.exited
      await io.stderrTask
      if(code!==0) throw new Error('exit '+code+': '+io.stderr())
    }}
  }
  const live=[]
  const finding={invariant:'Keep drafts',surface:'editor',mechanism:'remount'}
  const structural={
    invariant:'Keep drafts',assumption:'The panel survives refresh',choice:'redesign',plan:'Store drafts in the session',
    assessment:{level:'structural',simplification:'One session owner',alternative:'Keep the panel store',progress:'Removes a second writer'},
    designReview:{likelihood:'unknown',basis:'No frequency data',failedApproach:'The panel owns the draft'},
    brief:{goal:'Keep drafts',risk:'Draft loss',severity:'medium',recommendation:'Keep the draft',tradeoff:'Keep state',likelihood:'unknown',basis:'No frequency data',cause:'confirmed',evidence:'Refresh removes the draft',level:'Draft lifetime',check:'Refresh the editor'},
    impact:{kind:'technical',criterion:'Draft survives',before:'Lost',after:'Retained',why:'Keep the session owner'}}
  function events() {
    const file=process.env.OMP_REVIEW_LOOP_DIR+'/orchestrators.sqlite'
    if(!existsSync(file)) return []
    const db=new Database(file,{readonly:true})
    try {
      db.run('PRAGMA busy_timeout = 5000')
      if(!db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='events'").get()) return []
      return db.query('SELECT id, at, kind, owner, pid, session FROM events ORDER BY id').all()
    } finally {db.close()}
  }
  async function orchestrator(repo,session,options={}) {
    const extra={TEST_ROLE:'instance',TEST_CWD:repo.cwd,TEST_SESSION:session}
    if(options.confirm===false) extra.TEST_CONFIRM='no'
    if(options.dispatcher) {
      extra.OMP_REVIEW_COORDINATOR=String(options.dispatcher.pid)
      extra.OMP_REVIEW_COORDINATOR_SESSION=options.dispatcher.session
      extra.OMP_REVIEW_COORDINATOR_INSTANCE=options.dispatcher.instance
      extra.OMP_REVIEW_BUDGET=options.budget??'bounded'
    }
    if(options.dispatchAt!==undefined) extra.OMP_REVIEW_DISPATCH_AT=String(options.dispatchAt)
    const proc=await start(cleanEnv(extra))
    live.push(proc)
    return Object.assign(proc,{session,
      call:action=>proc.request({op:'call',action}),
      command:args=>proc.request({op:'command',args}),
      ui:(enabled,confirm)=>proc.request({op:'ui',enabled,confirm}),
      env:()=>proc.request({op:'env'})})
  }
  async function parent(orchestrator) {
    const proc=await start(cleanEnv({
      TEST_ROLE:'shell',
      OMP_REVIEW_COORDINATOR:String(orchestrator.pid),
      OMP_REVIEW_COORDINATOR_SESSION:orchestrator.session,
      OMP_REVIEW_COORDINATOR_INSTANCE:orchestrator.instance,
      OMP_REVIEW_BUDGET:'bounded'}))
    live.push(proc)
    let seq=0
    return {pid:proc.pid,async spawn(repo,session,options={}) {
      const id=++seq
      const ready=await proc.request({op:'spawn',id,cwd:repo.cwd,session,dispatchAt:options.dispatchAt,budget:options.budget,headerAt:options.headerAt})
      return {pid:ready.pid,instance:ready.instance,
        call:action=>proc.request({op:'worker',id,req:{op:'call',action}}),
        env:()=>proc.request({op:'worker',id,req:{op:'env'}})}
    }}
  }
  async function propose(worker,review,sha) {
    await worker.call({kind:'verdict',review,sha,verdict:'block',findings:[finding]})
    return worker.call({kind:'decision',review,decision:structural})
  }
  async function block(worker,repo,pr,stream,sha=repo.sha) {
    const started=await worker.call({kind:'begin',pr,tier:'S',stream,sha,budget:'bounded'})
    assert.equal(started.budget,'bounded')
    return {...await propose(worker,started.review,sha),tree:started.tree}
  }
  async function approve(worker,pr,stream,sha,extra={}) {
    const started=await worker.call({kind:'begin',pr,tier:'S',stream,sha,budget:'bounded',...extra})
    await worker.call({kind:'verdict',review:started.review,sha,verdict:'approve',findings:[]})
    return started
  }
  function seedHistory(repo,session) {
    const owner=createHash('sha256').update(session).digest('hex')
    const file=process.env.OMP_REVIEW_LOOP_DIR+'/orchestrators.sqlite'
    prepareJournal(file)
    const db=new Database(file)
    db.run('CREATE TABLE events (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, kind TEXT NOT NULL, owner TEXT NOT NULL, pid INTEGER NOT NULL, session TEXT NOT NULL)')
    const insert=db.query('INSERT INTO events (at,kind,owner,pid,session) VALUES (?,?,?,?,?)')
    const base=1700000000000
    ;[['delegate-blocks',11,'block-session'],['revoke-blocks',12,'block-session'],['autonomy',21,'epoch-session'],['autonomy-resume',22,'resumed-session'],['autonomy-revoke',23,'resumed-session']].forEach(([kind,pid,fingerprint],index)=>insert.run(base+index*10,kind,owner,pid,fingerprint))
    db.close()
    const [common,root]=execFileSync('git',['rev-parse','--path-format=absolute','--git-common-dir','--show-toplevel'],{cwd:repo.cwd,encoding:'utf8'}).trimEnd().split('\\n')
    const tree=realpathSync(root)
    prepareJournal(journalPath(realpathSync(common)))
    const journal=new Database(journalPath(realpathSync(common)))
    journal.run('CREATE TABLE entries (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, tree TEXT NOT NULL, payload TEXT NOT NULL)')
    const add=event=>journal.run('INSERT INTO entries (at,tree,payload) VALUES (?,?,?)',[base,tree,JSON.stringify(event)])
    const launch={pid:4242,session:'legacy-session',owner:'legacy-owner'}
    add({kind:'begin',stream:'legacy',pr:7,tier:'S',sha:repo.sha,budget:'bounded',coordinator:4242,coordinatorSession:'legacy-session',launch})
    add({kind:'verdict',review:1,verdict:'block',findings:[finding]})
    add({kind:'compared',review:1,matches:[]})
    add({kind:'decision',review:1,decision:{invariant:'Keep drafts',assumption:'The panel owns refresh',choice:'redesign',plan:'Store drafts in the session',changesScope:false}})
    add({kind:'coordinator',review:1,decisionId:4,coordinator:4242,session:'legacy-session',action:'confirm',feedback:'Recorded before session grants'})
    add({kind:'delegation',review:1,pr:7,target:launch})
    journal.close()
  }
  let failure
  try {
${body}
  } catch(error) {failure=error}
  finally {
    for(const proc of live.reverse()) {try{await proc.close()}catch(error){failure??=error}}
  }
  if(failure) throw failure
}
`
}

function run(name: string, body: string) {
  it(name, () => {
    const dir = mkdtempSync(join(tmpdir(), 'review-delegation-'))
    try {
      const plugin = join(dir, 'installed')
      cpSync(fileURLToPath(new URL('.', import.meta.url)), plugin, {
        recursive: true,
        filter: (file) => !file.endsWith('.test.ts'),
      })
      const runner = join(dir, 'scenario.ts')
      writeFileSync(runner, script(plugin, makeRepos(dir), body))
      const result = spawnSync('bun', ['--no-install', '-e', readFileSync(runner, 'utf8')], {
        encoding: 'utf8',
        env: { ...process.env, OMP_REVIEW_LOOP_DIR: join(dir, 'state') },
        timeout: 50_000,
      })
      expect(result.status, result.error?.message ?? result.stderr).toBe(0)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
}

run(
  'a shell child started after consent joins the epoch without an autonomy env var',
  `
  const O=await orchestrator(repos[0],'orchestrator')
  const shell=await parent(O)
  const preConsent=Date.now()
  await Bun.sleep(5) // registry at is Date.now(); a same-ms grant would look live at this instant
  assert.equal((await O.call({kind:'prepare-dispatch'})).state,'delegated')
  const epoch=events().find(row=>row.kind==='autonomy')
  assert.ok(epoch&&epoch.at>preConsent,JSON.stringify(events()))
  await Bun.sleep(5) // registry at is Date.now() in the child; fake timers cannot separate it from this stamp
  const dispatched=Date.now()
  const live=await shell.spawn(repos[0],'post-consent',{dispatchAt:dispatched})
  const env=await live.env()
  assert.equal(env.autonomy,null)
  assert.equal(env.coordinatorAutonomy,null)
  assert.equal(env.dispatchAt,String(dispatched))
  assert.equal(env.budget,'bounded')
  assert.equal(env.coordinator,String(O.pid))
  assert.equal(env.instance,O.instance)
  const held=await block(live,repos[0],10,'post-consent')
  assert.deepEqual(held.autonomy,{id:epoch.id,standalone:false})
  assert.equal(held.phase,'operator')
  assert.equal(held.authority,'coordinator')
  assert.equal(held.arbitration.actor,'coordinator')
  const listed=await O.call({kind:'delegated'})
  const row=listed.delegated.find(item=>item.pr===10)
  assert.ok(row,JSON.stringify(listed))
  assert.equal(row.authority,'coordinator')
  const key={tree:held.tree,sha:held.sha,review:held.review,decisionId:held.decisionId}
  await assert.rejects(O.call({kind:'coordinate',action:'confirm',...key}),/feedback/)
  const answer=await O.call({kind:'coordinate',action:'confirm',feedback:'Keep the session owner',...key})
  assert.equal(answer.action,'confirm')
  assert.match(answer.next,/No approval/)
  const after=await live.call({kind:'status'})
  assert.equal(after.phase,'correction')
  assert.notEqual(after.phase,'approved')
  assert.equal(after.verdict,'block')
  assert.equal(after.coordinatorConfirmed,true)
  assert.equal((await O.call({kind:'delegated'})).delegated.some(item=>item.pr===10),false)
  const anchored=await shell.spawn(repos[1],'anchored',{dispatchAt:preConsent})
  assert.equal((await anchored.env()).dispatchAt,String(preConsent))
  const missed=await anchored.call({kind:'begin',pr:11,tier:'S',stream:'anchored',sha:repos[1].sha,budget:'bounded'})
  assert.equal(missed.autonomy,undefined,'OMP_REVIEW_DISPATCH_AT before consent must not resolve the current epoch')
  assert.equal(missed.budget,'bounded')
`,
)

run(
  'consent is not retroactive to a process, a head, or a predecessor that missed it',
  `
  const O=await orchestrator(repos[0],'orchestrator')
  const shell=await parent(O)
  const early=await shell.spawn(repos[0],'before-consent')
  const opened=await approve(early,10,'opened-early',repos[0].sha)
  assert.equal(opened.autonomy,undefined)
  const preConsent=Date.now()
  await Bun.sleep(5) // registry at is Date.now(); a same-ms grant would look live at this instant
  assert.equal((await O.call({kind:'prepare-dispatch'})).state,'delegated')
  const epoch=events().find(row=>row.kind==='autonomy')
  await Bun.sleep(5) // registry at is Date.now() in the child; fake timers cannot separate it from this stamp
  const dispatched=Date.now()
  const later=await early.call({kind:'begin',pr:10,tier:'S',stream:'opened-early',sha:repos[0].next,budget:'bounded'})
  assert.equal(later.autonomy,undefined,'a stream opened before consent stays without autonomy on a later head')
  await early.call({kind:'verdict',review:later.review,sha:repos[0].next,verdict:'approve',findings:[]})
  const begunAfter=await early.call({kind:'begin',pr:11,tier:'S',stream:'started-before',sha:repos[0].sha,budget:'bounded'})
  assert.equal(begunAfter.autonomy,undefined,'a process started before consent does not join a later epoch')
  await early.call({kind:'verdict',review:begunAfter.review,sha:repos[0].sha,verdict:'approve',findings:[]})
  const successor=await shell.spawn(repos[0],'post-consent',{dispatchAt:dispatched})
  const linked=await successor.call({kind:'begin',pr:12,tier:'S',stream:'opened-early',sha:repos[0].sha,budget:'bounded',from:10,prerequisite:true})
  assert.equal(linked.autonomy,undefined,'a linked PR does not inherit autonomy its predecessor never had')
  await successor.call({kind:'verdict',review:linked.review,sha:repos[0].sha,verdict:'approve',findings:[]})
  const capable=await shell.spawn(repos[2],'capable',{dispatchAt:dispatched})
  const joined=await capable.call({kind:'begin',pr:14,tier:'S',stream:'capable',sha:repos[2].sha,budget:'bounded'})
  assert.deepEqual(joined.autonomy,{id:epoch.id,standalone:false})
  const anchored=await shell.spawn(repos[1],'anchored',{dispatchAt:preConsent})
  const missed=await anchored.call({kind:'begin',pr:13,tier:'S',stream:'anchored',sha:repos[1].sha,budget:'bounded'})
  assert.equal(missed.autonomy,undefined,'OMP_REVIEW_DISPATCH_AT before consent must not resolve the current epoch')
`,
)

run(
  'exclusion, session revoke, and a strict launch do not widen the epoch',
  `
  const O=await orchestrator(repos[0],'orchestrator')
  const shell=await parent(O)
  assert.equal((await O.call({kind:'prepare-dispatch'})).state,'delegated')
  await Bun.sleep(5) // registry at is Date.now() in the child; fake timers cannot separate it from this stamp
  const dispatched=Date.now()
  const covered=await shell.spawn(repos[0],'covered',{dispatchAt:dispatched})
  const opened=await covered.call({kind:'begin',pr:10,tier:'S',stream:'covered',sha:repos[0].sha,budget:'bounded'})
  assert.equal(opened.autonomy.standalone,false)
  const heldWorker=await shell.spawn(repos[1],'held',{dispatchAt:dispatched})
  const held=await block(heldWorker,repos[1],20,'held')
  assert.equal(held.authority,'coordinator')
  assert.equal((await O.call({kind:'delegated'})).delegated.some(item=>item.pr===20),true)
  const strict=await shell.spawn(repos[2],'strict-launch',{budget:'strict',dispatchAt:dispatched})
  const strictStatus=await strict.call({kind:'begin',pr:30,tier:'S',stream:'strict-launch',sha:repos[2].sha,budget:'strict'})
  assert.equal(strictStatus.autonomy,undefined,'a strict launch never joins the session epoch')
  assert.equal(strictStatus.budget,'strict')
  await O.command('revoke '+opened.pr+' '+opened.tree)
  const proposal=await propose(covered,opened.review,repos[0].sha)
  assert.equal(proposal.arbitration.actor,'operator')
  assert.equal(proposal.authority,'operator')
  assert.equal((await O.call({kind:'delegated'})).delegated.some(item=>item.pr===10),false)
  assert.equal((await O.call({kind:'delegated'})).delegated.some(item=>item.pr===20),true)
  await O.command('revoke session')
  await Bun.sleep(5) // registry at is Date.now() in the child; fake timers cannot place this stamp after the revoke
  const afterRevoke=Date.now()
  const fallen=await heldWorker.call({kind:'status'})
  assert.equal(fallen.authority,'operator')
  assert.equal(fallen.phase,'operator')
  const key={tree:fallen.tree,sha:fallen.sha,review:fallen.review,decisionId:fallen.decisionId}
  await assert.rejects(O.call({kind:'coordinate',action:'confirm',feedback:'Too late',...key}))
  assert.equal((await O.call({kind:'delegated'})).delegated.some(item=>item.pr===20),false)
  const next=await shell.spawn(repos[3],'after-revoke',{dispatchAt:afterRevoke})
  const fresh=await next.call({kind:'begin',pr:40,tier:'S',stream:'after-revoke',sha:repos[3].sha,budget:'bounded'})
  assert.equal(fresh.autonomy,undefined,'a revoked session grants nothing to a new worker')
`,
)

run(
  'refused or headless consent grants nothing',
  `
  const refused=await orchestrator(repos[0],'refused')
  await refused.ui(true,false)
  assert.equal((await refused.call({kind:'prepare-dispatch'})).state,'cancelled')
  assert.equal(await refused.ui(true,false),1)
  assert.equal(events().some(row=>row.kind==='autonomy'),false)
  const refusedWorker=await orchestrator(repos[1],'after-refusal',{dispatcher:refused})
  const refusedBegin=await refusedWorker.call({kind:'begin',pr:50,tier:'S',stream:'after-refusal',sha:repos[1].sha,budget:'bounded'})
  assert.equal(refusedBegin.autonomy,undefined)
  const headless=await orchestrator(repos[2],'headless')
  await headless.ui(false,true)
  assert.equal((await headless.call({kind:'prepare-dispatch'})).state,'unavailable')
  assert.equal(await headless.ui(false,true),0)
  const headlessWorker=await orchestrator(repos[3],'after-headless',{dispatcher:headless})
  const headlessBegin=await headlessWorker.call({kind:'begin',pr:51,tier:'S',stream:'after-headless',sha:repos[3].sha,budget:'bounded'})
  assert.equal(headlessBegin.autonomy,undefined)
  assert.equal(events().some(row=>row.kind==='autonomy'),false)
`,
)

run(
  'historical block rows and pre-grant journal events replay and grant nothing',
  `
  seedHistory(repos[0],'historical')
  const O=await orchestrator(repos[0],'historical',{confirm:false})
  const status=await O.call({kind:'status'})
  assert.equal(status.phase,'correction')
  assert.equal(status.coordinatorConfirmed,true)
  assert.equal(status.autonomy,undefined)
  assert.equal(status.delegationId,undefined)
  assert.equal(status.authority,'operator')
  assert.notEqual(status.phase,'approved')
  const listed=await O.call({kind:'delegated'})
  assert.deepEqual(listed.delegated,[])
  assert.deepEqual(listed.reactivation,{session:false})
  const inbox=await O.request({op:'inbox'})
  assert.ok(Array.isArray(inbox))
  assert.equal(inbox.some(item=>item.authority==='coordinator'||item.delegationId!==undefined),false)
  const before=events().map(row=>row.kind)
  assert.deepEqual(before,['delegate-blocks','revoke-blocks','autonomy','autonomy-resume','autonomy-revoke'])
  assert.equal((await O.call({kind:'prepare-dispatch'})).state,'revoked')
  assert.deepEqual(events().map(row=>row.kind),before)
  const worker=await orchestrator(repos[1],'after-history',{dispatcher:O})
  const fresh=await worker.call({kind:'begin',pr:8,tier:'S',stream:'after-history',sha:repos[1].sha,budget:'bounded'})
  assert.equal(fresh.autonomy,undefined,'historical rows grant nothing to a new worker')
  assert.equal(fresh.budget,'bounded')
`,
)

run(
  'a worker joins only a declared dispatch instant after consent and before its own process start',
  `
  const O=await orchestrator(repos[0],'orchestrator')
  const shell=await parent(O)
  const preConsent=Date.now()
  const headerAt=new Date(preConsent-60_000).toISOString()
  await Bun.sleep(5) // registry at is Date.now() in the child; fake timers cannot place consent after this stamp
  assert.equal((await O.call({kind:'prepare-dispatch'})).state,'delegated')
  const epoch=events().find(row=>row.kind==='autonomy')
  assert.ok(epoch&&preConsent<epoch.at,JSON.stringify(events()))
  await Bun.sleep(5) // registry at is Date.now() in the child; fake timers cannot place this stamp after consent
  const afterConsent=Date.now()
  assert.ok(afterConsent>epoch.at)
  const undeclared=await shell.spawn(repos[0],'undeclared')
  assert.equal((await undeclared.env()).dispatchAt,null)
  const missedEnv=await undeclared.call({kind:'begin',pr:10,tier:'S',stream:'undeclared',sha:repos[0].sha,budget:'bounded'})
  assert.equal(missedEnv.autonomy,undefined,'a worker without OMP_REVIEW_DISPATCH_AT joins no mandate')
  assert.equal(missedEnv.budget,'bounded')
  const future=Date.now()+60_000
  const lateStamp=await shell.spawn(repos[1],'after-start',{dispatchAt:future})
  assert.equal((await lateStamp.env()).dispatchAt,String(future))
  const missedCeiling=await lateStamp.call({kind:'begin',pr:11,tier:'S',stream:'after-start',sha:repos[1].sha,budget:'bounded'})
  assert.equal(missedCeiling.autonomy,undefined,'OMP_REVIEW_DISPATCH_AT after the worker process start joins no mandate')
  const resumedEarly=await shell.spawn(repos[2],'resumed-pre',{dispatchAt:preConsent,headerAt})
  const missedResume=await resumedEarly.call({kind:'begin',pr:12,tier:'S',stream:'resumed-pre',sha:repos[2].sha,budget:'bounded'})
  assert.equal(missedResume.autonomy,undefined,'a resumed worker keeping a pre-consent OMP_REVIEW_DISPATCH_AT joins no mandate')
  const resumedLive=await shell.spawn(repos[3],'resumed-post',{dispatchAt:afterConsent,headerAt})
  const held=await resumedLive.call({kind:'begin',pr:13,tier:'S',stream:'resumed-post',sha:repos[3].sha,budget:'bounded'})
  assert.deepEqual(held.autonomy,{id:epoch.id,standalone:false},'a resumed worker keeping a post-consent OMP_REVIEW_DISPATCH_AT joins even if its session header predates consent')
`,
)

run(
  'a worker dispatched by a restarted instance before reactivation does not join the epoch',
  `
  const O1=await orchestrator(repos[0],'restarted')
  assert.equal((await O1.call({kind:'prepare-dispatch'})).state,'delegated')
  const epoch=events().find(row=>row.kind==='autonomy')
  assert.ok(epoch)
  await O1.close()
  const O2=await orchestrator(repos[1],'restarted',{confirm:false})
  assert.equal(events().some(row=>row.kind==='autonomy-resume'),false)
  const shell=await parent(O2)
  await Bun.sleep(5) // registry at is Date.now() in the child; fake timers cannot place this stamp before resume
  const beforeResume=Date.now()
  const early=await shell.spawn(repos[2],'before-resume',{dispatchAt:beforeResume})
  assert.equal((await early.env()).dispatchAt,String(beforeResume))
  await Bun.sleep(5) // registry at is Date.now() in the child; a same-ms resume would fail closed
  await O2.ui(true,true)
  await O2.command('resume')
  const rebound=events().find(row=>row.kind==='autonomy-resume')
  assert.ok(rebound&&rebound.pid===O2.pid&&rebound.at>beforeResume,JSON.stringify(events()))
  const missed=await early.call({kind:'begin',pr:12,tier:'S',stream:'before-resume',sha:repos[2].sha,budget:'bounded'})
  assert.equal(missed.autonomy,undefined,'reactivation after launch does not backdate this instance')
  await Bun.sleep(5) // registry at is Date.now() in the child; fake timers cannot place this stamp after the rebind
  const afterResume=Date.now()
  const late=await shell.spawn(repos[3],'after-resume',{dispatchAt:afterResume})
  const held=await late.call({kind:'begin',pr:13,tier:'S',stream:'after-resume',sha:repos[3].sha,budget:'bounded'})
  assert.deepEqual(held.autonomy,{id:epoch.id,standalone:false})
`,
)

run(
  'a worker launched by the instance that held consent keeps the epoch after reactivation',
  `
  const O1=await orchestrator(repos[0],'kept')
  const shell=await parent(O1)
  assert.equal((await O1.call({kind:'prepare-dispatch'})).state,'delegated')
  const epoch=events().find(row=>row.kind==='autonomy')
  assert.ok(epoch)
  await Bun.sleep(5) // registry at is Date.now() in the child; fake timers cannot place this stamp after consent
  const dispatched=Date.now()
  assert.ok(epoch.at<dispatched,JSON.stringify(events()))
  const kept=await shell.spawn(repos[1],'held-by-old',{dispatchAt:dispatched})
  await O1.close()
  const shutdown=events().find(row=>row.kind==='offline'&&row.pid===O1.pid)
  assert.ok(shutdown&&shutdown.at>dispatched,'clean shutdown records offline after dispatch')
  const O2=await orchestrator(repos[2],'kept',{confirm:false})
  await O2.ui(true,true)
  await O2.command('resume')
  const rebound=events().find(row=>row.kind==='autonomy-resume')
  assert.ok(rebound&&rebound.pid===O2.pid,JSON.stringify(events()))
  const held=await kept.call({kind:'begin',pr:14,tier:'S',stream:'held-by-old',sha:repos[1].sha,budget:'bounded'})
  assert.deepEqual(held.autonomy,{id:epoch.id,standalone:false})
`,
)

run(
  'a worker launched by a crashed holder gets no autonomy after reactivation',
  `
  const O1=await orchestrator(repos[0],'crashed')
  const shell=await parent(O1)
  assert.equal((await O1.call({kind:'prepare-dispatch'})).state,'delegated')
  const epoch=events().find(row=>row.kind==='autonomy')
  assert.ok(epoch)
  await Bun.sleep(5) // registry at is Date.now() in the child; fake timers cannot place this stamp after consent
  const dispatched=Date.now()
  const crashed=await shell.spawn(repos[1],'held-by-crash',{dispatchAt:dispatched})
  const index=live.indexOf(O1)
  assert.ok(index>=0)
  live.splice(index,1)
  O1.proc.kill('SIGKILL')
  await O1.proc.exited
  const O2=await orchestrator(repos[2],'crashed',{confirm:false})
  await O2.ui(true,true)
  await O2.command('resume')
  const rebound=events().find(row=>row.kind==='autonomy-resume')
  assert.ok(rebound&&rebound.pid===O2.pid,JSON.stringify(events()))
  assert.equal(events().some(row=>row.kind==='offline'&&row.at>dispatched),false,JSON.stringify(events()))
  const held=await crashed.call({kind:'begin',pr:15,tier:'S',stream:'held-by-crash',sha:repos[1].sha,budget:'bounded'})
  assert.equal(held.autonomy,undefined,'a crashed holder leaves no offline row, so the worker joins no epoch')
`,
)
