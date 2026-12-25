// Leaving a terminal by keyboard. The program reads Tab, Shift+Tab and Escape, and the command
// input completes with Tab, so without a key of its own focus could never get out of the pane.

const FOCUSABLE = 'a[href], button, input, select, textarea, [tabindex]'

function reachable(element: HTMLElement): boolean {
  return (
    element.tabIndex >= 0 &&
    !element.matches(':disabled, .xterm-helper-textarea') &&
    element.closest('[inert], [hidden]') === null &&
    (element.checkVisibility?.({ visibilityProperty: true }) ?? true)
  )
}

/**
 * Focuses the first control past the terminal: its own bottom toolbar, or, from there (and in
 * Shell view, which has none), what follows the pane in the page, wrapping to the top.
 */
export function leaveTerminal(pane: HTMLElement): void {
  const page = pane.ownerDocument
  const stops = [...page.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(reachable)
  const toolbar = pane.querySelector('[data-terminal-agent-toolbar="bottom"]')
  const outside = stops.filter((stop) => !pane.contains(stop))
  const next =
    (toolbar && !toolbar.contains(page.activeElement)
      ? stops.find((stop) => toolbar.contains(stop))
      : undefined) ??
    outside.find((stop) => pane.compareDocumentPosition(stop) & Node.DOCUMENT_POSITION_FOLLOWING) ??
    outside[0]
  next?.focus()
}
