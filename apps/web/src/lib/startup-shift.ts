// Holding Shift while ADEA opens starts it in safe mode for that start: every app the owner added
// or downloaded stays off until ADEA quits. The window listens from its first script, so a Shift
// held from launch counts (a held key repeats); only the first seconds after the window opened do.
// The window has to have focus for either to reach it.

/**
 * How long after the window opened a held Shift still counts as "at start".
 * @public
 */
export const STARTUP_SHIFT_WINDOW_MS = 5_000

let held = false
const waiting = new Set<() => void>()

function seen(event: KeyboardEvent | PointerEvent): void {
  // A capital letter typed early isn't a held Shift: only the Shift key itself, or the pointer
  // moving with it down (macOS doesn't repeat a held modifier key).
  const shift = 'key' in event ? event.key === 'Shift' : event.shiftKey
  if (!shift || held || performance.now() > STARTUP_SHIFT_WINDOW_MS) return
  held = true
  for (const notify of waiting) notify()
  waiting.clear()
}

if (typeof window !== 'undefined') {
  window.addEventListener('keydown', seen, { capture: true })
  window.addEventListener('pointerdown', seen, { capture: true })
  window.addEventListener('pointermove', seen, { capture: true, passive: true })
  // Stop listening once the start is over.
  setTimeout(
    () => {
      window.removeEventListener('keydown', seen, { capture: true })
      window.removeEventListener('pointerdown', seen, { capture: true })
      window.removeEventListener('pointermove', seen, { capture: true })
      waiting.clear()
    },
    Math.max(0, STARTUP_SHIFT_WINDOW_MS - performance.now())
  )
}

/** Whether Shift was held while ADEA opened (so far). */
export function shiftHeldAtStart(): boolean {
  return held
}

/**
 * Calls `onShift` once if Shift is held while ADEA is still starting (now, or within the start
 * window); returns the stop.
 */
export function onStartupShift(onShift: () => void): () => void {
  if (held) {
    onShift()
    return () => undefined
  }
  if (performance.now() > STARTUP_SHIFT_WINDOW_MS) return () => undefined
  waiting.add(onShift)
  return () => void waiting.delete(onShift)
}
