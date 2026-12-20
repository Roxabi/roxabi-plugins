import type { ExtensionContext } from '@oh-my-pi/pi-coding-agent'
import { describe, expect, it, vi } from 'vitest'
import type { DecisionRecord } from './decisions.ts'
import type { Row } from './dialog.ts'
import { showClosed, showHistory } from './history.ts'

const pick = vi.hoisted(() => vi.fn())
vi.mock('./terminal.ts', () => ({ chooseInTerminal: pick }))

function record(n: number, extra: Partial<DecisionRecord> = {}): DecisionRecord {
  return {
    path: `/p/${n}`,
    reference: `D${String(n).padStart(3, '0')}`,
    outcome: 'confirmed',
    tree: '/work/repo',
    stream: 'editor',
    budget: 'strict',
    findings: [],
    pr: 40 + n,
    sha: 'a'.repeat(40),
    review: n,
    decisionId: n,
    at: n * 1000,
    tier: 'M',
    blocks: 3,
    limit: 2,
    authority: 'operator',
    reviewRiskOnly: false,
    decision: { invariant: 'inv', assumption: 'hyp', choice: 'redesign', plan: `Plan ${n}` },
    arbitrationCount: 0,
    arbitrationChain: false,
    analysisRequired: false,
    ...extra,
  } as DecisionRecord
}

function context(ui: Record<string, unknown>, mode = 'tui') {
  return { hasUI: true, mode, ui: { notify: vi.fn(), ...ui } } as unknown as ExtensionContext
}

describe('decision history', () => {
  it('lists every decision newest first and opens the selected reference', async () => {
    const records = [record(1), record(3), record(2, { answeredAt: 9_000_000 }), ...[4, 5, 6].map((n) => record(n))]
    let labels: string[] = []
    const select = vi.fn(async (_title: string, items: string[]) => {
      labels = items
      return items.find((label) => label.startsWith('D001'))
    })
    const open = vi.fn(async () => {})
    await showHistory(context({ select }), records, open)
    expect(labels).toHaveLength(6)
    expect(labels[0]).toContain('D002')
    expect(labels.at(-1)).toContain('D001')
    expect(open).toHaveBeenCalledExactlyOnceWith(records[0])
  })

  it('opens nothing on cancellation or abort', async () => {
    const open = vi.fn(async () => {})
    await showHistory(context({ select: async () => undefined }), [record(1)], open)
    const controller = new AbortController()
    const select = vi.fn(async (_t: string, items: string[]) => {
      controller.abort()
      return items[0]
    })
    await showHistory(context({ select }), [record(1)], open, controller.signal)
    expect(open).not.toHaveBeenCalled()
  })

  it('keeps indistinguishable unnumbered rows tied to their own journals', async () => {
    const first = record(1, { reference: undefined })
    const second = { ...first, path: '/other', feedback: 'Second response' }
    const select = vi.fn(async (_title: string, items: string[]) => {
      expect(items[0]).toContain('Sans numéro')
      expect(items[1]).toContain('Sans numéro')
      return items[1]
    })
    const open = vi.fn(async () => {})
    await showHistory(context({ select }), [first, second], open)
    expect(open).toHaveBeenCalledExactlyOnceWith(second)
  })

  it('shows a read-only dossier with outcome, date, responder and sanitised feedback in the terminal', async () => {
    pick.mockResolvedValue(undefined)
    const item = record(7, {
      outcome: 'revised',
      responder: 'operator',
      answeredAt: 5,
      feedback: 'revoir\u001b[31m\nle plan',
    })
    await showClosed(context({}), item)
    const [, title, rows, options, , , mode] = pick.mock.calls[0]
    const text = (rows as Row[])
      .flatMap((row) => (typeof row === 'string' ? [row] : 'heading' in row ? [row.heading] : row))
      .join(' ')
    expect(title).toContain('D007')
    expect(title).toContain('Dossier clos')
    for (const value of [
      'Révision demandée',
      'Vous',
      new Date(5).toLocaleString('fr-FR'),
      'revoir [31m le plan',
      'Plan 7',
    ])
      expect(text).toContain(value)
    expect(text).not.toContain('\u001b')
    expect(options).toEqual([['close', 'Fermer']])
    expect(mode).toBe('read-only')
  })

  it('shows an escaped read-only form without decision controls', async () => {
    const formDialog = vi.fn(async (_html: string) => undefined)
    await showClosed(context({ formDialog }, 'rpc'), record(2, { outcome: 'stopped', feedback: '<script>x</script>' }))
    const html = formDialog.mock.calls[0][0]
    expect(html).toContain('&lt;script&gt;')
    expect(html).toContain('Arrêtée')
    expect(html).not.toMatch(/<input|<textarea|<script/)
  })
})

describe('closed dossier authorship', () => {
  const text = async (item: DecisionRecord) => {
    pick.mockResolvedValue(undefined)
    pick.mockClear()
    await showClosed(context({}), item)
    return (pick.mock.calls[0][2] as Row[])
      .flatMap((row) => (typeof row === 'string' ? [row] : 'heading' in row ? [row.heading] : row))
      .join(' ')
  }

  it('tells operator, coordinator (including legacy) and independent decisions apart', async () => {
    const operator = await text(record(1, { responder: 'operator', feedback: 'ok' }))
    const coordinator = await text(record(2, { responder: 'coordinator', feedback: 'Cause établie' }))
    const independent = await text(record(3, { responder: 'independent', feedback: 'Avis concordant' }))
    expect(operator).toContain('Vous (décision humaine)')
    expect(coordinator).toContain('Orchestrateur (autonome, sans intervention humaine)')
    expect(coordinator).toContain('Justification de l’orchestrateur : Cause établie')
    expect(independent).toContain('Arbitre indépendant (autonome, sans intervention humaine)')
    expect(independent).toContain('Justification de l’arbitre : Avis concordant')
    expect(coordinator).not.toContain('Vous (')
  })

  it('states a missing autonomous rationale and who did not answer a withdrawn dossier', async () => {
    expect(await text(record(4, { responder: 'independent' }))).toContain('Aucune justification enregistrée')
    expect(await text(record(5, { outcome: 'withdrawn' }))).toContain('Personne : dossier retiré')
  })

  it('shows the discarded alternative when the assessment recorded one', async () => {
    const decision = {
      invariant: 'i',
      assumption: 'h',
      choice: 'redesign',
      plan: 'p',
      changesScope: false,
      assessment: { level: 'local', simplification: 'Moins de code', alternative: 'Garder le helper', progress: 'x' },
    } as unknown as DecisionRecord['decision']
    const out = await text(record(6, { decision }))
    expect(out).toContain('Alternative écartée : Garder le helper')
  })

  it('labels a returned delegation and the autonomous author in lists, with a custom view', async () => {
    let labels: string[] = []
    const select = vi.fn(async (title: string, items: string[]) => {
      labels = [title, ...items]
      return undefined
    })
    const stale = { ...record(1, { outcome: 'pending' }), reactivationRequired: true }
    await showHistory(context({ select }), [stale, record(2, { responder: 'independent' })], vi.fn(), undefined, {
      title: 'T',
      empty: 'E',
    })
    expect(labels[0]).toBe('T')
    expect(labels[1]).toContain('Délégation à réactiver')
    expect(labels[2]).toContain('Arbitre indépendant')
  })

  it('titles a line from the action, the recorded goal, or the 0.2 plan', async () => {
    const current = record(1, {
      decision: {
        kind: 'technical',
        problem: 'The draft vanishes',
        action: 'Keep the draft on the owner',
        cost: 'Local until cleared',
        check: 'Reload twice',
      },
    })
    const detailed = record(2, {
      decision: {
        invariant: 'i',
        assumption: 'a',
        choice: 'redesign',
        plan: 'Hidden plan',
        brief: {
          goal: 'Resume after reload',
          cause: 'confirmed',
          basis: 'b',
          evidence: 'e',
          level: 'l',
          check: 'c',
          risk: 'r',
          likelihood: 'low',
        },
        impact: { kind: 'technical', criterion: 'c', before: 'b', after: 'a', why: 'w' },
      },
    })
    const old = record(3, {
      decision: { invariant: 'i', assumption: 'a', choice: 'split', plan: 'Split the owner', changesScope: false },
    })
    let labels: string[] = []
    const select = vi.fn(async (_title: string, items: string[]) => {
      labels = items
      return undefined
    })
    await showHistory(context({ select }), [current, detailed, old], vi.fn())
    const titled = labels.join('\n')
    expect(titled).toContain('D001')
    expect(titled).toContain('Keep the draft on the owner')
    expect(titled).not.toContain('The draft vanishes')
    expect(titled).toContain('D002')
    expect(titled).toContain('Resume after reload')
    expect(titled).not.toContain('Hidden plan')
    expect(titled).toContain('Split the owner')
  })

  it('uses the view message when the list is empty', async () => {
    const notify = vi.fn()
    await showHistory(context({ notify }), [], vi.fn(), undefined, { title: 'T', empty: 'Rien' })
    expect(notify).toHaveBeenCalledWith('Rien', 'info')
  })

  it('labels an exit-gate reply and keeps the historical label without one', async () => {
    expect(await text(record(1, { outcome: 'confirmed', exit: 'ship', responder: 'operator' }))).toContain(
      'Livraison avec Known limits autorisée (revue finale requise)',
    )
    expect(await text(record(2, { outcome: 'confirmed', exit: 'simplify' }))).toContain(
      'Coupe / simplification autorisée',
    )
    const stopped = await text(record(3, { outcome: 'stopped', exit: 'stop' }))
    expect(stopped).toContain('PR arrêtée ou à découper sans approbation')
    expect(stopped).not.toContain('Arrêtée sans approbation')
    const historical = await text(record(4, { outcome: 'confirmed' }))
    expect(historical).toContain('Proposition acceptée')
    expect(historical).not.toContain('Known limits')

    let labels: string[] = []
    const select = vi.fn(async (_title: string, items: string[]) => {
      labels = items
      return undefined
    })
    await showHistory(
      context({ select }),
      [
        record(1, { exit: 'ship', outcome: 'confirmed' }),
        record(2, { exit: 'simplify', outcome: 'confirmed' }),
        record(3, { exit: 'stop', outcome: 'stopped' }),
        record(4, { outcome: 'stopped' }),
      ],
      vi.fn(),
    )
    expect(labels.join('\n')).toContain('Livraison avec Known limits autorisée (revue finale requise)')
    expect(labels.join('\n')).toContain('Coupe / simplification autorisée')
    expect(labels.join('\n')).toContain('PR arrêtée ou à découper sans approbation')
    expect(labels.find((label) => label.startsWith('D004'))).toContain('Arrêtée sans approbation')
  })
})
