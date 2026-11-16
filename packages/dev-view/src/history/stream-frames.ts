// The History pane draws a runtime event stream at most once per animation
// frame. The stream publishes on every frame it accepts, heartbeats included,
// and each draw rebuilds the pane's lists from the whole window: a replay of a
// thousand events would otherwise rebuild them a thousand times before the
// first paint. A stale window is acted on at once, as Chat does.
import type { TranscriptAccumulator } from '../chat/model/transcript'
import { transcriptIsStale } from './turns-model'

type Subscribable = Readonly<{
  subscribe: (listener: (state: TranscriptAccumulator) => void) => () => void
}>

const requestFrame = (callback: () => void): number =>
  typeof requestAnimationFrame === 'function'
    ? requestAnimationFrame(callback)
    : (setTimeout(callback, 16) as unknown as number)
const cancelFrame = (handle: number): void => {
  if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(handle)
  else clearTimeout(handle)
}

/** Calls `observe` once per animation frame while the stream publishes; returns the unsubscribe. */
export function observePerFrame(stream: Subscribable, observe: () => void): () => void {
  let scheduled: number | undefined
  const flush = () => {
    if (scheduled !== undefined) cancelFrame(scheduled)
    scheduled = undefined
    observe()
  }
  const unsubscribe = stream.subscribe((state) => {
    if (transcriptIsStale(state.availability)) flush()
    else scheduled ??= requestFrame(flush)
  })
  return () => {
    if (scheduled !== undefined) cancelFrame(scheduled)
    scheduled = undefined
    unsubscribe()
  }
}

/**
 * Whether two published snapshots hold the same values, field by field. A
 * heartbeat republishes the same window, and the pane is not rebuilt for it.
 */
export function sameSnapshot<T extends object>(
  previous: T | undefined,
  next: T | undefined
): boolean {
  if (previous === next) return true
  if (previous === undefined || next === undefined) return false
  const keys = Object.keys(next) as (keyof T)[]
  return (
    keys.length === Object.keys(previous).length &&
    keys.every((key) => Object.hasOwn(previous, key) && Object.is(previous[key], next[key]))
  )
}
