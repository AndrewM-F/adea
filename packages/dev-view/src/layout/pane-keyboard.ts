import {
  PANE_FOCUS_TARGET,
  setPaneFocusMode,
} from '@adea-ai/ui/components/layout/split-layout/pane-focus'
import { isEditableTarget } from '../keyboard'

// Focus panes on is kept in memory once read, so an open window, a pop-out included, takes over
// what another one saved.
if (typeof window !== 'undefined')
  window.addEventListener?.('storage', (event) => {
    if (event.key === 'adea:pane-focus-mode:v1')
      setPaneFocusMode(event.newValue === 'click' ? 'click' : 'hover')
  })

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
 * Focuses a pane that has nothing to type in, so its shortcuts work. A tiled pane's frame takes the
 * focus; a floating pane's frame cannot, so the button that moves it does.
 */
export function focusPaneFrame(pane: HTMLElement): void {
  pane.focus()
  if (pane.ownerDocument.activeElement === pane) return
  pane.querySelector<HTMLElement>('[data-pane-handle]')?.focus()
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
 * A click on a pane's title, or on a terminal's tips and toolbar, makes it the active pane, but the
 * browser focuses only its frame, where typing goes nowhere: hand the keys to what the pane shows.
 * Buttons keep the focus they take, and text the person selected stays selected.
 */
export function typeInClickedPane(event: MouseEvent): void {
  const target = event.target instanceof Element ? event.target : null
  const pane = target?.closest('[data-pane-id]')
  if (!pane || pane.ownerDocument.activeElement !== pane) return
  if (target?.closest('header')?.parentElement !== pane && !target?.closest('.dev-terminal-pane')) {
    return
  }
  if (pane.ownerDocument.getSelection()?.isCollapsed === false) return
  paneTypingTarget(pane)?.focus({ preventScroll: true })
}

/**
 * Whether the panes of the session now on show take the keys from `active`. Panes that come back
 * as they were left take no focus by themselves, so a session switch hands it to them; someone
 * typing in a field outside the panes stays there. The first session a page shows switched nothing:
 * its terminals take the keys as they open, and its saved layout, which can arrive at any moment,
 * leaves the skip link the first Tab stop and an open menu its focus.
 */
export function panesTakeKeys(
  active: Element | null,
  previousSessionId: string | undefined
): boolean {
  if (active?.closest('[data-pane-id]')) return true
  return previousSessionId !== undefined && !isEditableTarget(active)
}
