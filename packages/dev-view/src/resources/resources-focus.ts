/*
 * Keeps the keyboard's place in the resources sheet: a view that opens or closes, and a row that
 * goes, take the focused control with them, which left the keys on the page body.
 */
const isLost = (sheet: Element) => {
  const active = sheet.ownerDocument.activeElement
  return !active || active === sheet || !sheet.contains(active)
}

/**
 * After the sheet's content changed: when that took the focused control away, focuses the control
 * for `view` (the back button of a view that opened, or on the main view the control that opened
 * the one just closed), else the selected tab.
 */
export function restoreSheetFocus(content: HTMLElement, opened?: string): void {
  const sheet = content.closest('[role="dialog"]') ?? content
  // A confirmation over the sheet holds the keys, and gives them back as it closes.
  if (sheet.ownerDocument.querySelector('[role="alertdialog"]') || !isLost(sheet)) return
  const opener = opened
    ? [...sheet.querySelectorAll<HTMLElement>('[data-opens]')].find(
        (control) => control.dataset['opens'] === opened
      )
    : undefined
  const target =
    content.querySelector<HTMLElement>('.dev-resources__view-header button') ??
    opener ??
    content.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')
  // A row's loss must not scroll the list the person is reading.
  target?.focus({ preventScroll: opened === undefined })
}
