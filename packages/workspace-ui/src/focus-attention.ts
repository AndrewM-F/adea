// Focus that the app moves on the person's behalf (opening a form, jumping to a row) must be seen.
// A browser shows :focus-visible after a pointer click only on text fields, and not at all for
// some programmatic moves, so a button that opens a key field would leave the field focused with
// no ring. `focusWithAttention` marks the element so the host sheet draws the accent focus ring
// (`[data-focus-attention]:focus`, packages/ui/src/styles/base.css) until focus leaves it.

/** Focuses `element` with the accent focus ring, and brings it into view. */
export function focusWithAttention(element: HTMLElement | null | undefined): void {
  if (!element || !element.isConnected) return
  element.setAttribute('data-focus-attention', '')
  element.addEventListener('blur', () => element.removeAttribute('data-focus-attention'), {
    once: true,
  })
  element.focus({ preventScroll: true })
  element.scrollIntoView?.({ block: 'nearest' })
}

/**
 * `focusWithAttention` after the element mounts: for a field shown by the click that wants it.
 * The move lands a frame later, so it gives way to a field the person has reached by then: taking
 * focus back would close the list they opened, or split what they type over two fields.
 */
export function focusWithAttentionOnMount(element: HTMLElement): void {
  const before = document.activeElement
  queueMicrotask(() =>
    requestAnimationFrame(() => {
      const focused = document.activeElement
      if (focused !== before && focused?.matches('input, textarea, select')) return
      focusWithAttention(element)
    })
  )
}
