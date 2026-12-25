/** Focus fell to the page, or to the dialog around it, which takes it back from a lost control. */
export function focusFell(): boolean {
  const active = document.activeElement
  return !active || active === document.body || active.matches('[role="dialog"]')
}

/**
 * Remembers the focused control before a form disables itself for a request: the browser drops the
 * focus of a disabled control and never gives it back. Call the answer once the form is enabled
 * again. It leaves the focus alone when the person moved it or the control is gone.
 */
export function keepFocus(): () => void {
  const focused = document.activeElement
  return () =>
    queueMicrotask(() => {
      if (focused instanceof HTMLElement && focused.isConnected && focusFell()) focused.focus()
    })
}
