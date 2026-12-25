// Where keyboard focus goes when the control that had it leaves the page or is disabled: a deleted
// row, a button that only shows while it applies, a page that replaces itself. Without a target the
// browser drops focus to the page (or the dialog's frame) and the next Tab starts from the top.

/** Focuses what `find` returns once the change just made is on the page. */
export function focusAfterChange(find: () => HTMLElement | null | undefined): void {
  // Solid applies the change in a microtask queued before this one.
  queueMicrotask(() => find()?.focus())
}

/** Puts focus on `section`'s entry in the open Settings dialog's section list. */
export function focusSettingsSection(section: string): void {
  document
    .querySelector<HTMLElement>(
      `[data-slot="settings-navigation"] [role="tab"][data-key="${section}"]`
    )
    ?.focus()
}
