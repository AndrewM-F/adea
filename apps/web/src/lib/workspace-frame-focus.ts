/**
 * The document title for the view on screen. The view leads, so tabs, windows and the history
 * list tell views of one workspace apart: `Dev view | Acme | ADEA`.
 */
export function workspaceDocumentTitle(view: string | undefined, workspace: string | undefined) {
  return [view, workspace, 'ADEA'].filter(Boolean).join(' | ')
}

/** How long a replaced view or a closing sidebar may take to leave the screen. */
const LEAVE_MS = 1000

const HOLDS_FOCUS = '[role="dialog"], [role="alertdialog"], [role="menu"]'

const shown = (element: Element | null): element is HTMLElement =>
  element instanceof HTMLElement &&
  element.isConnected &&
  element !== document.body &&
  !element.closest('[inert]') &&
  element.checkVisibility({ visibilityProperty: true })

/**
 * Puts focus back into the frame after what held it left the screen: a view another one replaced,
 * a sidebar that closed. The browser drops focus to `<body>` then, which silences a screen reader
 * and restarts Tab at the top of the window. Focus the frame still shows is never moved, and
 * nothing happens before something in the frame was focused (a start keeps the skip link first).
 */
export function createFrameFocusRescue() {
  let held: Element | null = document.activeElement
  let frame = 0
  let stop: (() => void) | undefined
  const note = (event: FocusEvent) => {
    if (event.target instanceof Element) held = event.target
  }
  document.addEventListener('focusin', note, true)

  /** Watches the change just made; `target` is where focus goes when it was lost. */
  const rescue = (target: () => HTMLElement | null | undefined) => {
    stop?.()
    if (!held || held === document.body) return
    let until = performance.now() + LEAVE_MS
    const watch = () => {
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(check)
    }
    // The dialog that made the change (the search palette) keeps focus until it closes, and then
    // tries to hand it back to a control that may be gone.
    const resume = () => {
      document.removeEventListener('focusout', resume, true)
      until = performance.now() + LEAVE_MS
      watch()
    }
    const check = () => {
      const active = document.activeElement
      if (shown(active) && active.closest(HOLDS_FOCUS)) {
        document.addEventListener('focusout', resume, true)
        return
      }
      if (!shown(active) && !shown(held)) {
        const next = target()
        next?.focus({ preventScroll: true })
        if (next && document.activeElement === next) return
      }
      if (performance.now() < until) watch()
    }
    stop = () => {
      cancelAnimationFrame(frame)
      document.removeEventListener('focusout', resume, true)
    }
    watch()
  }
  const dispose = () => {
    stop?.()
    document.removeEventListener('focusin', note, true)
  }
  return { rescue, dispose }
}
