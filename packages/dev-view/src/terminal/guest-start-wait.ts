/**
 * How long a new Sandbox pane keeps the sandbox's start animation over its terminal (Andrew,
 * Dec 12: the animation ended as the sandbox was made, then an empty terminal sat there for
 * seconds while `sbx exec` reached the guest and its login shell drew the banner). The wait ends
 * when the guest shell is ready: ADEA's wrapper reports its first prompt (A) or a command start
 * (C). A guest shell without the wrapper reports nothing, so its first output followed by a quiet
 * moment (the banner and prompt drawn) ends it. A full-screen program, an ended terminal or the
 * longest wait end it too.
 */

/** A guest shell without the wrapper is ready once its output has paused this long. */
export const GUEST_START_QUIET_MS = 800
/** The longest a pane waits for its guest shell before showing the terminal as it is. */
export const GUEST_START_MAX_MS = 60_000

export type GuestStartWait = Readonly<{
  /** The terminal wrote output. */
  output(): void
  /** The wrapper reported an event of `kind`. */
  shellEvent(kind: string): void
  /** Ends the wait now (a full-screen program took the pane, or the terminal ended). */
  done(): void
  /** Stops the timers without ending the wait (the pane is going away). */
  dispose(): void
}>

export function createGuestStartWait(input: {
  onDone: () => void
  quietMs?: number
  maxMs?: number
  setTimer?: (run: () => void, ms: number) => unknown
  clearTimer?: (timer: unknown) => void
}): GuestStartWait {
  const setTimer = input.setTimer ?? ((run, ms) => setTimeout(run, ms))
  const clearTimer =
    input.clearTimer ?? ((timer) => clearTimeout(timer as ReturnType<typeof setTimeout>))
  let finished = false
  /** The wrapper spoke: only its prompt ends the wait, never a pause in the banner. */
  let wrapped = false
  let quiet: unknown
  const stopQuiet = () => {
    if (quiet !== undefined) clearTimer(quiet)
    quiet = undefined
  }
  const longest = setTimer(() => done(), input.maxMs ?? GUEST_START_MAX_MS)
  function dispose() {
    stopQuiet()
    clearTimer(longest)
  }
  function done() {
    if (finished) return
    finished = true
    dispose()
    input.onDone()
  }
  return {
    output() {
      if (finished || wrapped) return
      stopQuiet()
      quiet = setTimer(() => done(), input.quietMs ?? GUEST_START_QUIET_MS)
    },
    shellEvent(kind) {
      if (finished) return
      if (kind === 'A' || kind === 'C') {
        done()
        return
      }
      wrapped = true
      stopQuiet()
    },
    done,
    dispose,
  }
}
