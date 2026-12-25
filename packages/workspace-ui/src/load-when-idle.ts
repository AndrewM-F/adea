import { createEffect, getOwner, onCleanup, runWithOwner, untrack } from 'solid-js'

/** The longest a busy window holds the code back. */
const IDLE_TIMEOUT_MS = 2_000
/** How soon a failed load is tried again. */
const RETRY_MS = 30_000

/**
 * Loads a module and hands it to `start`, trying a failed load again. The returned stop calls it
 * off while it loads, and afterwards runs whatever stop `start` returned.
 */
export function whileLoaded<T>(
  load: () => Promise<T>,
  start: (module: T) => (() => void) | void
): () => void {
  let stopped = false
  let stop: (() => void) | void
  let retry: ReturnType<typeof setTimeout> | undefined
  const attempt = () => {
    load().then(
      (module) => {
        if (!stopped) stop = start(module)
      },
      () => {
        if (!stopped) retry = setTimeout(attempt, RETRY_MS)
      }
    )
  }
  attempt()
  return () => {
    stopped = true
    clearTimeout(retry)
    stop?.()
  }
}

/**
 * Runs `start` once, as part of the calling component, with code its first paint does not need:
 * loaded when `wanted` first holds and the window has a quiet moment. Effects and cleanups that
 * `start` makes end with the component.
 */
export function startWhenIdle<T>(options: {
  wanted: () => boolean
  load: () => Promise<T>
  start: (module: T) => void
}) {
  const owner = getOwner()
  let begun = false
  let stop: (() => void) | undefined
  onCleanup(() => stop?.())
  const begin = () => {
    begun = true
    stop = whileLoaded(options.load, (module) => {
      runWithOwner(owner, () => untrack(() => options.start(module)))
    })
  }
  createEffect(options.wanted, (wanted) => {
    if (!wanted || begun) return
    if (typeof requestIdleCallback === 'function') {
      const handle = requestIdleCallback(begin, { timeout: IDLE_TIMEOUT_MS })
      return () => cancelIdleCallback(handle)
    }
    const handle = setTimeout(begin, 0)
    return () => clearTimeout(handle)
  })
}
