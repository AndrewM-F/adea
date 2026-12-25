/** Whether what had the keyboard's focus was removed or disabled: the browser puts it on the page. */
export const focusDropped = () =>
  !document.activeElement || document.activeElement === document.body

const usable = (element: HTMLElement) => element.isConnected && !element.matches(':disabled')

/**
 * Keeps the keyboard inside `root`. A focused control that is disabled while its action runs, or
 * taken away once it is done (a decided request, a closed form, a row that left), drops the focus to
 * the page, so the next Tab starts from the top of the window. The control gets it back when it is
 * enabled again; one that is gone gives it to `landing`. Focus the person moved is never taken.
 */
export function keepFocus(
  root: HTMLElement,
  landing: (lost: HTMLElement) => HTMLElement | null | undefined
): () => void {
  let held: HTMLElement | undefined
  const take = (event: FocusEvent) => {
    held = event.target instanceof HTMLElement ? event.target : undefined
  }
  const leave = () => {
    const left = held
    // A control taken out of the page also reports focus leaving; its focus is still to be given on.
    queueMicrotask(() => {
      if (held === left && left && usable(left) && document.activeElement !== left) held = undefined
    })
  }
  const observer = new MutationObserver(() => {
    if (!held || held === document.activeElement) return
    if (!focusDropped()) held = undefined
    else if (usable(held)) held.focus()
    // Only disabled: it is given back when its action is done.
    else if (!held.isConnected) landing(held)?.focus()
  })
  root.addEventListener('focusin', take)
  root.addEventListener('focusout', leave)
  observer.observe(root, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ['disabled'],
  })
  return () => {
    observer.disconnect()
    root.removeEventListener('focusin', take)
    root.removeEventListener('focusout', leave)
  }
}
