/*
 * Optimistic scroll: a wheel moves the page the pane shows at once, by the delta the lane is about
 * to apply, instead of a round trip later. Each wheel batch the pane sends is remembered by its
 * sequence number until a frame reports (`page.inputSequence`) that the lane has drawn it. A frame
 * is then drawn shifted by what is still in flight: its own scroll offset plus the unreflected
 * deltas, clamped to the document's scroll range, minus where it actually is. Once every wheel is
 * reflected the shift is zero, so the real frame takes over where the prediction already was and
 * nothing snaps back.
 */
import type { BrowserVideoPage } from '@adea-ai/types/dev-runtime'

export type ScrollOffset = Readonly<{ x: number; y: number }>

/** The lane's CSS viewport: how much of the document one frame shows. */
export type PageViewport = Readonly<{ width: number; height: number }>

const ZERO: ScrollOffset = Object.freeze({ x: 0, y: 0 })

/** The furthest the document scrolls on each axis, or Infinity while its size is unknown. */
export function scrollLimit(page: BrowserVideoPage, viewport: PageViewport): ScrollOffset {
  const scale = page.scale > 0 ? page.scale : 1
  const visibleWidth = viewport.width / scale
  const visibleHeight = viewport.height / scale
  return {
    x:
      page.contentWidth === undefined
        ? Number.POSITIVE_INFINITY
        : Math.max(0, page.contentWidth - visibleWidth),
    y:
      page.contentHeight === undefined
        ? Number.POSITIVE_INFINITY
        : Math.max(0, page.contentHeight - visibleHeight),
  }
}

const clamp = (value: number, max: number) => Math.min(max, Math.max(0, value))

/**
 * How far ahead of `page` the pane should draw: the predicted offset (actual plus `pending`,
 * clamped to the scroll range) minus the actual offset. Positive y means the page content moves
 * up, as scrolling down does.
 */
export function predictedShift(
  page: BrowserVideoPage,
  viewport: PageViewport,
  pending: ScrollOffset
): ScrollOffset {
  if (pending.x === 0 && pending.y === 0) return ZERO
  const limit = scrollLimit(page, viewport)
  const actualX = clamp(page.scrollX, limit.x)
  const actualY = clamp(page.scrollY, limit.y)
  return {
    x: clamp(actualX + pending.x, limit.x) - actualX,
    y: clamp(actualY + pending.y, limit.y) - actualY,
  }
}

export type ScrollPredictor = Readonly<{
  /** A wheel batch was sent with this sequence and total CSS-pixel delta. */
  sent(seq: number, delta: ScrollOffset): void
  /** A frame arrived: forgets reflected wheels and returns the shift to draw it with. */
  frame(page: BrowserVideoPage | undefined, viewport: PageViewport): ScrollOffset
  /** The shift to draw the last frame with right now (after a wheel, before its frame). */
  shift(viewport: PageViewport): ScrollOffset
  /** Forgets every wheel in flight (a navigation, a resize, a scroll the page took elsewhere). */
  reset(): void
}>

/** Wheels older than this without a reflecting frame are given up on. */
const PENDING_MAX_AGE_MS = 1000

export function createScrollPredictor(
  now: () => number = () => performance.now()
): ScrollPredictor {
  let pending: { seq: number; x: number; y: number; at: number }[] = []
  let page: BrowserVideoPage | undefined
  const sum = (): ScrollOffset => {
    const cutoff = now() - PENDING_MAX_AGE_MS
    pending = pending.filter((entry) => entry.at >= cutoff)
    let x = 0
    let y = 0
    for (const entry of pending) {
      x += entry.x
      y += entry.y
    }
    return { x, y }
  }
  return {
    sent(seq, delta) {
      if (delta.x === 0 && delta.y === 0) return
      pending.push({ seq, x: delta.x, y: delta.y, at: now() })
    },
    frame(next, viewport) {
      page = next
      if (!next) {
        pending = []
        return ZERO
      }
      const reflected = next.inputSequence
      if (reflected !== undefined) pending = pending.filter((entry) => entry.seq > reflected)
      return predictedShift(next, viewport, sum())
    },
    shift(viewport) {
      return page ? predictedShift(page, viewport, sum()) : ZERO
    },
    reset() {
      pending = []
    },
  }
}
