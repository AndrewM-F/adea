// Tells the shell whether the app's terminals are dark or light, so a new terminal starts with
// COLORFGBG for programs that read only the environment (agent TUIs, Vim). The terminals' own
// background decides, classified as the panes do for their light/dark reports; it changes with the
// theme, the mode and the OS appearance, all of which restyle the document root.
import {
  colorSchemeOfBackground,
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

/** Reports the scheme now and after each change; the returned function stops. */
export function watchTerminalAppearance(
  root: HTMLElement = document.documentElement,
  report: (scheme: TerminalColorScheme) => unknown = (appearance) =>
    invoke('terminal_appearance_set', { appearance })
): () => void {
  const view = root.ownerDocument.defaultView
  let reported: TerminalColorScheme | undefined
  let frame: number | undefined
  const update = () => {
    frame = undefined
    const scheme = rootTerminalScheme(root)
    if (!scheme || scheme === reported) return
    reported = scheme
    // A shell that predates the command answers with an error: terminals start without the hint.
    void Promise.resolve()
      .then(() => report(scheme))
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
