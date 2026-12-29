// Settings › Appearance, Terminal and Code hand over to the Appearance panel docked at the end
// edge. Closing a centred dialog and sliding a sheet in from the side reads as two unrelated
// things, so the hand-over is one shared-element view transition: the Settings dialog's box
// slides and resizes into the panel's box while the contents cross-fade.
//
// Where the browser has no view transitions, or the person asked for reduced motion, the change
// is applied directly and the two surfaces keep their own short fades.

const TRANSITION_NAME = 'adea-appearance-panel'
/** Set on the root for the hand-over, so both surfaces skip their own enter and exit motion. */
const MORPH_ATTRIBUTE = 'data-appearance-morph'
/** How long to wait for the lazily loaded panel before letting the transition go without it. */
const PANEL_WAIT_MS = 600

type TransitionDocument = Document & {
  startViewTransition?: (update: () => Promise<void> | void) => { finished: Promise<void> }
}

/**
 * The open Settings dialog: the one that holds the Appearance section's tab or, in a narrow window,
 * the dropdowns. The panel has tabs of its own, so a tab list alone does not tell the two apart.
 */
const settingsDialog = (root: ParentNode) =>
  [
    ...root.querySelectorAll<HTMLElement>(
      '[role="tab"][id$="-trigger-appearance"], [data-navigation-layout="menus"]'
    ),
  ]
    .map((navigation) => navigation.closest<HTMLElement>('[role="dialog"]'))
    .find(
      (dialog): dialog is HTMLElement =>
        dialog !== null && !dialog.hasAttribute('data-closed') && dialog.checkVisibility()
    )

/**
 * The panel as it opens. A panel that was open before can still be in the document, closed or on
 * its way out, and must not be mistaken for the one this hand-over opens.
 */
const appearancePanel = (root: ParentNode) =>
  [...root.querySelectorAll<HTMLElement>('[data-appearance-editor]')]
    .map((editor) => editor.closest<HTMLElement>('[role="dialog"]'))
    .find(
      (dialog): dialog is HTMLElement =>
        dialog !== null && !dialog.hasAttribute('data-closed') && dialog.checkVisibility()
    )

function whenPresent(
  find: () => HTMLElement | undefined,
  timeoutMs: number
): Promise<HTMLElement | undefined> {
  const found = find()
  if (found) return Promise.resolve(found)
  return new Promise((resolve) => {
    const observer = new MutationObserver(() => {
      const element = find()
      if (!element) return
      observer.disconnect()
      clearTimeout(timer)
      resolve(element)
    })
    const timer = setTimeout(() => {
      observer.disconnect()
      resolve(find())
    }, timeoutMs)
    observer.observe(document.body, { attributes: true, childList: true, subtree: true })
  })
}

/** Ends the finite CSS animations on `element` and inside it, so they show their last frame. */
export function finishEnterAnimations(element: Element) {
  const animations =
    typeof element.getAnimations === 'function' ? element.getAnimations({ subtree: true }) : []
  for (const animation of animations) {
    const end = animation.effect?.getComputedTiming().endTime
    if (typeof end !== 'number' || !Number.isFinite(end)) continue
    try {
      animation.finish()
    } catch {
      // An animation that cannot finish (removed mid-way) keeps running; nothing else to do.
    }
  }
}

/** Whether the hand-over can animate here. */
export function canMorphAppearancePanel(
  target: Pick<Window, 'matchMedia'> & { document: Document }
) {
  return (
    typeof (target.document as TransitionDocument).startViewTransition === 'function' &&
    !target.matchMedia('(prefers-reduced-motion: reduce)').matches
  )
}

/**
 * Runs `handOver` (close Settings, open the panel) as one transition from the dialog's box to
 * the panel's. `handOver` is always called exactly once, animated or not.
 */
export function morphSettingsIntoAppearancePanel(handOver: () => void): void {
  const from = typeof document === 'undefined' ? undefined : settingsDialog(document)
  if (!from || !canMorphAppearancePanel(window)) {
    handOver()
    return
  }
  const root = document.documentElement
  let panel: HTMLElement | undefined
  let handedOver = false
  const handOverOnce = () => {
    if (handedOver) return
    handedOver = true
    handOver()
  }
  from.style.setProperty('view-transition-name', TRANSITION_NAME)
  root.setAttribute(MORPH_ATTRIBUTE, '')
  const settle = () => {
    root.removeAttribute(MORPH_ATTRIBUTE)
    from.style.removeProperty('view-transition-name')
    panel?.style.removeProperty('view-transition-name')
    // Dropping the attribute gives the panel back its own enter animation, and a CSS animation
    // that returns from `none` starts over: the panel, already in place, slid in from the end
    // edge a second time. It has arrived, so its enter motion ends where it is.
    if (panel) finishEnterAnimations(panel)
  }
  try {
    const transition = (document as TransitionDocument).startViewTransition!(async () => {
      handOverOnce()
      panel = await whenPresent(() => appearancePanel(document), PANEL_WAIT_MS)
      // One element may carry the name at a time: the dialog gives it up to the panel.
      from.style.removeProperty('view-transition-name')
      panel?.style.setProperty('view-transition-name', TRANSITION_NAME)
    })
    void transition.finished.then(settle, settle)
  } catch {
    settle()
    handOverOnce()
  }
}
