import type { ExtensionContext } from '@oh-my-pi/pi-coding-agent'
import type { KeyEvent, PasteEvent, TextEdit } from '@oh-my-pi/pi-tui'
import { jsx } from '@oh-my-pi/pi-tui/element'
import { nativeRendering, nativeSupports } from '@oh-my-pi/pi-tui/host'
import { UiNode } from '@oh-my-pi/pi-tui/node'
import { onCleanup, signal as revisionSignal, structural } from '@oh-my-pi/pi-tui/reactive'
import { widgetContext, widgetFor } from '@oh-my-pi/pi-tui/term/widgets'
import { visibleWidth, wrapChars } from '@oh-my-pi/pi-tui/text/width'
import type { Row } from './dialog.ts'

type Scroll = { by: 'line-up' | 'line-down' | 'page-up' | 'page-down'; n: number }
type Choice = readonly [key: string, label: string, compact?: string]
type Mode = 'decision' | 'resume' | 'read-only'
const fold = [['details', 'Replier les détails']] as const
const foldHint = '↑ ↓ / Pg : défiler · Entrée ou Échap : replier · F2 : réduire'

type NoteLine = { line: number; text: string }
type TerminalRow = Row | NoteLine

// Keep line structure outside the quoted text; a soft wrap never starts a numbered line.
function noteParts(row: NoteLine) {
  const text = row.text.trimStart()
  const indent = visibleWidth(row.text.slice(0, row.text.length - text.length))
  return { gutter: `${row.line}+${indent} | `, text }
}

function spans(row: TerminalRow) {
  if (typeof row === 'string') return [{ t: row }]
  if ('line' in row) {
    const { gutter, text } = noteParts(row)
    return [{ t: gutter, s: 'strong' }, { t: text }]
  }
  if ('heading' in row) return [{ t: row.heading, s: 'strong accent' }]
  return [{ t: row[0], s: 'strong' }, { t: ` ${row[1]}` }]
}

// Tern scrolls the list itself only with a line cap. Two list lines take
// about three terminal rows with margins. Reserve the title, note, hints
// and buttons (each extra button row takes about two list lines).
function evidenceLimit({ columns, rows }: { columns: number; rows: number }) {
  const extraRows = columns < 52 ? 2 : columns < 75 ? 1 : 0
  const space = Math.floor((2 * rows) / 3) - 11 - 2 * extraRows
  // OMP can measure a wide sheet against the new, narrow pane before the
  // resized list paints. Promotion to fullscreen then lasts until dismissal.
  // Keep the list plus the dock below that threshold across width changes.
  const floating = Math.floor((rows - 1) / 2) - 5 - extraRows
  return Math.max(1, Math.min(space, floating))
}

// Conservative cell widths avoid depending on a separate native width shim.
function cellWidth(text: string): number {
  let width = 0
  for (const char of text) width += (char.codePointAt(0) ?? 0) < 128 ? 1 : 2
  return width
}

function wrap(text: string, width: number): string[] {
  const lines: string[] = []
  for (const paragraph of text.split('\n')) {
    let line = ''
    let cells = 0
    for (const token of paragraph.match(/\S+|\s+/gu) ?? []) {
      const tokenWidth = cellWidth(token)
      if (cells + tokenWidth <= width) {
        line += token
        cells += tokenWidth
        continue
      }
      if (line.trimEnd()) lines.push(line.trimEnd())
      line = ''
      cells = 0
      if (!token.trim()) continue
      for (const char of token) {
        const size = cellWidth(char)
        if (cells + size > width && line) {
          lines.push(line)
          line = ''
          cells = 0
        }
        line += size > width ? '?' : char
        cells += Math.min(size, width)
      }
    }
    if (line || !paragraph) lines.push(line.trimEnd())
  }
  return lines.length ? lines : ['']
}

const lockHints = {
  restore: 'F4 : réactiver les choix · Échap : fermer · F2 : réduire · ↑ ↓ / Pg : défiler',
  resume: 'Tab : choisir · F4 : réactiver Entrée et Échap · F2 : réduire · ↑ ↓ / Pg : défiler',
}
type Lock = keyof typeof lockHints | undefined

function layout(
  columns: number,
  height: number,
  title: string,
  body: readonly string[],
  options: readonly Choice[],
  selected: number,
  offset: number,
  draft: string,
  noted: boolean,
  locked: Lock,
) {
  const width = Math.max(1, columns)
  let actions: string[] = []
  options.forEach(([, label], index) => {
    const parts = wrap(`${index === selected ? '›' : ' '} ${label}`, width)
    parts.forEach((part, partIndex) => {
      const last = actions.length - 1
      if (partIndex === 0 && last >= 0 && cellWidth(actions[last]) + cellWidth(part) + 2 <= width)
        actions[last] += `  ${part}`
      else actions.push(part)
    })
  })
  const heading = wrap(title, width)
  const hint =
    options.length > 1
      ? 'Tab / ← → : choisir · Entrée : valider · ↑ ↓ / Pg : défiler · F2 : réduire · Échap : fermer'
      : '↑ ↓ / Pg : défiler · F2 : réduire · Entrée ou Échap : fermer'
  const hints = wrap(locked ? lockHints[locked] : options === fold ? foldHint : hint, width)
  const note = noted ? [wrap(`Note facultative (600 max) : ${draft || '—'}`, width)[0]] : []
  const available = height - heading.length - hints.length - note.length
  // In a short split, cycle through one full label at a time rather than
  // letting the action list take the last scrollable line of evidence.
  if (actions.length >= available) {
    actions = wrap(`‹ ${selected + 1}/${options.length} › ${options[selected][1]}`, width)
  }
  const bodyHeight = available - actions.length
  if (columns < 20 || height < 5 || bodyHeight < 1) {
    const hint = locked === 'resume' ? 'F4 puis Échap : fermer' : 'Fenêtre trop petite · Échap : fermer'
    return {
      lines: wrap(hint, width).slice(0, Math.max(0, height)),
      offset: 0,
      maxOffset: 0,
      bodyHeight: 0,
      actionable: false,
    }
  }
  const maxOffset = Math.max(0, body.length - bodyHeight)
  const position = Math.min(Math.max(0, offset), maxOffset)
  const visible = body.slice(position, position + bodyHeight)
  while (visible.length < bodyHeight) visible.push('')
  return {
    lines: [...heading, ...visible, ...note, ...hints, ...actions],
    offset: position,
    maxOffset,
    bodyHeight,
    actionable: true,
  }
}

type CustomFactory = Parameters<ExtensionContext['ui']['custom']>[0]
type CustomHost = Parameters<CustomFactory>[0]
type CustomKeys = Parameters<CustomFactory>[2]
type Answer = { key: string; feedback?: string }
// F2 closes the form without answering; the next view restores it from `Memo`.
const minimized = 'minimize'
type FormResult = Answer | typeof minimized | undefined
// F2 only reduces and F3 only restores, so a held key cannot toggle back and forth whatever
// its repeat delay. A restored form also starts unarmed: Enter answers nothing, not even the
// default « Laisser en attente », until a fresh Tab or arrow choice.
type Memo = {
  restored: boolean
  selected: number
  selectionRevision: number
  offset: number
  line: ReturnType<typeof revisionSignal<{ text: string; cursor: number }>>
}

// Keys a minimized view lets the host use to scroll the transcript; all others are swallowed.
const transcriptKeys = new Set(['pageUp', 'pageDown', 'home', 'end', 'shift+pageUp', 'shift+pageDown'])

function minimizedView(title: string) {
  return (tui: CustomHost, _theme: unknown, keys: CustomKeys, done: (result: 'restore' | undefined) => void) => {
    let closed = false
    const finish = (result: 'restore' | undefined) => {
      if (closed) return
      closed = true
      done(result)
    }
    const onKey = (key: KeyEvent) => {
      if (closed) return true
      // Escape closes this view, F3 restores it and F2 does nothing.
      if (key.kind === 'press' && !key.afterPaste) {
        if (keys.matches(key, 'tui.select.cancel')) finish(undefined)
        else if (key.id === 'f3') finish('restore')
      }
      return !transcriptKeys.has(key.id) || key.afterPaste === true
    }
    const swallow = () => true
    const caption = `Décision réduite · ${title}`
    const hint = 'F3 : rouvrir le formulaire · Échap : fermer'
    if (!nativeRendering()) {
      return jsx('canvas', {
        onKey,
        onPaste: swallow,
        paint: (columns: number) => {
          const width = Math.max(1, columns)
          return [...wrap(caption, width), ...wrap(hint, width)].slice(0, Math.max(1, tui.size().rows))
        },
      })
    }
    const label = 'Rouvrir le formulaire (F3)'
    const props = {
      role: 'omp.btn',
      text: label,
      actions: { click: 'restore' },
      onAction: (action: string) => {
        if (action === 'restore') finish('restore')
      },
    }
    return jsx('overlay', {
      anchor: 'bottom',
      size: 'sm',
      head: caption,
      onKey,
      onPaste: swallow,
      children: [
        jsx(
          'text',
          { text: 'Lisez la conversation, puis rouvrez le formulaire : rien n’est envoyé.', wrap: 'word' },
          'hint',
        ),
        nativeSupports('button')
          ? jsx('button', props, 'restore')
          : jsx('row', { ...props, children: [jsx('text', { text: label })] }, 'restore'),
        jsx('text', { text: 'Échap : fermer', wrap: 'word' }, 'cancel'),
      ],
    })
  }
}

export async function chooseInTerminal(
  ui: ExtensionContext['ui'],
  title: string,
  rows: readonly TerminalRow[],
  options: readonly Choice[],
  signal?: AbortSignal,
  draft = '',
  mode: Mode = 'decision',
  evidence?: readonly [title: string, rows: readonly Row[]],
): Promise<Answer | undefined> {
  if (signal?.aborted || options.length === 0) return undefined
  const memo: Memo = {
    restored: false,
    selected: 0,
    selectionRevision: 0,
    offset: 0,
    line: revisionSignal({ text: draft, cursor: draft.length }),
  }
  const show = form(title, rows, options, mode, memo, signal, evidence)
  try {
    while (!signal?.aborted) {
      const result = await ui.custom<FormResult>(show, {
        overlay: true,
        fullscreen: true,
        signal,
      })
      if (result !== minimized) return result
      // A small view over the transcript: not fullscreen, so the conversation stays readable.
      const restored = await ui.custom<'restore' | undefined>(minimizedView(title), {
        overlay: true,
        fullscreen: false,
        signal,
      })
      if (restored !== 'restore') return undefined
      memo.restored = true
    }
    return undefined
  } catch (error) {
    if (signal?.aborted) return undefined
    throw error
  }
}

function form(
  title: string,
  rows: readonly TerminalRow[],
  choices: readonly Choice[],
  mode: Mode,
  memo: Memo,
  signal?: AbortSignal,
  evidence?: readonly [string, readonly Row[]],
) {
  const noted = mode !== 'read-only'
  const options: readonly Choice[] = evidence ? [choices[0], ['details', 'Détails'], ...choices.slice(1)] : choices
  const expanded = revisionSignal(false)
  const visibleRows = () => (expanded() && evidence ? [...rows, { heading: evidence[0] }, ...evidence[1]] : rows)
  return (tui: CustomHost, _theme: unknown, keys: CustomKeys, done: (result: FormResult) => void) => {
    let selected = memo.selected
    let selectionRevision = memo.selectionRevision
    let offset = memo.offset
    let maxOffset = 0
    let bodyHeight = 0
    let scroll: Scroll | undefined
    let paintedWidth: number | undefined
    let paintedHeight: number | undefined
    let bodyWidth: number | undefined
    let body: string[] = []
    let actionable = false
    let nativeWidth: number | undefined
    let nativeHeight: number | undefined
    let closed = false
    // On legacy terminals, held keys look like fresh presses even after collapsing evidence.
    let locked: Lock = memo.restored ? 'restore' : mode === 'resume' ? 'resume' : undefined
    let pasted = false
    let armed = false
    const { line } = memo
    const ansiOptions: readonly Choice[] = noted
      ? [...options, ['note', line.peek().text ? 'Modifier la note…' : 'Ajouter une note…']]
      : options
    const revision = revisionSignal(0)
    const refresh = () => revision.update((value) => value + 1)
    const finish = (key: string | undefined) => {
      if (closed || signal?.aborted) return
      if (evidence && (key === 'details' || expanded.peek())) {
        // Never close the overlay to browse evidence: even one tick would leak keys to the composer.
        if (key !== undefined && key !== 'details') return
        locked = expanded.peek() ? 'resume' : undefined
        armed = false
        selected = 0
        offset = 0
        // The native body stays mounted, so its scroll request number must keep increasing.
        bodyWidth = undefined
        actionable = false
        expanded.set(!expanded.peek())
        refresh()
        return
      }
      closed = true
      const feedback = line.peek().text
      done(key === undefined ? undefined : { key, ...(feedback ? { feedback } : {}) })
    }
    const minimize = () => {
      if (closed || signal?.aborted) return
      closed = true
      memo.selected = selected
      memo.selectionRevision = selectionRevision
      memo.offset = offset
      done(minimized)
    }
    const ready = (native: boolean) => {
      const { columns, rows: height } = tui.size()
      if (native) return nativeWidth === columns && nativeHeight === height && columns >= 20 && height >= 5
      return paintedWidth === columns && paintedHeight === height && actionable
    }
    const moveScroll = (by: Scroll['by'], delta: number) => {
      offset = Math.max(0, Math.min(maxOffset, offset + delta))
      scroll = { by, n: (scroll?.n ?? 0) + 1 }
      refresh()
    }
    const moveChoice = (step: number, native: boolean) => {
      locked = undefined
      pasted = false
      const choices = native ? options : ansiOptions
      selected = (selected + step + choices.length) % choices.length
      armed = true
      selectionRevision++
      if (!native) actionable = false
      refresh()
    }
    const onKey = (key: KeyEvent) => {
      if (closed || signal?.aborted || key.kind === 'release') return true
      const cancel = keys.matches(key, 'tui.select.cancel')
      const confirm = keys.matches(key, 'tui.select.confirm')
      if (locked === 'resume' && (cancel || confirm)) return true
      if (cancel) {
        // Only a fresh press leaves the decision pending; a repeat or paste cannot discard the draft.
        if (key.afterPaste) {
          pasted = true
          armed = false
        } else if (key.kind === 'press') finish(undefined)
        return true
      }
      if (key.id === 'f4') {
        // Unlocking neither answers nor arms: a later Tab or arrow must still choose.
        if (locked && key.kind === 'press' && !key.afterPaste) {
          locked = undefined
          refresh()
        }
        return true
      }
      if (key.id === 'f2') {
        // Never an answer: only a fresh press of F2 hides the form; a repeat does nothing.
        if (key.kind === 'press' && !key.afterPaste) minimize()
        return true
      }
      if (key.afterPaste) {
        pasted = true
        armed = false
        return true
      }
      const native = nativeRendering()
      if (native && selected >= options.length) {
        selected = 0
        armed = false
      }
      if (!ready(native)) return true
      const choosing =
        confirm ||
        keys.matches(key, 'tui.input.tab') ||
        (!native && (keys.matches(key, 'tui.editor.cursorRight') || keys.matches(key, 'tui.editor.cursorLeft')))
      // Swallowed, not passed on: the host must not move focus to a button or activate one.
      if (choosing && (locked === 'restore' || key.kind !== 'press')) return true
      if (choosing && expanded.peek()) {
        if (confirm) finish('details')
        return true
      }
      if (confirm) {
        if (!pasted && (armed || (selected === 0 && !memo.restored))) {
          finish((native ? options : ansiOptions)[selected]?.[0])
        }
      } else if (keys.matches(key, 'tui.input.tab')) {
        moveChoice(key.id === 'shift+tab' ? -1 : 1, native)
      } else if (!native && keys.matches(key, 'tui.editor.cursorRight')) {
        moveChoice(1, native)
      } else if (!native && keys.matches(key, 'tui.editor.cursorLeft')) {
        moveChoice(-1, native)
      } else if (keys.matches(key, 'tui.select.up')) moveScroll('line-up', -1)
      else if (keys.matches(key, 'tui.select.down')) moveScroll('line-down', 1)
      else if (keys.matches(key, 'tui.select.pageUp')) moveScroll('page-up', -Math.max(1, bodyHeight))
      else if (keys.matches(key, 'tui.select.pageDown')) moveScroll('page-down', Math.max(1, bodyHeight))
      else if (native) return false
      return true
    }
    const markPaste = () => {
      pasted = true
      armed = false
      return true
    }
    const paint = (columns: number) => {
      revision()
      const { rows: height } = tui.size()
      paintedWidth = columns
      paintedHeight = height
      if (bodyWidth !== columns) {
        bodyWidth = columns
        const width = Math.max(1, columns)
        body = visibleRows().flatMap((row) => {
          if (typeof row === 'string') return wrap(row, width)
          if ('line' in row) {
            const { gutter, text } = noteParts(row)
            const continuation = '| '.padStart(gutter.length)
            // Leave the terminal's auto-wrap cell free for combining marks at the right edge.
            const parts = wrapChars(text, Math.max(1, width - gutter.length - 1))
            return parts.map((part, i) => (i ? continuation : gutter) + part)
          }
          return wrap('heading' in row ? `── ${row.heading} ──` : `${row[0]} ${row[1]}`, width)
        })
      }
      const result = layout(
        columns,
        height,
        title,
        body,
        expanded() ? fold : ansiOptions,
        selected,
        offset,
        line.peek().text,
        noted,
        locked,
      )
      offset = result.offset
      maxOffset = result.maxOffset
      bodyHeight = result.bodyHeight
      actionable = result.actionable
      return result.lines
    }
    const ansi = jsx('canvas', { onKey, onPaste: markPaste, paint })
    if (!nativeRendering()) return ansi
    const content = jsx(
      'col',
      {
        role: 'omp.operator.review.body',
        gap: 'xs',
        scroll: () => {
          revision()
          return scroll
        },
        children: () =>
          visibleRows().map((row, index) => [
            typeof row !== 'string' && 'heading' in row && jsx('spacer', { size: 'sm' }, `gap-${index}`),
            jsx('text', { spans: spans(row), wrap: 'word' }, String(index)),
          ]),
      },
      'body',
    )
    const button = ([key, label, compact]: Choice, index: number) => {
      const caption = compact ?? label
      const props = {
        role: 'omp.btn',
        title: caption === label ? undefined : label,
        // Reveal only after navigation, never past the initial question.
        reveal: () => {
          revision()
          return selectionRevision && selected === index ? { at: 'nearest' as const, n: selectionRevision } : undefined
        },
        text: () => {
          revision()
          return `${selected === index ? '› ' : ''}${caption}`
        },
        actions: { click: key },
        onAction: (action: string) => {
          if (action === key && nativeRendering() && !signal?.aborted && ready(true)) finish(key)
        },
      }
      return nativeSupports('button')
        ? jsx('button', props, key)
        : jsx('row', { ...props, children: [jsx('text', { text: props.text })] }, key)
    }
    const buttons = options.map(button)
    const minimizeProps = {
      role: 'omp.btn',
      title: 'Lire la conversation sans répondre',
      text: 'Réduire (F2)',
      actions: { click: minimized },
      onAction: (action: string) => {
        if (action === minimized && nativeRendering()) minimize()
      },
    }
    const minimizeButton = nativeSupports('button')
      ? jsx('button', minimizeProps, 'minimize')
      : jsx('row', { ...minimizeProps, children: [jsx('text', { text: minimizeProps.text })] }, 'minimize')
    const canEdit = () => !closed && !signal?.aborted && !expanded.peek()
    const note = new UiNode(
      'input',
      {
        role: 'omp.operator.review.note',
        prompt: '> ',
        placeholder: 'Ajouter une note…',
        max: { h: '2lines' },
        sendable: false,
        text: () => line().text,
        cursor: () => line().cursor,
        // The panel routes keys to this single field. Keep host focus on that stable panel.
        onFocus: () => {
          armed = false
        },
        onEdit: (edit: TextEdit) => {
          if (!canEdit()) return
          const current = line.peek()
          if (edit.len !== current.text.length) return
          line.set({
            text: `${current.text.slice(0, edit.from)}${edit.text}${current.text.slice(edit.to)}`,
            cursor: edit.cursor,
          })
          armed = false
        },
      },
      'note',
    )
    // ui.custom focuses the overlay, not the input it draws. Route raw
    // keys through the host's field editor, including selection and paste.
    const editor = noted ? widgetFor(note) : undefined
    const field = widgetContext([note], { focus: () => {}, pageRows: 1 })
    const dock = jsx(
      'col',
      {
        gap: 'sm',
        shrink: 0,
        children: [
          ...(noted
            ? [jsx('text', { text: 'Note facultative (600 caractères max)', wrap: 'word' }, 'note-label'), note]
            : []),
          jsx(
            'text',
            {
              text: () => {
                revision()
                if (locked) return lockHints[locked]
                if (expanded()) return foldHint
                return options.length > 1
                  ? '↑ ↓ : défiler · Tab : choisir · Entrée : valider · F2 : réduire · Échap : laisser en attente'
                  : '↑ ↓ : défiler · F2 : réduire · Entrée ou Échap : fermer'
              },
              wrap: 'word',
            },
            'hints',
          ),
          minimizeButton,
          jsx(
            'row',
            {
              role: 'omp.actions',
              gap: 'sm',
              align: 'center',
              wrap: true,
              children: () => (expanded() ? fold.map(button) : buttons),
            },
            'actions',
          ),
        ],
      },
      'dock',
    )
    const viewportGeneration = revisionSignal(0)
    const viewport = structural(() => {
      const generation = viewportGeneration()
      let width: number | undefined
      let height: number | undefined
      return jsx(
        'canvas',
        {
          hidden: true,
          paint(columns: number) {
            if (generation !== viewportGeneration.peek()) return []
            const rows = tui.size().rows
            if (width !== undefined && (width !== columns || height !== rows)) {
              nativeWidth = undefined
              nativeHeight = undefined
              viewportGeneration.set(generation + 1)
            } else {
              width = columns
              height = rows
              nativeWidth = columns
              nativeHeight = rows
              onCleanup(() => {
                if (generation === viewportGeneration.peek()) {
                  nativeWidth = undefined
                  nativeHeight = undefined
                }
              })
            }
            return []
          },
        },
        `viewport-${generation}`,
      )
    })
    const scroller = jsx('list', { max: () => ({ lines: evidenceLimit(tui.size()) }), children: [content] }, 'evidence')
    // ui.custom focuses the first child once. Neither it nor the note is replaced on disclosure.
    const panel = jsx('col', { gap: 'md', children: [scroller, dock] }, 'dossier')
    return jsx('overlay', {
      anchor: 'center',
      size: 'lg',
      modal: true,
      head: title,
      onKey: (key: KeyEvent) => onKey(key) || !canEdit() || editor?.key?.(note, key, field) === true,
      onPaste: (paste: PasteEvent) => {
        if (!canEdit()) return true
        markPaste()
        if (nativeRendering()) editor?.paste?.(note, paste, field)
        return true
      },
      children: () => {
        if (nativeRendering() && selected >= options.length) {
          selected = 0
          armed = false
        }
        return nativeRendering() ? [panel, viewport()] : [ansi]
      },
    })
  }
}
