// Appearance › Window Opacity where the page is layered (macOS and Windows: the shell makes the
// window see-through and reports `layers`). The page paints its own fills: `--window-layer-base`
// under everything, and `--window-layer-lift` over it under the focused pane and in menus, so the
// focused pane reads a step stronger, as Omarchy's focused window does. While the window itself is
// not focused, everything sits at the base. globals.css (§ Window layers) holds the rules.
//
// Cost: plain translucent fills composite like opaque ones; the window's blur (Glass) is the
// system's own vibrancy view. The only blur the page draws is the menus' backdrop blur, on small
// surfaces and only in Glass.
import { createEffect, createRoot, createSignal, onCleanup } from 'solid-js'

import { windowLayerValues, windowOpacitySnapshot } from '@adea-ai/workspace-ui/window-opacity'

const LAYERS = 'data-window-layers'
const INACTIVE = 'data-window-inactive'

/** Writes the layer attributes onto `root` (the document element) until the returned stop. */
export function applyWindowLayers(root: HTMLElement = document.documentElement): () => void {
  const clear = () => {
    root.removeAttribute(LAYERS)
    root.removeAttribute(INACTIVE)
    root.style.removeProperty('--window-layer-base')
    root.style.removeProperty('--window-layer-lift')
    root.style.removeProperty('--window-layer-focused')
  }
  return createRoot((dispose) => {
    // The window's focus comes from the shell: WKWebView only hears focus once the page is
    // clicked, so a window brought forward any other way would stay at the base. Where the shell's
    // signal does not arrive (Windows), the page's own blur counts too, once the document has
    // really lost focus (focus moving into a frame keeps it).
    const [pageBlurred, setPageBlurred] = createSignal(false)
    const onBlur = () => setTimeout(() => setPageBlurred(!document.hasFocus()), 0)
    const onFocus = () => setPageBlurred(false)
    window.addEventListener('blur', onBlur)
    window.addEventListener('focus', onFocus)
    onCleanup(() => {
      window.removeEventListener('blur', onBlur)
      window.removeEventListener('focus', onFocus)
    })
    createEffect(
      () => ({ current: windowOpacitySnapshot(), blurred: pageBlurred() }),
      ({ current, blurred }) => {
        const values = windowLayerValues(current)
        if (!values) return clear()
        root.setAttribute(LAYERS, values.level)
        root.style.setProperty('--window-layer-base', String(values.base))
        root.style.setProperty('--window-layer-lift', String(values.lift))
        root.style.setProperty('--window-layer-focused', String(values.focused))
        root.toggleAttribute(INACTIVE, current?.focused === false || blurred)
      }
    )
    onCleanup(clear)
    return dispose
  })
}
