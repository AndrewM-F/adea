/**
 * Keyboard focus across changes that remove or disable the control that holds it. The browser then
 * drops focus on the page itself, which sends a keyboard or screen-reader user back to its top.
 */

/**
 * Whether the control that had focus was removed or disabled: focus is then on the page itself, or,
 * until the browser next draws, still named on the disabled control.
 */
export function focusWasDropped(): boolean {
  const focused = document.activeElement
  return focused === null || focused === document.body || focused.matches(':disabled')
}

const canFocus = (element: Element | undefined): element is HTMLElement =>
  element instanceof HTMLElement && element.isConnected && !element.matches(':disabled')

/**
 * Remembers the focused control; call the result once the work is done. Focus dropped meanwhile
 * goes back to that control, or to `fallback` when it is gone. Focus moved elsewhere stays there.
 */
export function focusReturn(fallback: () => HTMLElement | null | undefined): () => void {
  const from = document.activeElement ?? undefined
  if (from === undefined || from === document.body) return () => undefined
  return () => {
    // A macrotask: what the work changed is drawn first.
    setTimeout(() => {
      if (!focusWasDropped()) return
      if (canFocus(from)) from.focus()
      else fallback()?.focus()
    }, 0)
  }
}

/** Focuses a heading, or another element that is not a control, as the start of what is new. */
export function focusStart(element: HTMLElement | null | undefined): void {
  if (!element) return
  element.tabIndex = -1
  element.focus()
}

/**
 * Keeps the place inside one region. `watch` its element, and call `settle` after a change that can
 * take the focused control away: one that is only disabled while the change is `working` gets focus
 * back on the `settle` after it, and one removed or left disabled hands it to `home`.
 */
export function createFocusKeeper(home: () => void) {
  let last: Element | undefined
  return {
    /** The listeners go with the element. */
    watch: (region: HTMLElement) => {
      region.addEventListener('focusin', (event) => {
        last = event.target instanceof Element ? event.target : undefined
      })
      region.addEventListener('pointerdown', () => {
        last = undefined
      })
    },
    settle: (working = false) => {
      setTimeout(() => {
        if (last === undefined || !focusWasDropped()) return
        if (canFocus(last)) last.focus()
        else if (!working || !last.isConnected) home()
      }, 0)
    },
  }
}

/** The browser honours `autofocus` only while a page loads; a field opened later is focused here. */
export const focusOnMount = (element: HTMLElement): void => queueMicrotask(() => element.focus())
