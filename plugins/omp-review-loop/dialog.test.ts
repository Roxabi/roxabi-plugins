import type { ExtensionContext } from '@oh-my-pi/pi-coding-agent'
import { describe, expect, it, vi } from 'vitest'
import { askOperator } from './dialog.ts'
import type { Decision } from './types.ts'

const decision: Decision = {
  invariant: 'Les revues restent fiables',
  assumption: 'Une correction suffit',
  choice: 'redesign',
  plan: 'Séparer la décision de la validation',
  changesScope: false,
}
const proposal = { pr: 42, tier: 'M', blocks: 3, limit: 2, decision }

function context(formDialog?: unknown, hasUI = true): ExtensionContext {
  return { hasUI, ui: { formDialog } } as unknown as ExtensionContext
}

describe('askOperator', () => {
  it('presents the stalled review and exact recommendation in one form without a default', async () => {
    const formDialog = vi.fn(async () => ({ data: { action: 'confirm' } }))
    const signal = new AbortController().signal
    expect(await askOperator(context(formDialog), proposal, signal)).toBe('confirm')
    expect(formDialog).toHaveBeenCalledOnce()
    const [html, options] = formDialog.mock.calls[0] as unknown as [string, { signal: AbortSignal }]
    expect(options.signal).toBe(signal)
    expect(html).toContain('PR #42')
    expect(html).toContain('malgré la prolongation')
    expect(html).toContain('3 blocages, seuil 2')
    expect(html).toContain(decision.invariant)
    expect(html).toContain(decision.assumption)
    expect(html).toContain(decision.plan)
    expect(html).not.toContain('value="keep"')
    expect(html).not.toMatch(/\bchecked\b/)
  })

  it('explains both reasons and allows keeping the original mandate only for a scope change', async () => {
    const formDialog = vi.fn(async () => ({ data: { action: 'keep' } }))
    expect(await askOperator(context(formDialog), { ...proposal, decision: { ...decision, changesScope: true } })).toBe(
      'keep',
    )
    const html = (formDialog.mock.calls[0] as unknown as [string])[0]
    expect(html).toContain('critères, le périmètre ou le risque')
    expect(html).toContain('malgré la prolongation')
    expect(html).toContain('value="keep"')
    expect(html).toContain('Garder les exigences initiales')
    expect(await askOperator(context(formDialog), proposal)).toBeUndefined()
  })

  it('escapes dynamic HTML, removes control characters and preserves the complete plan', async () => {
    const formDialog = vi.fn(async () => ({ data: { action: 'stop' } }))
    const plan = `Début <script> & "'\u001b${'x'.repeat(5000)} fin`
    const result = await askOperator(context(formDialog), {
      ...proposal,
      tier: '<M>\u0000',
      decision: { ...decision, invariant: '<b>\u007f', assumption: 'a&b', plan },
    })
    expect(result).toBe('stop')
    const html = (formDialog.mock.calls[0] as unknown as [string])[0]
    expect(html).toContain('&lt;M&gt;')
    expect(html).toContain('&lt;b&gt;')
    expect(html).toContain('a&amp;b')
    expect(html).toContain(`Début &lt;script&gt; &amp; &quot;&#39; ${'x'.repeat(5000)} fin`)
    expect(html.replaceAll('\n', '')).not.toMatch(/\p{Cc}/u)
  })

  it('returns undefined without opening a form when UI is unavailable or already aborted', async () => {
    const formDialog = vi.fn()
    const controller = new AbortController()
    controller.abort()
    expect(await askOperator(context(formDialog, false), proposal)).toBeUndefined()
    expect(await askOperator(context(), proposal)).toBeUndefined()
    expect(await askOperator(context(formDialog), proposal, controller.signal)).toBeUndefined()
    expect(formDialog).not.toHaveBeenCalled()
  })

  it.each([
    undefined,
    { data: { action: 'confirm' }, timedOut: true },
    { data: {} },
    { data: { action: 'other' } },
    { data: { action: ['confirm'] } },
  ])('does not approve cancellation, timeout or unrecognized answer %#', async (response) => {
    expect(await askOperator(context(vi.fn(async () => response)), proposal)).toBeUndefined()
  })

  it('ignores a submitted answer if the signal was aborted while the form was open', async () => {
    const controller = new AbortController()
    const formDialog = vi.fn(async () => {
      controller.abort()
      return { data: { action: 'confirm' } }
    })
    expect(await askOperator(context(formDialog), proposal, controller.signal)).toBeUndefined()
  })

  it('treats an abort rejection as cancellation without hiding unrelated errors', async () => {
    const aborted = Object.assign(new Error('cancelled'), { name: 'AbortError' })
    expect(await askOperator(context(vi.fn(async () => Promise.reject(aborted))), proposal)).toBeUndefined()
    const failure = new Error('dialog failed')
    await expect(askOperator(context(vi.fn(async () => Promise.reject(failure))), proposal)).rejects.toBe(failure)
  })
})
