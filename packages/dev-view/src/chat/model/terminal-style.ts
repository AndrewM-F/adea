// Terminal output read for display: its control sequences removed, and the colour
// and style its SGR sequences set kept beside the text as data.
//
// Terminal control sequences are removed before redaction, not after: a control
// byte or an escape sequence inserted inside a token would otherwise split it
// from the pattern that recognises a secret, and the display filter would then
// delete the break and show the token whole. So the style is never in the text
// that is redacted: `parseTerminalOutput` returns the text `stripTerminalControls`
// leaves and the styled runs of it, `followRedaction` moves the runs onto the
// redacted text, and only the renderer writes them back (`terminalSgrText`). Only
// a well-formed SGR (`ESC [ … m`) sets a style; cursor movement, titles, OSC 8
// links and every other sequence only disappear, exactly as before.
const TERMINAL_CONTROLS =
  // oxlint-disable-next-line no-control-regex
  /\u001b\[[0-?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b[@-Z\\-_]/g

export function stripTerminalControls(text: string): string {
  return text.replace(TERMINAL_CONTROLS, '')
}

/**
 * A palette index (0–15 the theme's sixteen, 16–255 the xterm cube and greys) or
 * `#rrggbb`. The shared terminal draws an extended colour as the nearest of the
 * sixteen, so every colour is a theme token with the contrast the theme measured.
 */
export type ChatTerminalColor = number | string

export type ChatTerminalStyle = Readonly<{
  bold?: true
  dim?: true
  italic?: true
  underline?: true
  fg?: ChatTerminalColor
  bg?: ChatTerminalColor
}>

/** A styled run of `text`, in its UTF-16 offsets. Text outside every span is plain. */
export type ChatTerminalSpan = Readonly<{ start: number; end: number; style: ChatTerminalStyle }>

/** A real SGR is short; a longer parameter list is not read, only removed. */
const SGR_MAX = 64
// oxlint-disable-next-line no-control-regex
const SGR = /^\u001b\[([0-9;:]*)m$/
/**
 * A CSI the output ends inside, so far. Chunks are joined before this runs, so
 * only the newest end can be cut; the rest arrives with the next chunk. Bounded,
 * so a long run of digits after a stray `ESC [` is still shown as it is today.
 */
// oxlint-disable-next-line no-control-regex
const CUT_SEQUENCE = /\u001b(?:\[[0-?]{0,64}[ -/]{0,16})?$/

type Mutable = { -readonly [K in keyof ChatTerminalStyle]: ChatTerminalStyle[K] }

const PLAIN: ChatTerminalStyle = Object.freeze({})

function code(token: string): number | undefined {
  if (token === '') return 0
  return /^\d{1,3}$/.test(token) ? Number(token) : undefined
}

/**
 * One `;` parameter as the codes its semicolon form would hold. The colon form
 * (ITU T.416) writes an extended colour as one parameter, `38:5:n` or
 * `38:2:[colour space]:r:g:b`, and an underline style as `4:n`, where `4:0`
 * turns underline off. Any other colon parameter is read and not drawn.
 */
function parameterCodes(parameter: string): (number | undefined)[] {
  if (!parameter.includes(':')) return [code(parameter)]
  const parts = parameter.split(':')
  const head = code(parts[0]!)
  if (head === 4) return [code(parts[1]!) === 0 ? 24 : 4]
  if (head !== 38 && head !== 48)
    return parts.map(code).some((value) => value === undefined) ? [undefined] : []
  // `38:2::r:g:b` names an (empty) colour space before the channels; `38:2:r:g:b` does not.
  const channels =
    parts[1] === '2' && parts.length === 6 ? [parts[0]!, parts[1], ...parts.slice(3)] : parts
  return channels.map(code)
}

/**
 * The style after one SGR parameter list. A list that is too long, holds a number
 * that is not one, or ends an extended colour early changes nothing: a malformed
 * sequence is dropped whole rather than half-applied.
 */
function applySgr(style: ChatTerminalStyle, parameters: string): ChatTerminalStyle {
  if (parameters.length > SGR_MAX) return style
  const codes = parameters.split(';').flatMap(parameterCodes)
  if (codes.some((value) => value === undefined)) return style
  const byte = (at: number) => {
    const value = codes[at]
    return value !== undefined && value <= 255 ? value : undefined
  }
  let next: Mutable = { ...style }
  for (let index = 0; index < codes.length; index += 1) {
    const value = codes[index]!
    if (value === 0) next = {}
    else if (value === 1) next.bold = true
    else if (value === 2) next.dim = true
    else if (value === 3) next.italic = true
    else if (value === 4) next.underline = true
    else if (value === 22) {
      delete next.bold
      delete next.dim
    } else if (value === 23) delete next.italic
    else if (value === 24) delete next.underline
    else if (value >= 30 && value <= 37) next.fg = value - 30
    else if (value === 39) delete next.fg
    else if (value >= 40 && value <= 47) next.bg = value - 40
    else if (value === 49) delete next.bg
    else if (value >= 90 && value <= 97) next.fg = value - 82
    else if (value >= 100 && value <= 107) next.bg = value - 92
    else if (value === 38 || value === 48) {
      let color: ChatTerminalColor | undefined
      if (codes[index + 1] === 5 && byte(index + 2) !== undefined) {
        color = byte(index + 2)
        index += 2
      } else if (codes[index + 1] === 2) {
        const channels = [byte(index + 2), byte(index + 3), byte(index + 4)]
        if (channels.every((channel) => channel !== undefined))
          color = `#${channels.map((channel) => channel.toString(16).padStart(2, '0')).join('')}`
        index += 4
      }
      if (color === undefined) return style
      if (value === 38) next.fg = color
      else next.bg = color
    }
    // Every other code (blink, reverse, strike, fonts, …) is read and not drawn.
  }
  return next
}

/**
 * The text `stripTerminalControls` would leave, and the styled runs of it. A
 * sequence the output ends inside is held back until the chunk that completes it.
 */
export function parseTerminalOutput(raw: string): {
  text: string
  spans: ChatTerminalSpan[]
} {
  const cut = CUT_SEQUENCE.exec(raw)
  const input = cut === null ? raw : raw.slice(0, cut.index)
  // Styles are shared by value within one parse so equal neighbours merge by reference.
  const interned = new Map<string, ChatTerminalStyle>([['{}', PLAIN]])
  const intern = (style: ChatTerminalStyle) => {
    const key = JSON.stringify(style, Object.keys(style).toSorted())
    const known = interned.get(key)
    if (known) return known
    interned.set(key, style)
    return style
  }
  const spans: { start: number; end: number; style: ChatTerminalStyle }[] = []
  let text = ''
  let style = PLAIN
  const emit = (part: string) => {
    if (part === '') return
    const start = text.length
    text += part
    if (style === PLAIN) return
    const previous = spans.at(-1)
    if (previous?.end === start && previous.style === style) previous.end = text.length
    else spans.push({ start, end: text.length, style })
  }
  let last = 0
  for (const match of input.matchAll(TERMINAL_CONTROLS)) {
    emit(input.slice(last, match.index))
    last = match.index + match[0].length
    const sgr = SGR.exec(match[0])
    if (sgr) style = intern(applySgr(style, sgr[1]!))
  }
  emit(input.slice(last))
  return { text, spans }
}

/**
 * The spans moved onto the redacted text. `sources` gives, per code unit of that
 * text, the unit of the parsed text it came from (`redactDisplay` with `trace`),
 * which only moves forward; a replacement takes the style where its match began.
 */
export function followRedaction(
  spans: readonly ChatTerminalSpan[],
  sources: readonly number[]
): ChatTerminalSpan[] {
  const moved: { start: number; end: number; style: ChatTerminalStyle }[] = []
  let span = 0
  for (let at = 0; at < sources.length; at += 1) {
    const source = sources[at]!
    while (span < spans.length && spans[span]!.end <= source) span += 1
    const current = spans[span]
    if (current === undefined) break
    if (source < current.start) continue
    const previous = moved.at(-1)
    if (previous?.end === at && previous.style === current.style) previous.end = at + 1
    else moved.push({ start: at, end: at + 1, style: current.style })
  }
  return moved
}

function sgrParameters(style: ChatTerminalStyle): string {
  const codes = ['0']
  if (style.bold) codes.push('1')
  if (style.dim) codes.push('2')
  if (style.italic) codes.push('3')
  if (style.underline) codes.push('4')
  for (const [color, base] of [
    [style.fg, 30],
    [style.bg, 40],
  ] as const) {
    if (typeof color === 'number' && Number.isInteger(color) && color >= 0 && color <= 255)
      codes.push(
        color < 8
          ? `${base + color}`
          : color < 16
            ? `${base + 60 + color - 8}`
            : `${base + 8};5;${color}`
      )
    else if (typeof color === 'string' && /^#[0-9a-f]{6}$/.test(color))
      codes.push(
        `${base + 8};2;${[1, 3, 5].map((at) => Number.parseInt(color.slice(at, at + 2), 16)).join(';')}`
      )
  }
  return codes.join(';')
}

/**
 * The redacted text with its styles written back as SGR, for the shared terminal,
 * whose parser draws them as theme-coloured spans of text nodes. The text has no
 * escape byte of its own (redaction removed every control character), so the
 * only sequences here are these, built from validated numbers. A run opens with a
 * reset and nothing closes the last one, so output that grows keeps its earlier
 * string as a prefix and the terminal parses only what was appended.
 */
export function terminalSgrText(text: string, spans: readonly ChatTerminalSpan[]): string {
  let written = ''
  let at = 0
  for (const span of spans) {
    const start = Math.max(at, Math.min(span.start, text.length))
    const end = Math.max(start, Math.min(span.end, text.length))
    if (start > at) written += `${at > 0 ? '\u001b[0m' : ''}${text.slice(at, start)}`
    if (end > start) written += `\u001b[${sgrParameters(span.style)}m${text.slice(start, end)}`
    at = end
  }
  if (at < text.length) written += `${at > 0 ? '\u001b[0m' : ''}${text.slice(at)}`
  return written
}
