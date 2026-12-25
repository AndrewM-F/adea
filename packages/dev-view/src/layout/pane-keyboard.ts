import { PANE_FOCUS_TARGET } from '@adea-ai/ui/components/layout/split-layout/pane-focus'

const shown = (element: HTMLElement): boolean =>
  !element.closest('[inert]') &&
  (typeof element.checkVisibility !== 'function' || element.checkVisibility())

/**
 * What takes the keys when the keyboard moves to a pane: its terminal, where the pane shortcuts
 * still work. An open file or a chat keeps every key for itself, so moving into one by keyboard
 * would leave no way out by keyboard: those panes take the focus on their frame.
 */
export function paneTerminalInput(pane: Element): HTMLElement | undefined {
  return [...pane.querySelectorAll<HTMLElement>('.xterm-helper-textarea')].find(shown)
}

/**
 * Where typing goes in a pane the person clicked: its terminal or the file on show, or the chat drawn over its
 * terminal. The covered terminal and the files behind the shown one cannot take the keys.
 */
export function paneTypingTarget(pane: Element): HTMLElement | undefined {
  return [
    ...pane.querySelectorAll<HTMLElement>(PANE_FOCUS_TARGET),
    ...pane.querySelectorAll<HTMLElement>('[data-dev-center-chat] textarea'),
  ].find(shown)
}

/**
 * A click on a pane's title makes it the active pane, but the browser focuses only its frame,
 * where typing goes nowhere: hand the keys to what the pane shows. The header's own buttons keep
 * the focus they take.
 */
export function typeInClickedPane(event: MouseEvent): void {
  const header = event.target instanceof Element ? event.target.closest('header') : null
  const pane = header?.parentElement
  if (!pane?.hasAttribute('data-pane-id') || pane.ownerDocument.activeElement !== pane) return
  paneTypingTarget(pane)?.focus({ preventScroll: true })
}
