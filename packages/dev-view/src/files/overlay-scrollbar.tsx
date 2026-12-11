import { createEffect, createSignal, Show } from 'solid-js'

/**
 * A scrollbar drawn over a native scroller instead of beside it.
 *
 * The scroller keeps native scrolling (wheel, trackpad momentum, keyboard paging, focus-into-view)
 * and only hides its own bar (`[data-overlay-scrollbar-host]` in files-pane.css), so its rows run
 * the full width: a hovered or selected row reaches the pane's edge whether the list scrolls or
 * not, the way it does when everything fits. This thumb floats over the rows' right edge, shows
 * while the pane is hovered or scrolling, and can be dragged.
 */
export function OverlayScrollbar(props: {
  /** The native scroller this bar reads and drives. */
  scroller: HTMLElement | undefined
  /** Reactive reads that change whenever the geometry does. */
  scrollTop: number
  viewportHeight: number
  contentHeight: number
}) {
  const [dragging, setDragging] = createSignal(false)
  const [thumbElement, setThumbElement] = createSignal<HTMLDivElement>()
  const geometry = () => {
    const element = props.scroller
    void props.scrollTop
    void props.contentHeight
    const viewport = props.viewportHeight
    const total = element
      ? Math.max(element.scrollHeight, props.contentHeight)
      : props.contentHeight
    if (!element || viewport <= 0 || total <= viewport + 1) return undefined
    const thumb = Math.max(24, (viewport * viewport) / total)
    const range = total - viewport
    const top = range > 0 ? (element.scrollTop / range) * (viewport - thumb) : 0
    return { thumb, top, range, track: viewport - thumb }
  }

  const startDrag = (event: PointerEvent) => {
    const element = props.scroller
    const start = geometry()
    if (!element || !start || event.button !== 0) return
    event.preventDefault()
    const handle = event.currentTarget as HTMLElement
    handle.setPointerCapture(event.pointerId)
    setDragging(true)
    const originY = event.clientY
    const originTop = element.scrollTop
    const move = (moveEvent: PointerEvent) => {
      if (start.track <= 0) return
      element.scrollTop = originTop + ((moveEvent.clientY - originY) / start.track) * start.range
    }
    const end = () => {
      setDragging(false)
      handle.removeEventListener('pointermove', move)
      handle.removeEventListener('pointerup', end)
      handle.removeEventListener('pointercancel', end)
    }
    handle.addEventListener('pointermove', move)
    handle.addEventListener('pointerup', end)
    handle.addEventListener('pointercancel', end)
  }

  // The thumb is a pointer affordance only: keyboard and assistive tech scroll the tree itself, so
  // the drag is a listener on the hidden thumb rather than a control of its own.
  createEffect(thumbElement, (element) => {
    if (!element) return
    element.addEventListener('pointerdown', startDrag)
    return () => element.removeEventListener('pointerdown', startDrag)
  })

  // Geometry goes to custom properties (files-pane.css), not inline layout styles.
  createEffect(
    () => ({ element: thumbElement(), bar: geometry() }),
    ({ element, bar }) => {
      if (!element || !bar) return
      element.style.setProperty('--thumb-size', `${bar.thumb}px`)
      element.style.setProperty('--thumb-offset', `${bar.top}px`)
    }
  )

  return (
    <Show when={geometry()}>
      <div
        class="dev-overlay-scrollbar"
        aria-hidden="true"
        data-dragging={dragging() ? '' : undefined}
      >
        <div ref={setThumbElement} class="dev-overlay-scrollbar__thumb" />
      </div>
    </Show>
  )
}
