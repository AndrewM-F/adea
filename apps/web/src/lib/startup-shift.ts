// Holding Shift while ADEA opens starts it in safe mode for that start: every app the owner added
// or downloaded stays off until ADEA quits. The window listens from its first script, so a Shift
// held from launch counts (a held key repeats); only the first seconds after the window opened do.
// The window has to have focus for either to reach it.

/**
 * How long after the window opened a held Shift still counts as "at start".
 * @public
 */
export const STARTUP_SHIFT_WINDOW_MS = 5_000

/**
 * How long Shift pressed in the open window has to stay down, alone, to count as held. Shorter is
 * a key press: Shift+Tab, a shortcut or a capital letter.
 * @public
 */
export const SHIFT_HOLD_MS = 1_000

let held = false
/** Shift went down in this window and has not come up. */
let pressed = false
let hold: ReturnType<typeof setTimeout> | undefined
const waiting = new Set<() => void>()

function count(): void {
  if (held || performance.now() > STARTUP_SHIFT_WINDOW_MS) return
  held = true
  for (const notify of waiting) notify()
  waiting.clear()
}

function keyDown(event: KeyboardEvent): void {
  if (event.key !== 'Shift') {
    // Shift is part of a shortcut or a capital letter.
    clearTimeout(hold)
    return
  }
  if (pressed) return
  pressed = true
  // Already repeating when the window first hears it: held since before the window opened.
  if (event.repeat) count()
  // A shortcut that starts with another modifier isn't a held Shift either.
  else if (!event.ctrlKey && !event.metaKey && !event.altKey)
    hold = setTimeout(count, SHIFT_HOLD_MS)
}

function release(): void {
  pressed = false
  clearTimeout(hold)
}

const keyUp = (event: KeyboardEvent) => {
  if (event.key === 'Shift') release()
}

// macOS doesn't repeat a held modifier key, so a Shift held since before the window opened shows
// only on the pointer.
const pointer = (event: PointerEvent) => {
  if (event.shiftKey && !pressed) count()
}

if (typeof window !== 'undefined') {
  window.addEventListener('keydown', keyDown, { capture: true })
  window.addEventListener('keyup', keyUp, { capture: true })
  window.addEventListener('blur', release)
  window.addEventListener('pointerdown', pointer, { capture: true })
  window.addEventListener('pointermove', pointer, { capture: true, passive: true })
  // Stop listening once the start is over.
  setTimeout(
    () => {
      window.removeEventListener('keydown', keyDown, { capture: true })
      window.removeEventListener('keyup', keyUp, { capture: true })
      window.removeEventListener('blur', release)
      window.removeEventListener('pointerdown', pointer, { capture: true })
      window.removeEventListener('pointermove', pointer, { capture: true })
      clearTimeout(hold)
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
