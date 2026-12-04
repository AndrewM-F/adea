/**
 * The desktop window's drag regions: which parts of the top bar move the window.
 *
 * The bar is the window's title bar: a frameless macOS window has nowhere else to grab (desktop
 * spec, "the client uses their row"). The shared bar marks the whole header `window-drag` but its
 * slot containers `window-no-drag` while filling the row with them, so on its own only the few
 * pixels between slots would move the window. Here each slot's own background is the drag region
 * again, one region per direct child so a slot the shared bar adds later is draggable too, and the
 * controls inside opt back out: a press on the workspace switcher, a tab, an action or the
 * right-sidebar toggle must press. The view's action mount (Dev's session tabs) and the trailing
 * sidebar group are controls as a whole; the empty title after them stays drag area.
 *
 * ## Why these rules are their own stylesheet
 *
 * On macOS the window is the system webview (WKWebView), which drops `-webkit-app-region` from the
 * CSSOM. Electrobun's preload copies each stylesheet's app-region declarations into a mirror sheet
 * under `--electrobun-app-region` and reads that property on mousedown. Its copier scans the CSS
 * text and treats any quote as the start of a string, but it does not know about backslash escapes
 * outside strings. The app bundle has escaped quotes in Tailwind selectors from the published
 * library (EntityIcon's `[&_[fill]:not([fill='none'])]:fill-current`, Kbd's
 * `[&_svg:not([class*='size-'])]:size-3`), so the copier reads from the first one to the next
 * quote as one string and never mirrors the rules after it. The
 * bar's drag rules sat after it in the bundle (packages/ui/src/styles/conventional-workspace.css),
 * so on macOS every slot kept the utilities' `no-drag` and only the traffic-light inset moved the
 * window.
 *
 * A stylesheet of its own is mirrored on its own, whatever the bundle holds. This text must stay
 * free of quotes and backslashes for the same reason (window-drag-regions.test.ts holds it to
 * that). Unlayered, it outranks the shared bar's layered `window-no-drag` utilities, and it covers
 * every rule the drag walk needs, so it does not depend on which of the bundle's own app-region
 * rules were mirrored.
 */
export const WINDOW_DRAG_REGION_CSS = `
.workspace-frame [data-slot=shell-top-bar],
.workspace-frame [data-slot=shell-top-bar] > [data-slot^=shell-top-bar-] {
  -webkit-app-region: drag;
  app-region: drag;
}
.workspace-frame [data-slot=shell-top-bar] :is(
  a,
  button,
  input,
  select,
  textarea,
  [role=button],
  [role=combobox],
  [role=menuitem],
  [role=tab],
  [contenteditable=true],
  .workspace-topbar__view-actions,
  .workspace-topbar__sidebar
) {
  -webkit-app-region: no-drag;
  app-region: no-drag;
}
`

/** Marks the style element so a second install finds the first. */
export const WINDOW_DRAG_REGION_ATTRIBUTE = 'data-adea-window-drag-regions'

/**
 * Adds the drag-region stylesheet to the document's head, once. Returns a function that removes
 * it again when this call added it.
 */
export function installWindowDragRegions(doc: Document = document): () => void {
  if (doc.head.querySelector(`style[${WINDOW_DRAG_REGION_ATTRIBUTE}]`)) return () => {}
  const style = doc.createElement('style')
  style.setAttribute(WINDOW_DRAG_REGION_ATTRIBUTE, '')
  style.textContent = WINDOW_DRAG_REGION_CSS
  doc.head.appendChild(style)
  return () => style.remove()
}
