/*
 * What a terminal tells the programs in it about its colours, beyond the theme xterm already
 * reports: whether it is dark or light, and when that changes.
 *
 * Agent TUIs build their own theme from the terminal's (Pi's system theme, Codex, OpenCode, Neovim).
 * They ask for the default colours and the 16-colour palette (OSC 10, 11 and 4, which xterm answers
 * from the theme Appearance resolved), ask whether the terminal is dark or light (CSI ? 996 n), and
 * subscribe to light/dark changes (mode 2031, answered with CSI ? 997 ; 1|2 n). Programs that read
 * only the environment get COLORFGBG from the shell, set from the same classification.
 *
 * OSC 11 is answered from the theme Appearance resolved, so a background xterm cannot parse is
 * never reported as black.
 */
import type { IDisposable, ITheme, Terminal } from '@xterm/xterm'

export type TerminalColorScheme = 'dark' | 'light'

/** Mode 2031: the program asks to hear when the terminal switches between dark and light. */
export const COLOR_SCHEME_UPDATES_MODE = 2031
/** CSI ? 996 n: the program asks whether the terminal is dark or light now. */
export const COLOR_SCHEME_QUERY = 996

/** The reply to a 996 query, and the notification sent to programs in mode 2031. */
export function colorSchemeReport(scheme: TerminalColorScheme): string {
  return `\x1b[?997;${scheme === 'dark' ? 1 : 2}n`
}

/**
 * COLORFGBG (`fg;bg`, palette indexes) for programs that only look at the environment: the
 * convention Vim, Pi and others read, white on black or black on white.
 */
export function colorFgBg(scheme: TerminalColorScheme): string {
  return scheme === 'dark' ? '15;0' : '0;15'
}

/** One rgb() channel: a number 0-255 or a percentage. */
function rgbChannel(part: string): number {
  return part.endsWith('%') ? (Number.parseFloat(part) / 100) * 255 : Number.parseFloat(part)
}

/** sRGB channel 0-255 to linear light. */
function linear(channel: number): number {
  const value = Math.min(255, Math.max(0, channel)) / 255
  return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4
}

/** A channel 0-255 as the four hex digits OSC colour replies use. */
function oscChannel(part: number): string {
  const byte = Math.round(Math.min(255, Math.max(0, part)))
    .toString(16)
    .padStart(2, '0')
  return byte + byte
}

/** Whether DECSET/DECRST parameters name mode 2031. */
function hasColorSchemeMode(params: (number | number[])[]): boolean {
  return params.some((param) =>
    Array.isArray(param)
      ? param.includes(COLOR_SCHEME_UPDATES_MODE)
      : param === COLOR_SCHEME_UPDATES_MODE
  )
}

export type Rgb = Readonly<{ r: number; g: number; b: number; a: number }>

/** An alpha component: a number 0-1 or a percentage; absent is opaque. */
function alphaComponent(part: string | undefined): number {
  if (part === undefined) return 1
  return part.endsWith('%') ? Number.parseFloat(part) / 100 : Number.parseFloat(part)
}

/** Linear-light sRGB 0-1 to an encoded channel 0-255, clipped to the sRGB gamut. */
function encodeSrgb(value: number): number {
  const clipped = Math.min(1, Math.max(0, value))
  const encoded = clipped <= 0.0031308 ? 12.92 * clipped : 1.055 * clipped ** (1 / 2.4) - 0.055
  return encoded * 255
}

/** One `oklch()`/`oklab()` component; a percentage scales to `percentScale`, `none` is 0. */
function component(part: string, percentScale: number): number {
  if (part === 'none') return 0
  return part.endsWith('%')
    ? (Number.parseFloat(part) / 100) * percentScale
    : Number.parseFloat(part)
}

/**
 * `oklch()` and `oklab()`, the form every catalogue theme writes its `--terminal-*` roles in
 * (`@adea-ai/ui` theme-variants.css). Browsers keep that form in computed styles, so a reader of
 * the roles meets it as written. Converted to sRGB as a browser draws it (out-of-gamut channels
 * clip, as the canvas does).
 */
function parseOklab(color: string): Rgb | undefined {
  const match = /^(oklch|oklab)\(([^)]*)\)$/.exec(color)
  if (!match) return undefined
  const [body = '', alphaPart] = match[2]!.split('/')
  const parts = body.trim().split(/\s+/)
  if (parts.length !== 3) return undefined
  const lightness = component(parts[0]!, 1)
  let a: number
  let b: number
  if (match[1] === 'oklch') {
    const chroma = component(parts[1]!, 0.4)
    const hue = component(parts[2]!.replace(/deg$/, ''), 1)
    a = chroma * Math.cos((hue * Math.PI) / 180)
    b = chroma * Math.sin((hue * Math.PI) / 180)
  } else {
    a = component(parts[1]!, 0.4)
    b = component(parts[2]!, 0.4)
  }
  const alpha = alphaComponent(alphaPart?.trim())
  if (![lightness, a, b, alpha].every(Number.isFinite)) return undefined
  const l = (lightness + 0.3963377774 * a + 0.2158037573 * b) ** 3
  const m = (lightness - 0.1055613458 * a - 0.0638541728 * b) ** 3
  const s = (lightness - 0.0894841775 * a - 1.291485548 * b) ** 3
  return {
    r: encodeSrgb(4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s),
    g: encodeSrgb(-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s),
    b: encodeSrgb(-0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s),
    a: Math.min(1, Math.max(0, alpha)),
  }
}

/**
 * A resolved CSS colour as RGB 0-255 (hex, rgb(), rgba(), oklch() or oklab()), or undefined for
 * any other form.
 */
export function parseCssColor(value: string | undefined): Rgb | undefined {
  const color = value?.trim().toLowerCase()
  if (!color) return undefined
  const oklab = parseOklab(color)
  if (oklab) return oklab
  const hex = /^#([\da-f]{3,4}|[\da-f]{6}|[\da-f]{8})$/.exec(color)?.[1]
  if (hex) {
    const long = hex.length <= 4 ? [...hex].map((digit) => digit + digit).join('') : hex
    const channel = (index: number) => Number.parseInt(long.slice(index * 2, index * 2 + 2), 16)
    return {
      r: channel(0),
      g: channel(1),
      b: channel(2),
      a: long.length === 8 ? channel(3) / 255 : 1,
    }
  }
  const functional = /^rgba?\(([^)]*)\)$/.exec(color)?.[1]
  if (!functional) return undefined
  const parts = functional
    .replace('/', ' ')
    .split(/[\s,]+/)
    .filter(Boolean)
  if (parts.length < 3) return undefined
  const [r, g, b] = parts.slice(0, 3).map(rgbChannel)
  const a = alphaComponent(parts[3])
  if ([r, g, b, a].some((part) => part === undefined || !Number.isFinite(part))) return undefined
  return { r: r!, g: g!, b: b!, a }
}

function luminance({ r, g, b }: Rgb): number {
  return 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b)
}

/** WCAG contrast between two opaque colours: 1 is none. */
export function contrast(a: Rgb, b: Rgb): number {
  const [high, low] = [luminance(a) + 0.05, luminance(b) + 0.05].toSorted((x, y) => y - x)
  return high! / low!
}

/**
 * Dark or light for a background: the one that text of either extreme reads better on. Black text
 * on it has more contrast than white text exactly when its relative luminance is above ~0.179.
 * Undefined for a colour this cannot read (a transparent or unparsed value).
 */
export function colorSchemeOfBackground(
  value: string | undefined
): TerminalColorScheme | undefined {
  const color = parseCssColor(value)
  if (!color || color.a < 0.5) return undefined
  const contrastWithBlack = (luminance(color) + 0.05) / 0.05
  const contrastWithWhite = 1.05 / (luminance(color) + 0.05)
  return contrastWithBlack > contrastWithWhite ? 'light' : 'dark'
}

/** `rgb:rrrr/gggg/bbbb`, the form xterm and other terminals answer OSC 10/11 with. */
export function oscColor(value: string | undefined): string | undefined {
  const color = parseCssColor(value)
  if (!color) return undefined
  return `rgb:${oscChannel(color.r)}/${oscChannel(color.g)}/${oscChannel(color.b)}`
}

type ParserHost = Pick<Terminal, 'parser'>

export type ColorSchemeReports = Readonly<{
  /**
   * The theme as Appearance resolved it. A change
   * of dark/light notifies the programs in mode 2031.
   */
  update: (theme: ITheme) => void
  /** Whether the program asked for light/dark notifications. */
  subscribed: () => boolean
  scheme: () => TerminalColorScheme | undefined
  dispose: () => void
}>

/**
 * Answers 996 queries, tracks mode 2031 and notifies on a light/dark switch, and reports the real
 * background Appearance resolved. `reply` sends bytes to the program as the
 * terminal's own answer (xterm's `input(data, false)`).
 */
export function installColorSchemeReports(
  terminal: ParserHost,
  reply: (data: string) => void
): ColorSchemeReports {
  let theme: ITheme = {}
  let scheme: TerminalColorScheme | undefined
  let subscribed = false
  const disposables: IDisposable[] = []
  // DECSET/DECRST may carry several modes at once; xterm's own handler still runs for the others.
  disposables.push(
    terminal.parser.registerCsiHandler({ prefix: '?', final: 'h' }, (params) => {
      if (hasColorSchemeMode(params)) subscribed = true
      return false
    }),
    terminal.parser.registerCsiHandler({ prefix: '?', final: 'l' }, (params) => {
      if (hasColorSchemeMode(params)) subscribed = false
      return false
    }),
    terminal.parser.registerCsiHandler({ prefix: '?', final: 'n' }, (params) => {
      if (params.length !== 1 || params[0] !== COLOR_SCHEME_QUERY) return false
      // A terminal that does not know yet stays silent, as one without the feature would.
      if (scheme) reply(colorSchemeReport(scheme))
      return true
    }),
    // OSC 11 ; ?: the resolved background, never xterm's black for one it cannot parse.
    terminal.parser.registerOscHandler(11, (data) => {
      if (data.trim() !== '?') return false
      const background = oscColor(theme.background)
      if (!background) return false
      reply(`\x1b]11;${background}\x1b\\`)
      return true
    })
  )
  return {
    update(next) {
      theme = next
      const nextScheme = colorSchemeOfBackground(next.background)
      if (!nextScheme || nextScheme === scheme) return
      const previous = scheme
      scheme = nextScheme
      // The first theme is the terminal's starting state, not a switch.
      if (previous && subscribed) reply(colorSchemeReport(nextScheme))
    },
    subscribed: () => subscribed,
    scheme: () => scheme,
    dispose() {
      for (const disposable of disposables.splice(0)) disposable.dispose()
    },
  }
}

const taken = () => true
const asked = (data: string) => data.split(';').some((part) => part.trim() === '?')

/**
 * For a terminal whose host keeps its own copy of the screen and answers the program there: takes
 * every query the renderer would answer too, so the program hears one reply and not two.
 */
export function installHostAnswers(terminal: ParserHost): IDisposable {
  const { parser } = terminal
  const disposables = [
    // Device attributes, status and cursor position, and mode reports.
    parser.registerCsiHandler({ final: 'c' }, taken),
    parser.registerCsiHandler({ prefix: '>', final: 'c' }, taken),
    parser.registerCsiHandler({ final: 'n' }, taken),
    parser.registerCsiHandler({ prefix: '?', final: 'n' }, taken),
    parser.registerCsiHandler({ intermediates: '$', final: 'p' }, taken),
    parser.registerCsiHandler({ prefix: '?', intermediates: '$', final: 'p' }, taken),
    parser.registerDcsHandler({ intermediates: '$', final: 'q' }, taken),
    // Colours: a program may also set these, which stays the renderer's work.
    ...[4, 10, 11, 12].map((code) => parser.registerOscHandler(code, asked)),
  ]
  return {
    dispose() {
      for (const disposable of disposables) disposable.dispose()
    },
  }
}

const byte = (part: number) => Math.round(Math.min(255, Math.max(0, part)))

/** A resolved CSS colour as 0xRRGGBB. */
export function packedColor(value: string | undefined): number | undefined {
  const color = parseCssColor(value)
  if (!color) return undefined
  return byte(color.r) * 0x10000 + byte(color.g) * 0x100 + byte(color.b)
}
