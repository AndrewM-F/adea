// Tells the shell whether the app's terminals are dark or light, so a new terminal starts with
// COLORFGBG for programs that read only the environment (agent TUIs, Vim), and their colours, which
// Herdr Core answers programs that ask the terminal with. The terminals' own
// background decides, classified as the panes do for their light/dark reports; it changes with the
// theme, the mode and the OS appearance, all of which restyle the document root.
import {
  colorSchemeOfBackground,
  parseCssColor,
  type TerminalColorScheme,
} from '@adea-ai/dev-view/terminal-color-scheme'
import { invoke } from './desktop-bridge'

/** The root's terminal scheme: its terminal background, else the colour scheme the theme set. */
export function rootTerminalScheme(root: HTMLElement): TerminalColorScheme | undefined {
  const view = root.ownerDocument.defaultView
  const styles = view?.getComputedStyle(root)
  const scheme = colorSchemeOfBackground(styles?.getPropertyValue('--terminal-background'))
  if (scheme) return scheme
  const declared = root.style.colorScheme
  return declared === 'dark' || declared === 'light' ? declared : undefined
}

export type TerminalColors = Readonly<
  Partial<Record<'background' | 'foreground' | 'cursor', string>>
>

/** The root's terminal colours as `#rrggbb`; a role that is unset or unreadable is left out. */
function rootTerminalColors(root: HTMLElement): TerminalColors {
  const styles = root.ownerDocument.defaultView?.getComputedStyle(root)
  const colors: Partial<Record<keyof TerminalColors, string>> = {}
  for (const role of ['background', 'foreground', 'cursor'] as const) {
    const color = parseCssColor(styles?.getPropertyValue(`--terminal-${role}`))
    if (color && color.a > 0)
      colors[role] =
        `#${[color.r, color.g, color.b].map((part) => Math.round(part).toString(16).padStart(2, '0')).join('')}`
  }
  return colors
}

/** Reports the scheme and colours now and after each change; the returned function stops. */
export function watchTerminalAppearance(
  root: HTMLElement = document.documentElement,
  report: (scheme: TerminalColorScheme, colors: TerminalColors) => unknown = (appearance, colors) =>
    invoke('terminal_appearance_set', { appearance, colors })
): () => void {
  const view = root.ownerDocument.defaultView
  let reported: string | undefined
  let frame: number | undefined
  const update = () => {
    frame = undefined
    const scheme = rootTerminalScheme(root)
    if (!scheme) return
    const colors = rootTerminalColors(root)
    const next = JSON.stringify([scheme, colors])
    if (next === reported) return
    reported = next
    // A shell that predates the command answers with an error: terminals start without the hint.
    void Promise.resolve()
      .then(() => report(scheme, colors))
      .catch(() => undefined)
  }
  if (!view) return () => undefined
  const observer = new view.MutationObserver(() => {
    if (frame === undefined) frame = view.requestAnimationFrame(update)
  })
  observer.observe(root, {
    attributes: true,
    attributeFilter: ['class', 'style', 'data-theme', 'data-appearance'],
  })
  update()
  return () => {
    observer.disconnect()
    if (frame !== undefined) view.cancelAnimationFrame(frame)
  }
}
