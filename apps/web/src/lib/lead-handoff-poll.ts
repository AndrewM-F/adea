import { visibleInterval } from '@adea-ai/state/visible-interval'
import { createEffect, onCleanup, untrack } from 'solid-js'

/** Lead-turn status re-reads run this often while an unsettled turn is
 *  observed and the window is visible — the same 30s cadence family as the
 *  workspace run counts and navigation refreshes. */
const LEAD_STATUS_POLL_MS = 30_000

const visible = () => typeof document === 'undefined' || document.visibilityState !== 'hidden'
const online = () => typeof navigator === 'undefined' || navigator.onLine !== false

/**
 * Re-reads lead-turn status while `shouldPoll` holds: every 30s while the
 * document is visible and the browser reports a connection, once more on
 * every visible/online transition, and never while hidden or offline. A
 * failed read keeps the last observed supply rather than clearing it, so
 * an idle or failing poll notifies nothing downstream; overlapping reads
 * stay safe because supply application is epoch-guarded at the call site.
 */
export function createLeadStatusPoll(
  read: () => void,
  shouldPoll: () => boolean,
  options: Readonly<{ intervalMs?: number }> = {}
): void {
  let disposed = false

  const refresh = () => {
    if (disposed || !shouldPoll() || !online()) return
    try {
      read()
    } catch {
      // A failed poll keeps last state; the manual check stays available.
    }
  }
  const onOnline = () => refresh()

  // The interval skips hidden ticks and reads once when the window shows again.
  // Every read `shouldPoll` makes restarts the poll (a new identity behind an unchanged `true`
  // reads at once), so the compute hands over a fresh object rather than the bare flag.
  createEffect(
    () => ({ poll: shouldPoll() }),
    ({ poll }) => {
      if (!poll) return
      // The first read is a one-off check, not a dependency of this effect.
      if (visible()) untrack(refresh)
      return visibleInterval(refresh, options.intervalMs ?? LEAD_STATUS_POLL_MS)
    }
  )
  if (typeof window !== 'undefined') window.addEventListener('online', onOnline)
  onCleanup(() => {
    disposed = true
    if (typeof window !== 'undefined') window.removeEventListener('online', onOnline)
  })
}
