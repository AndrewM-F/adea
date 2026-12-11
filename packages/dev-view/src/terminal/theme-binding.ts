import type { ITheme } from '@xterm/xterm'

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
 */
export function observeTerminalTheme(
  surface: HTMLElement,
  apply: (theme: ITheme, styles: CSSStyleDeclaration) => void
): () => void {
  const view = surface.ownerDocument.defaultView
  if (!view) return () => undefined
  let frame: number | undefined
  let applied: string | undefined
  const update = () => {
    frame = undefined
    const styles = view.getComputedStyle(surface)
    // Window Opacity's Transparent and Glass keep the theme's own terminal background: a cleared
    // one drew the grid pitch black on macOS (the WebGL canvas), framed by the pane's fill.
    const theme = terminalThemeFromStyles(styles)
    const key = `${JSON.stringify(theme)}\u0000${styles.fontFamily}\u0000${styles.fontSize}`
    if (key === applied) return
    applied = key
    apply(theme, styles)
  }
  const observer = new view.MutationObserver(() => {
    if (frame === undefined) frame = view.requestAnimationFrame(update)
  })
  for (let ancestor: HTMLElement | null = surface; ancestor; ancestor = ancestor.parentElement)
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
  update()
  return () => {
    observer.disconnect()
    if (frame !== undefined) view.cancelAnimationFrame(frame)
  }
}
