import type { ITheme } from '@xterm/xterm'

import { contrast, parseCssColor, type Rgb } from './color-scheme'

const ANSI_NAMES = ['black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white'] as const

/** Read already-resolved canonical roles; the renderer owns no palette engine. */
export function terminalThemeFromStyles(
  styles: Pick<CSSStyleDeclaration, 'getPropertyValue'>
): ITheme {
  const theme: ITheme = {}
  const read = (role: string) => styles.getPropertyValue(`--terminal-${role}`).trim() || undefined
  theme.background = read('background')
  theme.foreground = read('foreground')
  theme.cursor = read('cursor')
  theme.cursorAccent = theme.background
  theme.selectionBackground = read('selection')
  for (const name of ANSI_NAMES) {
    theme[name] = read(`ansi-${name}`)
    const brightName =
      `bright${name[0]!.toUpperCase()}${name.slice(1)}` as `bright${Capitalize<(typeof ANSI_NAMES)[number]>}`
    theme[brightName] = read(`ansi-bright-${name}`)
  }
  return theme
}

/** A CSS colour to RGB 0-255 and alpha 0-1, or undefined when it is not a colour. */
export type ColorResolver = (css: string) => Rgb | undefined

const hexByte = (channel: number) =>
  Math.round(Math.min(255, Math.max(0, channel)))
    .toString(16)
    .padStart(2, '0')

/** `#rrggbb`, or `#rrggbbaa` when `keepAlpha` and the colour is translucent. */
function hexColor(color: Rgb, keepAlpha = false): string {
  const rgb = `#${hexByte(color.r)}${hexByte(color.g)}${hexByte(color.b)}`
  return keepAlpha && color.a < 1 ? `${rgb}${hexByte(color.a * 255)}` : rgb
}

/** Less than this and text on the selection cannot be read. */
const MIN_SELECTION_CONTRAST = 2

/** `color` composited over the opaque `base`. */
function over(color: Rgb, base: Rgb): Rgb {
  const mix = (top: number, bottom: number) => bottom + (top - bottom) * color.a
  return { r: mix(color.r, base.r), g: mix(color.g, base.g), b: mix(color.b, base.b), a: 1 }
}

/**
 * Resolves a CSS colour the way the page draws it: the forms the themes write (hex, rgb(),
 * oklch(), oklab()) directly, any other through a 2D canvas, cached per string.
 */
export function createColorResolver(
  document: Pick<Document, 'createElement'> | undefined
): ColorResolver {
  const cache = new Map<string, Rgb | undefined>()
  let context: CanvasRenderingContext2D | null | undefined
  const viaCanvas = (css: string): Rgb | undefined => {
    if (context === undefined) {
      try {
        const canvas = document?.createElement('canvas')
        if (canvas) canvas.width = canvas.height = 1
        context = canvas?.getContext('2d', { willReadFrequently: true }) ?? null
      } catch {
        context = null
      }
    }
    if (!context) return undefined
    // An invalid colour leaves fillStyle as it was: two different starting values tell.
    context.fillStyle = 'black'
    context.fillStyle = css
    const fromBlack = context.fillStyle
    context.fillStyle = 'white'
    context.fillStyle = css
    if (context.fillStyle !== fromBlack) return undefined
    context.globalCompositeOperation = 'copy'
    context.fillRect(0, 0, 1, 1)
    const [r = 0, g = 0, b = 0, alpha = 0] = context.getImageData(0, 0, 1, 1).data
    return { r, g, b, a: alpha / 255 }
  }
  return (css) => {
    if (cache.has(css)) return cache.get(css)
    const color = parseCssColor(css) ?? viaCanvas(css)
    cache.set(css, color)
    return color
  }
}

/**
 * The theme as xterm should get it: every role an opaque `#rrggbb` (the selection keeps its
 * alpha, which xterm layers itself). A fully transparent background is left out, and a value that
 * is not a colour here is passed on as written.
 *
 * xterm parses anything but hex and rgb() through a canvas of its own, and a colour it cannot
 * read there (one with alpha, or a form that canvas does not take) silently becomes its default:
 * a black background. The DOM renderer then paints the CSS string as given while the WebGL
 * renderer paints the parsed value, so the same theme could look right in one pane and draw a
 * black grid in another. Resolved here once, both renderers, the OSC 10/11 replies and the
 * light/dark reports all get the same colour. A translucent background is made opaque (the WebGL
 * canvas cannot show what is under it) and translucent text colours are laid over it.
 */
export function resolveTerminalTheme(theme: ITheme, resolve: ColorResolver): ITheme {
  const readColor = (value: string | undefined) => (value ? resolve(value) : undefined)
  const background = readColor(theme.background)
  // Fully transparent says nothing about the colour meant: no background, as if unset.
  const base = background && background.a > 0 ? { ...background, a: 1 } : undefined
  const resolved: ITheme = {}
  for (const [role, value] of Object.entries(theme) as [keyof ITheme, unknown][]) {
    if (typeof value !== 'string') continue
    const parsed = readColor(value)
    // A value this cannot read goes to xterm as written: its own parser may know better.
    const next = !parsed
      ? value
      : role === 'background'
        ? base && hexColor(base)
        : role === 'selectionBackground' || role === 'selectionInactiveBackground'
          ? hexColor(parsed, true)
          : hexColor(parsed.a < 1 && base ? over(parsed, base) : parsed)
    if (next) (resolved as Record<string, string>)[role] = next
  }
  // A selection in the text's own colour (ADEA's themes) hides the text: it is drawn reversed.
  const selection = readColor(theme.selectionBackground)
  const text = readColor(theme.foreground)
  if (base && selection && text && contrast(over(selection, base), text) < MIN_SELECTION_CONTRAST)
    resolved.selectionForeground = hexColor(base)
  return resolved
}

/** The colour behind a search match that is not selected, which keeps the colour of its text. */
export function matchBackground(theme: ITheme): string | undefined {
  if (!theme.selectionForeground)
    return /^#[\da-f]{6}$/i.test(theme.selectionBackground ?? '')
      ? theme.selectionBackground
      : undefined
  const cursor = parseCssColor(theme.cursor)
  const background = parseCssColor(theme.background)
  return cursor && background && hexColor(over({ ...cursor, a: 0.25 }, background))
}

/** xterm consumes the shared terminal typography without defining a competing stack. */
export function terminalFontFromStyles(
  styles: Pick<CSSStyleDeclaration, 'fontFamily' | 'fontSize'>
): {
  fontFamily?: string
  fontSize?: number
} {
  const fontFamily = styles.fontFamily.trim() || undefined
  const size = Number.parseFloat(styles.fontSize)
  return { fontFamily, fontSize: Number.isFinite(size) && size > 0 ? size : undefined }
}

/**
 * The text a font load covers: Latin, and one file-icon glyph so the bundled symbols face (Nerd
 * Font icons in the private use area, see globals.css) is ready before xterm paints `ls` icons.
 */
export const TERMINAL_FONT_SAMPLE = `a${String.fromCodePoint(0xf07b)}`

/** Wait for a selected web font before xterm measures and caches its glyphs. */
export function createTerminalFontBinding(
  fonts: Pick<FontFaceSet, 'check' | 'load'>,
  apply: (font: { fontFamily: string; fontSize: number }) => void
): {
  update: (styles: Pick<CSSStyleDeclaration, 'fontFamily' | 'fontSize'>) => void
  /** The latest font asked for is still loading: the grid's cell size is not final yet. */
  pending: () => boolean
  dispose: () => void
} {
  let revision = 0
  let requested: string | undefined
  let disposed = false
  let loading = false
  return {
    update(styles) {
      const { fontFamily, fontSize } = terminalFontFromStyles(styles)
      if (!fontFamily || !fontSize || disposed) return
      const description = `${fontSize}px ${fontFamily}`
      if (description === requested) return
      requested = description
      const currentRevision = ++revision
      const commit = () => {
        if (disposed || currentRevision !== revision) return
        loading = false
        apply({ fontFamily, fontSize })
      }
      if (fonts.check(description, TERMINAL_FONT_SAMPLE)) commit()
      // A failed optional font still uses its declared system fallback. A late
      // completion cannot undo a newer choice or touch a disposed terminal.
      else {
        loading = true
        void fonts.load(description, TERMINAL_FONT_SAMPLE).then(commit, commit)
      }
    },
    pending: () => loading && !disposed,
    dispose() {
      disposed = true
      revision++
    },
  }
}

/**
 * Observe only the surface's bounded ancestor chain, never application content.
 *
 * `apply` runs only when the resolved roles or the code font changed. The
 * chain's `class` and `style` change for many reasons that are not a theme
 * change (a split drag restyles its panes every frame, focus and hover move
 * classes), and every new theme object made xterm rebuild its colours and
 * redraw the whole viewport (WebGL drops its glyph atlas) and the pane re-run
 * an open search.
 *
 * The theme is only read from a surface on the page. Off it (a pane kept across a session switch,
 * or one not inserted yet) every custom property reads as empty, and applying that gave xterm no
 * background: its default black filled the grid, boxed in by the pane's own terminal colour, and
 * nothing re-read it once the pane came back. A read that finds the surface off the page waits;
 * when the surface is laid out again (its size changes, which a re-insertion always does) the
 * chain is observed afresh, as a pane put back can sit under new ancestors, and read again.
 */
export function observeTerminalTheme(
  surface: HTMLElement,
  apply: (theme: ITheme, styles: CSSStyleDeclaration) => void,
  resolveColor: ColorResolver = createColorResolver(surface.ownerDocument)
): () => void {
  const view = surface.ownerDocument.defaultView
  if (!view) return () => undefined
  let frame: number | undefined
  let applied: string | undefined
  /** The surface was seen off the page: read again once it is back. */
  let missed = false
  let chain: HTMLElement[] = []
  const update = () => {
    frame = undefined
    if (!surface.isConnected) {
      missed = true
      return
    }
    missed = false
    if (chainMoved()) observeChain()
    const styles = view.getComputedStyle(surface)
    // Window Opacity's Transparent and Glass keep the theme's own terminal background: a cleared
    // one would leave the WebGL canvas nothing to paint the grid with.
    const theme = resolveTerminalTheme(terminalThemeFromStyles(styles), resolveColor)
    const key = `${JSON.stringify(theme)}\u0000${styles.fontFamily}\u0000${styles.fontSize}`
    if (key === applied) return
    applied = key
    apply(theme, styles)
  }
  const schedule = () => {
    if (frame === undefined) frame = view.requestAnimationFrame(update)
  }
  const observer = new view.MutationObserver(schedule)
  const ancestors = () => {
    const list: HTMLElement[] = []
    for (let ancestor: HTMLElement | null = surface; ancestor; ancestor = ancestor.parentElement)
      list.push(ancestor)
    return list
  }
  const observeChain = () => {
    observer.disconnect()
    chain = ancestors()
    for (const ancestor of chain)
      observer.observe(ancestor, {
        attributes: true,
        attributeFilter: [
          'class',
          'style',
          'data-theme',
          'data-appearance',
          'data-font',
          'data-ui-font',
          'data-content-font',
          'data-code-font',
          'data-terminal-font',
        ],
      })
  }
  const chainMoved = () => {
    const current = ancestors()
    return current.length !== chain.length || current.some((node, index) => node !== chain[index])
  }
  // Resizes are frequent (a split drag); only a return to the page, or a move, reads again.
  const resize =
    typeof view.ResizeObserver === 'function'
      ? new view.ResizeObserver(() => {
          // Taken off the page: whatever changed meanwhile is read once it is back.
          if (!surface.isConnected) {
            missed = true
            return
          }
          if (chainMoved()) {
            observeChain()
            schedule()
          } else if (missed) schedule()
        })
      : undefined
  observeChain()
  resize?.observe(surface)
  update()
  return () => {
    observer.disconnect()
    resize?.disconnect()
    if (frame !== undefined) view.cancelAnimationFrame(frame)
  }
}
