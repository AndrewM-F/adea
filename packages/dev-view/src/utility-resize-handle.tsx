import { PixelResizeHandle } from '@adea-ai/ui/components/layout/contextual-sidebar'
import { createSignal, onCleanup, onMount } from 'solid-js'

import { rightUtilityMinimum, snapUtilitySize, utilitySizeSteps } from './utility-model'

/** Adapt Dev's persisted utility sizes to the shared edge ruler. */
export function UtilityResizeHandle(props: {
  side: 'left' | 'right'
  size: number
  onResize(size: number): void
}) {
  const steps = utilitySizeSteps[props.side]
  const [host, setHost] = createSignal<HTMLDivElement>()
  // The layout can hold a pane narrower than its stored width (the right pane gives way so the
  // centre panes keep their room). The ruler draws its grip from the width it is given, so it is
  // given the width on screen; otherwise the grip floats outside the pane's edge.
  const [paneWidth, setPaneWidth] = createSignal(0)
  onMount(() => {
    const pane = host()?.parentElement
    if (!pane) return
    const measure = () => setPaneWidth(pane.getBoundingClientRect().width)
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(pane)
    onCleanup(() => observer.disconnect())
  })
  // The right pane has no widest step: its ruler reaches across the whole window.
  const [viewportWidth, setViewportWidth] = createSignal(
    typeof window === 'undefined' ? 1280 : window.innerWidth
  )
  const measure = () => setViewportWidth(window.innerWidth)
  onMount(() => {
    if (props.side !== 'right' || typeof window === 'undefined') return
    window.addEventListener('resize', measure)
    onCleanup(() => window.removeEventListener('resize', measure))
  })
  const minimum = () => (props.side === 'right' ? rightUtilityMinimum : steps[0])
  const maximum = () =>
    props.side === 'right'
      ? Math.max(rightUtilityMinimum + 1, viewportWidth(), props.size)
      : steps[steps.length - 1]!
  const shown = () => {
    const width = Math.round(paneWidth())
    return width > 0 ? Math.min(props.size, width) : props.size
  }

  // The host-owned wrapper lifts the ruler over the pane and hides it with the
  // workspace's focus/full layouts; the shared rung grip is left as published.
  return (
    <div class="dev-utility-splitter" ref={setHost}>
      <PixelResizeHandle
        side={props.side}
        value={shown()}
        minimum={minimum()}
        maximum={maximum()}
        step={props.side === 'right' ? 16 : 48}
        label={`Resize ${props.side} utility pane`}
        controls={`dev-utility-panel-${props.side}`}
        onChange={(size) => props.onResize(snapUtilitySize(size, props.side))}
      />
    </div>
  )
}
