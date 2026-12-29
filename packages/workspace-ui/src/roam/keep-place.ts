const FOCUSABLE =
  'button:not(:disabled), a[href], input:not(:disabled), textarea:not(:disabled), select:not(:disabled), [tabindex]:not([tabindex="-1"])'

/** Whether nothing has the keyboard: what had it left the screen. */
export const dropped = () => !document.activeElement || document.activeElement === document.body

const elementFrom = (node: Node | null, step: 'nextSibling' | 'previousSibling') => {
  let at = node
  while (at && !(at instanceof HTMLElement)) at = at[step]
  return at ?? undefined
}

/** Focuses `element`, which need not be a control: it can take focus until it loses it. */
export const land = (element: HTMLElement) => {
  if (!element.matches(FOCUSABLE) && !element.hasAttribute('tabindex')) {
    element.setAttribute('tabindex', '-1')
    element.addEventListener('blur', () => element.removeAttribute('tabindex'), { once: true })
  }
  element.focus()
}

/**
 * Back to the field of an add form once it took what was typed: its button goes off with the empty
 * field, and would take the keyboard's place with it. Not when the person went on elsewhere.
 */
export const typeOn = (form: HTMLElement | undefined) => {
  if (form && (dropped() || form.contains(document.activeElement)))
    form.querySelector<HTMLElement>('input, textarea')?.focus()
}

/** What had focus last in any kept part: a field left behind in another one gives nothing back. */
let latest: WeakRef<HTMLElement> | undefined

/**
 * Keeps the keyboard's place in `root`, as its `ref`: when the focused control leaves the screen (a
 * row is deleted, a folder opens, a card is answered) focus goes to what took its place, or to the
 * next thing there, and not back to the top of the page. A control that was only disabled gets its
 * focus back. After a press of a pointer nothing moves: by touch a field would open the keyboard.
 */
export function keepFocus(root: HTMLElement): void {
  let held: HTMLElement | undefined
  let byPointer = false
  root.addEventListener('pointerdown', () => (byPointer = true), true)
  root.addEventListener('keydown', () => (byPointer = false), true)
  root.addEventListener('focusin', (event) => {
    if (!(event.target instanceof HTMLElement)) return
    held = event.target
    latest = new WeakRef(event.target)
  })
  root.addEventListener('focusout', (event) => {
    const left = event.target as HTMLElement
    if (event.relatedTarget) return
    queueMicrotask(() => {
      // Still there and usable: the person left it.
      if (held === left && left.isConnected && !left.matches(':disabled')) held = undefined
    })
  })
  new MutationObserver((records) => {
    if (!held || held !== latest?.deref() || byPointer) return
    if (held.isConnected) {
      // Only a control that was enabled again or put back. Any other change can come while the
      // person is leaving it: for a moment between two controls nothing has focus.
      const back = records.some(({ type, target, addedNodes }) =>
        (type === 'attributes' ? [target] : [...addedNodes]).some((node) => node.contains(held!))
      )
      if (back && dropped() && !held.matches(':disabled')) held.focus()
      return
    }
    let place: MutationRecord | undefined
    for (const record of records) {
      const gone = place?.target ?? held
      if ([...record.removedNodes].some((node) => node.contains(gone))) place = record
    }
    held = undefined
    if (!place) return
    const parent = place.target as HTMLElement
    const { nextSibling, previousSibling } = place
    // What took its place can arrive in a record of its own, so it is looked up where it stands now.
    const near = [
      elementFrom(previousSibling ? previousSibling.nextSibling : parent.firstChild, 'nextSibling'),
      ...place.addedNodes,
      elementFrom(nextSibling, 'nextSibling'),
      elementFrom(previousSibling, 'previousSibling'),
      parent,
    ].find((node): node is HTMLElement => node instanceof HTMLElement && node.isConnected)
    const move = () => {
      if (!near?.isConnected || !dropped()) return
      land(near.matches(FOCUSABLE) ? near : (near.querySelector<HTMLElement>(FOCUSABLE) ?? near))
      // One with no box of its own, or hidden, cannot take it: what it is in can.
      for (let at = near.parentElement; at && dropped(); at = at.parentElement) land(at)
    }
    if (dropped()) move()
    // A menu or dialog that is closing gives its focus back to a control that is gone.
    else setTimeout(move)
  }).observe(root, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ['disabled'],
  })
}
