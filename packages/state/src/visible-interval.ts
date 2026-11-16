const hidden = () => typeof document !== 'undefined' && document.visibilityState === 'hidden'

/**
 * Runs `tick` every `ms` while the page is visible, and once as soon as a hidden page shows again,
 * so what a poll shows is current without reading anything while nobody can see it. A tick that
 * returns a promise holds the next ones until it settles: a slow read is never stacked under
 * another. A thrown error or a rejection is swallowed; the poll keeps its cadence and the caller
 * keeps its last state.
 *
 * Returns the stop function, so a Solid owner can write `onCleanup(visibleInterval(read, ms))`.
 */
export function visibleInterval(tick: () => unknown, ms: number): () => void {
  let running = false
  let stopped = false
  const run = () => {
    if (stopped || running || hidden()) return
    let result: unknown
    try {
      result = tick()
    } catch {
      return
    }
    if (!(result instanceof Promise)) return
    running = true
    void result.then(
      () => {
        running = false
      },
      () => {
        running = false
      }
    )
  }
  const timer = setInterval(run, ms)
  if (typeof document !== 'undefined') document.addEventListener('visibilitychange', run)
  return () => {
    stopped = true
    clearInterval(timer)
    if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', run)
  }
}
