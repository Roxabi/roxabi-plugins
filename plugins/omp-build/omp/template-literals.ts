/**
 * Template literals in tool content, found by a small JavaScript lexer that skips
 * comments and string literals and follows `${…}` interpolations, nested templates
 * included. Hashline `edit` bodies are read with their `+` line prefixes removed.
 * The lexer assumes complete source: an edit fragment that starts inside a template,
 * or a regex literal holding a quote or backtick, throws it off. guards.ts pairs it
 * with a per-backtick scan for that reason.
 */

/** One template literal: its text with each `${…}` replaced by `?`, and its tag. */
export interface TemplateLiteral {
  readonly literal: string
  readonly interpolates: boolean
  /** Tagged `sql`, `Prisma.sql`, `sql<T>`: the tag parameterizes the interpolations. */
  readonly sqlTagged: boolean
}

interface Cursor {
  readonly src: string
  readonly hashline: boolean
  i: number
  readonly out: TemplateLiteral[]
}

/** Code state: `pending` after the word `sql`, `generic` inside its `<…>` type arguments, open braces. */
interface CodeState {
  pending: boolean
  generic: number
  braces: number
}

const HASHLINE_HEADER = /^\[[^\]\n]+#[0-9A-F]{4}\]$/m
const WORD_CHAR = /[\w$]/

export function scanTemplateLiterals(src: string): TemplateLiteral[] {
  const cur: Cursor = { src, hashline: HASHLINE_HEADER.test(src), i: 0, out: [] }
  scanCode(cur, false)
  return cur.out
}

/** Lexes code to the end, or, inside an interpolation, to its closing `}`. */
function scanCode(cur: Cursor, interpolation: boolean): void {
  const state: CodeState = { pending: false, generic: 0, braces: 0 }
  while (cur.i < cur.src.length) {
    if (skipTrivia(cur)) continue
    const closes = cur.src.charAt(cur.i) === '}' && state.braces === 0 && state.generic === 0
    if (interpolation && closes) {
      cur.i++
      return
    }
    scanToken(cur, state)
  }
}

function scanToken(cur: Cursor, state: CodeState): void {
  const c = cur.src.charAt(cur.i)
  if (c === '`') {
    cur.i++
    scanTemplate(cur, state.pending && state.generic === 0)
    state.pending = false
  } else if (c === "'" || c === '"') {
    skipString(cur, c)
    if (state.generic === 0) state.pending = false
  } else if (WORD_CHAR.test(c)) {
    const word = readWord(cur)
    if (state.generic === 0) state.pending = word === 'sql'
  } else {
    onPunctuator(state, c)
    cur.i++
  }
}

function onPunctuator(state: CodeState, c: string): void {
  if (c === '{') state.braces++
  if (c === '}') state.braces--
  if (state.generic > 0) {
    if (c === '<') state.generic++
    if (c === '>') state.generic--
  } else if (state.pending && c === '<') {
    state.generic = 1
  } else {
    state.pending = false
  }
}

function scanTemplate(cur: Cursor, sqlTagged: boolean): void {
  const parts: string[] = []
  let interpolates = false
  let from = cur.i
  while (cur.i < cur.src.length && cur.src.charAt(cur.i) !== '`') {
    if (cur.src.charAt(cur.i) === '\\') {
      cur.i += 2
    } else if (cur.src.startsWith('${', cur.i)) {
      parts.push(cur.src.slice(from, cur.i), '?')
      interpolates = true
      cur.i += 2
      scanCode(cur, true)
      from = cur.i
    } else {
      cur.i++
    }
  }
  parts.push(cur.src.slice(from, Math.min(cur.i, cur.src.length)))
  cur.i++
  const literal = cur.hashline ? parts.join('').replace(/\n\+/g, '\n') : parts.join('')
  cur.out.push({ literal, interpolates, sqlTagged })
}

/** Skips whitespace, a comment, or a hashline `+` line prefix; false when none starts here. */
function skipTrivia(cur: Cursor): boolean {
  const { src } = cur
  const c = src.charAt(cur.i)
  if (/\s/.test(c) || (cur.hashline && c === '+' && (cur.i === 0 || src.charAt(cur.i - 1) === '\n'))) {
    cur.i++
    return true
  }
  if (src.startsWith('//', cur.i)) {
    const end = src.indexOf('\n', cur.i)
    cur.i = end === -1 ? src.length : end
    return true
  }
  if (src.startsWith('/*', cur.i)) {
    const end = src.indexOf('*/', cur.i + 2)
    cur.i = end === -1 ? src.length : end + 2
    return true
  }
  return false
}

/** Skips a quoted string; an unescaped line break ends it, as in JavaScript. */
function skipString(cur: Cursor, quote: string): void {
  cur.i++
  while (cur.i < cur.src.length) {
    const c = cur.src.charAt(cur.i)
    if (c === '\\') cur.i += 2
    else if (c === quote) {
      cur.i++
      return
    } else if (c === '\n') return
    else cur.i++
  }
}

function readWord(cur: Cursor): string {
  const start = cur.i
  while (cur.i < cur.src.length && WORD_CHAR.test(cur.src.charAt(cur.i))) cur.i++
  return cur.src.slice(start, cur.i)
}
