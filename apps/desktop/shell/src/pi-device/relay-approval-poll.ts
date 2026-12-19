type ApprovalResult = Readonly<{ approved: number; declined: number }> | 'not_manager' | 'refused'

/** The round after one that found sessions to answer. */
export const RELAY_APPROVAL_ACTIVE_MS = 5_000
/** The longest an idle round waits while the person has the app window in front of them. */
export const RELAY_APPROVAL_IDLE_MS = 30_000
/**
 * The longest an idle round waits while nobody is at the app window (adea#292). The person answers
 * an approval in that window, so a round while it is in the background only shows the question
 * sooner when they come back to it, and coming back to it runs a round at once (`wake`).
 */
export const RELAY_APPROVAL_UNATTENDED_MS = 120_000

/**
 * Bounds idle cloud traffic without caching session or membership authority: every round still
 * asks Adea, one round at a time, and backs off while nothing waits.
 */
export function createRelayApprovalPoll(
  input: Readonly<{
    run: () => Promise<ApprovalResult>
    blocked?: () => boolean
    now?: () => number
    /** Whether the person is at the app window; always, when there is none (`adea serve`). */
    attended?: () => boolean
    /**
     * Whether a session is known to be waiting right now (this app's own window asked to be
     * approved): rounds then run at the active pace instead of backing off, so the window is not
     * left past its own approval wait.
     */
    eager?: () => boolean
  }>
) {
  const now = input.now ?? Date.now
  let delay = RELAY_APPROVAL_ACTIVE_MS
  let finishedAt = 0
  let idle = false
  // The first round, and the one after `wake`, runs at the next tick.
  let due = true
  let busy = false
  let stopped = false
  const attended = () => {
    try {
      return input.attended?.() ?? true
    } catch {
      return true
    }
  }
  const eager = () => {
    try {
      return input.eager?.() ?? false
    } catch {
      return false
    }
  }
  const tick = async () => {
    if (stopped || busy || input.blocked?.()) return
    // The wait is read at each tick, so coming back to the window shortens one already running.
    const wait = eager()
      ? RELAY_APPROVAL_ACTIVE_MS
      : idle && !attended()
        ? Math.max(delay, RELAY_APPROVAL_UNATTENDED_MS)
        : delay
    if (!due && now() < finishedAt + wait) return
    busy = true
    due = false
    idle = true
    try {
      const result = await input.run()
      idle = !(typeof result === 'object' && result.approved + result.declined > 0)
    } catch {
      // A failed round backs off like an idle one.
    } finally {
      delay = idle ? Math.min(delay * 2, RELAY_APPROVAL_IDLE_MS) : RELAY_APPROVAL_ACTIVE_MS
      finishedAt = now()
      busy = false
    }
  }
  return {
    tick,
    /** The person came back to the app window: look for waiting sessions now. */
    wake() {
      due = true
      return tick()
    },
    stop() {
      stopped = true
    },
  }
}
