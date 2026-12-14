import type { ExtensionContext } from '@oh-my-pi/pi-coding-agent'
import { describe, expect, it, vi } from 'vitest'
import { type Proposal, askInbox as presentInbox, askOperator as presentOperator, type Row } from './dialog.ts'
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

function askOperator(ctx: ExtensionContext, item: Proposal, signal?: AbortSignal) {
  return presentOperator(ctx, item, () => [item], signal)
}

function askInbox(ctx: ExtensionContext, items: Proposal[], signal?: AbortSignal) {
  return presentInbox(ctx, items, items, () => items, signal)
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

// Form relays receive the context of each named choice group with the group itself.
function question(html: string) {
  const caption = html.match(/<p>([\s\S]*?)<\/p>\s*<label>/)?.[1]
  expect(caption).toBeDefined()
  return caption ?? ''
}

const pick = vi.hoisted(() => vi.fn())
vi.mock('./terminal.ts', () => ({ chooseInTerminal: pick }))

describe('terminal review decisions', () => {
  function terminal(...choices: (string | undefined | (() => string))[]) {
    const pages: { text: string; actions: string[]; rows: Row[]; labels: string[] }[] = []
    const ctx = { ...context(), mode: 'tui' as const }
    ctx.ui.notify = vi.fn()
    pick.mockImplementation((_, title: string, rows: Row[], options: [string, string][]) => {
      const text = rows.flatMap((row) => (typeof row === 'string' ? [row] : 'heading' in row ? [row.heading] : row))
      pages.push({
        text: [title, ...text].join(' '),
        actions: options.map(([key]) => key),
        rows,
        labels: options.map(([, label]) => label),
      })
      const choice = choices.shift()
      return typeof choice === 'function' ? choice() : choice
    })
    return { ctx, pages }
  }

  it('shows recommendation, cost and context together with an explicit, neutral-first choice', async () => {
    const { ctx, pages } = terminal('confirm')
    expect(await askOperator(ctx, proposal)).toEqual({ action: 'confirm' })
    const card = pages[0]
    for (const value of [
      'PR #42',
      'Décision 7',
      decision.brief.goal,
      decision.impact.before,
      decision.brief.risk,
      decision.brief.recommendation,
      decision.brief.tradeoff,
      'Budget strict épuisé',
    ])
      expect(card.text).toContain(value)
    expect(card.text).not.toContain(decision.brief.evidence)
    expect(card.actions).toEqual(['pending', 'confirm', 'revise', 'stop', 'details'])
  })

  it('requires the full identified original for every colliding or legacy PR, even for revision', async () => {
    const old = { ...proposal, pr: 44, decision: { ...legacy, plan: `${'Plan '.repeat(120)}fin` } }
    const items = [old, proposal, { ...change, pr: 42, tree: '/another/repo' }]
    const forged = terminal('confirm', 'revise', 'keep')
    expect(await askInbox(forged.ctx, items)).toEqual([undefined, undefined, undefined])
    const { ctx, pages } = terminal('details', 'confirm', 'details', 'stop', 'details', 'keep')
    expect(await askInbox(ctx, items)).toEqual([{ action: 'confirm' }, { action: 'stop' }, { action: 'keep' }])
    expect(pages[0].text).toContain(old.decision.plan)
    for (const [i, p] of items.entries()) {
      const preview = pages[i * 2]
      expect(preview.actions).toEqual(['pending', 'details'])
      if (p.pr === 42) expect(preview.text).toContain(p.tree)
      const current = pages[i * 2 + 1]
      expect(current.actions).toContain('confirm')
      for (const value of [p.decision.plan, p.decision.invariant, p.tree, p.sha, 'Décision 7'])
        expect(current.text).toContain(value)
      if ('impact' in p.decision) expect(current.text).toContain(p.decision.impact.criterion)
    }
  })

  it.each(['pending', 'keep', 'OUI', 'confirm\nstop', undefined])('ignores a non-vote: %s', async (value) => {
    expect(await askOperator(terminal(value).ctx, proposal)).toBeUndefined()
    expect(await askOperator(terminal('details', value).ctx, proposal)).toBeUndefined()
  })

  it('returns twice without deciding and keeps the dossier sections and explicit options', async () => {
    const { ctx, pages } = terminal('details', 'back', 'details', 'back', 'stop')
    expect(await askOperator(ctx, proposal)).toEqual({ action: 'stop' })
    expect(pages).toHaveLength(5)
    expect(pages.map((page) => page.actions.at(-1))).toEqual(['details', 'back', 'details', 'back', 'details'])
    expect(pages[1].labels.at(-1)).toBe('Retour au résumé')
    expect(pages.every((page) => page.actions[0] === 'pending')).toBe(true)
    expect(pages[1].rows.filter((row) => typeof row === 'object' && 'heading' in row)).toEqual([
      { heading: 'Décision' },
      { heading: 'Risques' },
      { heading: 'Diagnostic technique' },
      { heading: 'Traçabilité' },
    ])
    for (const value of [
      proposal.tree,
      decision.plan,
      decision.brief.evidence,
      decision.impact.why,
      decision.brief.check,
    ])
      expect(pages[1].text).toContain(value)
  })

  it('rechecks a collision on return and requires the dossier before deciding', async () => {
    let queue = [proposal]
    const { ctx, pages } = terminal(
      'details',
      () => {
        queue = [proposal, { ...proposal, tree: '/another/repo' }]
        return 'back'
      },
      'confirm',
    )
    expect(await presentOperator(ctx, proposal, () => queue)).toBeUndefined()
    expect(pages[2].actions).toEqual(['pending', 'details'])
    expect(pages[2].text).toContain('Numéro de PR partagé')

    const second = terminal('details', 'back', 'details', 'confirm')
    let reads = 0
    expect(await presentOperator(second.ctx, proposal, () => (++reads === 1 ? [proposal] : queue))).toEqual({
      action: 'confirm',
    })
    expect(second.pages[2].actions).toEqual(['pending', 'details'])
  })

  it('still requires the full dossier after returning to a legacy summary', async () => {
    const item = { ...proposal, decision: legacy }
    const { ctx, pages } = terminal('details', 'back', 'confirm')
    expect(await askOperator(ctx, item)).toBeUndefined()
    expect(pages[2].actions).toEqual(['pending', 'details'])
    expect(pages[1].text).toContain(legacy.plan)
  })

  it('keeps earlier explicit choices when Escape follows a return', async () => {
    const items = [proposal, change]
    const { ctx, pages } = terminal('confirm', 'details', 'back', undefined)
    expect(await askInbox(ctx, items)).toEqual([{ action: 'confirm' }, undefined])
    expect(pages).toHaveLength(4)
  })

  it('opens a separate feedback form only on an explicit request to revise', async () => {
    const { ctx } = terminal('details', 'revise')
    ctx.ui.formDialog = async (html) => {
      expect(html).toContain('Décision 7')
      expect(html).toContain('name="feedback"')
      expect(html).not.toContain('value="confirm"')
      return { data: { feedback: '  Préserver la version locale. ' } }
    }
    expect(await askOperator(ctx, proposal)).toEqual({ action: 'keep', feedback: 'Préserver la version locale.' })
  })

  it('checks later terminal cards against arrivals during the first prompt', async () => {
    const items = [proposal, change]
    let queue = items
    const { ctx, pages } = terminal(() => {
      queue = [...items, { ...change, tree: '/another/repo' }]
      return 'confirm'
    }, 'confirm')
    expect(await presentInbox(ctx, items, items, () => queue)).toEqual([{ action: 'confirm' }, undefined])
    expect(pages[1].text).toContain('Numéro de PR partagé')
    expect(pages[1].actions).toEqual(['pending', 'details'])
  })

  it('keeps explicit earlier votes on Escape but discards a batch on abort', async () => {
    const { ctx, pages } = terminal('confirm', 'details', undefined, 'stop')
    const items = [proposal, change, { ...proposal, pr: 44 }]
    expect(await askInbox(ctx, items)).toEqual([{ action: 'confirm' }, undefined, undefined])
    expect(pages).toHaveLength(3)
    const controller = new AbortController()
    const aborted = terminal('confirm', 'details', () => {
      controller.abort()
      return 'keep'
    })
    expect(await askInbox(aborted.ctx, items, controller.signal)).toEqual([undefined, undefined, undefined])
  })
})

describe('review decision forms', () => {
  it('shows escaped dossier headings without terminal navigation', async () => {
    const item = { ...proposal, tree: '/work/<repo>' }
    const { ctx, forms } = dialogs({ data: { action: 'details' } }, { data: { detail0: 'pending' } })
    expect(await askOperator(ctx, item)).toBeUndefined()
    const html = forms[1]
    for (const heading of ['Décision', 'Risques', 'Diagnostic technique', 'Traçabilité'])
      expect(html).toContain(`<strong>${heading}</strong>`)
    expect(html).toContain('/work/&lt;repo&gt;')
    expect(html).not.toContain('value="back"')
  })

  it('synthesizes an older brief from complete recorded fields without changing the proposal', async () => {
    const { severity: _, recommendation: _r, tradeoff: _t, ...brief } = decision.brief
    const goal = `Retrouver ${'la dernière sauvegarde de '.repeat(5)}son travail.`
    const risk = `Perdre ${'les dernières modifications de '.repeat(4)}la veille.`
    const before = `Après la fermeture, ${'la dernière modification du texte '.repeat(5)}disparaît.`
    const after = 'Le brouillon réapparaît intégralement, sans intervention.'
    const item = {
      ...proposal,
      decision: { ...decision, brief: { ...brief, goal, risk }, impact: { ...decision.impact, before, after } },
    }
    const original = structuredClone(item)
    const { ctx, forms } = dialogs(
      { data: { action: 'details' } },
      { data: { detail0: 'revise' } },
      { data: { feedback: 'Revoir la durée.' } },
    )
    expect(await askOperator(ctx, item)).toEqual({ action: 'keep', feedback: 'Revoir la durée.' })
    const preview = question(forms[0])
    for (const value of [goal, risk, before, after, 'Recommandation', 'Gravité : inconnue'])
      expect(preview).toContain(value)
    expect(preview).not.toContain('…')
    expect(forms[0]).not.toContain('value="revise"')
    expect(forms[1]).toContain(decision.plan)
    expect(item).toEqual(original)
  })

  it.each([
    undefined,
    { data: {} },
    { data: { feedback: '  ' } },
    { data: { feedback: 'a'.repeat(601) } },
    { data: { feedback: 'x' }, timedOut: true },
  ])('does not apply an empty, cancelled or invalid revision request %#', async (response) => {
    const { ctx } = dialogs({ data: { action: 'revise' } }, response)
    ctx.ui.notify = vi.fn()
    expect(await askOperator(ctx, proposal)).toBeUndefined()
  })
  it('rechecks shortcuts after a different dossier but preserves that fully identified answer', async () => {
    const items = [proposal, change]
    let queue = items
    const ctx = context(async (html: string) => {
      if (!html.includes('Dossier complet')) return { data: { action0: 'confirm', action1: 'details' } }
      queue = [...items, { ...proposal, tree: '/another/repo' }, { ...change, tree: '/third/repo' }]
      return { data: { detail1: 'keep' } }
    })
    ctx.ui.notify = vi.fn()
    expect(await presentInbox(ctx, items, items, () => queue)).toEqual([undefined, { action: 'keep' }])
  })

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
    expect(await askOperator(ctx, item)).toEqual({ action: 'confirm' })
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

  it('distinguishes design likelihood from user exposure and reserves the reasoning for the dossier', async () => {
    const designReview = {
      likelihood: 'high' as const,
      basis: 'Chaque onglet possède une copie concurrente du même texte.',
      failedApproach: 'Retarder la sauvegarde ne désigne pas de propriétaire.',
    }
    const { ctx, forms } = dialogs({ data: { action: 'details' } }, { data: { detail0: 'pending' } })
    const item = { ...proposal, decision: { ...decision, designReview } }
    expect(await askOperator(ctx, item)).toBeUndefined()
    const card = question(forms[0])
    expect(card).toContain('Probabilité : moyenne')
    expect(card).toContain('Probabilité d’un défaut de conception')
    expect(card).toContain('élevée')
    for (const value of [designReview.basis, designReview.failedApproach]) {
      expect(card).not.toContain(value)
      expect(question(forms[1])).toContain(value)
    }
  })

  it('shows the complete dossier on request, including all evidence, references and the exact change', async () => {
    const { ctx, forms } = dialogs({ data: { action: 'details' } }, { data: { detail0: 'keep' } })
    expect(await askOperator(ctx, change)).toEqual({ action: 'keep' })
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
    ).toEqual({ action: 'stop' })
    for (const form of forms) {
      const rendered = form.replaceAll('\n', '')
      expect(rendered).not.toMatch(/\p{Cc}/u)
      for (const literal of ['<script>', '<surface>', '<mechanism>']) expect(rendered).not.toContain(literal)
    }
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
    expect(await askInbox(opened.ctx, items)).toEqual([{ action: 'confirm' }, { action: 'keep' }])
    for (const value of [legacy.plan, legacy.invariant, old.plan, old.brief.risk])
      expect(opened.forms[1]).toContain(value)
    const duplicate = dialogs({ data: { action0: 'confirm', action1: 'details' } }, { data: { detail1: 'stop' } })
    expect(await askInbox(duplicate.ctx, [proposal, { ...proposal, tree: '/another/repo' }])).toEqual([
      undefined,
      { action: 'stop' },
    ])
    expect(duplicate.forms[0]).toContain('/work/repo')
    expect(duplicate.forms[0]).toContain('/another/repo')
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
    ).toEqual([undefined, { action: 'keep' }, { action: 'confirm' }, undefined])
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
