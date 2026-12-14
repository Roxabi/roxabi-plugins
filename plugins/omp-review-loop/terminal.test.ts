import type { ExtensionContext } from '@oh-my-pi/pi-coding-agent'
import type { KeyEvent } from '@oh-my-pi/pi-tui'
import { nativeRendering, nativeSupports } from '@oh-my-pi/pi-tui/host'
import { isUiNode, type UiNode } from '@oh-my-pi/pi-tui/node'
import { signal } from '@oh-my-pi/pi-tui/reactive'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { chooseInTerminal } from './terminal.ts'

const options = [
  ['pending', 'Laisser en attente'],
  ['confirm', 'Accepter ce changement de mandat'],
  ['keep', 'Garder les exigences initiales et revoir le plan'],
  ['feedback', 'Demander une révision avec un commentaire'],
  ['details', 'Voir le dossier complet et décider'],
] as const

const bindings: Record<string, string> = {
  'tui.select.cancel': 'escape',
  'tui.select.confirm': 'enter',
  'tui.input.tab': 'tab',
  'tui.editor.cursorRight': 'right',
  'tui.editor.cursorLeft': 'left',
  'tui.select.up': 'up',
  'tui.select.down': 'down',
  'tui.select.pageUp': 'pageUp',
  'tui.select.pageDown': 'pageDown',
}

function mount(native: boolean, rows: (string | [string, string])[]) {
  const nativeMode = signal(native)
  vi.mocked(nativeRendering).mockImplementation(nativeMode)
  vi.mocked(nativeSupports).mockReturnValue(true)
  const size = { columns: 80, rows: 24 }
  let node!: UiNode
  const result = Promise.withResolvers<string | undefined>()
  const done = vi.fn((value: string | undefined) => result.resolve(value))
  const ui = {
    custom: (factory: Parameters<ExtensionContext['ui']['custom']>[0]) => {
      const view = factory(
        { size: () => size, requestRender() {}, suspend: (run) => run() },
        {} as never,
        { matches: (key: KeyEvent, binding: string) => key.raw === bindings[binding] } as never,
        done as never,
      )
      if (!isUiNode(view)) throw new Error('Expected a UI node')
      node = view
      return result.promise
    },
  } as unknown as ExtensionContext['ui']
  const choice = chooseInTerminal(ui, 'Décision de revue', rows, options)
  const key = (raw: string, extra: Partial<KeyEvent> = {}) =>
    node.handlers.onKey?.({ raw, kind: 'press', ...extra } as KeyEvent)
  const paint = () => {
    const canvas = node.kind === 'canvas' ? node : node.children()[0]
    if (canvas?.kind !== 'canvas') throw new Error('Expected ANSI canvas')
    return (canvas as UiNode<'canvas'>).props().paint(size.columns)
  }
  return { node, size, choice, done, key, paint, nativeMode }
}

afterEach(() => {
  vi.mocked(nativeRendering).mockReset().mockReturnValue(false)
  vi.mocked(nativeSupports).mockReset().mockReturnValue(false)
})

describe('terminal review form', () => {
  it('keeps pasted input and key releases from approving a choice', async () => {
    const dialog = mount(false, ['Contexte'])
    dialog.paint()
    dialog.key('enter', { kind: 'release' })
    dialog.key('tab')
    dialog.paint()
    dialog.key('enter', { afterPaste: true })
    dialog.key('enter')
    expect(dialog.done).not.toHaveBeenCalled()
    dialog.key('tab')
    dialog.paint()
    dialog.key('enter')
    await expect(dialog.choice).resolves.toBe('keep')
  })

  it('wraps whole words, keeps actions visible and reaches a long final field', async () => {
    const dialog = mount(false, [['Contexte :', `${'mot '.repeat(400)}${'x'.repeat(100)} FIN`]])
    const first = dialog.paint()
    expect(first.length).toBeLessThanOrEqual(24)
    expect(first.every((line) => line.length <= 80)).toBe(true)
    expect(first.join(' ')).toContain('Garder les exigences initiales et revoir le plan')
    expect(first.join(' ')).toContain('Demander une révision avec un commentaire')
    expect(first.join(' ')).not.toContain('FIN')
    for (let i = 0; i < 50; i++) {
      dialog.key('pageDown')
      dialog.paint()
    }
    expect(dialog.paint().join(' ')).toContain('FIN')
    dialog.key('escape')
    await expect(dialog.choice).resolves.toBeUndefined()
  })

  it('exposes native strong fields and clickable actions, then falls back to ANSI', async () => {
    const dialog = mount(true, [['Risque :', 'Un texte suffisamment long pour rester une seule ligne native logique.']])
    const [content, viewport] = dialog.node.children()
    const field = content?.children()[0]
    expect((field?.props() as { spans?: unknown } | undefined)?.spans).toEqual([
      { t: 'Risque :', s: 'strong' },
      { t: ' Un texte suffisamment long pour rester une seule ligne native logique.' },
    ])
    if (viewport?.kind !== 'canvas') throw new Error('Expected viewport canvas')
    const nativeViewport = viewport as UiNode<'canvas'>
    nativeViewport.props().paint(80)
    dialog.nativeMode.set(false)
    const fallback = dialog.paint()
    expect(fallback.join(' ')).toContain('Risque :')
    dialog.nativeMode.set(true)
    const [, restoredViewport, dock] = dialog.node.children()
    if (restoredViewport?.kind !== 'canvas') throw new Error('Expected restored viewport canvas')
    const restored = restoredViewport as UiNode<'canvas'>
    restored.props().paint(80)
    const actions = dock?.children().find((child) => child.props().role === 'omp.actions')
    const button = actions
      ?.children()
      .find((child) => (child.props().actions as { click?: string } | undefined)?.click === 'feedback')
    button?.handlers.onAction?.('feedback', {} as never)
    await expect(dialog.choice).resolves.toBe('feedback')
  })
})
