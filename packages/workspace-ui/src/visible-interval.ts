const hidden = () => typeof document !== 'undefined' && document.visibilityState === 'hidden'

/**
 * Runs `tick` every `ms` while the page is visible. A hidden window (minimized, or behind another
 * space) skips its ticks, and `tick` runs once as soon as the window shows again, so what it shows
 * is current without polling the shell while nobody can see it. Returns the stop function.
 */
export function visibleInterval(tick: () => void, ms: number): () => void {
  const timer = setInterval(() => {
    if (!hidden()) tick()
  }, ms)
  const onVisibility = () => {
    if (!hidden()) tick()
  }
  if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisibility)
  return () => {
    clearInterval(timer)
    if (typeof document !== 'undefined')
      document.removeEventListener('visibilitychange', onVisibility)
  }
}
