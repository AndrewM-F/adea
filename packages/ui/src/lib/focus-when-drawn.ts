// A control that leaves the page or is disabled while it has focus (a button replaced by the form it
// opens, a removed row, a switch that waits for its save) hands focus to the dialog around it, or to
// the body. The next Tab then starts again from the top, far from what the person was doing.

/** Focus is on no control: the body, the dialog that caught it, or a control now disabled. */
function focusIsLost(): boolean {
  const active = document.activeElement
  return (
    !active ||
    active === document.body ||
    active.matches('[role="dialog"], [role="alertdialog"], :disabled')
  )
}

/**
 * Focuses `target` on the next frame, once the pending change is drawn, if that change took focus
 * off the control that had it. Focus the person has moved to another control since stays there.
 */
export function focusWhenDrawn(target: () => HTMLElement | null | undefined): void {
  if (typeof document === 'undefined') return
  requestAnimationFrame(() => {
    if (focusIsLost()) target()?.focus()
  })
}

/**
 * Remembers the focused control before an action that disables or removes it. Call the result when
 * the action is over: focus goes back to that control, or to `fallback` when it is gone.
 */
export function keepFocus(fallback?: () => HTMLElement | null | undefined): () => void {
  const from = typeof document === 'undefined' ? null : document.activeElement
  return () =>
    focusWhenDrawn(() =>
      from instanceof HTMLElement &&
      from !== document.body &&
      from.isConnected &&
      !from.matches(':disabled')
        ? from
        : fallback?.()
    )
}

/**
 * Wraps a busy signal's setter so the control that started the work, disabled while it runs, has
 * focus again when it ends (or `fallback`, when the work removed that control).
 */
export function keepFocusWhile<Busy>(
  setBusy: (busy: Busy) => unknown,
  fallback?: () => HTMLElement | null | undefined
): (busy: Busy) => void {
  let restoreFocus: (() => void) | undefined
  return (busy) => {
    if (busy) restoreFocus = keepFocus(fallback)
    setBusy(busy)
    if (!busy) restoreFocus?.()
  }
}
