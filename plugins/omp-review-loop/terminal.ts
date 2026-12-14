import type { ExtensionContext } from '@oh-my-pi/pi-coding-agent'
import type { KeyEvent } from '@oh-my-pi/pi-tui'
import { jsx } from '@oh-my-pi/pi-tui/element'
import { nativeRendering, nativeSupports } from '@oh-my-pi/pi-tui/host'
import { onCleanup, signal as revisionSignal, structural } from '@oh-my-pi/pi-tui/reactive'
import type { Row } from './dialog.ts'

type Scroll = { by: 'line-up' | 'line-down' | 'page-up' | 'page-down'; n: number }
type Choice = readonly [key: string, label: string, compact?: string]

function spans(row: Row) {
  if (typeof row === 'string') return [{ t: row }]
  if ('heading' in row) return [{ t: row.heading, s: 'strong accent' }]
  return [{ t: row[0], s: 'strong' }, { t: ` ${row[1]}` }]
}

// Tern list lines are taller than terminal rows. Budget half the rows (below
// OMP's narrow-pane expansion threshold), reserving more for wrapped buttons.
function bodyLines({ columns, rows }: { columns: number; rows: number }) {
  const reserve = columns < 52 ? 11 : columns < 75 ? 9 : 7
  return Math.max(1, Math.floor(rows / 2) - reserve)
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

function layout(
  columns: number,
  height: number,
  title: string,
  body: readonly string[],
  options: readonly Choice[],
  selected: number,
  offset: number,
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
  const hints = wrap('Tab / ← → : choisir · Entrée : valider · ↑ ↓ / Pg : défiler · Échap : fermer', width)
  const available = height - heading.length - hints.length
  // In a short split, cycle through one full label at a time rather than
  // letting the action list take the last scrollable line of evidence.
  if (actions.length >= available) {
    actions = wrap(`‹ ${selected + 1}/${options.length} › ${options[selected][1]}`, width)
  }
  const bodyHeight = available - actions.length
  if (columns < 20 || height < 5 || bodyHeight < 1) {
    return {
      lines: wrap('Fenêtre trop petite · Échap : fermer', width).slice(0, Math.max(0, height)),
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
    lines: [...heading, ...visible, ...hints, ...actions],
    offset: position,
    maxOffset,
    bodyHeight,
    actionable: true,
  }
}

export async function chooseInTerminal(
  ui: ExtensionContext['ui'],
  title: string,
  rows: readonly Row[],
  options: readonly Choice[],
  view: 'card' | 'dossier',
  signal?: AbortSignal,
): Promise<string | undefined> {
  if (signal?.aborted || options.length === 0) return undefined
  try {
    return await ui.custom<string | undefined>(
      (tui, _theme, keys, done) => {
        let selected = 0
        let selectionRevision = 0
        let offset = 0
        let maxOffset = 0
        let bodyHeight = 0
        let scroll: Scroll | undefined
        let paintedWidth: number | undefined
        let paintedHeight: number | undefined
        let bodyWidth: number | undefined
        let body: string[] = []
        let actionable = false
        let nativeWidth: number | undefined
        let closed = false
        let pasted = false
        const revision = revisionSignal(0)
        const refresh = () => revision.update((value) => value + 1)
        const finish = (value: string | undefined) => {
          if (closed || signal?.aborted) return
          closed = true
          done(value)
        }
        const ready = (native: boolean) => {
          const { columns, rows: height } = tui.size()
          if (native) return nativeWidth === columns && columns >= 20 && height >= 5
          return paintedWidth === columns && paintedHeight === height && actionable
        }
        const moveScroll = (by: Scroll['by'], delta: number) => {
          offset = Math.max(0, Math.min(maxOffset, offset + delta))
          scroll = { by, n: (scroll?.n ?? 0) + 1 }
          refresh()
        }
        const moveChoice = (step: number, native: boolean) => {
          pasted = false
          selected = (selected + step + options.length) % options.length
          selectionRevision++
          if (!native) actionable = false
          refresh()
        }
        const onKey = (key: KeyEvent) => {
          if (closed || signal?.aborted || key.kind === 'release') return true
          if (keys.matches(key, 'tui.select.cancel')) {
            finish(undefined)
            return true
          }
          if (key.afterPaste) {
            pasted = true
            return true
          }
          const native = nativeRendering()
          if (!ready(native)) return true
          if (keys.matches(key, 'tui.select.confirm')) {
            if (!pasted) finish(options[selected]?.[0])
          } else if (keys.matches(key, 'tui.input.tab') || keys.matches(key, 'tui.editor.cursorRight')) {
            moveChoice(1, native)
          } else if (keys.matches(key, 'tui.editor.cursorLeft')) {
            moveChoice(-1, native)
          } else if (keys.matches(key, 'tui.select.up')) moveScroll('line-up', -1)
          else if (keys.matches(key, 'tui.select.down')) moveScroll('line-down', 1)
          else if (keys.matches(key, 'tui.select.pageUp')) moveScroll('page-up', -Math.max(1, bodyHeight))
          else if (keys.matches(key, 'tui.select.pageDown')) moveScroll('page-down', Math.max(1, bodyHeight))
          return true
        }
        const onPaste = () => {
          pasted = true
          return true
        }
        const ansi = jsx('canvas', {
          onKey,
          onPaste,
          paint(columns: number) {
            revision()
            const { rows: height } = tui.size()
            paintedWidth = columns
            paintedHeight = height
            if (bodyWidth !== columns) {
              bodyWidth = columns
              const width = Math.max(1, columns)
              body = rows.flatMap((row) => {
                if (typeof row === 'string') return wrap(row, width)
                return wrap('heading' in row ? `── ${row.heading} ──` : `${row[0]} ${row[1]}`, width)
              })
            }
            const result = layout(columns, height, title, body, options, selected, offset)
            offset = result.offset
            maxOffset = result.maxOffset
            bodyHeight = result.bodyHeight
            actionable = result.actionable
            return result.lines
          },
        })
        if (!nativeRendering()) return ansi
        const card = view === 'card'
        const content = jsx(
          'col',
          {
            role: 'omp.operator.review.body',
            gap: 'xs',
            scroll: () => {
              revision()
              return scroll
            },
            children: rows.map((row, index) => [
              typeof row !== 'string' && 'heading' in row && jsx('spacer', { size: 'sm' }, `gap-${index}`),
              jsx('text', { spans: spans(row), wrap: 'word' }, String(index)),
            ]),
          },
          'body',
        )
        const buttons = options.map(([key, label, compact], index) => {
          const caption = compact ?? label
          const props = {
            role: 'omp.btn',
            title: caption === label ? undefined : label,
            // Reveal only after navigation, never past the initial question.
            reveal: () => {
              revision()
              return selectionRevision && selected === index
                ? { at: 'nearest' as const, n: selectionRevision }
                : undefined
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
        })
        const dock = jsx(
          'col',
          {
            gap: 'sm',
            shrink: 0,
            children: [
              jsx(
                'text',
                {
                  text: card
                    ? 'Tab : choisir · Entrée : valider · Échap : laisser en attente'
                    : '↑ ↓ : défiler · Tab : choisir · Entrée : valider · Échap : laisser en attente',
                  wrap: 'word',
                },
                'hints',
              ),
              jsx('row', { role: 'omp.actions', gap: 'sm', align: 'center', wrap: true, children: buttons }, 'actions'),
            ],
          },
          'dock',
        )
        const viewportGeneration = revisionSignal(0)
        const viewport = structural(() => {
          const generation = viewportGeneration()
          let width: number | undefined
          return jsx(
            'canvas',
            {
              hidden: true,
              paint(columns: number) {
                if (generation !== viewportGeneration.peek()) return []
                if (width !== undefined && width !== columns) {
                  nativeWidth = undefined
                  viewportGeneration.set(generation + 1)
                } else {
                  width = columns
                  nativeWidth = columns
                  onCleanup(() => {
                    if (generation === viewportGeneration.peek()) nativeWidth = undefined
                  })
                }
                return []
              },
            },
            `viewport-${generation}`,
          )
        })
        // Only the evidence scrolls; the modal owns its title and actions.
        const scroller = jsx('list', { max: () => ({ lines: bodyLines(tui.size()) }), children: [content] }, 'evidence')
        const panel = jsx('col', { gap: 'md', children: [scroller, dock] }, view)
        return jsx('overlay', {
          anchor: 'center',
          size: card ? 'md' : 'lg',
          modal: true,
          head: title,
          onKey,
          onPaste,
          children: () => (nativeRendering() ? [panel, viewport()] : [ansi]),
        })
      },
      { overlay: true, fullscreen: true, signal },
    )
  } catch (error) {
    if (signal?.aborted) return undefined
    throw error
  }
}
