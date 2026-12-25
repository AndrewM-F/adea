/*
 * The browser viewport's pixel math, kept apart from the canvas so it is testable. Three pixel
 * spaces meet here: the pane's CSS pixels (pointer events, element boxes), the page's CSS pixels
 * (the lane's viewport, what clicks and inspections are addressed in) and the frame's device
 * pixels (the screencast bitmap, at the pane scale capped by the render scale).
 */

export type Size = Readonly<{ width: number; height: number }>
export type Rect = Readonly<{
  left: number
  top: number
  width: number
  height: number
}>
export type Point = Readonly<{ x: number; y: number }>

/**
 * How the frame is fitted into the canvas element's box. Both keep the frame's aspect ratio: a
 * frame is never stretched on one axis. `start` (full size) pins it to the box's top-left corner,
 * as `object-fit: contain; object-position: left top` does, so while the lane catches up with a
 * resized pane the page keeps its shape and the strip it does not cover stays empty. `contain`
 * (free size) letterboxes it centred, as `object-fit: contain` does.
 */
export type FrameFit = 'start' | 'contain'

/** The device scale factors the lane accepts (the runtime's own bounds are wider). */
const SCALE_MIN = 1
const SCALE_MAX = 4

/**
 * The scale the lane renders the page at for a display: the display's device pixel ratio, so one
 * frame pixel is one screen pixel. A missing or broken ratio renders at 1.
 */
export function deviceScaleFor(devicePixelRatio: number | undefined): number {
  if (typeof devicePixelRatio !== 'number' || !Number.isFinite(devicePixelRatio)) return SCALE_MIN
  const rounded = Math.round(devicePixelRatio * 100) / 100
  return Math.min(SCALE_MAX, Math.max(SCALE_MIN, rounded))
}

/** Where the frame is drawn inside the canvas element's box, at the frame's own aspect ratio. */
export function drawnRect(element: Rect, frame: Size, fit: FrameFit): Rect {
  if (frame.width <= 0 || frame.height <= 0) return element
  const scale = Math.min(element.width / frame.width, element.height / frame.height)
  const width = frame.width * scale
  const height = frame.height * scale
  if (fit === 'start') return { left: element.left, top: element.top, width, height }
  return {
    left: element.left + (element.width - width) / 2,
    top: element.top + (element.height - height) / 2,
    width,
    height,
  }
}

/**
 * Whether a decoded frame's pixels show the CSS area the frame names, at one scale on both axes.
 * The canvas is sized to the pixels and the pointer is mapped through the CSS size, so a frame
 * that fails (pixels from a surface mid-resize) would draw stretched and take clicks off target:
 * the pane keeps the previous frame instead. One pixel or 2% of rounding is allowed.
 */
export function framePixelsMatch(pixels: Size, css: Size): boolean {
  if (pixels.width <= 0 || pixels.height <= 0 || css.width <= 0 || css.height <= 0) return false
  const expectedHeight = css.height * (pixels.width / css.width)
  return Math.abs(pixels.height - expectedHeight) <= Math.max(1.5, expectedHeight * 0.02)
}

/**
 * The pixels of a frame that show the page, when the frame shows a larger surface around it (a
 * window held at its minimum size around a phone-sized page): the surface's top-left part, in
 * the frame's pixels. Undefined when the frame is the page.
 */
export function pageCrop(
  pixels: Size,
  page: Size,
  surface: Partial<Size> | undefined
): Rect | undefined {
  const surfaceWidth = surface?.width
  const surfaceHeight = surface?.height
  if (!surfaceWidth || !surfaceHeight || surfaceWidth <= 0 || surfaceHeight <= 0) return undefined
  if (surfaceWidth < page.width || surfaceHeight < page.height) return undefined
  if (surfaceWidth === page.width && surfaceHeight === page.height) return undefined
  return {
    left: 0,
    top: 0,
    width: Math.max(1, Math.round((pixels.width * page.width) / surfaceWidth)),
    height: Math.max(1, Math.round((pixels.height * page.height) / surfaceHeight)),
  }
}

/** A pane point to the page's CSS pixels, or undefined when it is outside the drawn page. */
export function pagePointAt(client: Point, drawn: Rect, frame: Size): Point | undefined {
  if (drawn.width <= 0 || drawn.height <= 0 || frame.width <= 0 || frame.height <= 0)
    return undefined
  const x = ((client.x - drawn.left) / drawn.width) * frame.width
  const y = ((client.y - drawn.top) / drawn.height) * frame.height
  if (x < 0 || y < 0 || x > frame.width || y > frame.height) return undefined
  return {
    x: Math.min(frame.width - 1, Math.max(0, Math.floor(x))),
    y: Math.min(frame.height - 1, Math.max(0, Math.floor(y))),
  }
}

/** A box in the page's CSS pixels to pane pixels, relative to `origin` (the viewport's corner). */
export function paneBoxFor(bounds: Rect, drawn: Rect, frame: Size, origin: Point): Rect {
  const scaleX = frame.width > 0 ? drawn.width / frame.width : 1
  const scaleY = frame.height > 0 ? drawn.height / frame.height : 1
  return {
    left: drawn.left - origin.x + bounds.left * scaleX,
    top: drawn.top - origin.y + bounds.top * scaleY,
    width: Math.max(1, bounds.width * scaleX),
    height: Math.max(1, bounds.height * scaleY),
  }
}

/**
 * A wheel delta in pane pixels to page CSS pixels: line and page deltas become pixels, and a page
 * drawn smaller than its size scrolls as far as the pointer moved over it.
 */
export function wheelDelta(
  delta: Point,
  deltaMode: number,
  drawn: Rect | undefined,
  frame: Size | undefined
): Point {
  const unit = deltaMode === 1 ? 16 : deltaMode === 2 ? (frame?.height ?? 800) : 1
  const scaleX = drawn && frame && drawn.width > 0 ? frame.width / drawn.width : 1
  const scaleY = drawn && frame && drawn.height > 0 ? frame.height / drawn.height : 1
  return { x: delta.x * unit * scaleX, y: delta.y * unit * scaleY }
}

/**
 * Whether a wheel moves the pane around a page drawn larger than it, before the page itself: as in
 * a browser zoomed with two fingers, the page scrolls once the pane is at its edge.
 */
export function wheelScrollsPane(
  delta: Point,
  pane: Readonly<{
    scrollLeft: number
    scrollTop: number
    scrollWidth: number
    scrollHeight: number
    clientWidth: number
    clientHeight: number
  }>
): boolean {
  const sideways = Math.abs(delta.x) > Math.abs(delta.y)
  const by = sideways ? delta.x : delta.y
  const at = sideways ? pane.scrollLeft : pane.scrollTop
  const end = sideways ? pane.scrollWidth - pane.clientWidth : pane.scrollHeight - pane.clientHeight
  // A fractional zoom leaves a scroll less than a pixel from its end.
  return by < 0 ? at > 0 : by > 0 && end - at >= 1
}

/** The pane's size as the lane's viewport: whole CSS pixels within the runtime's bounds. */
export function viewportFor(box: Size): Size {
  return {
    width: Math.max(1, Math.min(4096, Math.round(box.width))),
    height: Math.max(1, Math.min(4096, Math.round(box.height))),
  }
}
