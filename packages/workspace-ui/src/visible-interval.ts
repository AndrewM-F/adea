// The shared timer stops while hidden or idle; re-exporting it keeps one owner for every pane.
export { visibleInterval } from '@adea-ai/state/visible-interval'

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
