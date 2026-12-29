// Where keyboard focus goes when the control that had it leaves the page or is disabled: a deleted
// row, a button that only shows while it applies, a page that replaces itself. Without a target the
// browser drops focus to the page (or the dialog's frame) and the next Tab starts from the top.

/** Focuses what `find` returns once the change just made is on the page. */
export function focusAfterChange(find: () => HTMLElement | null | undefined): void {
  // Solid applies the change in a microtask queued before this one.
  queueMicrotask(() => find()?.focus())
}

/** Whether focus was dropped: on the page, or on the frame of the dialog whose focus trap took it. */
export function focusWasDropped(): boolean {
  const active = document.activeElement
  return !active || active === document.body || active.getAttribute('role') === 'dialog'
}

/**
 * Puts focus on `section`'s entry in the open Settings dialog's section list. In a narrow window
 * the entry is inside its group's closed dropdown, so the open group's button takes it.
 */
export function focusSettingsSection(section: string): void {
  const nav = document.querySelector('[data-slot="settings-navigation"]')
  const entry =
    nav?.querySelector<HTMLElement>(`[role="tab"][data-key="${section}"]`) ??
    nav?.querySelector<HTMLElement>('[aria-current]')
  entry?.focus()
}

const control = (root: Element) =>
  root.querySelector<HTMLElement>(
    ['button', 'input', 'select', 'textarea', 'a[href]']
      .map((kind) => `${kind}:not(:disabled, [tabindex="-1"], [data-slot$="-help"])`)
      .join(', ')
  )

const ROW = '[data-slot="settings-row"]'
const nameOf = (row: Element | null) =>
  row?.querySelector('[data-slot="settings-row-label"]')?.textContent ?? ''

/**
 * Keeps keyboard focus inside a Settings page. A control disabled while its action runs, or gone
 * once it is done, loses focus: the browser drops it on the page and the dialog's focus trap picks
 * it up on the dialog's own frame, so the next Tab starts from the top. (`keepFocus` watches for the
 * first and never sees the second.) The control gets focus back when it is enabled again; one that
 * is gone gives it to the nearest control left in its row (or the row of the same name drawn in its
 * place), then its section. Focus the person moved is never taken.
 */
export function keepSettingsFocus(page: HTMLElement): () => void {
  let held: HTMLElement | undefined
  let row: Element | null = null
  let rowName = ''
  let section: Element | null = null
  const frame = () => page.closest('[role="dialog"]')
  const restore = () => {
    if (!held || !focusWasDropped()) return
    if (held.isConnected) {
      if (!held.matches(':disabled')) held.focus()
      return
    }
    const place = row?.isConnected
      ? row
      : [...page.querySelectorAll(ROW)].find((other) => rowName !== '' && nameOf(other) === rowName)
    const next = (place && control(place)) ?? (section?.isConnected ? control(section) : null)
    next?.focus()
  }
  const onFocusIn = (event: FocusEvent) => {
    const target = event.target
    if (!(target instanceof HTMLElement)) return
    if (page.contains(target)) {
      held = target
      row = target.closest(ROW)
      rowName = nameOf(row)
      section = target.closest('[data-slot="settings-section"]')
    } else if (target === frame()) queueMicrotask(restore)
    // A confirmation over the page gives focus back when it closes; any other control took it.
    else if (frame()?.contains(target)) held = undefined
  }
  // A click on empty space leaves the control on purpose.
  const onPointerDown = () => {
    held = undefined
  }
  const observer = new MutationObserver(restore)
  document.addEventListener('focusin', onFocusIn)
  document.addEventListener('pointerdown', onPointerDown, true)
  observer.observe(page, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ['disabled'],
  })
  return () => {
    observer.disconnect()
    document.removeEventListener('focusin', onFocusIn)
    document.removeEventListener('pointerdown', onPointerDown, true)
  }
}
