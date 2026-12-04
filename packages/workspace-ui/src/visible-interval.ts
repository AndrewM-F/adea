import { onAttentionChange, pageAttended } from '@adea-ai/state/visible-interval'

/**
 * Runs `tick` every `ms` while the page is attended: visible, and used in the last ten minutes
 * (`IDLE_AFTER_MS` in `@adea-ai/state/visible-interval`). A hidden window (minimized, or behind
 * another space) or one nobody has touched for that long skips its ticks, and `tick` runs once as
 * soon as the window is shown or used again, so what it shows is current without polling the
 * shell, or the hosted database, while nobody is looking. Returns the stop function.
 */
export function visibleInterval(tick: () => void, ms: number): () => void {
  const timer = setInterval(() => {
    if (pageAttended()) tick()
  }, ms)
  const stopWatching = onAttentionChange(() => {
    if (pageAttended()) tick()
  })
  return () => {
    clearInterval(timer)
    stopWatching()
  }
}
