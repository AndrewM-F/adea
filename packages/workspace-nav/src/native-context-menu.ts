/*
 * The browser's own context menu (and the desktop webview's, with its Inspect Element) never
 * opens over a workspace sidebar. Rows with a menu open the app's menu at the pointer; everywhere
 * else in the sidebar (the headings, the gaps between rows, the space under the list, the footer)
 * a right-click used to fall through to the native menu. Text fields keep theirs, for paste and
 * spelling.
 */

/** Whether a right-click on `target` should still get the native menu: only in editable text. */
export function allowsNativeContextMenu(target: EventTarget | null): boolean {
  if (!target || typeof (target as Element).closest !== 'function') return false
  const element = target as Element
  return Boolean(
    element.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"])')
  )
}

/**
 * Blocks the native context menu across `element`. It decides last, on the window, after every
 * handler inside has run (Solid delegates `contextmenu` to the document, and the shared menu
 * trigger opens only while the event is not yet default-prevented, so blocking earlier would stop
 * the app's own menus too). It only prevents the default and never stops propagation. Returns the
 * cleanup.
 */
export function suppressNativeContextMenu(element: HTMLElement): () => void {
  const view = element.ownerDocument.defaultView
  if (!view) return () => undefined
  const onContextMenu = (event: MouseEvent) => {
    if (event.defaultPrevented) return
    if (!event.composedPath().includes(element)) return
    if (!allowsNativeContextMenu(event.target)) event.preventDefault()
  }
  view.addEventListener('contextmenu', onContextMenu)
  return () => view.removeEventListener('contextmenu', onContextMenu)
}
