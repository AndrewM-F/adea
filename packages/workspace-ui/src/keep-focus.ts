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
  const observer = new MutationObserver((records) => {
    const lost = held
    if (!lost || lost === document.activeElement) return
    // Any other change can come while the person is leaving the control: for a moment between two
    // controls nothing has focus.
    const back = records.some(({ type, target, addedNodes }) =>
      (type === 'attributes' ? [target] : [...addedNodes]).some((node) => node.contains(lost))
    )
    if (!focusDropped()) held = undefined
    else if (usable(lost)) {
      if (back) lost.focus()
    }
    // Only disabled: it is given back when its action is done.
    else if (!lost.isConnected) landing(lost)?.focus()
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

/**
 * Keeps the keyboard's place in `region`. A control disabled while it works gets the focus back once
 * it can be used again; when it is removed (the request it answered is over), `next` says where the
 * focus goes on. Unlike `keepFocus`, focus a pointer put there is left alone. Returns the stop.
 */
export function keepFocusWithin(region: HTMLElement, next: () => void): () => void {
  let held: HTMLElement | undefined
  const settle = () => {
    if (!held || !focusDropped()) return
    if (held.isConnected) {
      if (!held.matches(':disabled')) held.focus({ preventScroll: true })
      return
    }
    release()
    next()
  }
  const changes = new MutationObserver(() => requestAnimationFrame(settle))
  const release = () => {
    held = undefined
    changes.disconnect()
  }
  const follow = ({ target }: Event) => {
    release()
    if (!(target instanceof HTMLElement) || !region.contains(target)) return
    if (!target.matches(':focus-visible')) return
    held = target
    changes.observe(region, { attributeFilter: ['disabled'], childList: true, subtree: true })
  }
  document.addEventListener('focusin', follow)
  document.addEventListener('pointerdown', release)
  return () => {
    release()
    document.removeEventListener('focusin', follow)
    document.removeEventListener('pointerdown', release)
  }
}
