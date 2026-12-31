// The shared timer stops while hidden or idle; re-exporting it keeps one owner for every pane.
export { visibleInterval } from '@adea-ai/state/visible-interval'
import { onAttentionChange, pageAttended, slowerWhenIdle } from '@adea-ai/state/visible-interval'

/**
 * A poll whose work must go on while nobody is at a visible window (following a running turn, whose
 * answer this window records): every `ms` while the page is used, held to `slowerWhenIdle`'s pace
 * while it is not, and stopped only while it is hidden. It catches up once when someone is back.
 */
export function visibleFollow(tick: () => void, ms: number): () => void {
  if (typeof document === 'undefined') return () => undefined
  const poll = slowerWhenIdle(tick)
  let timer: ReturnType<typeof setInterval> | undefined
  const stop = () => {
    if (timer !== undefined) clearInterval(timer)
    timer = undefined
  }
  const start = () => {
    if (timer !== undefined || document.visibilityState === 'hidden') return false
    timer = setInterval(poll, ms)
    return true
  }
  start()
  const stopWatching = onAttentionChange(() => {
    if (document.visibilityState === 'hidden') stop()
    else if (start() || pageAttended()) tick()
  })
  return () => {
    stop()
    stopWatching()
  }
}

/** A display-only clock must age observations even while a visible page receives no input. */
export function visibleClock(tick: () => void, ms: number): () => void {
  if (typeof document === 'undefined') return () => undefined
  let timer: ReturnType<typeof setInterval> | undefined
  const stop = () => {
    if (timer !== undefined) clearInterval(timer)
    timer = undefined
  }
  const wake = () => {
    if (document.visibilityState === 'hidden') {
      stop()
      return
    }
    tick()
    if (timer === undefined) timer = setInterval(tick, ms)
  }
  wake()
  document.addEventListener('visibilitychange', wake)
  return () => {
    stop()
    document.removeEventListener('visibilitychange', wake)
  }
}
