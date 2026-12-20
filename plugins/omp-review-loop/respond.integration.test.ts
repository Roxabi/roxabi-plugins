import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'

it('records only a specifically confirmed technical response and guards cancelled or stale prompts', () => {
  const root = mkdtempSync(join(tmpdir(), 'review-response-'))
  const src = (file: string) => JSON.stringify(fileURLToPath(new URL(file, import.meta.url)))
  try {
    const result = spawnSync(
      'bun',
      [
        '--no-install',
        '-e',
        `
      import assert from 'node:assert/strict'
      import { execFileSync } from 'node:child_process'
      import { existsSync, mkdirSync, realpathSync, renameSync, rmSync, statSync, truncateSync } from 'node:fs'
      import { join } from 'node:path'
      import { openJournal, journalPath, readEntries } from ${src('./journal.ts')}
      import { decisionNumber, findDecision } from ${src('./decisions.ts')}
      import { proposalHistory, ReviewLoop } from ${src('./loop.ts')}
      import { acceptResponse, confirmResponse, declineResponse } from ${src('./dialog.ts')}
      import { respondToDecision, invalidateResponses } from ${src('./inbox.ts')}
      import { dispatcher, withRegistry } from ${src('./orchestrators.ts')}
      process.env.OMP_REVIEW_LOOP_DIR = join(process.env.TEST_ROOT, 'state')
      delete process.env.TERN_PANE
      let n = 0
      const finding = { invariant: 'One charge', surface: 'checkout', mechanism: 'duplicate write' }
      const decision = { invariant: 'One charge', assumption: 'Single submit', choice: 'redesign', plan: 'Lock purchase before charging',
        brief: { goal: 'Safe checkout', risk: 'Duplicate payment', severity: 'high', recommendation: 'Lock the purchase row', tradeoff: 'A lock is required', likelihood: 'unknown', basis: 'No rate', cause: 'confirmed', evidence: 'Two writes', level: 'Storage', check: 'Retry once' },
        impact: { kind: 'technical', criterion: 'One charge', before: 'Duplicate charge', after: 'One charge', why: 'Serialize writes' } }
      function make(proposal = decision) {
        const tree = join(process.env.TEST_ROOT, 'repo-' + ++n); mkdirSync(tree)
        execFileSync('git', ['init', '-q', tree])
        const repo = realpathSync(join(tree, '.git')); const j = openJournal(repo)
        const add = event => j.append(j.lastId(), tree, event)
        const begin = sha => add({kind:'begin', stream:'checkout', pr:42, sha, tier:'S', budget:'strict'}).id
        const first = begin('a'.repeat(40))
        add({kind:'verdict', review:first, verdict:'block', findings:[finding]})
        add({kind:'compared', review:first, matches:[]})
        add({kind:'decision', review:first, decision})
        const review = begin('b'.repeat(40))
        add({kind:'verdict', review, verdict:'block', findings:[finding]})
        add({kind:'compared', review, matches:[]})
        const proposed = add({kind:'decision', review, decision:proposal})
        j.close()
        const path = journalPath(repo)
        const reference = decisionNumber(path, proposed.id, proposed.at)
        assert.ok(reference)
        return {tree, repo, path, review, id:proposed.id, reference}
      }
      function session(select = async () => acceptResponse) {
        return { agent:{kind:'main'}, mode:'rpc', hasUI:true, sessionManager:{getSessionId:()=> 'session'}, ui:{
          formDialog: async (html, settings) => {
            const choice = await select(html, [declineResponse, acceptResponse], settings)
            return choice === undefined ? undefined : {data:{answer:choice === acceptResponse ? 'record' : choice}}
          },
          notify(){}
        } }
      }
      const events = h => readEntries(h.path)
      // Run the real terminal cell engine under Bun: Node cannot load the native module.
      async function screen(feedback) {
        let lines
        const ctx = {mode:'tui', hasUI:true, ui:{custom: async factory => {
          const view = factory({size:()=>({columns:40,rows:60})}, {}, {}, ()=>{})
          lines = view.props().paint(40)
        }}}
        await confirmResponse(ctx, {reference:'D001', pr:1, tree:'demo', review:1, sha:'a'.repeat(40),
          action:'revise', recommendation:'Keep the draft', feedback})
        return lines.slice(lines.findIndex(line => line.startsWith('1+')))
      }
      const comment = '    # Do not add a fallback call here:'
      const [first, continuation] = await screen(comment + ' retry()')
      assert.equal(first, '1+4 | # Do not add a fallback call here')
      assert.equal(continuation, '    | : retry()')
      assert.deepEqual((await screen(comment + '\\nretry()')).slice(0, 3), [first, '    | :', '2+0 | retry()'])
      const call = await screen('    enqueue_confirmation_with_idempotency()')
      assert.equal(call.slice(0, 2).map(part=>part.split('| ')[1]).join(''), 'enqueue_confirmation_with_idempotency()')
      const margin = ' '.repeat(39)
      const depth = await screen([margin+'échec()',margin+'x','[retrait:39]échec()','1+39 | échec()'].join('\\n'))
      assert.deepEqual(depth.slice(0, 4), ['1+39 | échec()', '2+39 | x', '3+0 | [retrait:39]échec()', '4+0 | 1+39 | échec()'])
      const accent = await screen('require_operator_confirmation_de_e\\u0301chec()')
      assert.deepEqual(accent.slice(0, 2), ['1+0 | require_operator_confirmation_de_', '    | e\\u0301chec()'])
      const filename = await screen(' Keep 神.txt\\n\\u3000Keep 神.txt')
      assert.deepEqual(filename.slice(0, 2), ['1+1 | Keep 神.txt', '2+2 | Keep 神.txt'])
      for (const [action, note, phase, outcome] of [
        ['confirm', undefined, 'correction', 'confirmed'],
        ['confirm', '  Confirm note\\r\\nKeep this line\\r\\n', 'correction', 'confirmed'],
        ['revise', undefined, 'diagnosis', 'revised'],
        ['revise', 'if ready:  \\n    retry()\\n' + ' '.repeat(39) + 'e\\u0301chec()\\ndone()\\n', 'diagnosis', 'revised'],
        ['stop', undefined, 'stopped', 'stopped'],
        ['stop', 'Stop note', 'stopped', 'stopped'],
      ]) {
        const h = make(); let shown
        const ctx = session(async (title, options, settings) => {
          shown = title; assert.equal(options[0], declineResponse); assert.match(title, /value="hold" checked/)
          assert.equal(settings.timeout, undefined); return acceptResponse
        })
        const answer = await respondToDecision(ctx, {reference:h.reference, action, ...(note && {feedback:note}), reason:'Proposed rationale'})
        assert.equal(answer.state, 'recorded'); assert.equal(answer.phase, phase); assert.equal(answer.noted, !!note)
        assert.ok(shown.includes(h.reference) && shown.includes('PR #42'))
        assert.ok(shown.includes(decision.brief.recommendation) && !shown.includes(decision.plan))
        assert.ok(shown.includes('Proposed rationale'))
        if (note) assert.ok(shown.includes('<pre><strong>Note :</strong>\\n' + note.replaceAll('\\r\\n','\\n') + '</pre>'))
        const all = events(h); const last = all.at(-1).event
        assert.equal(last.kind, 'operator'); assert.equal(last.action, action === 'revise' ? 'keep' : action)
        assert.equal(last.feedback, note); assert.ok(!JSON.stringify(last).includes('Proposed rationale'))
        assert.equal(proposalHistory(all).at(-1).outcome, outcome)
        assert.ok(!all.some(e => e.event.kind === 'verdict' && e.event.verdict === 'approve'))
      }
      const {brief, impact, ...legacy} = decision
      const noPrompt = () => assert.fail('Quick reply must not open for a dossier-only decision')
      const rpc = session(noPrompt)
      const tui = {...rpc, mode:'tui', ui:{custom:noPrompt}}
      for (const proposal of [
        {...legacy, changesScope:false},
        {...legacy, changesScope:true},
        {...decision, brief:{...brief, recommendation:undefined}},
        ...['scope','criteria','risk'].map(kind => ({...decision, impact:{...impact, kind}})),
      ]) {
        const pending = make(proposal)
        for (const ctx of [rpc, tui]) {
          for (const action of ['confirm','revise','stop']) {
            const result = await respondToDecision(ctx, {reference:pending.reference, action})
            assert.deepEqual(result, {state:'not_recorded', openCommand:'/review-loop open '+pending.reference})
          }
          assert.equal(events(pending).at(-1).id, pending.id)
        }
      }
      // The coordinator can shut down during a human prompt. Its registry write must win.
      const delegated = make()
      const owner = dispatcher('review-owner')
      const journal = openJournal(delegated.repo)
      new ReviewLoop(journal, delegated.tree).setDelegation(42, delegated.review, undefined, owner)
      const pendingId = journal.lastId()
      journal.close()
      const closing = session(async () => {
        withRegistry((_, record) => record('offline', owner))
        return acceptResponse
      })
      const request = {reference:delegated.reference, action:'confirm'}
      const hold = {state:'not_recorded', openCommand:'/review-loop open '+delegated.reference}
      assert.deepEqual(await respondToDecision(closing, request), hold)
      assert.equal(events(delegated).at(-1).id, pendingId)
      assert.deepEqual(await respondToDecision(session(noPrompt), request), hold)
      withRegistry((_, record) => record('online', owner))
      assert.equal((await respondToDecision(session(), request)).state, 'recorded')
      assert.equal(events(delegated).at(-1).event.action, 'confirm')
      // Place a real second writer between the decision check and the guarded SQLite append.
      const race = make()
      const otherWriter = openJournal(race.repo)
      const record = ReviewLoop.prototype.record
      try {
        ReviewLoop.prototype.record = function(event) {
          if (event.kind === 'operator') {
            ReviewLoop.prototype.record = record
            new ReviewLoop(otherWriter, race.tree).gate('edit')
          }
          return record.call(this, event)
        }
        const reply = await respondToDecision(session(), {reference:race.reference, action:'confirm'})
        assert.deepEqual(reply, {state:'not_recorded', openCommand:'/review-loop open '+race.reference})
        assert.deepEqual(events(race).filter(e=>e.id>race.id).map(e=>e.event.kind), ['guard'])
        assert.equal(new ReviewLoop(otherWriter, race.tree).status().phase, 'operator')
      } finally {
        ReviewLoop.prototype.record = record
        otherWriter.close()
      }
      const h = make(); const before = events(h).length
      for (const choice of [undefined, '', ' ', declineResponse]) {
        assert.equal((await respondToDecision(session(async()=>choice), {reference:h.reference, action:'confirm'})).state, 'not_recorded')
      }
      const controller = new AbortController()
      assert.equal((await respondToDecision(session(async()=>{controller.abort(); return acceptResponse}), {reference:h.reference, action:'confirm'}, controller.signal)).state, 'not_recorded')
      assert.equal((await respondToDecision(session(async()=>{invalidateResponses(); return acceptResponse}), {reference:h.reference, action:'confirm'})).state, 'not_recorded')
      assert.equal(events(h).length, before)
      await assert.rejects(respondToDecision(session(), {reference:'D999999', action:'confirm'}))
      await assert.rejects(respondToDecision(session(), {reference:h.reference, action:'confirm', feedback:'bad\\u001bline'}))
      await assert.rejects(respondToDecision(session(), {reference:h.reference, action:'confirm', reason:'  '}))
      await assert.rejects(respondToDecision({...session(), hasUI:false}, {reference:h.reference, action:'confirm'}))
      await assert.rejects(respondToDecision({...session(), agent:{kind:'sub'}}, {reference:h.reference, action:'confirm'}))
      const choice = {reference:h.reference, action:'confirm'}
      const closed = {state:'not_recorded', openCommand:'/review-loop open '+h.reference}
      const competing = session(async()=>{
        const j = openJournal(h.repo); const loop = new ReviewLoop(j, h.tree)
        loop.operator(h.review, 'stop', h.id); j.close(); return acceptResponse
      })
      assert.deepEqual(await respondToDecision(competing, choice), closed)
      assert.deepEqual(await respondToDecision(rpc, choice), closed)
      assert.deepEqual(await respondToDecision(tui, choice), closed)
      assert.deepEqual(events(h).slice(before).map(e => e.event.action), ['stop'])
      const other = make(); assert.equal(events(other).at(-1).event.kind, 'decision')

      // Opening the dossier needs only the journal. Replying also needs the original checkout.
      for (const replacement of ['absent', 'directory', 'other clone']) {
        const original = make()
        const {tree, reference} = original
        const moved = session(async()=>{
          renameSync(tree, tree + '-away')
          if (replacement !== 'absent') mkdirSync(tree)
          if (replacement === 'other clone') {
            execFileSync('git', ['init', '-q', '--separate-git-dir', tree + '-clone', tree])
          }
          return acceptResponse
        })
        const refused = await respondToDecision(moved, {reference, action:'confirm'})
        assert.deepEqual(refused, {state:'not_recorded', openCommand:'/review-loop open '+reference})
        assert.equal(findDecision(reference).decisionId, original.id)
        assert.equal(events(original).at(-1).id, original.id)
      }
      const unavailable = make()
      const savedPath = process.env.PATH
      try {
        const noGit = session(async()=>{ process.env.PATH = process.env.TEST_ROOT; return acceptResponse })
        await assert.rejects(respondToDecision(noGit, {reference:unavailable.reference, action:'confirm'}), {code:'ENOENT'})
      } finally { process.env.PATH = savedPath }
      assert.equal(events(unavailable).at(-1).id, unavailable.id)
      const lost = make(), truncated = make()
      for (const original of [lost, truncated]) {
        const broken = session(async()=>{
          if (original === lost) rmSync(original.path)
          else truncateSync(original.path, 0)
          return acceptResponse
        })
        const readError = original === lost ? /journal d’origine indisponible/ : /Journal has no entries table/
        for (const ctx of [broken, rpc, tui]) {
          await assert.rejects(respondToDecision(ctx, {reference:original.reference, action:'confirm'}), readError)
        }
        if (original === lost) assert.equal(existsSync(original.path), false)
        else assert.equal(statSync(original.path).size, 0)
      }
    `,
      ],
      { env: { ...process.env, TEST_ROOT: root }, encoding: 'utf8', timeout: 20_000 },
    )
    expect(result.status, `${result.error ?? ''}\n${result.stderr}\n${result.stdout}`).toBe(0)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
