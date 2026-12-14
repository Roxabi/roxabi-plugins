import type { ExtensionContext } from '@oh-my-pi/pi-coding-agent'
import { describe, expect, it, vi } from 'vitest'
import { askInbox, askOperator } from './dialog.ts'
import type { Decision, StoredDecision } from './types.ts'

const decision: Decision = {
  invariant: 'Les revues restent fiables',
  assumption: 'Une correction suffit',
  choice: 'redesign',
  plan: 'Séparer la décision de la validation',
  brief: {
    goal: 'Fiabiliser les revues',
    risk: 'Une erreur atteint les utilisateurs',
    likelihood: 'medium',
    basis: 'Des erreurs similaires ont été observées',
    cause: 'suspected',
    evidence: 'La validation intervient trop tôt',
    level: 'Séparer les responsabilités',
    check: 'Vérifier une revue complète',
  },
  impact: { kind: 'technical', criterion: 'Fiabilité', before: 'Avant', after: 'Après', why: 'Cause et conséquence' },
  unblocks: 'PR #43',
}
const proposal = { pr: 42, tier: 'M', blocks: 3, limit: 2, decision }
const legacy: StoredDecision = {
  invariant: 'Ancienne exigence',
  assumption: 'Ancienne hypothèse',
  choice: 'split',
  plan: 'Ancien plan',
  changesScope: true,
}

function context(formDialog?: unknown, hasUI = true): ExtensionContext {
  return { hasUI, ui: { formDialog } } as unknown as ExtensionContext
}

describe('review decision forms', () => {
  it('presents the stalled review and structured recommendation without a default', async () => {
    const formDialog = vi.fn(async () => ({ data: { action: 'confirm' } }))
    const signal = new AbortController().signal
    expect(await askOperator(context(formDialog), proposal, signal)).toBe('confirm')
    expect(formDialog).toHaveBeenCalledOnce()
    const [html, options] = formDialog.mock.calls[0] as unknown as [string, { signal: AbortSignal }]
    expect(options.signal).toBe(signal)
    for (const value of [
      'PR #42',
      'Fiabiliser les revues',
      'Seuil dépassé',
      '3 blocages ; seuil 2',
      'Une erreur atteint les utilisateurs',
      'moyenne',
      'Des erreurs similaires ont été observées',
      'suspectée',
      'La validation intervient trop tôt',
      'Séparer les responsabilités',
      'Vérifier une revue complète',
      decision.invariant,
      decision.assumption,
      decision.plan,
      'Correction technique à mandat constant',
      'Fiabilité',
      'Avant',
      'Après',
      'Cause et conséquence',
      'PR #43',
    ]) {
      expect(html).toContain(value)
    }
    expect(html).toContain('name="action"')
    expect(html).not.toContain('value="keep"')
    expect(html).not.toMatch(/\bchecked\b/)
  })

  it('allows keeping the original mandate only for a mandate change, including legacy records', async () => {
    const formDialog = vi.fn(async () => ({ data: { action: 'keep' } }))
    const changed: Decision = { ...decision, impact: { ...decision.impact, kind: 'scope' } }
    expect(await askOperator(context(formDialog), { ...proposal, decision: changed })).toBe('keep')
    const html = (formDialog.mock.calls[0] as unknown as [string])[0]
    expect(html).toContain('Changement de périmètre')
    expect(html).not.toContain('Risque supplémentaire')
    expect(html).toContain('value="keep"')
    expect(html).toContain('Garder les exigences initiales')
    expect(html).toContain('Accepter ce changement de mandat')
    expect(html).not.toContain('Autoriser une correction de plus')
    expect(await askOperator(context(formDialog), { ...proposal, decision: legacy })).toBe('keep')
    expect(await askOperator(context(formDialog), proposal)).toBeUndefined()
    expect(
      await askOperator(context(formDialog), { ...proposal, decision: { ...legacy, changesScope: false } }),
    ).toBeUndefined()
  })

  it('escapes all dynamic HTML and preserves the complete plan', async () => {
    const formDialog = vi.fn(async () => ({ data: { action: 'stop' } }))
    const plan = `Début <script> & "'\u001b${'x'.repeat(5000)} fin`
    await askOperator(context(formDialog), {
      ...proposal,
      tier: '<M>\u0000',
      tree: '<tree>',
      sha: 'a&b',
      stream: '<stream>\u001b',
      findings: [{ surface: '<surface>', mechanism: '<mechanism>', invariant: '<finding>' }],
      decision: {
        ...decision,
        invariant: '<b>\u007f',
        assumption: 'a&b',
        plan,
        brief: {
          ...decision.brief,
          goal: '<goal>',
          risk: '<risk>',
          basis: '<basis>',
          evidence: '<evidence>',
          level: '<level>',
          check: '<check>',
        },
        impact: { ...decision.impact, criterion: '<criterion>', before: '<before>', after: '<after>', why: '<why>' },
        unblocks: '<dependency>',
      },
    })
    const html = (formDialog.mock.calls[0] as unknown as [string])[0]
    for (const escaped of [
      '&lt;M&gt;',
      '&lt;tree&gt;',
      '&lt;stream&gt;',
      '&lt;goal&gt;',
      '&lt;risk&gt;',
      '&lt;basis&gt;',
      '&lt;evidence&gt;',
      '&lt;level&gt;',
      '&lt;check&gt;',
      'a&amp;b',
      '&lt;b&gt;',
      '&lt;criterion&gt;',
      '&lt;before&gt;',
      '&lt;after&gt;',
      '&lt;why&gt;',
      '&lt;dependency&gt;',
    ])
      expect(html).toContain(escaped)
    expect(html).toContain(`Début &lt;script&gt; &amp; &quot;&#39; ${'x'.repeat(5000)} fin`)
    expect(html.replaceAll('\n', '')).not.toMatch(/\p{Cc}/u)
  })

  it('submits one optional field per item and preserves unanswered positions', async () => {
    const formDialog = vi.fn(async () => ({
      data: { action0: 'confirm', action2: 'keep', action3: 'keep', action4: 'stop' },
    }))
    const at = Date.now() - 3000
    const proposals = [
      { ...proposal, tree: '/work/repo', sha: 'abc123', review: 5, at, authority: 'coordinator' as const },
      proposal,
      { ...proposal, decision: legacy },
      proposal,
      proposal,
    ]
    expect(await askInbox(context(formDialog), proposals)).toEqual(['confirm', undefined, 'keep', undefined, 'stop'])
    expect(formDialog).toHaveBeenCalledOnce()
    const html = (formDialog.mock.calls[0] as unknown as [string])[0]
    expect(html.match(/<form>/g)).toHaveLength(1)
    for (const value of [
      'name="action0"',
      'name="action1"',
      'name="action2"',
      '/work/repo',
      'abc123',
      'Revue : 5',
      'déléguée à l’orchestrateur',
      'En attente depuis',
      'Ancienne exigence',
    ])
      expect(html).toContain(value)
    expect(html).not.toMatch(/\b(?:checked|required)\b/)
  })

  it('puts all context in the native field question without repeating it', async () => {
    const formDialog = vi.fn(async () => ({ data: {} }))
    await askOperator(context(formDialog), {
      ...proposal,
      stream: 'review-key',
      tree: '/work/repo',
      sha: 'abc123',
      review: 5,
      decisionId: 7,
      at: Date.now(),
    })
    const html = (formDialog.mock.calls[0] as unknown as [string])[0]
    const before = html.split('<legend>')[1].split('</legend>')[0]
    for (const value of [
      decision.brief.goal,
      decision.impact.before,
      decision.impact.after,
      decision.brief.risk,
      decision.brief.basis,
      decision.brief.evidence,
      decision.plan,
      decision.brief.level,
      decision.impact.why,
      decision.impact.criterion,
      decision.brief.check,
      decision.invariant,
      decision.assumption,
      decision.unblocks,
      'review-key',
      '/work/repo',
      'abc123',
      'Revue : 5',
      'Décision : 7',
      'En attente depuis',
    ])
      expect(before).toContain(value)
    expect(before).toContain('<br>')
    expect(html.match(/Fiabiliser les revues/g)).toHaveLength(1)
    expect(html.indexOf('value="pending"')).toBeLessThan(html.indexOf('value="confirm"'))
  })

  it('explains legacy uncertainty and preserves the actual stream and blocked finding', async () => {
    const formDialog = vi.fn(async () => ({ data: {} }))
    await askOperator(context(formDialog), {
      ...proposal,
      stream: 'review-stream',
      decision: legacy,
      findings: [
        { surface: 'Paiement <script>', mechanism: 'Validation absente & inconnue', invariant: 'Ancienne exigence' },
      ],
    })
    const html = (formDialog.mock.calls[0] as unknown as [string])[0]
    for (const value of [
      'review-stream',
      'Paiement &lt;script&gt;',
      'Validation absente &amp; inconnue',
      'Probabilité :</strong> inconnue',
      'Cause :</strong> inconnue',
      'Risque :</strong> non renseigné',
      'Le mandat proposé change',
    ])
      expect(html).toContain(value)
    expect(html.match(/Ancienne exigence/g)).toHaveLength(1)
  })

  it('distinguishes delegated, strict and unknown decisions without inventing evidence', async () => {
    const formDialog = vi.fn(async () => ({ data: {} }))
    const unknown: Decision = {
      ...decision,
      brief: {
        ...decision.brief,
        likelihood: 'unknown',
        cause: 'unknown',
        basis: 'Aucune estimation',
        evidence: 'Aucun élément',
      },
    }
    await askInbox(context(formDialog), [
      { ...proposal, budget: 'bounded', authority: 'coordinator', decision: unknown },
      { ...proposal, budget: 'strict', authority: 'operator' },
      { ...proposal, blocks: 2, authority: 'operator' },
    ])
    const html = (formDialog.mock.calls[0] as unknown as [string])[0]
    for (const value of [
      'Dernière prolongation technique bornée',
      'déléguée à l’orchestrateur',
      'Budget strict épuisé',
      'Seuil atteint',
      '2 blocages ; seuil 2',
      'Décider sans approuver ni fusionner la PR',
      'Probabilité :</strong> inconnue',
      'Cause :</strong> inconnue',
      'Aucune estimation',
      'Aucun élément',
      'Autoriser une correction de plus',
    ])
      expect(html).toContain(value)
  })

  it('treats the neutral first option as unanswered for both forms', async () => {
    const formDialog = vi.fn(async () => ({ data: { action: 'pending', action0: 'pending', action1: 'confirm' } }))
    expect(await askOperator(context(formDialog), proposal)).toBeUndefined()
    expect(await askInbox(context(formDialog), [proposal, proposal])).toEqual([undefined, 'confirm'])
    const html = (formDialog.mock.calls[1] as unknown as [string])[0]
    for (const name of ['action0', 'action1']) {
      const first = html.match(new RegExp(`<input type="radio" name="${name}" value="([^"]+)">`))
      expect(first?.[1]).toBe('pending')
    }
    expect(html).toContain('Laisser en attente')
    const legends = [...html.matchAll(/<legend>([\s\S]*?)<\/legend>/g)].map((match) => match[1])
    expect(legends).toHaveLength(2)
    for (const legend of legends) {
      expect(legend).toContain('PR #42')
      expect(legend).toContain(decision.brief.goal)
      expect(legend).toContain(decision.brief.risk)
      expect(legend).toContain(decision.assumption)
    }
  })

  it('does not open forms without UI, on abort, or for an empty inbox', async () => {
    const formDialog = vi.fn()
    const controller = new AbortController()
    controller.abort()
    expect(await askOperator(context(formDialog, false), proposal)).toBeUndefined()
    expect(await askOperator(context(), proposal)).toBeUndefined()
    expect(await askOperator(context(formDialog), proposal, controller.signal)).toBeUndefined()
    expect(await askInbox(context(formDialog), [proposal, proposal], controller.signal)).toEqual([undefined, undefined])
    expect(await askInbox(context(formDialog), [])).toEqual([])
    expect(formDialog).not.toHaveBeenCalled()
  })

  it.each([
    undefined,
    { data: { action: 'confirm', action0: 'confirm' }, timedOut: true },
    { data: {} },
    { data: { action: 'other', action0: 'other' } },
    { data: { action: ['confirm'], action0: ['confirm'] } },
  ])('ignores cancellation, timeout or invalid answers %#', async (response) => {
    const ctx = context(vi.fn(async () => response))
    expect(await askOperator(ctx, proposal)).toBeUndefined()
    expect(await askInbox(ctx, [proposal])).toEqual([undefined])
  })

  it('ignores answers after abort and treats abort rejection as cancellation without hiding unrelated errors', async () => {
    const controller = new AbortController()
    const formDialog = vi.fn(async () => {
      controller.abort()
      return { data: { action: 'confirm', action0: 'confirm' } }
    })
    expect(await askInbox(context(formDialog), [proposal], controller.signal)).toEqual([undefined])
    const aborted = Object.assign(new Error('cancelled'), { name: 'AbortError' })
    expect(await askOperator(context(vi.fn(async () => Promise.reject(aborted))), proposal)).toBeUndefined()
    const failure = new Error('dialog failed')
    await expect(askOperator(context(vi.fn(async () => Promise.reject(failure))), proposal)).rejects.toBe(failure)
  })
})
