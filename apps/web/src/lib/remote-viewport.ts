/** How much of the window a keyboard has to cover before it counts as open. */
const KEYBOARD_MIN_HEIGHT = 150

/** The visible height, and whether an on-screen keyboard is taking the rest. */
export type VisibleViewport = Readonly<{ height: number; keyboardOpen: boolean }>

/**
 * Reads the visible part of the window. Safari draws its keyboard over the page and only reports it
 * through `visualViewport`; Chrome and the installed app shrink the window itself, so the tallest
 * window seen at this width is the height without a keyboard. Pinch zoom also shrinks the visual
 * viewport, so a zoomed page keeps its layout.
 */
export function visibleViewport(
  sizes: Readonly<{ inner: number; tallest: number; visual?: number; scale?: number }>,
  editing: boolean
): VisibleViewport {
  const zoomed = (sizes.scale ?? 1) > 1.01
  const height = zoomed ? sizes.inner : Math.min(sizes.inner, sizes.visual ?? sizes.inner)
  return {
    height: Math.round(height),
    keyboardOpen: editing && !zoomed && sizes.tallest - height >= KEYBOARD_MIN_HEIGHT,
  }
}

/** How long a tap has to land before the page takes back the room it gave the keyboard. */
const FOCUS_SETTLE_MS = 300

const EDITABLE = 'input, textarea, [contenteditable=""], [contenteditable="true"]'
const editing = () => document.activeElement?.matches(EDITABLE) ?? false

/**
 * Follows the visible viewport: writes its height to `--octy-viewport` for pages that fill the
 * screen, and reports whether the keyboard is open. Returns the cleanup.
 */
export function watchVisibleViewport(report: (keyboardOpen: boolean) => void): () => void {
  const root = document.documentElement
  let tallest = window.innerHeight
  let width = window.innerWidth
  let settling: ReturnType<typeof setTimeout> | undefined
  const update = () => {
    // Rotation changes both sides; the old height says nothing about the new one.
    if (window.innerWidth !== width) {
      width = window.innerWidth
      tallest = window.innerHeight
    }
    tallest = Math.max(tallest, window.innerHeight)
    const visible = visibleViewport(
      {
        inner: window.innerHeight,
        tallest,
        visual: window.visualViewport?.height,
        scale: window.visualViewport?.scale,
      },
      editing()
    )
    root.style.setProperty('--octy-viewport', `${visible.height}px`)
    report(visible.keyboardOpen)
  }
  // A tap on a button takes the focus from the field before it clicks. Laying the page out again in
  // between moves the button, and the tap is lost, so leaving a field waits; entering one does not.
  const focusMoved = () => {
    clearTimeout(settling)
    if (editing()) update()
    else settling = setTimeout(update, FOCUS_SETTLE_MS)
  }
  update()
  const events = new AbortController()
  const { signal } = events
  window.addEventListener('resize', update, { signal })
  window.visualViewport?.addEventListener('resize', update, { signal })
  document.addEventListener('focusin', focusMoved, { signal })
  document.addEventListener('focusout', focusMoved, { signal })
  return () => {
    events.abort()
    clearTimeout(settling)
    root.style.removeProperty('--octy-viewport')
  }
}
