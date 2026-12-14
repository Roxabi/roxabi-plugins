import type { ExtensionContext } from '@oh-my-pi/pi-coding-agent'
import { describe, expect, it, vi } from 'vitest'
import { askInbox, askOperator, type Proposal } from './dialog.ts'
import type { Decision, StoredDecision } from './types.ts'

const decision: Decision = {
  invariant: 'Le brouillon survit au rechargement',
  assumption: 'Le panneau reste ouvert',
  choice: 'redesign',
  plan: 'Déplacer la propriété du brouillon hors du panneau',
  brief: {
    goal: 'Reprendre sa rédaction après un rechargement',
    risk: 'Les auteurs perdent leur travail',
    severity: 'high',
    recommendation: 'Enregistrer la saisie à chaque modification',
    tradeoff: 'Le texte reste sur cet appareil jusqu’à sa suppression',
    likelihood: 'medium',
    basis: 'Des pertes similaires ont été observées',
    cause: 'suspected',
    evidence: 'La vue parente est recréée',
    level: 'Stockage du brouillon',
    check: 'Recharger deux fois et retrouver le texte saisi',
  },
  impact: {
    kind: 'technical',
    criterion: 'Brouillon persistant',
    before: 'Le texte disparaît',
    after: 'Le texte reste',
    why: 'La durée de vie du panneau est trop courte',
  },
  unblocks: 'Publication',
}
const proposal: Proposal = {
  pr: 42,
  tier: 'M',
  blocks: 5,
  limit: 2,
  decision,
  tree: '/work/repo',
  review: 5,
  decisionId: 7,
  sha: 'a'.repeat(40),
  budget: 'strict',
  authority: 'operator',
  stream: 'editor',
  at: 1,
}
const change: Proposal = {
  ...proposal,
  pr: 43,
  decision: { ...decision, impact: { ...decision.impact, kind: 'scope' } },
}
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

function dialogs(...responses: unknown[]) {
  const forms: string[] = []
  const ctx = context(async (html: string) => {
    forms.push(html)
    return responses.shift()
  })
  return { ctx, forms }
}

// Only non-terminal hosts use HTML; a guest sees the last text block before the choices.
function question(html: string) {
  const caption = html.match(/<p>([\s\S]*?)<\/p>\s*<label>/)?.[1]
  expect(caption).toBeDefined()
  return caption ?? ''
}

describe('terminal review decisions', () => {
  function terminal(
    select: (title: string, choices: string[], options: { signal?: AbortSignal }) => Promise<string | undefined>,
    editor: (title: string, prefill: string, options: { signal?: AbortSignal }) => Promise<string | undefined> = vi.fn(
      async () => undefined,
    ),
  ) {
    const formDialog = vi.fn()
    const ctx = {
      hasUI: true,
      mode: 'tui',
      ui: { select, editor, formDialog, notify: vi.fn() },
    } as unknown as ExtensionContext
    return { ctx, editor, formDialog }
  }

  it('presents a readable decision card with neutral choices and no HTML fallback', async () => {
    const controller = new AbortController()
    const select = vi.fn(
      async (_title: string, _choices: string[], _options: { signal?: AbortSignal }) =>
        'Autoriser une correction de plus',
    )
    const { ctx, formDialog } = terminal(select)
    expect(await askOperator(ctx, proposal, controller.signal)).toBe('confirm')
    expect(select).toHaveBeenCalledOnce()
    const [title, options, config] = select.mock.calls[0]
    const [heading, ...summary] = title.split('\n')
    expect(heading).toContain('PR #42')
    expect(heading).toContain('Décision 7')
    expect(heading.length).toBeLessThan(120)
    expect(summary.length).toBeGreaterThan(0)
    for (const value of [
      decision.brief.goal,
      decision.brief.recommendation,
      decision.brief.risk,
      decision.brief.tradeoff,
      'Budget strict épuisé',
    ])
      expect(summary.join('\n')).toContain(value)
    expect(options[0]).toBe('Laisser en attente')
    expect(options).toContain('Voir le dossier complet et décider')
    expect(options).toContain('Autoriser une correction de plus')
    expect(options).toContain('Arrêter sans approuver')
    expect(config.signal).toBe(controller.signal)
    expect(formDialog).not.toHaveBeenCalled()
  })

  it('opens the complete plain dossier before a separate neutral confirmation', async () => {
    const controller = new AbortController()
    const select = vi
      .fn()
      .mockResolvedValueOnce('Voir le dossier complet et décider')
      .mockResolvedValueOnce('Garder les exigences initiales et revoir le plan')
    const editor = vi.fn(async (_title: string, prefill: string, _options: { signal?: AbortSignal }) => prefill)
    const { ctx, formDialog } = terminal(select, editor)
    expect(await askOperator(ctx, change, controller.signal)).toBe('keep')
    expect(editor).toHaveBeenCalledOnce()
    const [, prefill, config] = editor.mock.calls[0]
    for (const value of [decision.plan, decision.invariant, decision.impact.criterion, proposal.sha, proposal.tree])
      expect(prefill).toContain(value)
    expect(prefill).not.toMatch(/<\/?(?:strong|br|form|label)\b/i)
    expect(config.signal).toBe(controller.signal)
    expect(select).toHaveBeenCalledTimes(2)
    const choices = select.mock.calls[1][1] as string[]
    expect(choices[0]).toBe('Laisser en attente')
    expect(choices).toContain('Accepter ce changement de mandat')
    expect(choices).toContain('Garder les exigences initiales et revoir le plan')
    expect(choices).toContain('Arrêter sans approuver')
    expect(formDialog).not.toHaveBeenCalled()
  })

  it.each(['cancelled', 'modified'])('never treats a %s dossier as a vote', async (result) => {
    const select = vi.fn().mockResolvedValue('Voir le dossier complet et décider')
    const editor = vi.fn(async (_title: string, prefill: string) =>
      result === 'cancelled' ? undefined : `${prefill} modified`,
    )
    const { ctx, formDialog } = terminal(select, editor)
    expect(await askOperator(ctx, proposal)).toBeUndefined()
    expect(select).toHaveBeenCalledOnce()
    expect(formDialog).not.toHaveBeenCalled()
  })

  it('rejects forged direct decisions for old and colliding PR previews', async () => {
    const select = vi.fn(async (_title: string, choices: string[]) => {
      expect(choices[0]).toBe('Laisser en attente')
      expect(choices).toContain('Voir le dossier complet et décider')
      expect(choices).not.toContain('Autoriser une correction de plus')
      expect(choices).not.toContain('Arrêter sans approuver')
      return 'Autoriser une correction de plus'
    })
    const { ctx, formDialog } = terminal(select)
    const old = { ...proposal, pr: 44, decision: legacy }
    expect(await askInbox(ctx, [old, proposal, { ...proposal, tree: '/another/repo' }])).toEqual([
      undefined,
      undefined,
      undefined,
    ])
    expect(select).toHaveBeenCalledTimes(3)
    expect(formDialog).not.toHaveBeenCalled()
  })

  it('walks a mixed inbox in order and keeps earlier votes when Escape cancels the rest', async () => {
    const select = vi
      .fn()
      .mockResolvedValueOnce('Autoriser une correction de plus')
      .mockResolvedValueOnce('Voir le dossier complet et décider')
      .mockResolvedValueOnce('Garder les exigences initiales et revoir le plan')
      .mockResolvedValueOnce(undefined)
    const editor = vi.fn(async (_title: string, prefill: string) => prefill)
    const { ctx, formDialog } = terminal(select, editor)
    expect(await askInbox(ctx, [proposal, change, { ...proposal, pr: 44 }, { ...proposal, pr: 45 }])).toEqual([
      'confirm',
      'keep',
      undefined,
      undefined,
    ])
    expect(select).toHaveBeenCalledTimes(4)
    expect(select.mock.calls[0][0]).toContain('PR #42')
    expect(select.mock.calls[1][0]).toContain('PR #43')
    expect(select.mock.calls[3][0]).toContain('PR #44')
    expect(formDialog).not.toHaveBeenCalled()
  })

  it('drops earlier votes when the signal aborts during a later dossier', async () => {
    const controller = new AbortController()
    const select = vi
      .fn()
      .mockResolvedValueOnce('Autoriser une correction de plus')
      .mockResolvedValueOnce('Voir le dossier complet et décider')
    const editor = vi.fn(async (_title: string, prefill: string) => {
      controller.abort()
      return prefill
    })
    const { ctx, formDialog } = terminal(select, editor)
    expect(await askInbox(ctx, [proposal, change, { ...proposal, pr: 44 }], controller.signal)).toEqual([
      undefined,
      undefined,
      undefined,
    ])
    expect(select).toHaveBeenCalledTimes(2)
    expect(formDialog).not.toHaveBeenCalled()
  })
})

describe('review decision forms', () => {
  it('keeps long technical data out of the first screen without hiding the risk or cost', async () => {
    const { ctx, forms } = dialogs({ data: { action: 'confirm' } })
    const long = 'Un diagnostic technique. '.repeat(24)
    const item = {
      ...proposal,
      decision: {
        ...decision,
        plan: long,
        assumption: long,
        invariant: long,
        brief: { ...decision.brief, evidence: long, check: long, basis: long },
        impact: { ...decision.impact, why: long, criterion: long },
      },
    }
    expect(await askOperator(ctx, item)).toBe('confirm')
    expect(forms).toHaveLength(1)
    const html = forms[0]
    const card = question(html)
    expect(card.length).toBeLessThan(950)
    for (const value of [
      'PR #42',
      'Décision 7',
      decision.brief.goal,
      decision.impact.before,
      decision.brief.risk,
      'Gravité : élevée',
      'Probabilité : moyenne',
      'Cause : suspectée',
      decision.brief.level,
      decision.brief.recommendation,
      decision.brief.tradeoff,
      'Budget strict épuisé',
      '5 blocages, seuil 2',
    ])
      expect(card).toContain(value)
    for (const value of [long, '/work/repo', proposal.sha, decision.unblocks]) expect(card).not.toContain(value)
    expect(html).not.toContain('value="keep"')
    expect(html).toContain('Autoriser une correction de plus')
    expect(html).not.toMatch(/\b(?:checked|required)\b/)
    expect(html.match(/type="radio" name="action" value="([^"]+)"/)?.[1]).toBe('pending')
  })

  it('shows the complete dossier on request, including all evidence, references and the exact change', async () => {
    const { ctx, forms } = dialogs({ data: { action: 'details' } }, { data: { detail0: 'keep' } })
    expect(await askOperator(ctx, change)).toBe('keep')
    expect(forms).toHaveLength(2)
    expect(question(forms[0])).toContain('Changement de périmètre')
    expect(forms[0]).not.toContain('Budget strict épuisé')
    expect(forms[0]).toContain('Accepter ce changement de mandat')
    const full = question(forms[1])
    for (const value of [
      decision.plan,
      decision.assumption,
      decision.invariant,
      decision.brief.basis,
      decision.brief.evidence,
      decision.brief.check,
      decision.brief.tradeoff,
      decision.impact.criterion,
      decision.impact.after,
      decision.impact.why,
      decision.unblocks,
      'Revue :',
      'Décision 7',
      'editor',
      '/work/repo',
      proposal.sha,
      'En attente depuis',
      'ne valide ni ne fusionne',
    ])
      expect(full).toContain(value)
    expect(forms[1]).toContain('Garder les exigences initiales')
    expect(forms[1].match(/name="detail0" value="([^"]+)"/)?.[1]).toBe('pending')
  })

  it('escapes every layer including old unbounded plans and control characters', async () => {
    const plan = `Début <script> & "'\u001b${'x'.repeat(5000)} fin`
    const { ctx, forms } = dialogs({ data: { action: 'details' } }, { data: { detail0: 'stop' } })
    expect(
      await askOperator(ctx, {
        ...proposal,
        tree: '<tree>',
        tier: '<M>\u0000',
        stream: '<stream>',
        sha: 'a&b',
        decision: { ...legacy, plan },
        findings: [{ surface: '<surface>', mechanism: '<mechanism>', invariant: '<finding>' }],
      }),
    ).toBe('stop')
    for (const form of forms) expect(form.replaceAll('\n', '')).not.toMatch(/\p{Cc}|<script>|<surface>|<mechanism>/u)
    for (const value of [
      '&lt;M&gt;',
      '&lt;tree&gt;',
      '&lt;stream&gt;',
      'a&amp;b',
      '&lt;surface&gt;',
      '&lt;mechanism&gt;',
      '&lt;finding&gt;',
      `Début &lt;script&gt; &amp; &quot;&#39; ${'x'.repeat(5000)} fin`,
    ])
      expect(forms[1]).toContain(value)
    const typed = dialogs({ data: { action: 'details' } }, { data: { detail0: 'pending' } })
    await askOperator(typed.ctx, {
      ...proposal,
      decision: {
        ...decision,
        brief: { ...decision.brief, goal: '<goal>', recommendation: '<input>', tradeoff: '<cost>' },
        impact: { ...decision.impact, criterion: '<criterion>' },
      },
    })
    for (const form of typed.forms)
      for (const value of ['&lt;goal&gt;', '&lt;input&gt;', '&lt;cost&gt;']) expect(form).toContain(value)
    expect(typed.forms[1]).toContain('&lt;criterion&gt;')
  })

  it('does not authorize an old or ambiguous request from a preview; reads the original without inventing fields', async () => {
    const { severity, tradeoff, recommendation, ...brief } = decision.brief
    const old = { ...decision, brief: { ...brief, risk: 'x'.repeat(600) }, plan: 'y'.repeat(600) }
    const items = [
      { ...proposal, decision: old },
      { ...change, decision: legacy },
    ]
    const forged = dialogs({ data: { action0: 'confirm', action1: 'keep' } })
    expect(await askInbox(forged.ctx, items)).toEqual([undefined, undefined])
    expect(forged.forms[0]).not.toContain('value="confirm"')
    expect(forged.forms[0]).toContain('Probabilité : inconnue')
    expect(forged.forms[0]).toContain('Cause : inconnue')
    expect(forged.forms[0]).not.toContain(`Gravité : ${severity}`)
    expect(forged.forms[0]).not.toContain(recommendation)
    expect(forged.forms[0]).not.toContain(tradeoff)
    expect(forged.forms[0]).not.toContain(old.plan)
    const opened = dialogs(
      { data: { action0: 'details', action1: 'details' } },
      { data: { detail0: 'confirm', detail1: 'keep' } },
    )
    expect(await askInbox(opened.ctx, items)).toEqual(['confirm', 'keep'])
    for (const value of [legacy.plan, legacy.invariant, old.plan, old.brief.risk])
      expect(opened.forms[1]).toContain(value)
    const duplicate = dialogs({ data: { action0: 'confirm', action1: 'details' } }, { data: { detail1: 'stop' } })
    expect(await askInbox(duplicate.ctx, [proposal, { ...proposal, tree: '/another/repo' }])).toEqual([
      undefined,
      'stop',
    ])
    expect(duplicate.forms[1]).toContain('/another/repo')
    expect(duplicate.forms[1]).not.toContain('/work/repo')
  })

  it('keeps answers tied to their own proposal when only a subset opens details', async () => {
    const { ctx, forms } = dialogs(
      { data: { action0: 'pending', action1: 'details', action2: 'confirm', action3: 'keep' } },
      { data: { detail1: 'keep', detail0: 'stop', detail2: 'stop' } },
    )
    expect(
      await askInbox(ctx, [
        proposal,
        change,
        { ...proposal, pr: 44, authority: 'coordinator', budget: 'bounded', blocks: 3 },
        { ...proposal, pr: 45, budget: 'bounded' },
      ]),
    ).toEqual([undefined, 'keep', 'confirm', undefined])
    expect(forms[0]).toContain('Orchestrateur d’origine habilité')
    expect(forms[0]).toContain('Dernière prolongation épuisée')
    expect(forms[1]).toContain('PR #43')
    expect(forms[1]).not.toContain('PR #42')
    expect(forms[1]).not.toContain('PR #44')
    expect(forms[0].match(/<form>/g)).toHaveLength(1)
    for (let i = 0; i < 4; i++)
      expect(forms[0].match(new RegExp(`name="action${i}" value="([^"]+)"`))?.[1]).toBe('pending')
  })

  it('does not open forms without UI, on abort, or for an empty inbox', async () => {
    const formDialog = vi.fn()
    const controller = new AbortController()
    controller.abort()
    expect(await askOperator(context(formDialog, false), proposal)).toBeUndefined()
    expect(await askOperator(context(), proposal)).toBeUndefined()
    expect(await askOperator(context(formDialog), proposal, controller.signal)).toBeUndefined()
    expect(await askInbox(context(formDialog), [proposal, change], controller.signal)).toEqual([undefined, undefined])
    expect(await askInbox(context(formDialog), [])).toEqual([])
    expect(formDialog).not.toHaveBeenCalled()
  })

  it.each([
    undefined,
    { data: { action: 'confirm', action0: 'confirm', detail0: 'confirm' }, timedOut: true },
    { data: {} },
    { data: { action: 'other', action0: 'other', detail0: 'other' } },
    { data: { action: ['confirm'], action0: ['confirm'], detail0: ['confirm'] } },
    { data: { action: 'pending', detail0: 'pending' } },
    { data: { action: 'keep', detail0: 'keep' } },
  ])('ignores cancellation, timeout or inapplicable answers in either view %#', async (response) => {
    expect(await askOperator(dialogs(response).ctx, proposal)).toBeUndefined()
    expect(await askInbox(dialogs(response).ctx, [proposal])).toEqual([undefined])
    expect(await askOperator(dialogs({ data: { action: 'details' } }, response).ctx, proposal)).toBeUndefined()
  })

  it('ignores all answers after abort, including during drill-down, but propagates genuine failures', async () => {
    const controller = new AbortController()
    const formDialog = vi.fn(async (html: string) => {
      if (!html.includes('Dossier complet')) return { data: { action0: 'confirm', action1: 'details' } }
      controller.abort()
      return { data: { detail1: 'confirm' } }
    })
    expect(await askInbox(context(formDialog), [proposal, change], controller.signal)).toEqual([undefined, undefined])
    const aborted = Object.assign(new Error('cancelled'), { name: 'AbortError' })
    expect(await askOperator(context(vi.fn(async () => Promise.reject(aborted))), proposal)).toBeUndefined()
    const failure = new Error('dialog failed')
    await expect(askOperator(context(vi.fn(async () => Promise.reject(failure))), proposal)).rejects.toBe(failure)
  })
})
