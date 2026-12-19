import type { ExtensionContext } from '@oh-my-pi/pi-coding-agent'
import type { KeyEvent } from '@oh-my-pi/pi-tui'
import { bubbleEvent, bubbleKey, bubblePaste, pathTo } from '@oh-my-pi/pi-tui/dispatch'
import { nativeRendering, nativeSupports } from '@oh-my-pi/pi-tui/host'
import { isUiNode, type UiNode } from '@oh-my-pi/pi-tui/node'
import { signal } from '@oh-my-pi/pi-tui/reactive'
import '@oh-my-pi/pi-tui/term/widgets/input'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { chooseInTerminal } from './terminal.ts'

// Node cannot load Bun's native cell engine. The edit fixtures use single-cell characters.
vi.mock('@oh-my-pi/pi-tui/text/width', () => ({ TAB_WIDTH: 4, visibleWidth: (text: string) => text.length }))

const options = [
  ['pending', 'Laisser en attente'],
  ['confirm', 'Accepter ce changement de mandat'],
  ['keep', 'Garder les exigences initiales et revoir le plan'],
  ['revise', 'Demander une révision avec un commentaire'],
  ['stop', 'Arrêter sans approuver'],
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

function mount(
  native: boolean,
  rows: Parameters<typeof chooseInTerminal>[2],
  draft = '',
  title = 'Décision de revue',
  abort?: AbortSignal,
  mode: Parameters<typeof chooseInTerminal>[6] = 'decision',
  evidence?: Parameters<typeof chooseInTerminal>[7],
) {
  const nativeMode = signal(native)
  vi.mocked(nativeRendering).mockImplementation(nativeMode)
  vi.mocked(nativeSupports).mockReturnValue(true)
  const size = { columns: 80, rows: 24 }
  const viewport = signal(size)
  let node!: UiNode
  const calls: Array<{ overlay?: boolean; fullscreen?: boolean }> = []
  let result = Promise.withResolvers<unknown>()
  const done = vi.fn((value: unknown) => result.resolve(value))
  const ui = {
    custom: (
      factory: Parameters<ExtensionContext['ui']['custom']>[0],
      options?: { overlay?: boolean; fullscreen?: boolean; signal?: AbortSignal },
    ) => {
      calls.push({ overlay: options?.overlay, fullscreen: options?.fullscreen })
      result = Promise.withResolvers<unknown>()
      const pending = result
      options?.signal?.addEventListener('abort', () => pending.reject(new DOMException('aborted', 'AbortError')))
      const view = factory(
        { size: viewport, requestRender() {}, suspend: (run) => run() },
        {} as never,
        {
          matches: (key: KeyEvent, binding: string) =>
            key.raw === bindings[binding] || (binding === 'tui.select.cancel' && key.raw === 'ctrl+c'),
        } as never,
        done as never,
      )
      if (!isUiNode(view)) throw new Error('Expected a UI node')
      node = view
      return pending.promise
    },
  } as unknown as ExtensionContext['ui']
  const choice = chooseInTerminal(ui, title, rows, options, abort, draft, mode, evidence)
  const key = (raw: string, extra: Partial<KeyEvent> = {}) =>
    node.handlers.onKey?.({ id: raw, raw, kind: 'press', ...extra } as KeyEvent)
  const paint = () => {
    const canvas = node.kind === 'canvas' ? node : node.children()[0]
    if (canvas?.kind !== 'canvas') throw new Error('Expected ANSI canvas')
    return (canvas as UiNode<'canvas'>).props().paint(size.columns)
  }
  const nativeParts = () => {
    const [panel, viewport] = node.children()
    if (viewport.kind !== 'canvas') throw new Error('Expected viewport canvas')
    ;(viewport as UiNode<'canvas'>).props().paint(size.columns)
    const [list, dock] = panel.children()
    const input = dock.children().find((child) => child.kind === 'input')
    if (input?.kind !== 'input') throw new Error('Expected note input')
    const actions = dock.children().find((child) => child.props().role === 'omp.actions')
    return { list, dock, input, actions }
  }
  return {
    get node() {
      return node
    },
    calls,
    size,
    viewport,
    choice,
    done,
    key,
    paint,
    nativeMode,
    nativeParts,
  }
}

const settle = () => new Promise((resolve) => setTimeout(resolve))

afterEach(() => {
  vi.mocked(nativeRendering).mockReset().mockReturnValue(false)
  vi.mocked(nativeSupports).mockReset().mockReturnValue(false)
})

describe('terminal review dossier', () => {
  it('edits a controlled inline note and requires a fresh selection after typing', async () => {
    const dialog = mount(true, [['Risque :', 'Preuve']], 'brouillon')
    expect(dialog.node.props()).toMatchObject({ modal: true, anchor: 'center', size: 'lg' })
    const { input, actions } = dialog.nativeParts()
    expect(input.props()).toMatchObject({ text: 'brouillon', cursor: 9 })
    dialog.key('tab')
    for (const text of ' utile!') dialog.key(text, { text })
    dialog.key('backspace')
    expect(input.props()).toMatchObject({ text: 'brouillon utile', cursor: 15 })
    dialog.key('enter')
    expect(dialog.done).not.toHaveBeenCalled()
    dialog.key('tab')
    dialog.key('enter')
    await expect(dialog.choice).resolves.toEqual({ key: 'keep', feedback: 'brouillon utile' })
    expect(actions?.children()).toHaveLength(options.length)
  })

  it('lets native paste reach the field without authorizing the selected action', async () => {
    const dialog = mount(true, ['Preuve'])
    const { input, actions } = dialog.nativeParts()
    dialog.key('tab')
    expect(dialog.node.handlers.onPaste?.({ text: 'collé' })).toBe(true)
    expect(input.props()).toMatchObject({ text: 'collé', cursor: 5 })
    dialog.key('enter', { afterPaste: true })
    dialog.key('enter')
    expect(dialog.done).not.toHaveBeenCalled()
    actions?.children()[1].handlers.onAction?.('confirm', {} as never)
    await expect(dialog.choice).resolves.toEqual({ key: 'confirm', feedback: 'collé' })
  })

  it('keeps pasted input and key releases from approving an ANSI choice', async () => {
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
    await expect(dialog.choice).resolves.toEqual({ key: 'keep' })
  })

  it('shows the draft and provides the ANSI note action without losing the draft', async () => {
    const dialog = mount(false, ['Contexte'], 'texte conservé')
    expect(dialog.paint().join(' ')).toContain('texte conservé')
    dialog.key('left')
    expect(dialog.paint().join(' ')).toContain('Modifier la note…')
    dialog.key('enter')
    await expect(dialog.choice).resolves.toEqual({ key: 'note', feedback: 'texte conservé' })
  })

  it.each([false, true])('keeps the draft when exit keys repeat on return (native: %s)', async (native) => {
    const dialog = mount(native, ['Contexte'], 'texte conservé', 'Décision', undefined, 'resume')
    const paint = () => (native ? dialog.nativeParts() : dialog.paint())
    paint()
    for (const key of ['escape', 'enter']) {
      for (const kind of ['press', 'repeat', 'press', 'release'] as const) dialog.key(key, { kind })
    }
    expect(dialog.done).not.toHaveBeenCalled()
    dialog.key(native ? 'tab' : 'right')
    paint()
    dialog.key('enter')
    await expect(dialog.choice).resolves.toEqual({ key: 'confirm', feedback: 'texte conservé' })
  })

  it.each(['ctrl+c', 'escape', 'enter'])('keeps focus for a burst of %s on return from details', async (key) => {
    const dialog = mount(false, ['Résumé'], 'brouillon', 'Décision', undefined, 'decision', ['Détails', ['Preuve']])
    dialog.paint()
    dialog.key('tab')
    expect(dialog.paint().join(' ')).toContain('› Détails')
    dialog.key('enter')
    const details = dialog.paint().join(' ')
    expect(details).toContain('Résumé')
    expect(details).toContain('Preuve')
    expect(details).toContain('brouillon')
    expect(details).not.toContain('Accepter')
    // One stdin read: the host would route any remaining keys to the composer if done() ran.
    for (let i = 0; i < 3; i++) expect(dialog.key(key)).toBe(true)
    expect(dialog.done).not.toHaveBeenCalled()
    const collapsed = dialog.paint().join(' ')
    expect(collapsed).toContain('brouillon')
    expect(collapsed).not.toContain('Preuve')
    for (let i = 0; i < 2; i++) {
      dialog.key('tab')
      dialog.paint()
    }
    dialog.key('enter')
    await expect(dialog.choice).resolves.toEqual({ key: 'confirm', feedback: 'brouillon' })
  })

  it.each(['enter', 'escape', 'ctrl+c'])('routes native keys through the focused panel across %s', async (exit) => {
    const evidence = Array.from({ length: 20 }, (_, i) => `Preuve ${i}`)
    const dialog = mount(true, ['Résumé'], '', 'Décision', undefined, 'decision', ['Détails', evidence])
    // OMP focuses the first child once. A detached target no longer bubbles to the overlay.
    const [focus] = dialog.node.children()
    const path = (target: UiNode) => pathTo([dialog.node], target)
    const send = (id: string) => bubbleKey(path(focus), { id, raw: id, kind: 'press' } as KeyEvent)
    const { actions, input } = dialog.nativeParts()
    expect(bubbleEvent(path(input), { type: 'focus', key: 'note' })).toBe(true)
    expect(bubblePaste(path(focus), { text: 'ma note' })).toBe(true)
    const open = actions?.children()[1]
    if (!open) throw new Error('Missing disclosure')
    expect(bubbleEvent(path(open), { type: 'action', act: 'details', key: 'details', mods: [] })).toBe(true)
    const expanded = dialog.nativeParts()
    const body = expanded.list.children()[0]
    expect(body.children().at(-1)?.props()).toMatchObject({ spans: [{ t: 'Preuve 19' }] })
    expect(expanded.input.props()).toMatchObject({ text: 'ma note' })
    const buttons = expanded.actions?.children().map((button) => button.props())
    expect(buttons).toMatchObject([{ text: '› Replier les détails' }])
    expect(send('pageDown')).toBe(true)
    expect(body.scroll()).toMatchObject({ by: 'page-down' })
    for (let i = 0; i < 3; i++) expect(send(exit)).toBe(true)
    const resumed = dialog.nativeParts()
    expect(resumed.list.children()[0].children().at(-1)?.props()).toMatchObject({ spans: [{ t: 'Résumé' }] })
    expect(resumed.input.props()).toMatchObject({ text: 'ma note' })
    expect(dialog.done).not.toHaveBeenCalled()
    send('tab')
    send('tab')
    send('enter')
    await expect(dialog.choice).resolves.toEqual({ key: 'confirm', feedback: 'ma note' })
  })

  it('scrolls on each reopening and accepts note edits only outside the expanded evidence', async () => {
    const evidence = Array.from({ length: 20 }, (_, i) => `Preuve ${i}`)
    const dialog = mount(true, ['Résumé'], 'brouillon', 'Décision', undefined, 'decision', ['Détails', evidence])
    const { input, list } = dialog.nativeParts()
    const body = list.children()[0]
    const edit = () =>
      input.handlers.onEdit?.({ type: 'edit', key: 'note', from: 0, to: 9, len: 9, text: 'note', cursor: 4 })
    for (const n of [1, 2]) {
      dialog.key('tab')
      dialog.key('enter')
      dialog.nativeParts()
      dialog.key('pageDown')
      expect(body.scroll()).toMatchObject({ by: 'page-down', n })
      edit()
      expect(input.props()).toMatchObject({ text: 'brouillon' })
      expect(dialog.key('x', { text: 'x' })).toBe(true)
      expect(dialog.node.handlers.onPaste?.({ text: 'collé' })).toBe(true)
      dialog.key('escape')
      expect(dialog.nativeParts().input.props()).toMatchObject({ text: 'brouillon' })
    }
    expect(dialog.done).not.toHaveBeenCalled()
    edit()
    dialog.key('x', { text: 'x' })
    dialog.node.handlers.onPaste?.({ text: '!' })
    expect(input.props()).toMatchObject({ text: 'notex!' })
    dialog.key('tab')
    dialog.key('tab')
    dialog.key('enter')
    await expect(dialog.choice).resolves.toEqual({ key: 'confirm', feedback: 'notex!' })
  })

  it('only unlocks cancellation on a deliberate gesture after returning', async () => {
    const dialog = mount(false, ['Contexte'], 'brouillon', 'Décision', undefined, 'resume')
    expect(dialog.paint().join(' ')).toContain('F4 : réactiver Entrée et Échap')
    for (const extra of [{ kind: 'repeat' }, { afterPaste: true }] as const) {
      dialog.key('tab', extra)
      dialog.key('f4', extra)
      dialog.key('escape')
    }
    expect(dialog.done).not.toHaveBeenCalled()
    dialog.key('f4')
    expect(dialog.done).not.toHaveBeenCalled()
    dialog.key('escape')
    await expect(dialog.choice).resolves.toBeUndefined()
  })

  it('offers no note field or note action in a read-only view', async () => {
    const ansi = mount(false, ['Contexte'], '', 'Dossier clos', undefined, 'read-only')
    const text = ansi.paint().join(' ')
    expect(text).not.toContain('Note facultative')
    expect(text).not.toContain('Ajouter une note')
    ansi.key('left')
    expect(ansi.paint().join(' ')).not.toContain('note')
    ansi.key('escape')
    await expect(ansi.choice).resolves.toBeUndefined()
    const native = mount(true, ['Contexte'], '', 'Dossier clos', undefined, 'read-only')
    const [panel] = native.node.children()
    const dock = panel.children()[1]
    expect(dock.children().some((child) => child.kind === 'input')).toBe(false)
  })

  it('distinguishes a wrapped comment from a new instruction in a narrow reply', () => {
    const comment = '    # Do not add a fallback call here:'
    const screen = (note: string[]) => {
      const rows = note.map((text, i) => ({ line: i + 1, text }))
      const dialog = mount(false, rows, '', 'Note', undefined, 'read-only')
      dialog.size.columns = 40
      return dialog.paint().slice(1, 3)
    }
    const [first, continuation] = screen([`${comment} retry()`])
    expect(first).toBe('1+4 | # Do not add a fallback call here:')
    expect(continuation).toBe('    | retry()')
    expect(screen([comment, 'retry()'])).toEqual([first, '2+0 | retry()'])
    const call = screen(['    enqueue_confirmation_with_idempotency()'])
    expect(call.map((part) => part.split('| ')[1]).join('')).toBe('enqueue_confirmation_with_idempotency()')
  })

  it('keeps the depth separate from literal markers regardless of the first character', () => {
    const margin = ' '.repeat(39)
    const rows = [`${margin}échec()`, `${margin}x`, '[retrait:39]échec()', '1+39 | échec()'].map((text, i) => ({
      line: i + 1,
      text,
    }))
    const dialog = mount(false, rows, '', 'Note', undefined, 'read-only')
    dialog.size.columns = 40
    expect(dialog.paint().slice(1, 5)).toEqual([
      '1+39 | échec()',
      '2+39 | x',
      '3+0 | [retrait:39]échec()',
      '4+0 | 1+39 | échec()',
    ])
  })

  it('keeps every choice and the final evidence reachable in a compact ANSI pane', async () => {
    const dialog = mount(false, ['Dépôt A', ...Array(15).fill('Preuve'), 'Dernier critère'], '', 'PR #77 · Décision 12')
    dialog.size.columns = 40
    dialog.size.rows = 12
    const screen = () => dialog.paint().join(' ').replace(/\s+/g, ' ')
    expect(screen()).toContain('Dépôt A')
    expect(screen()).toContain('Laisser en attente')
    for (const [, label] of options.slice(1)) {
      dialog.key('tab')
      expect(screen()).toContain(label)
    }
    dialog.key('tab')
    expect(screen()).toContain('Ajouter une note…')
    for (let i = 0; i < 16; i++) {
      dialog.key('pageDown')
      dialog.paint()
    }
    expect(screen()).toContain('Dernier critère')
    dialog.key('enter')
    await expect(dialog.choice).resolves.toEqual({ key: 'note' })
  })

  it('can show the entire dossier after enlarging a pane without losing the note', async () => {
    const rows = Array.from({ length: 32 }, (_, i) => `Observation ${i + 1}`)
    const dialog = mount(true, rows)
    const { list, input } = dialog.nativeParts()
    const capacity = () => {
      const { max } = list.props()
      if (!max || typeof max !== 'object' || !('lines' in max)) throw new Error('Expected scrollable evidence')
      return max.lines
    }
    dialog.node.handlers.onPaste?.({ text: 'Conserver les critères.' })
    expect(capacity()).toBeLessThan(rows.length)
    dialog.viewport.set({ columns: 130, rows: 78 })
    expect(capacity()).toBeGreaterThanOrEqual(rows.length)
    dialog.viewport.set({ columns: 85, rows: 78 })
    expect(capacity()).toBeGreaterThanOrEqual(rows.length)
    expect(input.props()).toMatchObject({ text: 'Conserver les critères.' })
    dialog.key('escape')
    await expect(dialog.choice).resolves.toBeUndefined()
  })

  it('scrolls evidence independently and ignores input until the resized native viewport is painted', async () => {
    const dialog = mount(true, [{ heading: 'Diagnostic technique' }, ...Array(70).fill('Preuve détaillée')])
    const { list } = dialog.nativeParts()
    const body = list.children()[0]
    dialog.key('pageDown')
    expect(body.scroll()).toMatchObject({ by: 'page-down' })
    dialog.size.rows = 30
    dialog.key('tab')
    dialog.key('enter')
    expect(dialog.done).not.toHaveBeenCalled()
    dialog.key('escape')
    await expect(dialog.choice).resolves.toBeUndefined()
  })

  it('keeps long wrapped evidence bounded and reachable in ANSI', async () => {
    const dialog = mount(false, [['Contexte :', `${'mot '.repeat(400)}${'x'.repeat(100)} FIN`]])
    const first = dialog.paint()
    expect(first.length).toBeLessThanOrEqual(24)
    expect(first.every((line) => line.length <= 80)).toBe(true)
    expect(first.join(' ')).not.toContain('FIN')
    for (let i = 0; i < 50; i++) {
      dialog.key('pageDown')
      dialog.paint()
    }
    expect(dialog.paint().join(' ')).toContain('FIN')
    dialog.key('escape')
    await expect(dialog.choice).resolves.toBeUndefined()
  })

  describe('minimizing the form to read the transcript', () => {
    const switchTo = async (dialog: ReturnType<typeof mount>, raw: 'f2' | 'f3') => {
      dialog.key(raw)
      await settle()
    }

    it('hides the native form with F2, keeps note and selection, and restores it only with F3', async () => {
      const dialog = mount(true, ['Preuve'])
      dialog.nativeParts()
      dialog.node.handlers.onPaste?.({ text: 'ma note' })
      dialog.key('tab')
      await switchTo(dialog, 'f2')
      expect(dialog.done).toHaveBeenCalledWith('minimize')
      // A small non-fullscreen sheet over the transcript, not a modal form.
      expect(dialog.calls).toEqual([
        { overlay: true, fullscreen: true },
        { overlay: true, fullscreen: false },
      ])
      expect(dialog.node.props()).toMatchObject({ anchor: 'bottom', size: 'sm' })
      expect(dialog.node.props()).not.toMatchObject({ modal: true })
      for (const raw of ['enter', 'tab', 'confirm', 'x', 'f2']) dialog.key(raw, { text: raw })
      dialog.key('f3', { kind: 'repeat' })
      dialog.key('f3', { kind: 'release' })
      dialog.key('f3', { afterPaste: true })
      dialog.node.handlers.onPaste?.({ text: 'collé' })
      expect(dialog.done).toHaveBeenCalledTimes(1)
      await switchTo(dialog, 'f3')
      expect(dialog.done).toHaveBeenLastCalledWith('restore')
      const { input } = dialog.nativeParts()
      expect(input.props()).toMatchObject({ text: 'ma note', cursor: 7 })
      expect(dialog.calls).toHaveLength(3)
      // F3 does nothing in the form and F2 reduces it again, once per press.
      dialog.key('f3')
      dialog.key('f2', { kind: 'repeat' })
      expect(dialog.done).toHaveBeenCalledTimes(2)
      dialog.key('enter')
      dialog.key('tab')
      dialog.key('enter')
      expect(dialog.done).toHaveBeenCalledTimes(2)
      // Only a deliberate F4 press unlocks; it neither answers nor selects.
      for (const extra of [{ kind: 'repeat' }, { afterPaste: true }] as const) dialog.key('f4', extra)
      dialog.key('tab')
      dialog.key('enter')
      expect(dialog.done).toHaveBeenCalledTimes(2)
      dialog.key('f4')
      dialog.key('enter')
      expect(dialog.done).toHaveBeenCalledTimes(2)
      dialog.key('tab')
      dialog.key('enter')
      await expect(dialog.choice).resolves.toEqual({ key: 'keep', feedback: 'ma note' })
    })

    it('never toggles back from a held key, however slow its repeat', async () => {
      for (const native of [true, false]) {
        const dialog = mount(native, ['Contexte'])
        if (native) dialog.nativeParts()
        else dialog.paint()
        dialog.key('f2')
        await settle()
        // Repeats reach the minimized view, labeled press or repeat, a second later or more.
        for (const kind of ['press', 'repeat', 'press'] as const) dialog.key('f2', { kind })
        expect(dialog.done).toHaveBeenCalledTimes(1)
        await switchTo(dialog, 'f3')
        for (const kind of ['press', 'repeat'] as const) dialog.key('f3', { kind })
        expect(dialog.done).toHaveBeenCalledTimes(2)
        dialog.key('escape')
        await expect(dialog.choice).resolves.toBeUndefined()
      }
    })

    it('keeps a restored form from closing on Enter, held or not, until a fresh choice', async () => {
      for (const native of [true, false]) {
        const dialog = mount(native, ['Contexte'], 'brouillon')
        if (native) dialog.nativeParts()
        else dialog.paint()
        await switchTo(dialog, 'f2')
        await switchTo(dialog, 'f3')
        if (native) dialog.nativeParts()
        else dialog.paint()
        // The default « Laisser en attente » is selected: still no answer.
        for (const kind of ['press', 'repeat', 'press', 'release'] as const) dialog.key('enter', { kind })
        dialog.key('enter', { afterPaste: true })
        expect(dialog.done).toHaveBeenCalledTimes(2)
        dialog.key('f4')
        dialog.key('enter')
        expect(dialog.done).toHaveBeenCalledTimes(2)
        dialog.key('tab')
        if (!native) dialog.paint()
        dialog.key('shift+tab', { raw: 'tab' })
        if (!native) dialog.paint()
        dialog.key('enter')
        await expect(dialog.choice).resolves.toEqual({ key: 'pending', feedback: 'brouillon' })
      }
    })

    it('does not answer from a Tab held across the restore, repeated as press or repeat', async () => {
      for (const native of [true, false]) {
        const dialog = mount(native, ['Contexte'], 'brouillon')
        if (native) dialog.nativeParts()
        else dialog.paint()
        await switchTo(dialog, 'f2')
        await switchTo(dialog, 'f3')
        if (native) dialog.nativeParts()
        else dialog.paint()
        if (!native) expect(dialog.paint().join(' ')).toContain('F4 : réactiver les choix')
        // Legacy terminals send each repeat as a press; native ones mark it, and Enter follows.
        for (const kind of ['press', 'press', 'repeat', 'press'] as const) {
          dialog.key('tab', { kind })
          if (!native) dialog.paint()
        }
        if (!native) {
          dialog.key('right')
          dialog.paint()
        }
        dialog.key('enter')
        dialog.key('enter', { kind: 'repeat' })
        expect(dialog.done).toHaveBeenCalledTimes(2)
        dialog.key('escape')
        await expect(dialog.choice).resolves.toBeUndefined()
      }
    })

    it('ignores a repeated or pasted Escape in the form so the draft survives', async () => {
      const dialog = mount(true, ['Contexte'], 'brouillon')
      dialog.nativeParts()
      dialog.key('escape', { kind: 'repeat' })
      dialog.key('escape', { afterPaste: true })
      expect(dialog.done).not.toHaveBeenCalled()
      dialog.key('escape')
      await expect(dialog.choice).resolves.toBeUndefined()
    })

    it('minimizes from the clickable button without answering', async () => {
      const dialog = mount(true, ['Preuve'])
      const { dock } = dialog.nativeParts()
      const button = dock.children().find((child) => child.props().title === 'Lire la conversation sans répondre')
      button?.handlers.onAction?.('minimize', {} as never)
      expect(dialog.done).toHaveBeenCalledWith('minimize')
      await settle()
      dialog.key('escape')
      await expect(dialog.choice).resolves.toBeUndefined()
    })

    it('restores from the clickable F3 button of the minimized sheet', async () => {
      const dialog = mount(true, ['Preuve'])
      await switchTo(dialog, 'f2')
      const button = dialog.node.children().find((child) => child.props().role === 'omp.btn')
      expect(button?.props()).toMatchObject({ text: 'Rouvrir le formulaire (F3)' })
      button?.handlers.onAction?.('restore', {} as never)
      expect(dialog.done).toHaveBeenLastCalledWith('restore')
      await settle()
      dialog.nativeParts()
      dialog.key('escape')
      await expect(dialog.choice).resolves.toBeUndefined()
    })

    it('does the same in the ANSI fallback and ignores F2 held or sent with a paste', async () => {
      const dialog = mount(false, ['Contexte'], 'brouillon')
      dialog.paint()
      dialog.key('f2', { kind: 'release' })
      dialog.key('f2', { kind: 'repeat' })
      dialog.key('f2', { afterPaste: true })
      expect(dialog.done).not.toHaveBeenCalled()
      dialog.key('tab')
      dialog.paint()
      await switchTo(dialog, 'f2')
      expect(dialog.done).toHaveBeenCalledWith('minimize')
      expect(dialog.calls[1]).toEqual({ overlay: true, fullscreen: false })
      expect(dialog.paint().join(' ')).toContain('F3 : rouvrir')
      dialog.key('enter')
      dialog.key('escape', { kind: 'release' })
      expect(dialog.done).toHaveBeenCalledTimes(1)
      await switchTo(dialog, 'f3')
      dialog.paint()
      expect(dialog.paint().join(' ')).toContain('brouillon')
      dialog.key('enter')
      dialog.key('right')
      dialog.key('left')
      dialog.key('tab')
      dialog.paint()
      dialog.key('enter')
      expect(dialog.done).toHaveBeenCalledTimes(2)
      dialog.key('f4')
      dialog.paint()
      expect(dialog.paint().join(' ')).toContain('Tab / ← →')
      dialog.key('right')
      dialog.paint()
      dialog.key('enter')
      await expect(dialog.choice).resolves.toEqual({ key: 'keep', feedback: 'brouillon' })
    })

    it('leaves the decision pending on a fresh Escape while minimized, never on a repeat or paste', async () => {
      const dialog = mount(false, ['Contexte'], 'à garder')
      await switchTo(dialog, 'f2')
      dialog.key('escape', { afterPaste: true })
      dialog.key('escape', { kind: 'repeat' })
      dialog.key('escape', { kind: 'release' })
      expect(dialog.done).toHaveBeenCalledTimes(1)
      dialog.key('escape')
      await expect(dialog.choice).resolves.toBeUndefined()
    })

    it('closes quietly when aborted while minimized', async () => {
      const abort = new AbortController()
      const dialog = mount(true, ['Contexte'], '', 'Décision', abort.signal)
      await switchTo(dialog, 'f2')
      abort.abort()
      await expect(dialog.choice).resolves.toBeUndefined()
      dialog.key('f3')
      expect(dialog.calls).toHaveLength(2)
    })
  })
})
