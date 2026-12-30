/*
 * The browser pane's live page (ADR 0006: the pane is a view onto a lane). The lane's screencast
 * (`dev.browser.attach`, browser-frames-v1 video frames) is drawn on a canvas, and the person's
 * pointer, wheel and keys go back to the lane over its input stream (`dev.browser.input`), in
 * batches of one display frame. A wheel scrolls the drawn page at once, ahead of the lane's own
 * frame (browser-scroll-prediction.ts). The page agent's messages mirror the page's cursor and
 * draw the popups a headless page cannot show. The lane's viewport follows the pane's size, so
 * the page is laid out for the space it has.
 */
import { Spinner } from '@adea-ai/ui/components/ui/spinner'
import type { BrowserInspection, BrowserLane } from '@adea-ai/types/dev-runtime'
import { Show, createEffect, createSignal, createUniqueId, onCleanup, untrack } from 'solid-js'
import { type JSX } from '@solidjs/web'

import { Button } from '@adea-ai/ui/components/ui/button'
import { Textarea } from '@adea-ai/ui/components/ui/textarea'
import { toast } from '@adea-ai/ui/components/ui/toast'
import type { DevStreamTransport } from '../platform'
import { visibleTimer } from '../polling'
import { createFrameDecoder } from './browser-frame-decoder'
import { createInputCoalescer, pasteParts, type PaneInputEvent } from './browser-input-coalescer'
import { createLatencyTracker, type StreamStats } from './browser-latency'
import {
  BrowserPageNotice,
  BrowserPagePopup,
  BrowserPageSignIn,
  BrowserPageSuggestions,
  pageNoticeFrom,
  pagePopupFrom,
  pageSignInFrom,
  pageSuggestionsFrom,
  type PageNotice,
  type PagePopup,
  type PageSignIn,
  type PageSuggestions,
} from './browser-page-popup'
import { createScrollPredictor, type ScrollOffset } from './browser-scroll-prediction'
import {
  connectBrowserViewportStream,
  type BrowserViewportAttach,
  type BrowserViewportStream,
  type VideoFrame,
  type ViewportControl,
  type ViewportState,
} from './browser-viewport-stream'
import {
  deviceScaleFor,
  drawnRect,
  framePixelsMatch,
  pageCrop,
  pagePointAt,
  paneBoxFor,
  viewportFor,
  wheelDelta,
  wheelScrollsPane,
  type Rect,
  type Size,
} from './browser-viewport-geometry'

export type { BrowserViewportAttach } from './browser-viewport-stream'

const RESIZE_SETTLE_MS = 200
/** How often the stream readout refreshes while the page is live. */
const STATS_INTERVAL_MS = 500
/** A paste whose clipboard event never came is read from the clipboard API after this long. */
const PASTE_FALLBACK_MS = 80
/** How long the page's word about a wrong field stays, as Chrome's own bubble does. */
const NOTICE_MS = 5000

const pixelRatio = () =>
  deviceScaleFor(typeof window === 'undefined' ? undefined : window.devicePixelRatio)

/** The pane's box as the lane's viewport, at this display's pixel ratio. */
const paneViewport = (box: Size) => ({
  ...viewportFor(box),
  deviceScaleFactor: pixelRatio(),
})

/** Calls `onChange` whenever the display's pixel ratio changes; returns the unsubscribe. */
function watchPixelRatio(onChange: () => void): () => void {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return () => {}
  let query: MediaQueryList | undefined
  const listen = () => {
    query?.removeEventListener('change', changed)
    query = window.matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`)
    query.addEventListener('change', changed)
  }
  const changed = () => {
    listen()
    onChange()
  }
  listen()
  return () => query?.removeEventListener('change', changed)
}

const requestFrame = (callback: () => void): (() => void) => {
  if (typeof requestAnimationFrame === 'function') {
    const handle = requestAnimationFrame(callback)
    return () => cancelAnimationFrame(handle)
  }
  const handle = setTimeout(callback, 16)
  return () => clearTimeout(handle)
}

const isMac = () =>
  typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform ?? '')

/** A DOM event's modifiers as CDP bits: Alt 1, Ctrl 2, Meta 4, Shift 8. */
function modifiersOf(event: MouseEvent | KeyboardEvent | WheelEvent): number {
  return (
    (event.altKey ? 1 : 0) |
    (event.ctrlKey ? 2 : 0) |
    (event.metaKey ? 4 : 0) |
    (event.shiftKey ? 8 : 0)
  )
}

/**
 * Whether a key goes to the page. Keys without the platform's command modifier always do; with
 * it only editing shortcuts do (select all, copy, cut, undo, redo, line and document moves), so
 * ADEA's own shortcuts (close, reload, the command bar) keep working while the page has focus.
 * Paste is not sent as a key: the pane's clipboard text is typed in instead.
 */
export function pageTakesKey(
  event: Pick<KeyboardEvent, 'key' | 'metaKey' | 'ctrlKey' | 'altKey' | 'shiftKey'>,
  mac: boolean
): boolean {
  if (event.key === 'Dead' || event.key === 'Process' || event.key === 'Unidentified') return false
  const primary = mac ? event.metaKey : event.ctrlKey
  if (!primary) return !(mac ? false : event.metaKey)
  const key = event.key.length === 1 ? event.key.toLowerCase() : event.key
  return [
    'a',
    'c',
    'x',
    'z',
    'y',
    'ArrowLeft',
    'ArrowRight',
    'ArrowUp',
    'ArrowDown',
    'Backspace',
    'Delete',
    'Home',
    'End',
  ].includes(key)
}

/** How long after Escape a Tab leaves the page, as in the code editor (CodeMirror's own rule). */
export const LEAVE_PAGE_MS = 2000

/**
 * The way out of the page by keyboard: the page takes Tab like every other key, so Escape, then
 * Tab or Shift+Tab, is ADEA's and moves focus on. Escape itself still reaches the page.
 */
export function createPageExit(now: () => number = () => performance.now()) {
  let until = 0
  /** Call for each key the page would take; true when it is the browser's to move focus with. */
  return (
    event: Pick<KeyboardEvent, 'key' | 'metaKey' | 'ctrlKey' | 'altKey' | 'shiftKey'>
  ): boolean => {
    if (event.key === 'Shift') return false
    const modified = event.metaKey || event.ctrlKey || event.altKey
    const leaves = event.key === 'Tab' && !modified && now() <= until
    until = event.key === 'Escape' && !modified ? now() + LEAVE_PAGE_MS : 0
    return leaves
  }
}

/** The windows virtual key code the lane's key event carries, for keys Chrome cannot infer. */
function keyCodeOf(event: KeyboardEvent): number {
  const legacy = (event as KeyboardEvent & { keyCode?: number }).keyCode
  return typeof legacy === 'number' && legacy > 0 && legacy < 256 ? legacy : 0
}

/** The install progress a first-use browser download reports. */
type InstallState = Readonly<{ phase: string; percent: number }>

/** What the pane says while the lane's browser is downloaded on first use. */
export function installLabel(install: InstallState | undefined): string | undefined {
  if (!install) return undefined
  if (install.phase === 'downloading') return `Downloading the browser… ${install.percent}%`
  // Checking and unpacking report no progress: the pane shows a named spinner for them instead.
  return undefined
}

/** The spinner's name while the pane connects: the install step under way, else the page. */
export function connectingSpinnerLabel(install: InstallState | undefined): string {
  if (install?.phase === 'verifying') return 'Checking the browser'
  if (install?.phase === 'unpacking') return 'Unpacking the browser'
  return 'Opening the page'
}

/** The mouse buttons held, as the lane's three bits (left, right, middle). */
const mouseButtons = (event: MouseEvent) => event.buttons & 7
/** A wheel delta within the lane's bound. */
const clampWheel = (value: number) => Math.max(-10_000, Math.min(10_000, value))

/**
 * The page copied by itself (its own Copy button). Where the browser lets only a press write the
 * clipboard, the text is one more press away instead of lost.
 */
const pageCopied = (text: string) => {
  void (async () => {
    try {
      await navigator.clipboard.writeText(text)
    } catch {
      toast.show({
        title: 'The page copied text.',
        action: () => (
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => void navigator.clipboard?.writeText(text).catch(() => undefined)}
          >
            Copy
          </Button>
        ),
      })
    }
  })()
}

export function BrowserViewport(props: {
  lane: BrowserLane
  streams: DevStreamTransport | undefined
  attach: BrowserViewportAttach
  /**
   * Fits the lane's viewport to the pane, rendered at the display's pixel ratio so the page is
   * sharp; off while a responsive preset owns the size.
   */
  fitViewport?: (
    size: Readonly<{
      width: number
      height: number
      deviceScaleFactor: number
    }>
  ) => void | Promise<boolean>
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
  /** The stream readout (input-to-frame latency, frame rate), refreshed while the page is live. */
  onStats?: (stats: StreamStats) => void
  /** The page moved to another address on its own (a link, a form, script, history). */
  onLocation?: (url: string) => void
  /** The lane was closed, is gone, or moved to another generation than the one given here. */
  onLaneMoved?: () => void
  /** The page started a download, which the lane refused. */
  onDownload?: () => void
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
  const [install, setInstall] = createSignal<InstallState>()
  const [popup, setPopup] = createSignal<PagePopup>()
  const [suggestions, setSuggestions] = createSignal<PageSuggestions>()
  /** The suggestion the arrow keys are on; -1 is none, as when the list opens. */
  const [suggested, setSuggested] = createSignal(-1)
  const [notice, setNotice] = createSignal<PageNotice>()
  const [signIn, setSignIn] = createSignal<PageSignIn>()
  let stream: BrowserViewportStream | undefined

  // ── Input ────────────────────────────────────────────────────────────────────
  // Moves and wheels are coalesced per display frame; presses, keys and text go out at once and
  // in order (browser-input-coalescer.ts). Nothing waits on the lane's reply.
  const predictor = createScrollPredictor()
  const latency = createLatencyTracker()
  /** Whether a wheel over the pointer scrolls the document (the page agent says so). */
  let scrollsDocument = true
  let background: string | undefined
  const coalescer = createInputCoalescer({
    schedule: requestFrame,
    send: (batch) => {
      stream?.send(batch as unknown as Record<string, unknown>)
      let wheelX = 0
      let wheelY = 0
      let changes = false
      for (const event of batch.events) {
        if (event.t === 'wheel') {
          wheelX += event.dx
          wheelY += event.dy
          if (!event.m) changes = true
        } else if (event.t !== 'move') changes = true
      }
      if (changes) latency.sent(batch.seq, performance.now())
      if ((wheelX !== 0 || wheelY !== 0) && scrollsDocument) {
        predictor.sent(batch.seq, { x: wheelX, y: wheelY })
        // The page moves now, a round trip before the lane's frame shows it.
        paint(predictor.shift(pageViewport()))
      }
    },
  })
  onCleanup(() => coalescer.dispose())
  const push = (event: PaneInputEvent) => {
    if (event.t !== 'move' && event.t !== 'up' && !(event.t === 'key' && event.type === 'up'))
      setNotice(undefined)
    if (stream) coalescer.push(event)
  }
  createEffect(notice, (shown) => {
    if (!shown) return
    const timer = setTimeout(() => setNotice(undefined), NOTICE_MS)
    return () => clearTimeout(timer)
  })

  // ── Drawing ──────────────────────────────────────────────────────────────────
  const decoder = createFrameDecoder()
  onCleanup(() => decoder.dispose())
  let lastBitmap: ImageBitmap | undefined
  let lastPage: VideoFrame['page']
  onCleanup(() => {
    lastBitmap?.close()
    lastBitmap = undefined
  })
  /** The lane's CSS viewport as the last frame reported it. */
  const pageViewport = () => frameSize() ?? { width: 0, height: 0 }
  /**
   * Draws the last frame shifted by `shift` (CSS pixels): early scroll moves the content up for
   * a downward wheel. The strip it uncovers takes the page's background, or keeps what was there.
   */
  const paint = (shift: ScrollOffset) => {
    const bitmap = lastBitmap
    const size = frameSize()
    const context = canvas?.getContext('2d')
    if (!bitmap || !size || !context || !canvas) return
    const toPixels = (size.width > 0 ? bitmap.width / size.width : 1) * (lastPage?.scale ?? 1)
    const dx = Math.round(shift.x * toPixels)
    const dy = Math.round(shift.y * toPixels)
    if ((dx !== 0 || dy !== 0) && background) {
      context.fillStyle = background
      if (dy > 0) context.fillRect(0, canvas.height - dy, canvas.width, dy)
      if (dy < 0) context.fillRect(0, 0, canvas.width, -dy)
      if (dx > 0) context.fillRect(canvas.width - dx, 0, dx, canvas.height)
      if (dx < 0) context.fillRect(0, 0, -dx, canvas.height)
    }
    context.drawImage(bitmap, -dx, -dy)
  }

  // ── Clipboard ────────────────────────────────────────────────────────────────
  let nextCopyId = 1
  const copies = new Map<number, (text: string) => void>()
  /** The parts of a long copy received so far. */
  const copyParts = new Map<number, string>()
  /** Asks the lane for its selection and puts it on the clipboard when it answers. */
  const copyFromPage = (cut: boolean) => {
    const id = nextCopyId++
    const text = new Promise<string>((resolve) => {
      copies.set(id, resolve)
      setTimeout(() => {
        copyParts.delete(id)
        if (copies.delete(id)) resolve('')
      }, 2000)
    })
    const clipboard = typeof navigator === 'undefined' ? undefined : navigator.clipboard
    // Safari writes the clipboard only inside the key's own handler: hand it a promise now.
    if (
      clipboard &&
      typeof ClipboardItem !== 'undefined' &&
      typeof clipboard.write === 'function'
    ) {
      const blob = text.then((value) =>
        value ? new Blob([value], { type: 'text/plain' }) : Promise.reject(new Error('empty'))
      )
      void clipboard.write([new ClipboardItem({ 'text/plain': blob })]).catch(() => undefined)
    } else
      void text.then((value) => {
        if (value) void clipboard?.writeText(value).catch(() => undefined)
      })
    push({ t: 'copy', id, cut })
  }
  let pastePending: ReturnType<typeof setTimeout> | undefined
  const pasteText = (text: string) => {
    const { parts, cut } = pasteParts(text)
    for (const part of parts) push({ t: 'text', text: part })
    if (cut) toast.error('The text is too long to paste here. Only its start was pasted.')
  }

  const onControl = (message: ViewportControl) => {
    switch (message.kind) {
      case 'pointer':
        scrollsDocument = message.scrollsDocument !== false
        if (canvas && typeof message.cursor === 'string')
          canvas.style.setProperty('--page-cursor', message.cursor)
        return
      case 'page':
        background = typeof message.background === 'string' ? message.background : undefined
        return
      case 'popup':
        setPopup(pagePopupFrom(message))
        return
      case 'clipboard': {
        const resolve = typeof message.id === 'number' ? copies.get(message.id) : undefined
        if (!resolve) return
        const id = message.id as number
        const text =
          (copyParts.get(id) ?? '') + (typeof message.text === 'string' ? message.text : '')
        if (message.more === true) {
          copyParts.set(id, text)
          return
        }
        copies.delete(id)
        copyParts.delete(id)
        resolve(text)
        return
      }
      case 'copied': {
        if (typeof message.id !== 'number' || typeof message.text !== 'string') return
        // Its own ids, apart from the ones the pane asks with.
        const key = -message.id
        const text = (copyParts.get(key) ?? '') + message.text
        copyParts.delete(key)
        if (message.more === true) copyParts.set(key, text)
        else pageCopied(text)
        return
      }
      case 'suggest':
        setSuggested(-1)
        setSuggestions(pageSuggestionsFrom(message))
        return
      case 'notice':
        setNotice(pageNoticeFrom(message))
        return
      case 'sign-in':
        setSignIn(pageSignInFrom(message))
        return
      case 'location':
        setSuggestions(undefined)
        setNotice(undefined)
        if (typeof message.url === 'string') props.onLocation?.(message.url)
        return
      case 'download':
        props.onDownload?.()
        return
      case 'install':
        setInstall({
          phase: typeof message.phase === 'string' ? message.phase : 'downloading',
          percent: typeof message.percent === 'number' ? message.percent : 0,
        })
        return
      default:
        return
    }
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
      setInstall(undefined)
      setPopup(undefined)
      setSuggestions(undefined)
      setNotice(undefined)
      setSignIn(undefined)
      predictor.reset()
      latency.reset()
      let disposed = false
      const current = connectBrowserViewportStream({
        laneId,
        generation,
        streams,
        attach,
        setState: (next) => {
          if (next === 'live') setInstall(undefined)
          setState(next)
        },
        onControl,
        onLaneMoved: () => props.onLaneMoved?.(),
        draw: async (frame) => {
          if (disposed || !canvas) return false
          let bitmap = await decoder.decode(frame.bytes)
          if (disposed || !canvas) {
            bitmap.close()
            return false
          }
          // A phone-sized page arrives in the corner of a larger surface: only the page is drawn.
          const crop = pageCrop(bitmap, frame, {
            width: frame.page?.surfaceWidth,
            height: frame.page?.surfaceHeight,
          })
          if (crop) {
            const whole = bitmap
            bitmap = await createImageBitmap(whole, crop.left, crop.top, crop.width, crop.height)
            whole.close()
            if (disposed || !canvas) {
              bitmap.close()
              return false
            }
          }
          if (
            !framePixelsMatch(bitmap, {
              width: frame.width,
              height: frame.height,
            })
          ) {
            bitmap.close()
            return false
          }
          if (canvas.width !== bitmap.width) canvas.width = bitmap.width
          if (canvas.height !== bitmap.height) canvas.height = bitmap.height
          lastBitmap?.close()
          lastBitmap = bitmap
          lastPage = frame.page
          setFrameSize({ width: frame.width, height: frame.height })
          // Drawn ahead by whatever wheel the frame does not show yet, so the real frame takes
          // over where the early scroll already was.
          paint(
            predictor.frame(frame.page, {
              width: frame.width,
              height: frame.height,
            })
          )
          latency.frame(frame.page?.inputSequence, performance.now())
          return true
        },
      })
      stream = current
      const stopStats = visibleTimer(
        () => props.onStats?.(latency.stats(performance.now())),
        STATS_INTERVAL_MS
      )

      return () => {
        disposed = true
        stopStats()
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
      const refit = () => {
        clearTimeout(timer)
        timer = setTimeout(() => {
          const rect = box.getBoundingClientRect()
          if (rect.width < 40 || rect.height < 40) return
          const size = paneViewport(rect)
          const key = `${size.width}x${size.height}@${size.deviceScaleFactor}`
          if (key === last) return
          last = key
          // A fit the lane did not take (refused, or skipped) is sent again on the next change,
          // even to the same size.
          void Promise.resolve(fit(size)).then((taken) => {
            if (taken === false && last === key) last = ''
          })
        }, RESIZE_SETTLE_MS)
      }
      const observer = new ResizeObserver(refit)
      observer.observe(box)
      // Moving the window to a display with another pixel ratio re-renders the page for it.
      const stopWatchingScale = watchPixelRatio(refit)
      return () => {
        clearTimeout(timer)
        observer.disconnect()
        stopWatchingScale()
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
      fit(paneViewport(rect))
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
    const drawn = drawnPage()
    if (!bounds || !size || !drawn || !frameBox) return undefined
    const box = frameBox.getBoundingClientRect()
    const pane = paneBoxFor(
      {
        left: bounds.x,
        top: bounds.y,
        width: bounds.width,
        height: bounds.height,
      },
      drawn,
      size,
      { x: box.left, y: box.top }
    )
    return {
      left: `${pane.left}px`,
      top: `${pane.top}px`,
      width: `${pane.width}px`,
      height: `${pane.height}px`,
    }
  }

  /** Where the page is drawn in the pane, at its own aspect: free size centres it, full size pins it. */
  const drawnPage = (): Rect | undefined => {
    const size = frameSize()
    if (!canvas || !size) return undefined
    const rect = canvas.getBoundingClientRect()
    if (rect.width === 0 || rect.height === 0) return undefined
    return drawnRect(rect, size, props.responsive ? 'contain' : 'start')
  }

  /** Pane pixels to page CSS pixels: the frame is drawn scaled to fit the pane. */
  const pagePoint = (event: MouseEvent) => {
    const size = frameSize()
    const drawn = drawnPage()
    if (!size || !drawn) return undefined
    return pagePointAt({ x: event.clientX, y: event.clientY }, drawn, size)
  }

  /** Like `pagePoint`, but a drag that leaves the page keeps its nearest edge point. */
  const pagePointClamped = (event: MouseEvent) => {
    const size = frameSize()
    const drawn = drawnPage()
    if (!size || !drawn) return undefined
    const x = Math.min(drawn.left + drawn.width - 0.5, Math.max(drawn.left, event.clientX))
    const y = Math.min(drawn.top + drawn.height - 0.5, Math.max(drawn.top, event.clientY))
    return pagePointAt({ x, y }, drawn, size)
  }

  /** The open popup's control in client pixels, for the popover to sit under. */
  const popupAnchor = () => anchorOf(popup()?.rect)
  const anchorOf = (rect: PagePopup['rect'] | undefined) => {
    const size = frameSize()
    const drawn = drawnPage()
    if (!rect || !size || !drawn) return undefined
    const box = paneBoxFor(
      {
        left: rect.x,
        top: rect.y,
        width: rect.width,
        height: rect.height,
      },
      drawn,
      size,
      { x: 0, y: 0 }
    )
    return { x: box.left, y: box.top, width: box.width, height: box.height }
  }
  /** The same box inside the viewport element, which the select's trigger is placed in. */
  const popupAnchorInViewport = () => inViewport(popupAnchor())
  const inViewport = (box: ReturnType<typeof popupAnchor>) => {
    const origin = frameBox?.getBoundingClientRect()
    if (!box || !origin) return undefined
    return {
      x: box.x - origin.left,
      y: box.y - origin.top,
      width: box.width,
      height: box.height,
    }
  }

  // ── Pointer ──────────────────────────────────────────────────────────────────
  // A press is followed to its release even outside the canvas, so a drag that leaves the page
  // (selecting text, moving a slider) still ends there.
  let pressed = 0
  const onDragMove = (event: MouseEvent) => {
    const point = pagePointClamped(event)
    if (point)
      push({
        t: 'move',
        ...point,
        b: mouseButtons(event),
        m: modifiersOf(event),
      })
  }
  const onDragUp = (event: MouseEvent) => {
    release(event)
  }
  const stopDragging = () => {
    window.removeEventListener('mousemove', onDragMove, true)
    window.removeEventListener('mouseup', onDragUp, true)
  }
  onCleanup(stopDragging)
  const release = (event: MouseEvent) => {
    if (pressed === 0) return
    const point = pagePointClamped(event)
    const button = Math.min(2, Math.max(0, event.button)) as 0 | 1 | 2
    pressed &= ~(1 << button)
    if (point)
      push({
        t: 'up',
        ...point,
        button,
        b: mouseButtons(event),
        n: Math.max(1, event.detail || 1),
        m: modifiersOf(event),
      })
    if (pressed === 0) stopDragging()
  }

  // ── Keys ─────────────────────────────────────────────────────────────────────
  // Keys reach the page only while the canvas has focus. Every key sent down is sent up too,
  // even when focus leaves first, so the page never sees a key stuck down.
  const held = new Map<string, Readonly<{ key: string; code: string; kc: number }>>()
  const sendKey = (event: KeyboardEvent, type: 'down' | 'up') => {
    const text = type === 'down' && event.key.length === 1 ? event.key : undefined
    push({
      t: 'key',
      type,
      key: event.key,
      code: event.code,
      kc: keyCodeOf(event),
      ...(text ? { text } : {}),
      m: modifiersOf(event),
      loc: event.location,
    })
  }
  const releaseHeld = () => {
    for (const key of held.values())
      push({
        t: 'key',
        type: 'up',
        key: key.key,
        code: key.code,
        kc: key.kc,
        m: 0,
        loc: 0,
      })
    held.clear()
  }

  // ── Input methods ────────────────────────────────────────────────────────────
  // A canvas is no text field, so nothing can be composed on it (Japanese, a dead key, the emoji
  // panel). An unseen field holds the keyboard for it: keys still go to the page one by one, and
  // what an input method composes is shown there as it grows and typed when it is done.
  let field: HTMLTextAreaElement | undefined
  const focusPage = () => (field ?? canvas)?.focus({ preventScroll: true })
  /** The candidates open where the person last pressed, which is where they type. */
  const placeField = (event: MouseEvent) => {
    const box = frameBox?.getBoundingClientRect()
    const holder = field?.parentElement
    if (!holder || !box) return
    holder.style.setProperty('--popup-left', `${event.clientX - box.left}px`)
    holder.style.setProperty('--popup-top', `${event.clientY - box.top}px`)
  }

  /** Whether an open suggestion list took the key. */
  const suggestionKey = (event: KeyboardEvent) => {
    const open = suggestions()
    if (!open || event.metaKey || event.ctrlKey || event.altKey) return false
    const count = open.options.length
    if (event.key === 'ArrowDown') setSuggested((at) => (at + 1) % count)
    else if (event.key === 'ArrowUp') setSuggested((at) => (at <= 0 ? count : at) - 1)
    else if (event.key === 'Enter' && suggested() >= 0) chooseSuggestion(suggested())
    else return false
    event.preventDefault()
    return true
  }
  const chooseSuggestion = (index: number) => {
    const open = suggestions()
    if (!open) return
    setSuggestions(undefined)
    push({ t: 'popup', id: open.id, choice: { index } })
  }

  const onPageKeyDown = (event: KeyboardEvent) => {
    // 229: an input method has the key, also where the composition itself is not under way yet.
    if (props.picker || event.isComposing || event.keyCode === 229) return
    if (suggestionKey(event)) return
    const mac = isMac()
    const primary = mac ? event.metaKey : event.ctrlKey
    const key = event.key.length === 1 ? event.key.toLowerCase() : event.key
    if (primary && !event.altKey && key === 'v') {
      // The pane's clipboard is typed into the page: the clipboard event carries it.
      clearTimeout(pastePending)
      pastePending = setTimeout(() => {
        pastePending = undefined
        void navigator.clipboard
          ?.readText()
          .then(pasteText)
          .catch(() => undefined)
      }, PASTE_FALLBACK_MS)
      return
    }
    if (!pageTakesKey(event, mac) || leavesPage(event)) return
    event.preventDefault()
    if (primary && !event.altKey && (key === 'c' || key === 'x')) copyFromPage(key === 'x')
    held.set(event.code || event.key, {
      key: event.key,
      code: event.code,
      kc: keyCodeOf(event),
    })
    sendKey(event, 'down')
  }
  const onPageKeyUp = (event: KeyboardEvent) => {
    const id = event.code || event.key
    if (!held.has(id)) return
    held.delete(id)
    event.preventDefault()
    sendKey(event, 'up')
  }
  const onPagePaste = (event: ClipboardEvent) => {
    if (props.picker) return
    event.preventDefault()
    clearTimeout(pastePending)
    pastePending = undefined
    pasteText(event.clipboardData?.getData('text/plain') ?? '')
  }

  const leavesPage = createPageExit()
  const keysHintId = createUniqueId()
  const suggestionsId = createUniqueId()

  onCleanup(() => props.canvasRef?.(undefined))

  // A fixed zoom draws the page at its size times the zoom; the pane scrolls when it is larger.
  const zoomedSize = () => {
    const zoom = props.zoom
    if (typeof zoom !== 'number') return undefined
    return cssPageSize(zoom)
  }
  /**
   * Free size draws the page at its CSS size (times the zoom), never at the frame's: the frame
   * holds device pixels, and a canvas left at its own size would show a Retina page twice as big.
   */
  const cssPageSize = (zoom = 1) => {
    const size = frameSize()
    if (!props.responsive || !size) return undefined
    return {
      width: `${Math.round(size.width * zoom)}px`,
      height: `${Math.round(size.height * zoom)}px`,
    }
  }

  // The page size and the pick outline are measured pixels, so they are set as custom
  // properties on the elements, not as classes.
  createEffect(
    () => zoomedSize() ?? cssPageSize(),
    (size) => {
      if (!canvas) return
      if (size) {
        canvas.style.setProperty('--page-width', size.width)
        canvas.style.setProperty('--page-height', size.height)
      } else {
        canvas.style.removeProperty('--page-width')
        canvas.style.removeProperty('--page-height')
      }
    }
  )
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
        tabindex={-1}
        role="img"
        aria-label="Live page"
        onFocus={focusPage}
        hidden={state() !== 'live'}
        onMouseDown={(event) => {
          placeField(event)
          focusPage()
          if (props.picker) return
          setPopup(undefined)
          const point = pagePoint(event)
          if (!point) return
          event.preventDefault()
          const button = Math.min(2, Math.max(0, event.button)) as 0 | 1 | 2
          if (pressed === 0) {
            window.addEventListener('mousemove', onDragMove, true)
            window.addEventListener('mouseup', onDragUp, true)
          }
          pressed |= 1 << button
          push({
            t: 'down',
            ...point,
            button,
            b: mouseButtons(event),
            n: Math.max(1, event.detail || 1),
            m: modifiersOf(event),
          })
        }}
        onContextMenu={(event) => {
          // The page's own context menu handlers get the right button; the pane shows none.
          if (!props.picker) event.preventDefault()
        }}
        onMouseMove={(event) => {
          const point = pagePoint(event)
          if (!point) return
          if (props.picker) {
            pickerPoint = point
            inspectHover()
            return
          }
          // A drag is followed by the window listener.
          if (pressed !== 0) return
          push({
            t: 'move',
            ...point,
            b: mouseButtons(event),
            m: modifiersOf(event),
          })
        }}
        onMouseLeave={() => {
          if (props.picker) setHovered(undefined)
        }}
        onClick={(event) => {
          const picker = props.picker
          if (!picker) return
          // Picking reads the element under the click, never clicks the page.
          const point = pagePoint(event)
          if (!point) return
          void picker.inspectAt(point).then((inspection) => {
            if (inspection?.element) picker.onPick(inspection)
          })
        }}
        onWheel={(event) => {
          const pane = zoomedSize() ? event.currentTarget.parentElement : null
          if (
            pane &&
            !event.ctrlKey &&
            wheelScrollsPane({ x: event.deltaX, y: event.deltaY }, pane)
          )
            return
          event.preventDefault()
          if (props.picker) return
          const point = pagePoint(event)
          if (!point) return
          const delta = wheelDelta(
            { x: event.deltaX, y: event.deltaY },
            event.deltaMode,
            drawnPage(),
            frameSize()
          )
          push({
            t: 'wheel',
            ...point,
            dx: clampWheel(delta.x),
            dy: clampWheel(delta.y),
            m: modifiersOf(event),
          })
        }}
      />
      <div class="dev-browser__keys">
        <Textarea
          ref={(element) => (field = element)}
          resize="none"
          tabindex={state() === 'live' ? 0 : -1}
          rows={1}
          aria-label="Browser page"
          aria-describedby={keysHintId}
          aria-controls={suggestions() ? suggestionsId : undefined}
          aria-activedescendant={
            suggestions() && suggested() >= 0 ? `${suggestionsId}-${suggested()}` : undefined
          }
          autocomplete="off"
          autocapitalize="off"
          spellcheck={false}
          onKeyDown={onPageKeyDown}
          onKeyUp={onPageKeyUp}
          onPaste={onPagePaste}
          onCompositionUpdate={(event) => push({ t: 'compose', text: event.data.slice(0, 512) })}
          onCompositionEnd={(event) => {
            push(event.data ? { t: 'text', text: event.data } : { t: 'compose', text: '' })
            event.currentTarget.value = ''
          }}
          onInput={(event) => {
            // Text no key and no composition brought: an emoji panel, dictation.
            if (event.isComposing || !event.currentTarget.value) return
            const typed = event.currentTarget.value
            event.currentTarget.value = ''
            if (event.inputType !== 'insertCompositionText' && !props.picker) pasteText(typed)
          }}
          onBlur={() => {
            releaseHeld()
            setSuggestions(undefined)
          }}
        />
      </div>
      <Show when={state() === 'live'}>
        <p id={keysHintId} class="sr-only">
          Keys go to the page. Press Escape, then Tab, to leave it.
        </p>
      </Show>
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
      <Show when={popup()} keyed>
        {(open) => (
          <BrowserPagePopup
            popup={open}
            anchor={popupAnchor}
            anchorInViewport={popupAnchorInViewport}
            onChoose={(choice) => push({ t: 'popup', id: open.id, choice })}
            onClose={() => {
              setPopup(undefined)
              focusPage()
            }}
          />
        )}
      </Show>
      <Show when={suggestions()}>
        {(open) => (
          <BrowserPageSuggestions
            suggestions={open()}
            active={suggested()}
            listId={suggestionsId}
            anchorInViewport={() => inViewport(anchorOf(open().rect))}
            onChoose={chooseSuggestion}
          />
        )}
      </Show>
      <Show when={notice()}>
        {(shown) => (
          <BrowserPageNotice
            notice={shown()}
            anchorInViewport={() => inViewport(anchorOf(shown().rect))}
          />
        )}
      </Show>
      <Show when={signIn()} keyed>
        {(asked) => (
          <BrowserPageSignIn
            signIn={asked}
            onSubmit={(credentials) => {
              setSignIn(undefined)
              push({ t: 'sign-in', id: asked.id, ...credentials })
              focusPage()
            }}
            onCancel={() => {
              setSignIn(undefined)
              focusPage()
            }}
          />
        )}
      </Show>
      <div class={state() !== 'live' ? 'dev-browser__viewport-state' : 'sr-only'} role="status">
        <Show when={state() !== 'live'}>
          <Show when={state() === 'connecting'}>
            <Show
              when={installLabel(install())}
              fallback={<Spinner label={connectingSpinnerLabel(install())} />}
            >
              {(label) => <span class="dev-terminal-muted">{label()}</span>}
            </Show>
          </Show>
          <Show when={state() === 'unavailable' && install()?.phase === 'failed'}>
            <span class="dev-terminal-muted">The browser download failed.</span>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => setAttempt((value) => value + 1)}
            >
              Retry
            </Button>
          </Show>
          <Show when={state() === 'unavailable' && install()?.phase !== 'failed'}>
            <span class="dev-terminal-muted">The page view is not available on this device.</span>
            {/* The host may have come up since the stream gave up: try again in place. */}
            <Show when={props.streams}>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => setAttempt((value) => value + 1)}
              >
                Retry
              </Button>
            </Show>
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
        </Show>
      </div>
    </div>
  )
}
