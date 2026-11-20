/*
 * The browser pane's live page (ADR 0006: the pane is a view onto a lane). The lane's screencast
 * (`dev.browser.attach`, browser-frames-v1 video frames) is drawn on a canvas, and the person's
 * clicks, wheel scrolls and keys go back to the lane over its input stream (`dev.browser.input`).
 * The lane's viewport follows the pane's size, so the page is laid out for the space it has.
 */
import type { BrowserInspection, BrowserLane } from '@adea-ai/types/dev-runtime'
import { Show, createEffect, createSignal, onCleanup, untrack } from 'solid-js'
import { type JSX } from '@solidjs/web'

import { Button } from '@adea-ai/ui/components/ui/button'
import type { DevStreamTransport } from '../platform'
import {
  connectBrowserViewportStream,
  type BrowserViewportAttach,
  type BrowserViewportStream,
  type ViewportState,
} from './browser-viewport-stream'

export type { BrowserViewportAttach } from './browser-viewport-stream'

/** Keys the lane presses by name; anything else that is one character is typed as text. */
const NAMED_KEYS = new Set([
  'Enter',
  'Tab',
  'Backspace',
  'Delete',
  'Escape',
  'ArrowUp',
  'ArrowDown',
  'ArrowLeft',
  'ArrowRight',
  'Home',
  'End',
  'PageUp',
  'PageDown',
])

const RESIZE_SETTLE_MS = 200

const clampDelta = (value: number) => Math.max(-4096, Math.min(4096, Math.round(value)))

const requestFrame = (callback: () => void): number =>
  typeof requestAnimationFrame === 'function'
    ? requestAnimationFrame(callback)
    : (setTimeout(callback, 16) as unknown as number)
const cancelFrame = (handle: number): void => {
  if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(handle)
  else clearTimeout(handle)
}

export function BrowserViewport(props: {
  lane: BrowserLane
  streams: DevStreamTransport | undefined
  attach: BrowserViewportAttach
  /** Fits the lane's viewport to the pane; off while a responsive preset owns the size. */
  fitViewport?: (size: Readonly<{ width: number; height: number }>) => void
  /** Free size owns the page's size: it is centred instead of filling the pane. */
  responsive?: boolean
  /** Free size's display zoom: a scale draws the page at that size, 'fit' fits it in the pane. */
  zoom?: number | 'fit'
  /** The canvas the page is drawn on, for exports. */
  canvasRef?: (element: HTMLCanvasElement | undefined) => void
  /** Shown over an empty page, such as the dev servers to open. */
  blank?: () => JSX.Element
  /** Each change refits the page to the pane's size, even when the pane did not resize. */
  refitKey?: number
  /**
   * The element picker, while it is on: hovering the page outlines the element under the
   * pointer, a click picks it instead of clicking the page, and Escape stops.
   */
  picker?: Readonly<{
    inspectAt: (point: Readonly<{ x: number; y: number }>) => Promise<BrowserInspection | undefined>
    onPick: (inspection: BrowserInspection) => void
    onCancel: () => void
  }>
}) {
  let canvas: HTMLCanvasElement | undefined
  let frameBox: HTMLDivElement | undefined
  const [state, setState] = createSignal<ViewportState>('connecting')
  // Equal sizes are not a change: every video frame reports its size.
  const [frameSize, setFrameSize] = createSignal<
    Readonly<{ width: number; height: number }> | undefined
  >(undefined, {
    equals: (previous, next) =>
      previous?.width === next?.width && previous?.height === next?.height,
  })
  // Bumped by Reconnect: the effect below attaches fresh streams.
  const [attempt, setAttempt] = createSignal(0)
  let stream: BrowserViewportStream | undefined

  // Wheel input is summed and sent once per animation frame: a trackpad fires
  // 60–120 wheel events a second, each of which was its own input message.
  // Any other input sends the pending scroll first, so the lane sees the
  // person's inputs in the order they made them.
  let wheelX = 0
  let wheelY = 0
  let wheelFrame: number | undefined
  const flushWheel = () => {
    if (wheelFrame !== undefined) cancelFrame(wheelFrame)
    wheelFrame = undefined
    const dx = clampDelta(wheelX)
    const dy = clampDelta(wheelY)
    wheelX = 0
    wheelY = 0
    if (dx !== 0 || dy !== 0) stream?.send({ kind: 'scroll', dx, dy })
  }
  const queueWheel = (deltaX: number, deltaY: number) => {
    wheelX += deltaX
    wheelY += deltaY
    if (wheelFrame === undefined) wheelFrame = requestFrame(flushWheel)
  }
  onCleanup(() => {
    if (wheelFrame !== undefined) cancelFrame(wheelFrame)
    wheelFrame = undefined
  })

  const send = (value: Record<string, unknown>) => {
    if (wheelFrame !== undefined) flushWheel()
    stream?.send(value)
  }

  createEffect(
    () => ({
      attempt: attempt(),
      laneId: props.lane.id,
      generation: props.lane.generation,
      streams: props.streams,
      attach: props.attach,
    }),
    ({ laneId, generation, streams, attach }) => {
      if (!streams) {
        setState('unavailable')
        return
      }
      setState('connecting')
      let disposed = false
      const current = connectBrowserViewportStream({
        laneId,
        generation,
        streams,
        attach,
        setState,
        draw: async (frame) => {
          if (disposed || !canvas) return false
          const bitmap = await createImageBitmap(new Blob([frame.bytes as BlobPart]))
          if (disposed) {
            bitmap.close()
            return false
          }
          if (canvas.width !== bitmap.width) canvas.width = bitmap.width
          if (canvas.height !== bitmap.height) canvas.height = bitmap.height
          canvas.getContext('2d')?.drawImage(bitmap, 0, 0)
          bitmap.close()
          setFrameSize({ width: frame.width, height: frame.height })
          return true
        },
      })
      stream = current

      return () => {
        disposed = true
        if (stream === current) stream = undefined
        current.dispose()
      }
    }
  )

  // The lane's viewport follows the pane, once the person stops resizing it.
  createEffect(
    () => props.fitViewport,
    (fit) => {
      const box = frameBox
      if (!fit || !box || typeof ResizeObserver === 'undefined') return
      let timer: ReturnType<typeof setTimeout> | undefined
      let last = ''
      const observer = new ResizeObserver(() => {
        clearTimeout(timer)
        timer = setTimeout(() => {
          const rect = box.getBoundingClientRect()
          const width = Math.max(1, Math.min(4096, Math.round(rect.width)))
          const height = Math.max(1, Math.min(4096, Math.round(rect.height)))
          const key = `${width}x${height}`
          if (key === last || rect.width < 40 || rect.height < 40) return
          last = key
          fit({ width, height })
        }, RESIZE_SETTLE_MS)
      })
      observer.observe(box)
      return () => {
        clearTimeout(timer)
        observer.disconnect()
      }
    }
  )

  // Responsive closed: the page takes the pane's size again, though the pane kept its size.
  createEffect(
    () => props.refitKey,
    (key) => {
      const fit = untrack(() => props.fitViewport)
      if (key === undefined || key === 0 || !fit || !frameBox) return
      const rect = frameBox.getBoundingClientRect()
      if (rect.width < 40 || rect.height < 40) return
      fit({
        width: Math.max(1, Math.min(4096, Math.round(rect.width))),
        height: Math.max(1, Math.min(4096, Math.round(rect.height))),
      })
    },
    { defer: true }
  )

  // ── Element picker ──────────────────────────────────────────────────────────
  const [hovered, setHovered] = createSignal<BrowserInspection>()
  let pickerBusy = false
  let pickerPoint: Readonly<{ x: number; y: number }> | undefined
  /** One inspect at a time; the newest pointer position is read when the last one answers. */
  const inspectHover = () => {
    const picker = props.picker
    const point = pickerPoint
    if (!picker || !point || pickerBusy) return
    pickerBusy = true
    pickerPoint = undefined
    void picker
      .inspectAt(point)
      .then((inspection) => {
        if (props.picker) setHovered(inspection?.element ? inspection : undefined)
      })
      .finally(() => {
        pickerBusy = false
        if (pickerPoint) inspectHover()
      })
  }
  const onPickerKey = (event: KeyboardEvent) => {
    if (event.key !== 'Escape') return
    event.preventDefault()
    props.picker?.onCancel()
  }
  createEffect(
    () => props.picker !== undefined,
    (picking) => {
      if (!picking) {
        setHovered(undefined)
        pickerPoint = undefined
        return
      }
      window.addEventListener('keydown', onPickerKey, true)
      return () => window.removeEventListener('keydown', onPickerKey, true)
    }
  )
  /** The hovered element's box in the viewport's own pixels. */
  const highlight = () => {
    const bounds = hovered()?.bounds
    const size = frameSize()
    if (!bounds || !size || !canvas || !frameBox) return undefined
    const rect = canvas.getBoundingClientRect()
    const box = frameBox.getBoundingClientRect()
    const scaleX = rect.width / size.width
    const scaleY = rect.height / size.height
    return {
      left: `${rect.left - box.left + bounds.x * scaleX}px`,
      top: `${rect.top - box.top + bounds.y * scaleY}px`,
      width: `${Math.max(1, bounds.width * scaleX)}px`,
      height: `${Math.max(1, bounds.height * scaleY)}px`,
    }
  }

  /** Pane pixels to page CSS pixels: the frame is drawn scaled to fit the pane. */
  const pagePoint = (event: MouseEvent) => {
    const size = frameSize()
    if (!canvas || !size) return undefined
    const rect = canvas.getBoundingClientRect()
    if (rect.width === 0 || rect.height === 0) return undefined
    const x = ((event.clientX - rect.left) / rect.width) * size.width
    const y = ((event.clientY - rect.top) / rect.height) * size.height
    if (x < 0 || y < 0 || x > size.width || y > size.height) return undefined
    return { x: Math.round(x), y: Math.round(y) }
  }

  onCleanup(() => props.canvasRef?.(undefined))

  // A fixed zoom draws the page at its size times the zoom; the pane scrolls when it is larger.
  const zoomedSize = () => {
    const zoom = props.zoom
    const size = frameSize()
    if (!props.responsive || typeof zoom !== 'number' || !size) return undefined
    return {
      width: `${Math.round(size.width * zoom)}px`,
      height: `${Math.round(size.height * zoom)}px`,
    }
  }

  // The zoomed size and the pick outline are measured pixels, so they are set as custom
  // properties on the elements, not as classes.
  createEffect(zoomedSize, (size) => {
    if (!canvas) return
    if (size) {
      canvas.style.setProperty('--page-width', size.width)
      canvas.style.setProperty('--page-height', size.height)
    } else {
      canvas.style.removeProperty('--page-width')
      canvas.style.removeProperty('--page-height')
    }
  })
  let outline: HTMLDivElement | undefined
  const paintOutline = (box: ReturnType<typeof highlight>) => {
    if (!box || !outline) return
    outline.style.setProperty('--pick-left', box.left)
    outline.style.setProperty('--pick-top', box.top)
    outline.style.setProperty('--pick-width', box.width)
    outline.style.setProperty('--pick-height', box.height)
  }
  createEffect(() => (props.picker ? highlight() : undefined), paintOutline)

  return (
    <div
      class="dev-browser__viewport"
      ref={(element) => (frameBox = element)}
      data-state={state()}
      data-fit={props.responsive ? undefined : ''}
      data-zoomed={zoomedSize() ? '' : undefined}
      data-picking={props.picker ? '' : undefined}
    >
      <canvas
        ref={(element) => {
          canvas = element
          props.canvasRef?.(element)
        }}
        class="dev-browser__page"
        tabindex={0}
        role="img"
        aria-label="Browser page"
        aria-roledescription="live page"
        hidden={state() !== 'live'}
        onMouseDown={(event) => event.currentTarget.focus()}
        onMouseMove={(event) => {
          if (!props.picker) return
          const point = pagePoint(event)
          if (!point) return
          pickerPoint = point
          inspectHover()
        }}
        onMouseLeave={() => {
          if (props.picker) setHovered(undefined)
        }}
        onClick={(event) => {
          const point = pagePoint(event)
          const picker = props.picker
          if (picker) {
            // Picking reads the element under the click, never clicks the page.
            if (!point) return
            void picker.inspectAt(point).then((inspection) => {
              if (inspection?.element) picker.onPick(inspection)
            })
            return
          }
          if (point) send({ kind: 'click', ...point })
        }}
        onWheel={(event) => {
          event.preventDefault()
          queueWheel(event.deltaX, event.deltaY)
        }}
        onKeyDown={(event) => {
          if (event.metaKey || event.ctrlKey || event.altKey) return
          if (NAMED_KEYS.has(event.key)) {
            event.preventDefault()
            send({ kind: 'key', key: event.key })
          } else if (event.key.length === 1) {
            event.preventDefault()
            send({ kind: 'type', text: event.key })
          }
        }}
      />
      <Show when={props.picker && highlight()}>
        {(box) => (
          <div
            ref={(element) => {
              outline = element
              paintOutline(untrack(box))
            }}
            class="dev-browser__pick-outline"
            aria-hidden="true"
          >
            <span class="dev-browser__pick-label">
              {hovered()?.element?.tag}
              {hovered()?.element?.elementId ? `#${hovered()!.element!.elementId}` : ''}
            </span>
          </div>
        )}
      </Show>
      <Show when={state() !== 'live'}>
        <div class="dev-browser__viewport-state" role="status">
          <Show when={state() === 'connecting'}>
            <span class="dev-terminal-muted">Opening the page…</span>
          </Show>
          <Show when={state() === 'unavailable'}>
            <span class="dev-terminal-muted">The page view is not available on this device.</span>
          </Show>
          <Show when={state() === 'disconnected'}>
            <span class="dev-terminal-muted">Page view disconnected.</span>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => setAttempt((value) => value + 1)}
            >
              Reconnect
            </Button>
          </Show>
          <Show when={state() === 'blank'}>{props.blank?.()}</Show>
        </div>
      </Show>
    </div>
  )
}
