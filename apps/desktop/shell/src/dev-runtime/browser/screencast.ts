// Lane screencast flow control. The publisher keeps one in-flight frame plus
// the newest complete frame — never an incremental backlog — and the input
// path is fenced by lane generation and viewport sequence with a hard rate
// cap. Frame budget defaults come from the Dev Runtime spec's consolidated
// limits (30 FPS default/60 max, 4096×4096, 8 MiB/frame, 240 inputs/s); the
// newest-frame-under-backpressure shape follows Buzz's bounded
// publication/subscription lesson (Apache-2.0, revision
// eed74bde2f4797714335ac10c56c0b0244c1def4) and Orca's frame pacer (MIT,
// revision 403b62a8d8fa6e896a93acc4c15405be0f0b7dc7), with Adea's
// generation/sequence authorization added on top.
import {
  BROWSER_VIDEO_FRAME_BYTES_MAX,
  type BrowserVideoPage,
} from '../../../../../../packages/types/src/dev-runtime'

export type ScreencastFrame = Readonly<{
  sequence: string
  generation: number
  viewportSequence: number
  width: number
  height: number
  keyframe: boolean
  bytes: Uint8Array
  /** Browser frames: the page's scroll state when Chrome drew the frame. */
  page?: BrowserVideoPage
}>

export type ScreencastBudget = Readonly<{
  /** Frames per second ceiling; the spec default is 30, hard limit 60. */
  maxFps: number
  maxFrameBytes: number
  maxWidth: number
  maxHeight: number
  /** Maximum admitted input events per second (spec: 240). */
  maxInputPerSecond: number
}>

/** The hard frame-rate ceiling (spec). */
export const SCREENCAST_FPS_MAX = 60

/**
 * A frame of at most this many device pixels may stream at the 60 FPS ceiling; larger frames keep
 * the 30 FPS default. About a phone preset at 2x (390x844 CSS is 1.32M) or a 1265x1265 frame: past
 * it a 60 FPS JPEG stream costs more to encode, relay and decode than the smoother motion is worth.
 */
const SCREENCAST_SMALL_FRAME_PIXELS = 1_600_000

export const SCREENCAST_BUDGET_DEFAULTS: ScreencastBudget = Object.freeze({
  maxFps: 30,
  maxFrameBytes: BROWSER_VIDEO_FRAME_BYTES_MAX,
  maxWidth: 4096,
  maxHeight: 4096,
  maxInputPerSecond: 240,
})

/** The frame-rate ceiling for frames of this device-pixel size. */
export function screencastFpsFor(frameWidth: number, frameHeight: number): number {
  return frameWidth * frameHeight <= SCREENCAST_SMALL_FRAME_PIXELS
    ? SCREENCAST_FPS_MAX
    : SCREENCAST_BUDGET_DEFAULTS.maxFps
}

export type ScreencastInputEvent = Readonly<{
  sequence: string
  generation: number
  viewportSequence: number
  bytes: Uint8Array
}>

export type ScreencastAdmission =
  | Readonly<{ accepted: true }>
  | Readonly<
      | { rejected: 'stale_generation' }
      | { rejected: 'stale_viewport' }
      | { rejected: 'rate_limited' }
      | { rejected: 'limit_exceeded' }
      | { rejected: 'backpressure' }
    >

export function createLaneScreencast(
  options: Readonly<{
    budget?: Partial<ScreencastBudget>
    /** Delivery sink wired to the authenticated stream by the provider. */
    onFrame?: (frame: ScreencastFrame) => void
  }> = {}
) {
  const budget: ScreencastBudget = {
    ...SCREENCAST_BUDGET_DEFAULTS,
    ...options.budget,
  }
  if (budget.maxFps > SCREENCAST_FPS_MAX)
    throw new Error(`screencast FPS ceiling is ${SCREENCAST_FPS_MAX}`)
  let minFrameIntervalMs = 1000 / budget.maxFps

  let inFlight = false
  let newest: ScreencastFrame | undefined
  let lastSentAt = 0
  let throttledTimer: ReturnType<typeof setTimeout> | undefined
  let closed = false
  let pendingViewportSequence = 0

  // Input fencing state: per-subscription monotonic sequence and a sliding
  // one-second window of admitted timestamps.
  let inputWindow: number[] = []

  function flush(frame: ScreencastFrame): void {
    // The flushed frame is by construction newer than any pending newest
    // frame (publish order), so the pending one is dropped here — otherwise
    // a stale throttled timer would deliver an older frame AFTER this newer
    // one and invert the sequence order on the wire.
    newest = undefined
    inFlight = true
    lastSentAt = Date.now()
    options.onFrame?.(frame)
    // The frame is "in flight" only until the consumer acks or the next tick
    // runs; the publisher never holds a queue longer than one newest frame.
    queueMicrotask(() => {
      inFlight = false
      drainThrottled()
    })
  }

  function drainThrottled(): void {
    const pending = newest
    newest = undefined
    if (pending) flush(pending)
  }

  return {
    budget,

    close(): void {
      closed = true
      if (throttledTimer) clearTimeout(throttledTimer)
      newest = undefined
    },

    get isClosed(): boolean {
      return closed
    },

    /** Retunes the frame-rate ceiling (a resized lane), within the spec's hard limit. */
    setMaxFps(maxFps: number): void {
      if (!Number.isFinite(maxFps) || maxFps <= 0) return
      minFrameIntervalMs = 1000 / Math.min(SCREENCAST_FPS_MAX, maxFps)
    },

    /**
     * Publishes one captured frame. Oversized frames are refused outright;
     * frames faster than the budget replace the pending newest frame instead
     * of queueing, so a slow consumer can only ever lose sharpness, never
     * build latency.
     */
    publish(frame: ScreencastFrame): 'published' | 'throttled' | 'rejected' {
      if (closed) return 'rejected'
      if (frame.generation <= 0) return 'rejected'
      if (frame.bytes.byteLength === 0) return 'rejected'
      if (frame.bytes.byteLength > budget.maxFrameBytes) return 'rejected'
      if (
        !Number.isSafeInteger(frame.width) ||
        frame.width < 1 ||
        frame.width > budget.maxWidth ||
        !Number.isSafeInteger(frame.height) ||
        frame.height < 1 ||
        frame.height > budget.maxHeight
      )
        return 'rejected'
      if (frame.viewportSequence < pendingViewportSequence) return 'rejected'
      pendingViewportSequence = frame.viewportSequence

      const now = Date.now()
      const elapsed = now - lastSentAt
      if (!inFlight && elapsed >= minFrameIntervalMs) {
        flush(frame)
        return 'published'
      }
      // Keep only the newest complete frame; drop whatever was pending.
      newest = frame
      if (!throttledTimer) {
        throttledTimer = setTimeout(
          () => {
            throttledTimer = undefined
            drainThrottled()
          },
          Math.max(0, minFrameIntervalMs - elapsed)
        )
      }
      return 'throttled'
    },

    /** The consumer acks the last frame it rendered; credit gates delivery. */
    ack(_throughSequence: string, availableCreditFrames: number): void {
      inFlight = availableCreditFrames <= 0
      if (!inFlight) drainThrottled()
    },

    /**
     * Admits one input event. Stale generations and stale viewport sequences
     * are inert (dropped, never errors), matching the spec's stale-input
     * rule; only rate and size violations are reportable backpressure.
     */
    admitInput(event: ScreencastInputEvent, laneGeneration: number): ScreencastAdmission {
      if (closed) return { rejected: 'backpressure' }
      if (event.generation !== laneGeneration) return { rejected: 'stale_generation' }
      if (event.viewportSequence < pendingViewportSequence) return { rejected: 'stale_viewport' }
      if (event.bytes.byteLength > 4096) return { rejected: 'limit_exceeded' }
      const now = Date.now()
      inputWindow = inputWindow.filter((at) => now - at < 1000)
      if (inputWindow.length >= budget.maxInputPerSecond) return { rejected: 'rate_limited' }
      inputWindow.push(now)
      pendingViewportSequence = event.viewportSequence
      return { accepted: true }
    },
  }
}

export type LaneScreencast = ReturnType<typeof createLaneScreencast>

/**
 * A JPEG's pixel size from its start-of-frame header, or undefined when the bytes are not a
 * baseline or progressive JPEG. Reads only the marker headers, never the image data.
 */
export function jpegPixelSize(
  bytes: Uint8Array
): Readonly<{ width: number; height: number }> | undefined {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return undefined
  let at = 2
  while (at + 9 <= bytes.length) {
    if (bytes[at] !== 0xff) return undefined
    const marker = bytes[at + 1]!
    // Fill bytes and markers without a length.
    if (marker === 0xff) {
      at += 1
      continue
    }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      at += 2
      continue
    }
    const length = (bytes[at + 2]! << 8) | bytes[at + 3]!
    if (length < 2) return undefined
    // SOF0..SOF15 except DHT (C4), JPG (C8) and DAC (CC).
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      const height = (bytes[at + 5]! << 8) | bytes[at + 6]!
      const width = (bytes[at + 7]! << 8) | bytes[at + 8]!
      return width > 0 && height > 0 ? { width, height } : undefined
    }
    at += 2 + length
  }
  return undefined
}

/** How far a frame's pixel aspect may drift from its CSS size's before it is held back. */
const FRAME_ASPECT_TOLERANCE = 0.02

/**
 * Whether a screencast frame's pixels show the CSS area its metadata names. While Chrome resizes
 * its surface it can send a frame or two from the old surface (1280x626 pixels for a 640x400 CSS
 * viewport, measured): drawn as that viewport it would stretch the page and every click on it
 * would land off target, so such a frame is acked and not shown. Pixels Chrome only scaled down
 * to the screencast bounds keep the aspect and pass. One pixel of rounding on either side is
 * allowed for small frames.
 */
export function frameAspectMatches(
  pixels: Readonly<{ width: number; height: number }>,
  css: Readonly<{ width: number; height: number }>
): boolean {
  if (pixels.width <= 0 || pixels.height <= 0 || css.width <= 0 || css.height <= 0) return false
  const scale = pixels.width / css.width
  const expectedHeight = css.height * scale
  return (
    Math.abs(pixels.height - expectedHeight) <=
    Math.max(1.5, expectedHeight * FRAME_ASPECT_TOLERANCE)
  )
}

/**
 * The widest or tallest a window can be held at its minimum beyond the page it shows, in CSS px.
 * Chrome keeps a window at least about 500 px wide; a page narrower than that (a phone) sits in
 * the top-left of a larger surface.
 */
const SURFACE_MINIMUM = 640

/**
 * The CSS size of the surface a frame shows, when it is larger than the page: a window held at
 * its minimum size around a narrow (or short) emulated page, which Chrome on macOS screencasts
 * whole. The page is the surface's top-left `page.width` x `page.height`. Undefined when the
 * frame shows the page itself, or a shape no window minimum explains (a frame mid-resize).
 * `named` is the size the frame's metadata gives, which may be the page's or the surface's.
 */
export function pageSurface(
  pixels: Readonly<{ width: number; height: number }> | undefined,
  named: Readonly<{ width: number; height: number }>,
  page: Readonly<{ width: number; height: number }>
): Readonly<{ width: number; height: number }> | undefined {
  if (!pixels || pixels.width <= 0 || pixels.height <= 0 || page.width <= 0 || page.height <= 0)
    return undefined
  const explains = (surface: Readonly<{ width: number; height: number }>) =>
    surface.width >= page.width &&
    surface.height >= page.height &&
    (surface.width > page.width || surface.height > page.height) &&
    surface.width <= Math.max(page.width, SURFACE_MINIMUM) &&
    surface.height <= Math.max(page.height, SURFACE_MINIMUM) &&
    frameAspectMatches(pixels, surface)
  if (explains(named)) return { width: named.width, height: named.height }
  if (frameAspectMatches(pixels, page)) return undefined
  const aspect = pixels.width / pixels.height
  const wider = {
    width: Math.round(page.height * aspect),
    height: page.height,
  }
  if (explains(wider)) return wider
  const taller = { width: page.width, height: Math.round(page.width / aspect) }
  return explains(taller) ? taller : undefined
}
