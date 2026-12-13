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
    const sibling = join(dir, 'sibling')
    git('worktree', 'add', '-q', '--detach', sibling, second)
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
      import * as zod from '@oh-my-pi/omptype/zod'
      import { installLegacyPiSpecifierShim, loadLegacyPiModule } from '@oh-my-pi/pi-coding-agent/extensibility/plugins/legacy-pi-compat'
      installLegacyPiSpecifierShim()
      const {default:extension}=await loadLegacyPiModule(${JSON.stringify(join(plugin, 'index.ts'))})
      const cwd=${JSON.stringify(dir)}
      const next=${JSON.stringify(sibling)}
      const sha=${JSON.stringify(first)}
      const sha2=${JSON.stringify(second)}
      function session(cwd,kind='main') {
        const handlers={}
        const ctx={cwd,agent:{kind},hasUI:true,ui:{confirm:async()=>false,notify:()=>{}}}
        extension({zod,on:(event,fn)=>handlers[event]=fn,registerTool:t=>handlers[t.name]=t,registerCommand:(key,c)=>handlers[key]=c})
        return {
          hooks:handlers,
          call:async action=>(await handlers.review_loop.execute('test',{action},undefined,undefined,ctx)).details,
          check:toolName=>handlers.tool_call({toolName},ctx),
          spawn:agent=>handlers.before_subagent_spawn({agent},ctx),
          command:args=>handlers['review-loop'].handler(args,ctx),
          close:()=>handlers.session_shutdown(),ctx,
        }
      }
      process.env.OMP_REVIEW_LOOP='0'
      assert.deepEqual(Object.keys(session(cwd).hooks),[])
      delete process.env.OMP_REVIEW_LOOP
      const owner=session(cwd)
      const child=session(cwd,'sub')
      assert.equal(owner.spawn('reviewer').block,true)
      assert.equal(child.check('edit'),undefined)
      const start={kind:'begin',pr:10,tier:'L',stream:'editor',sha}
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
      const decision={invariant:finding.invariant,assumption:'The panel outlives the refresh',choice:'redesign',plan:'Store drafts on the owner',changesScope:false}
      const choose={kind:'decision',review:b.review,decision}
      await assert.rejects(resume.call({...choose,decision:{...decision,assumption:' '}}))
      assert.equal(resume.check('edit').block,true)
      const resumed=await resume.call(choose)
      assert.equal(resumed.phase,'correction')
      assert.equal(resume.check('edit'),undefined)
      assert.equal(resumed.stats.crossPR,1)
      const c=await resume.call({...start,pr:12,from:11,sha})
      await resume.call({...block,review:c.review})
      const forms=[]
      resume.ctx.ui.formDialog=async html=>{forms.push(html)}
      const held=await resume.call({...choose,review:c.review,decision:{...decision,changesScope:true}})
      assert.equal(held.phase,'operator')
      assert.equal(forms.length,1)
      assert.ok(forms[0].includes(decision.plan))
      assert.ok(!forms[0].includes('"bindings"'))
      await assert.rejects(resume.call({kind:'operator',review:c.review,action:'confirm'}))
      await assert.rejects(resume.command('confirm '+c.review))
      assert.equal(resume.check('edit').block,true)
      let notice
      resume.ctx.ui.notify=text=>notice=text
      await resume.command('status')
      assert.match(notice,/PR #12.*Arbitrage/)
      assert.equal(forms.length,1)
      resume.close()

      const restart=session(next)
      const reopen={kind:'arbitrate',review:c.review}
      await assert.rejects(restart.call({...reopen,review:b.review}))
      restart.ctx.hasUI=false
      assert.equal((await restart.call(reopen)).phase,'operator')
      assert.equal(restart.check('edit').block,true)
      restart.ctx.hasUI=true
      restart.ctx.ui.formDialog=async html=>{
        assert.equal(html,forms[0])
        return {data:{action:'confirm'}}
      }
      const accepted=await restart.call(reopen)
      assert.equal(accepted.phase,'correction')
      assert.equal(accepted.verdict,'block')
      assert.equal(restart.check('edit'),undefined)
      await assert.rejects(restart.call(reopen))
      const revise=plan=>({...choose,review:c.review,decision:{...decision,changesScope:true,plan}})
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
      const stale=await restart.call(revise('Move the drafts to a user account'))
      assert.equal(stale.phase,'operator')
      assert.equal(restart.check('edit').block,true)
      assert.ok(pending[0].includes('user account'))
      assert.ok(pending[1].includes('shared store'))
      restart.ctx.ui.formDialog=async()=>({data:{action:'confirm'}})
      assert.equal((await restart.call(reopen)).phase,'correction')
      parallel.close()
      restart.close()

      const fresh=session(cwd)
      const ui=[]
      fresh.ctx.ui.formDialog=async html=>{ui.push(html);return {data:{action:'keep'}}}
      const startSmall={...start,pr:13,tier:'S',stream:'duration'}
      const d=await fresh.call(startSmall)
      assert.equal((await fresh.call({...block,review:d.review})).phase,'diagnosis')
      const revised={...choose,review:d.review,decision:{...decision,changesScope:true}}
      assert.equal((await fresh.call(revised)).phase,'diagnosis')
      assert.equal(ui.length,1)
      assert.equal(fresh.check('write').block,true)
      assert.equal((await fresh.call({...choose,review:d.review})).phase,'correction')
      assert.equal(fresh.check('write'),undefined)
      const e=await fresh.call({...startSmall,sha:sha2})
      assert.equal((await fresh.call({...block,review:e.review,sha:sha2})).phase,'diagnosis')
      fresh.ctx.ui.formDialog=async html=>{ui.push(html);return {data:{action:'stop'}}}
      assert.equal((await fresh.call({...choose,review:e.review})).phase,'stopped')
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
      assert.equal((await fresh.call({...revised,review:f.review})).phase,'stopped')
      other.close()
      fresh.close()
    `,
      ],
      { encoding: 'utf8', env: { ...process.env, OMP_REVIEW_LOOP_DIR: join(dir, 'state') }, timeout: 20000 },
    )
    expect(result.status, result.error?.message ?? result.stderr).toBe(0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
