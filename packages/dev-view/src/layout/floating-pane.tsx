/*
 * A center pane floated over the others (Float Pane, ⌥⌘↩). Drag its header to move it, drag its
 * corner to resize it, or use the arrow keys on its header (with Shift they resize). Float Pane again puts it back where it was in the layout.
 */
import type { PaneLeaf } from '@adea-ai/types/dev-runtime'
import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import {
  focusPaneOnHover,
  rememberPaneFocus,
} from '@adea-ai/ui/components/layout/split-layout/pane-focus'
import type { Accessor } from 'solid-js'
import type { JSX } from '@solidjs/web'
import { onSettled } from 'solid-js'

const EDGE_GAP = 12

export function FloatingPane(props: {
  leaf: Accessor<PaneLeaf>
  label: string
  /** What the header shows, in words: the drag handle's accessible name says it too. */
  name: string
  focused: boolean
  title: JSX.Element
  actions: JSX.Element
  children: JSX.Element
  onFocus(): void
}) {
  let frame: HTMLElement | undefined
  let gesture: { id: number; x: number; y: number; left: number; top: number } | undefined

  /** Keeps the window inside the center, an edge gap clear of every side. */
  const place = (left: number, top: number) => {
    const bounds = (frame?.offsetParent as HTMLElement | null)?.getBoundingClientRect()
    if (!frame || !bounds) return
    const maxLeft = Math.max(EDGE_GAP, bounds.width - frame.offsetWidth - EDGE_GAP)
    const maxTop = Math.max(EDGE_GAP, bounds.height - frame.offsetHeight - EDGE_GAP)
    frame.style.setProperty('left', `${Math.min(Math.max(left, EDGE_GAP), maxLeft)}px`)
    frame.style.setProperty('top', `${Math.min(Math.max(top, EDGE_GAP), maxTop)}px`)
  }

  onSettled(() => {
    // It opens at the top right of the center, over the panes it left.
    const bounds = (frame?.offsetParent as HTMLElement | null)?.getBoundingClientRect()
    if (frame && bounds) place(bounds.width - frame.offsetWidth - EDGE_GAP, EDGE_GAP)
    const parent = frame?.offsetParent as HTMLElement | null
    if (!parent || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(() => {
      if (frame) place(frame.offsetLeft, frame.offsetTop)
    })
    observer.observe(parent)
    return () => observer.disconnect()
  })

  const start = (event: PointerEvent) => {
    if (!frame || event.button !== 0) return
    event.preventDefault()
    gesture = {
      id: event.pointerId,
      x: event.clientX,
      y: event.clientY,
      left: frame.offsetLeft,
      top: frame.offsetTop,
    }
    const handle = event.currentTarget as HTMLElement
    handle.setPointerCapture(event.pointerId)
    handle.toggleAttribute('data-dragging', true)
  }
  const move = (event: PointerEvent) => {
    if (!gesture || gesture.id !== event.pointerId) return
    place(gesture.left + event.clientX - gesture.x, gesture.top + event.clientY - gesture.y)
  }
  const end = (event: PointerEvent) => {
    if (gesture?.id !== event.pointerId) return
    gesture = undefined
    ;(event.currentTarget as HTMLElement).removeAttribute('data-dragging')
  }

  const nudge = (event: KeyboardEvent) => {
    // With a modifier it is a pane shortcut: Alt and an arrow go to the next pane.
    if (event.altKey || event.ctrlKey || event.metaKey) return
    const step = {
      ArrowLeft: [-16, 0],
      ArrowRight: [16, 0],
      ArrowUp: [0, -16],
      ArrowDown: [0, 16],
    }[event.key]
    if (!step || !frame) return
    event.preventDefault()
    if (event.shiftKey) {
      // The stylesheet's smallest size holds; the center it floats in is the largest.
      const bounds = (frame.offsetParent as HTMLElement | null)?.getBoundingClientRect()
      if (!bounds) return
      const room = { width: bounds.width - EDGE_GAP * 2, height: bounds.height - EDGE_GAP * 2 }
      const width = Math.min(frame.offsetWidth + step[0]!, room.width)
      const height = Math.min(frame.offsetHeight + step[1]!, room.height)
      if (step[0]) frame.style.setProperty('width', `${width}px`)
      if (step[1]) frame.style.setProperty('height', `${height}px`)
      place(frame.offsetLeft, frame.offsetTop)
      return
    }
    place(frame.offsetLeft + step[0]!, frame.offsetTop + step[1]!)
  }

  return (
    <section
      ref={(element) => (frame = element)}
      class="dev-floating-pane"
      role="region"
      aria-label={`${props.label}, floating`}
      data-pane-id={props.leaf().id}
      data-floating=""
      data-focused={props.focused ? '' : undefined}
      onFocusIn={(event) => {
        rememberPaneFocus(event.currentTarget, event.target)
        props.onFocus()
      }}
      onPointerMove={(event) => focusPaneOnHover(event, event.currentTarget)}
    >
      <header class="dev-floating-pane__header">
        {/* The handle spans the header up to its buttons, so a drag anywhere there moves it. */}
        <span class="dev-floating-pane__title">
          <ActionButton
            type="button"
            variant="ghost"
            size="xs"
            // The same grab / grabbing cursor a tiled pane's header shows while it moves.
            class="w-full min-w-0 cursor-grab justify-start data-[dragging]:cursor-grabbing"
            aria-label={`Move ${props.name}`}
            data-pane-handle=""
            tooltip="Drag to move. Arrow keys move it, with Shift they resize it."
            onPointerDown={start}
            onPointerMove={move}
            onPointerUp={end}
            onPointerCancel={end}
            onLostPointerCapture={end}
            onKeyDown={nudge}
          >
            {props.title}
          </ActionButton>
        </span>
        {props.actions}
      </header>
      <div class="dev-floating-pane__body">{props.children}</div>
    </section>
  )
}
