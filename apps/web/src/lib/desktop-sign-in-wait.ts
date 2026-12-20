// The desktop's wait for a browser sign-in to come back through its callback, adea://auth/callback
// (adea-dev:// in the developer app) (#267).
//
// A callback the shell refuses (no-pending-attempt, replay, wrong-instance, binding-failed,
// malformed, ...) never reaches the handoff, and one the browser never sends never arrives at all.
// Either way the renderer used to stay "waiting" with Sign in disabled until the app restarted.
// This wait ends on its own: on the shell's typed refusal, or when the attempt can no longer
// succeed, whichever is first. Pure and timer-injectable so it is unit tested without a renderer.

/**
 * How long a browser sign-in may stay unanswered. The PKCE attempt itself expires after five
 * minutes (packages/auth/src/desktop.ts), so a callback after that is refused anyway.
 */
export const DESKTOP_SIGN_IN_WAIT_MS = 5 * 60 * 1_000 + 5_000

export const DESKTOP_SIGN_IN_TIMEOUT_MESSAGE =
  'Sign-in didn’t finish in time. Nothing changed. Sign in again.'

/** What a sign-in link opened again after it was used says, with a Sign in action beside it. */
export const DESKTOP_SIGN_IN_LINK_USED_MESSAGE =
  'This sign-in link was already used. Click Sign in to get a new one.'

/** The sentence a refused sign-in callback shows, by the shell's typed reason. */
export function desktopSignInRefusalMessage(reason: string | undefined): string {
  switch (reason) {
    case 'no-pending-attempt':
    case 'replay':
      return DESKTOP_SIGN_IN_LINK_USED_MESSAGE
    case 'binding-failed':
      return 'That sign-in link was already used or has expired. Sign in again.'
    case 'wrong-instance':
      return 'Another copy of ADEA received the sign-in. Close it and sign in again.'
    case 'delivery-failed':
      return 'ADEA could not take the sign-in from your browser. Sign in again.'
    default:
      return 'ADEA refused the sign-in link from your browser. Sign in again.'
  }
}

export type DesktopSignInWait<Status> = {
  /** Starts (or restarts) waiting; `previous` is the status to return to if it is abandoned. */
  start(previous: Status): void
  /** The callback arrived: stop waiting without abandoning. */
  settle(): void
  /**
   * The shell refused a callback: abandon with the reason's sentence. False when no sign-in was
   * waiting (a used link opened again), so the caller says the refusal on its own.
   */
  refuse(reason: string | undefined): boolean
  /** The status the in-flight sign-in started from, if one is in flight. */
  previous(): Status | undefined
}

export function createDesktopSignInWait<Status>(options: {
  onAbandon(previous: Status, message: string): void
  waitMs?: number
  setTimer?: (run: () => void, ms: number) => unknown
  clearTimer?: (handle: unknown) => void
}): DesktopSignInWait<Status> {
  const setTimer = options.setTimer ?? ((run, ms) => setTimeout(run, ms))
  const clearTimer =
    options.clearTimer ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>))
  let current: { previous: Status; timer: unknown } | undefined

  const stop = () => {
    const was = current
    if (was) clearTimer(was.timer)
    current = undefined
    return was
  }
  const abandon = (message: string) => {
    const was = stop()
    if (was) options.onAbandon(was.previous, message)
    return was !== undefined
  }

  return {
    start(previous) {
      stop()
      const entry = { previous, timer: undefined as unknown }
      entry.timer = setTimer(() => {
        if (current === entry) abandon(DESKTOP_SIGN_IN_TIMEOUT_MESSAGE)
      }, options.waitMs ?? DESKTOP_SIGN_IN_WAIT_MS)
      current = entry
    },
    settle() {
      stop()
    },
    refuse(reason) {
      return abandon(desktopSignInRefusalMessage(reason))
    },
    previous() {
      return current?.previous
    },
  }
}
