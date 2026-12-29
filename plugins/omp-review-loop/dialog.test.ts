import type { ExtensionContext } from '@oh-my-pi/pi-coding-agent'
import { describe, expect, it, vi } from 'vitest'
import { askInbox, askOperator, type Proposal, type Row } from './dialog.ts'
import type { chooseInTerminal } from './terminal.ts'
import type { Decision, DetailedDecision, StoredDecision } from './types.ts'

const decision: Decision = {
  kind: 'technical',
  problem: 'Le texte disparaît au rechargement',
  action: 'Déplacer la propriété du brouillon hors du panneau',
  cost: 'Le texte reste sur cet appareil jusqu’à sa suppression',
  check: 'Recharger deux fois et retrouver le texte saisi',
}
const detailed: DetailedDecision = {
  invariant: 'Le brouillon survit au rechargement',
  assumption: 'Le panneau reste ouvert',
  choice: 'remove',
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
  exitGate: true,
  findings: [{ surface: 'Rechargement', invariant: 'Brouillon conservé', mechanism: 'Vue recréée', category: 'B' }],
  decision,
  tree: '/work/repo',
  review: 5,
  decisionId: 7,
  reference: 'D007',
  sha: 'a'.repeat(40),
  budget: 'strict',
  authority: 'operator',
  stream: 'editor',
  at: 1,
}
const change: Proposal = {
  ...proposal,
  pr: 43,
  exitGate: false,
  decision: {
    ...decision,
    kind: 'scope',
    action: 'Conserver le brouillon sur un autre appareil',
    cost: 'Le texte quitte cet appareil',
  },
}
const routine: Proposal = { ...proposal, exitGate: false, blocks: 1 }
const legacy: StoredDecision = {
  invariant: 'Ancienne exigence',
  assumption: 'Ancienne hypothèse',
  choice: 'split',
  plan: 'Ancien plan',
  changesScope: true,
}

function context(formDialog?: unknown, hasUI = true): ExtensionContext {
  return { hasUI, ui: { formDialog, notify: vi.fn() } } as unknown as ExtensionContext
}

function dialogs(...responses: unknown[]) {
  const forms: string[] = []
  const ctx = context(async (html: string) => {
    forms.push(html)
    return responses.shift()
  })
  return { ctx, forms }
}

const pick = vi.hoisted(() => vi.fn())
vi.mock('./terminal.ts', () => ({ chooseInTerminal: pick }))

type Selection = { key: string; feedback?: string } | undefined
function terminal(...choices: (Selection | (() => Selection))[]) {
  const pages: { text: string; title: string; evidence?: string; actions: string[]; draft?: string }[] = []
  const ctx = { ...context(), mode: 'tui' as const }
  const text = (title: string, rows: readonly Row[]) => {
    const body = rows.flatMap((row) => (typeof row === 'string' ? [row] : 'heading' in row ? [row.heading] : row))
    return [title, ...body].join(' ')
  }
  pick.mockImplementation((...args: Parameters<typeof chooseInTerminal>) => {
    const [, title, rows, options, , draft, , details] = args
    pages.push({
      text: text(title, rows),
      title,
      evidence: details && text(...details),
      actions: options.map(([key]) => key),
      draft,
    })
    const choice = choices.shift()
    return typeof choice === 'function' ? choice() : choice
  })
  return { ctx, pages }
}

describe('terminal review decisions', () => {
  it('distinguishes an optional override during analysis from the subsequent human decision', async () => {
    const { ctx, pages } = terminal({ key: 'pending' }, { key: 'pending' })
    await askOperator(ctx, { ...change, analysisRequired: true })
    await askOperator(ctx, { ...change, analysisRequired: false })
    expect(pages[0].text).toContain('Analyse en cours par l’orchestrateur')
    expect(pages[0].text).not.toContain('À vous de décider')
    expect(pages[0].actions).toContain('confirm')
    expect(pages[1].text).toContain('À vous de décider · Changement de périmètre')
  })

  it('distinguishes an interrupted delegation from a live one and presents the evidence behind repeated holds', async () => {
    const { ctx, pages } = terminal({ key: 'pending' })
    const designReview = {
      likelihood: 'medium' as const,
      basis: 'Deux écrans remplacent le même brouillon.',
      failedApproach: 'La vue ne vit pas assez longtemps.',
      callers: 'Création et modification passent par le panneau.',
      codeSmell: 'Deux propriétaires du même état.',
    }
    await askOperator(ctx, {
      ...proposal,
      reactivationRequired: true,
      previousReference: 'D005',
      arbitrationChain: true,
      arbitrationCount: 2,
      previousArbitration: {
        review: 4,
        decisionId: 5,
        plan: 'Restaurer à la fermeture du panneau',
      },
      decision: { ...detailed, designReview },
    })
    expect(pages[0].text).toContain('Délégation à réactiver')
    expect(pages[0].text).not.toContain('Orchestrateur d’origine habilité')
    expect(pages[0].text).toContain('Arbitrages en chaîne · 2')
    expect(pages[0].text).toContain('D005')
    expect(pages[0].text).not.toContain('Restaurer à la fermeture du panneau')
    expect(pages[0].evidence).toContain('Plan précédent (D005)')
    expect(pages[0].evidence).toContain('Restaurer à la fermeture du panneau')
    expect(pages[0].evidence).not.toContain('décision 5')
    expect(pages[0].evidence).toContain(designReview.callers)
    expect(pages[0].evidence).toContain(designReview.codeSmell)
  })

  it('never advertises the bare technical number', async () => {
    const { ctx, pages } = terminal({ key: 'pending' })
    await askOperator(ctx, { ...proposal, reference: undefined })
    expect(pages[0].text).not.toMatch(/Décision 7|\b7\b/)
  })

  it('separates supporting evidence from action, consequence and risk on the pending decision', async () => {
    const { ctx, pages } = terminal({ key: 'confirm' })
    const assessment = {
      level: 'structural' as const,
      simplification: 'Un seul propriétaire',
      alternative: 'Copier le texte',
      progress: 'Perte reproduite',
    }
    const stored = {
      ...detailed,
      impact: { ...detailed.impact, kind: 'scope' as const },
      assessment,
    }
    const item = { ...change, decision: stored }
    expect(await askOperator(ctx, item)).toEqual({ action: 'confirm' })
    for (const value of [
      'PR #43',
      'D007',
      'repo',
      'Changement de périmètre',
      stored.brief.recommendation,
      stored.impact.before,
      stored.impact.after,
      stored.brief.tradeoff,
      stored.brief.risk,
      'élevée',
      'moyenne',
      'ne valide ni ne fusionne',
    ])
      expect(pages[0].text).toContain(value)
    expect(pages[0].actions).toContain('keep')
    expect(pages[0].actions[0]).toBe('pending')
    for (const value of [
      proposal.tree,
      proposal.sha,
      stored.plan,
      stored.invariant,
      stored.brief.goal,
      stored.brief.evidence,
      stored.brief.check,
      stored.impact.why,
      assessment.alternative,
      assessment.simplification,
    ]) {
      expect(pages[0].text).not.toContain(value)
      expect(pages[0].evidence).toContain(value)
    }
  })

  it('keeps incomplete dossiers intact and identifies unnumbered proposals with the same PR number', async () => {
    const old = { ...proposal, pr: 44, decision: { ...legacy, plan: `${'Plan '.repeat(120)}fin` } }
    const items = [
      old,
      { ...proposal, reference: undefined },
      { ...change, reference: undefined, pr: 42, tree: '/another/repo' },
    ]
    const { ctx, pages } = terminal({ key: 'confirm' }, { key: 'stop' }, { key: 'keep' })
    expect(await askInbox(ctx, items)).toEqual([
      { action: 'confirm' },
      { action: 'stop', exit: 'stop' },
      { action: 'keep' },
    ])
    expect(pages[0].text).toContain(old.decision.plan)
    expect(pages[0].text).toContain(legacy.invariant)
    expect(pages[0].evidence).toBeUndefined()
    expect(pages[1].text).toContain('/work/repo')
    expect(pages[2].text).toContain('/another/repo')
  })

  it.each(['pending', 'keep', 'OUI', 'confirm\nstop', 'details'])('ignores a non-vote: %s', async (key) => {
    expect(await askOperator(terminal({ key, feedback: 'ne pas transmettre' }).ctx, proposal)).toBeUndefined()
  })

  it.each([
    ['ship', proposal, { action: 'confirm', exit: 'ship', feedback: 'Texte utile' }],
    ['confirm', routine, { action: 'confirm', feedback: 'Texte utile' }],
    ['stop', proposal, { action: 'stop', exit: 'stop', feedback: 'Texte utile' }],
    ['keep', change, { action: 'keep', feedback: 'Texte utile' }],
    ['revise', proposal, { action: 'revise', feedback: 'Texte utile' }],
  ] as const)('returns a trimmed note for %s without changing its authority', async (key, item, expected) => {
    expect(await askOperator(terminal({ key, feedback: '  Texte utile  ' }).ctx, item)).toEqual(expected)
  })

  it('omits blank optional notes and rejects notes over 600 characters', async () => {
    expect(await askOperator(terminal({ key: 'ship', feedback: '  ' }).ctx, proposal)).toEqual({
      action: 'confirm',
      exit: 'ship',
    })
    expect(await askOperator(terminal({ key: 'stop', feedback: 'x'.repeat(601) }).ctx, proposal)).toBeUndefined()
    expect(await askOperator(terminal({ key: 'ship', feedback: ` ${'x'.repeat(600)} ` }).ctx, proposal)).toEqual({
      action: 'confirm',
      exit: 'ship',
      feedback: 'x'.repeat(600),
    })
  })

  it('edits an ANSI note without voting, reopens the same dossier, preserves a cancelled edit and clears a blank', async () => {
    const { ctx, pages } = terminal({ key: 'note' }, { key: 'note' }, { key: 'note' }, { key: 'ship' })
    const responses = [{ data: { feedback: '  première note  ' } }, undefined, { data: { feedback: '  ' } }]
    const forms: string[] = []
    ctx.ui.formDialog = async (html) => {
      forms.push(html)
      return responses.shift()
    }
    expect(await askOperator(ctx, proposal)).toEqual({ action: 'confirm', exit: 'ship' })
    expect(forms).toHaveLength(3)
    for (const html of forms) expect(html).toContain('name="feedback"')
    expect(pages).toHaveLength(4)
    for (const page of pages) {
      expect(page.title).toContain('D007')
      expect(page.text).toContain(decision.action)
    }
    expect(pages[1].draft?.trim()).toBe('première note')
    expect(pages[2].draft?.trim()).toBe('première note')
    expect(pages[3].draft?.trim() || '').toBe('')
  })

  it('retains an edited ANSI draft for an explicit vote, but escape never sends it', async () => {
    const chosen = terminal({ key: 'note' }, { key: 'stop', feedback: '  note révisée  ' })
    chosen.ctx.ui.formDialog = async () => ({ data: { feedback: '  note révisée  ' } })
    expect(await askOperator(chosen.ctx, proposal)).toEqual({ action: 'stop', exit: 'stop', feedback: 'note révisée' })
    expect(chosen.pages[1].draft?.trim()).toBe('note révisée')

    const escaped = terminal({ key: 'note' }, undefined)
    escaped.ctx.ui.formDialog = async () => ({ data: { feedback: 'ne pas transmettre' } })
    expect(await askOperator(escaped.ctx, proposal)).toBeUndefined()
  })

  it('opens the required feedback form for revision without an inline note', async () => {
    const { ctx } = terminal({ key: 'revise' })
    ctx.ui.formDialog = async (html) => {
      expect(html).toContain('name="feedback"')
      expect(html).toContain('required')
      return { data: { feedback: '  Préserver la version locale. ' } }
    }
    expect(await askOperator(ctx, proposal)).toEqual({
      action: 'revise',
      feedback: 'Préserver la version locale.',
    })
    for (const response of [undefined, { data: { feedback: '  ' } }, { data: { feedback: 'x'.repeat(601) } }]) {
      const cancelled = terminal({ key: 'revise' })
      cancelled.ctx.ui.formDialog = async () => response
      expect(await askOperator(cancelled.ctx, proposal)).toBeUndefined()
    }
  })

  it('keeps earlier choices on escape but discards the batch on abort', async () => {
    const items = [proposal, change, { ...proposal, pr: 44 }]
    const escaped = terminal({ key: 'ship', feedback: 'premier' }, undefined)
    expect(await askInbox(escaped.ctx, items)).toEqual([
      { action: 'confirm', exit: 'ship', feedback: 'premier' },
      undefined,
      undefined,
    ])
    const controller = new AbortController()
    const aborted = terminal({ key: 'confirm' }, () => {
      controller.abort()
      return { key: 'stop', feedback: 'non' }
    })
    expect(await askInbox(aborted.ctx, items, controller.signal)).toEqual([undefined, undefined, undefined])
  })
})

describe('review decision forms', () => {
  it('shows the five fields and hides simplify once a new decision reaches the exit gate', async () => {
    const { ctx, forms } = dialogs({ data: { action: 'ship' } })
    const item = { ...proposal, tree: '/work/<repo>' }
    expect(await askOperator(ctx, item)).toEqual({ action: 'confirm', exit: 'ship' })
    expect(forms).toHaveLength(1)
    const html = forms[0]
    expect(html.match(/<form>/g)).toHaveLength(1)
    const question = html.slice(0, html.indexOf('name="action"'))
    const evidence = html.slice(html.indexOf('name="feedback"'))
    expect(question).toContain('Recommandation :')
    expect(question).toContain(decision.action)
    expect(question).toContain('Problème :')
    expect(question).toContain(decision.problem)
    expect(question).toContain('Contrepartie :')
    expect(question).toContain(decision.cost)
    expect(question).toContain('Ce plan ne coupe rien : pour couper, arrêtez ou découpez la PR.')
    expect(question).not.toContain(decision.check)
    expect(evidence).toContain(decision.check)
    for (const heading of ['Décision', 'Diagnostic technique', 'Traçabilité'])
      expect(html).toContain(`<strong>${heading}</strong>`)
    expect(html).not.toContain('<strong>Risques</strong>')
    for (const value of [
      'Détails',
      'Correction technique',
      'Mandat :',
      'Action :',
      'Vérification :',
      '/work/&lt;repo&gt;',
      'PR #42',
      'D007',
      proposal.sha,
      'Rechargement',
      'Brouillon conservé',
      'Vue recréée',
      'editor',
      'ne valide ni ne fusionne',
    ])
      expect(html).toContain(value)
    expect(html).toContain('name="feedback"')
    expect(html).toContain('value="ship"')
    expect(html).not.toContain('value="confirm"')
    expect(html).not.toContain('value="keep"')
    expect(html).not.toContain('value="details"')
    expect(html).not.toContain('Dossier complet')
  })

  it.each([
    ['criteria', 'Changement des critères'],
    ['scope', 'Changement de périmètre'],
    ['risk', 'Risque supplémentaire à accepter'],
  ] as const)('labels a %s decision in the dossier', async (kind, label) => {
    const { ctx, forms } = dialogs({ data: { action: 'pending' } })
    const shown = { ...decision, kind }
    expect(await askOperator(ctx, { ...change, decision: shown })).toBeUndefined()
    expect(forms[0]).toContain(label)
    expect(forms[0]).toContain(shown.problem)
    expect(forms[0]).toContain(shown.action)
    expect(forms[0]).toContain(shown.cost)
    expect(forms[0]).toContain(shown.check)
  })

  it('shows both user risk and design-review likelihood with their evidence', async () => {
    const designReview = {
      likelihood: 'high' as const,
      basis: 'Copies concurrentes',
      failedApproach: 'Retarder la sauvegarde échoue',
    }
    const { ctx, forms } = dialogs({ data: { action: 'pending' } })
    expect(await askOperator(ctx, { ...proposal, decision: { ...detailed, designReview } })).toBeUndefined()
    for (const value of [
      'Gravité',
      'élevée',
      'Probabilité',
      'moyenne',
      detailed.brief.basis,
      'Probabilité d’un défaut de conception',
      designReview.basis,
      designReview.failedApproach,
    ])
      expect(forms[0]).toContain(value)
  })

  it('presents older incomplete briefs without truncating or mutating recorded fields', async () => {
    const { severity: _severity, recommendation: _recommendation, tradeoff: _tradeoff, ...brief } = detailed.brief
    const item = {
      ...proposal,
      decision: {
        ...detailed,
        brief: { ...brief, goal: `Retrouver ${'la dernière sauvegarde '.repeat(5)}son travail` },
        plan: 'Plan original '.repeat(80),
      },
    }
    const original = structuredClone(item)
    const { ctx, forms } = dialogs({ data: { action: 'confirm' } })
    expect(await askOperator(ctx, item)).toEqual({ action: 'confirm', exit: 'simplify' })
    const [question, evidence] = forms[0].split('name="feedback"')
    expect(question).toContain(item.decision.impact.before)
    expect(question).toContain(item.decision.brief.risk)
    expect(question).toContain('inconnue')
    expect(evidence).toContain(item.decision.brief.goal)
    expect(evidence).toContain(item.decision.plan)
    expect(evidence).toContain(item.decision.brief.evidence)
    expect(item).toEqual(original)
  })

  it('preserves long legacy data, escapes markup and strips control characters', async () => {
    const plan = `Début <script> & "'\u001b${'x'.repeat(5000)} fin`
    const { ctx, forms } = dialogs({ data: { action: 'stop' } })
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
    const html = forms[0].replaceAll('\n', '')
    expect(html).not.toMatch(/\p{Cc}/u)
    for (const literal of ['<script>', '<surface>', '<mechanism>']) expect(html).not.toContain(literal)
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
      expect(html).toContain(value)
  })

  it('shows legacy and duplicate requests with full identification and isolated choices', async () => {
    const items = [
      { ...proposal, decision: legacy },
      { ...change, pr: 42, tree: '/another/repo' },
    ]
    const { ctx, forms } = dialogs({
      data: { action0: 'confirm', feedback0: 'premier', action1: 'keep', feedback1: 'second' },
    })
    expect(await askInbox(ctx, items)).toEqual([
      { action: 'confirm', feedback: 'premier' },
      { action: 'keep', feedback: 'second' },
    ])
    expect(forms).toHaveLength(1)
    const [first, second] = forms[0].split('</fieldset>')
    const [question, evidence] = first.split('name="feedback0"')
    expect(question).toContain('Changement de mandat')
    expect(question).not.toContain(legacy.plan)
    expect(question).not.toContain('Recommandation')
    for (const value of [legacy.plan, legacy.invariant, '/work/repo']) expect(evidence).toContain(value)
    expect(second).toContain('/another/repo')
    expect(second).toContain('Conserver le brouillon sur un autre appareil')
    expect(second).toContain('Changement de périmètre')
    expect(second).toContain(decision.check)
    for (const i of [0, 1]) {
      expect(forms[0].match(new RegExp(`name="action${i}" value="([^"]+)"`))?.[1]).toBe('pending')
      expect(forms[0]).toContain(`name="feedback${i}"`)
    }
  })

  it.each([
    ['ship', proposal, { action: 'confirm', exit: 'ship', feedback: 'Texte utile' }],
    ['confirm', routine, { action: 'confirm', feedback: 'Texte utile' }],
    ['stop', proposal, { action: 'stop', exit: 'stop', feedback: 'Texte utile' }],
    ['keep', change, { action: 'keep', feedback: 'Texte utile' }],
    ['revise', proposal, { action: 'revise', feedback: 'Texte utile' }],
  ] as const)('accepts inline feedback for %s in the same form', async (action, item, expected) => {
    const { ctx, forms } = dialogs({ data: { action, feedback: '  Texte utile  ' } })
    expect(await askOperator(ctx, item)).toEqual(expected)
    expect(forms).toHaveLength(1)
    expect(forms[0]).toContain('name="feedback"')
  })

  it.each([
    ['keep', { action: 'keep', feedback: 'Texte utile' }],
    ['revise', { action: 'revise', feedback: 'Texte utile' }],
  ] as const)('returns %s unchanged on the same mandate proposal', async (key, expected) => {
    expect(await askOperator(terminal({ key, feedback: '  Texte utile  ' }).ctx, change)).toEqual(expected)
    const form = dialogs({ data: { action: key, feedback: '  Texte utile  ' } })
    expect(await askOperator(form.ctx, change)).toEqual(expected)
  })

  it.each([undefined, '', '  ', 'x'.repeat(601), ['texte']])(
    'rejects missing or invalid inline revision feedback %#',
    async (feedback) => {
      expect(await askOperator(dialogs({ data: { action: 'revise', feedback } }).ctx, proposal)).toBeUndefined()
    },
  )

  it('trims before applying the 600-character limit and isolates invalid items', async () => {
    const note = 'x'.repeat(600)
    const items = [proposal, change, { ...proposal, pr: 44 }, { ...change, pr: 45 }]
    const { ctx } = dialogs({
      data: {
        action0: 'ship',
        feedback0: ` ${note} `,
        action1: 'keep',
        feedback1: 'x'.repeat(601),
        action2: 'stop',
        feedback2: '   ',
        action3: 'revise',
        feedback3: ' Réviser ',
      },
    })
    expect(await askInbox(ctx, items)).toEqual([
      { action: 'confirm', exit: 'ship', feedback: note },
      undefined,
      { action: 'stop', exit: 'stop' },
      { action: 'revise', feedback: 'Réviser' },
    ])
  })

  it.each([
    undefined,
    { data: {} },
    { data: { action: 'confirm' }, timedOut: true },
    { data: { action: 'other' } },
    { data: { action: ['confirm'] } },
    { data: { action: 'pending', feedback: 'ne pas transmettre' } },
    { data: { action: 'keep', feedback: 'ne pas transmettre' } },
    { data: { action: 'details' } },
  ])('ignores cancellation, timeout and inapplicable actions %#', async (response) => {
    expect(await askOperator(dialogs(response).ctx, proposal)).toBeUndefined()
  })

  it('does not open a form without UI, after abort or for an empty inbox', async () => {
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

  it('discards all responses on abort and propagates genuine failures', async () => {
    const controller = new AbortController()
    const formDialog = vi.fn(async () => {
      controller.abort()
      return { data: { action0: 'confirm', feedback0: 'note', action1: 'stop' } }
    })
    expect(await askInbox(context(formDialog), [proposal, change], controller.signal)).toEqual([undefined, undefined])
    const aborted = Object.assign(new Error('cancelled'), { name: 'AbortError' })
    expect(await askOperator(context(vi.fn(async () => Promise.reject(aborted))), proposal)).toBeUndefined()
    const failure = new Error('dialog failed')
    await expect(askOperator(context(vi.fn(async () => Promise.reject(failure))), proposal)).rejects.toBe(failure)
  })
})

describe('exit gate', () => {
  const redesign: Proposal = { ...proposal, decision: { ...detailed, choice: 'redesign' } }
  const cutting: Proposal = { ...proposal, decision: { ...detailed, choice: 'remove' } }
  const under = { ...proposal, blocks: 2, limit: 2, exitGate: false }
  const gateLine =
    'Bilan de sortie : plafond atteint (5 blocages, seuil 2) — livrer (Known limits), simplifier ou arrêter.'
  const scopeHint = 'Ce plan ne coupe rien : pour couper, arrêtez ou découpez la PR.'
  const shipOption = [
    'ship',
    'Livrer : critères de l’issue atteints, constats Cat B en Known limits (revue finale requise)',
    'Livrer (Known limits)',
  ] as const
  const gateOptions = [
    ['pending', 'Laisser en attente'],
    shipOption,
    ['revise', 'Demander un autre plan avec un commentaire', 'Demander une révision…'],
    ['stop', 'Arrêter ou découper la PR (sans approuver)', 'Arrêter / découper'],
  ]
  const cuttingOptions = [
    gateOptions[0],
    shipOption,
    ['confirm', 'Simplifier / couper selon ce plan', 'Simplifier / couper'],
    ...gateOptions.slice(2),
  ]

  it('hides simplify for a new decision and shows the scope hint', async () => {
    const { ctx, pages } = terminal({ key: 'ship', feedback: '  reste connu  ' })
    expect(await askOperator(ctx, proposal)).toEqual({ action: 'confirm', exit: 'ship', feedback: 'reste connu' })
    expect(pages[0].text).toContain(gateLine)
    expect(pages[0].text).toContain(scopeHint)
    expect(pages[0].text).toContain(decision.action)
    expect(pages[0].text).toContain(decision.problem)
    expect(pages[0].text).toContain(decision.cost)
    expect(pages[0].text).not.toContain(decision.check)
    expect(pages[0].evidence).toContain('Correction technique')
    expect(pages[0].evidence).toContain(decision.check)
    expect(pages[0].actions).toEqual(['pending', 'ship', 'revise', 'stop'])
    expect(pick.mock.calls.at(-1)?.[3]).toEqual(gateOptions)
    expect(await askOperator(terminal({ key: 'confirm' }).ctx, proposal)).toBeUndefined()
    expect(await askOperator(terminal({ key: 'stop', feedback: ' découper ' }).ctx, proposal)).toEqual({
      action: 'stop',
      exit: 'stop',
      feedback: 'découper',
    })
    const revised = terminal({ key: 'revise', feedback: '  autre coupe  ' })
    expect(await askOperator(revised.ctx, proposal)).toEqual({
      action: 'revise',
      feedback: 'autre coupe',
    })
  })

  it('offers the same exit gate in the HTML form', async () => {
    const shipped = dialogs({ data: { action: 'ship', feedback: '  reste connu  ' } })
    expect(await askOperator(shipped.ctx, proposal)).toEqual({
      action: 'confirm',
      exit: 'ship',
      feedback: 'reste connu',
    })
    expect(shipped.forms[0]).toContain(gateLine)
    expect(shipped.forms[0]).toContain(scopeHint)
    for (const [key, label] of gateOptions) {
      expect(shipped.forms[0]).toContain(`value="${key}"`)
      expect(shipped.forms[0]).toContain(label)
    }
    expect(shipped.forms[0]).not.toContain('value="confirm"')
    expect(shipped.forms[0]).not.toContain('value="keep"')
    expect(shipped.forms[0]).not.toContain('Autoriser une correction de plus')
    expect(await askOperator(dialogs({ data: { action: 'confirm' } }).ctx, proposal)).toBeUndefined()
    expect(await askOperator(dialogs({ data: { action: 'stop', feedback: 'découper' } }).ctx, proposal)).toEqual({
      action: 'stop',
      exit: 'stop',
      feedback: 'découper',
    })
    expect(
      await askOperator(dialogs({ data: { action: 'revise', feedback: '  autre coupe  ' } }).ctx, proposal),
    ).toEqual({
      action: 'revise',
      feedback: 'autre coupe',
    })
  })

  it('still offers simplify when a stored remove or split plan cuts the branch', async () => {
    const { ctx, pages } = terminal({ key: 'confirm' })
    expect(await askOperator(ctx, cutting)).toEqual({ action: 'confirm', exit: 'simplify' })
    expect(pages[0].text).not.toContain(scopeHint)
    expect(pick.mock.calls.at(-1)?.[3]).toEqual(cuttingOptions)
    const split = { ...cutting, decision: { ...legacy, changesScope: false } }
    expect(await askOperator(dialogs({ data: { action: 'confirm' } }).ctx, split)).toEqual({
      action: 'confirm',
      exit: 'simplify',
    })
  })

  it.each([
    ['Cat A', 'A'],
    ['unclassified', undefined],
  ] as const)('withholds ship while a %s finding is open', async (_, category) => {
    const blocked: Proposal = {
      ...proposal,
      findings: [{ surface: 'Rechargement', invariant: 'Brouillon conservé', mechanism: 'Vue recréée', category }],
    }
    const { ctx, pages } = terminal({ key: 'ship' })
    expect(await askOperator(ctx, blocked)).toBeUndefined()
    expect(pages[0].text).toContain('Livraison indisponible')
    expect(pages[0].actions).toEqual(['pending', 'revise', 'stop'])
    const form = dialogs({ data: { action: 'ship' } })
    expect(await askOperator(form.ctx, blocked)).toBeUndefined()
    expect(form.forms[0]).not.toContain('value="ship"')
    expect(form.forms[0]).not.toContain('value="confirm"')
  })

  it('withholds simplify when the plan cuts nothing', async () => {
    const { ctx, pages } = terminal({ key: 'confirm' })
    expect(await askOperator(ctx, redesign)).toBeUndefined()
    expect(pages[0].text).toContain('Ce plan ne coupe rien')
    expect(pages[0].actions).toEqual(['pending', 'ship', 'revise', 'stop'])
    const form = dialogs({ data: { action: 'confirm' } })
    expect(await askOperator(form.ctx, redesign)).toBeUndefined()
    expect(form.forms[0]).not.toContain('value="confirm"')
  })

  it('ignores ship below the ceiling and on a mandate change', async () => {
    for (const item of [under, { ...proposal, blocks: 1, exitGate: false }, change]) {
      expect(await askOperator(terminal({ key: 'ship', feedback: 'non' }).ctx, item)).toBeUndefined()
      expect(await askOperator(dialogs({ data: { action: 'ship', feedback: 'non' } }).ctx, item)).toBeUndefined()
    }
    const below = terminal({ key: 'confirm' })
    expect(await askOperator(below.ctx, under)).toEqual({ action: 'confirm' })
    expect(below.pages[0].text).not.toContain('Bilan de sortie')
    expect(below.pages[0].actions).toEqual(['pending', 'confirm', 'revise', 'stop'])
    expect(await askOperator(terminal({ key: 'stop' }).ctx, under)).toEqual({ action: 'stop' })
    expect(await askOperator(dialogs({ data: { action: 'confirm' } }).ctx, under)).toEqual({ action: 'confirm' })
    expect(await askOperator(terminal({ key: 'confirm' }).ctx, change)).toEqual({ action: 'confirm' })
  })
})
