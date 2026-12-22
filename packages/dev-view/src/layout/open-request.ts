/*
 * A request from outside the Dev view (a notification's Open, Home's Needs you) to show one
 * session and focus the pane that needs the person. The host records it, then shows the Dev view
 * if another view is on screen; the Dev view selects the session as a tab click would (no
 * navigation of the whole app) and focuses the pane running `terminalId` once the session's
 * panes are drawn. One pending request at a time: a newer click replaces an older one.
 */
import { createSignal } from 'solid-js'

export type DevOpenRequest = Readonly<{
  runtimeSessionId: string
  projectId?: string
  /** The terminal the waiting program runs in; its pane takes focus. */
  terminalId?: string
  /** `terminalId` is where the session's agent now runs: a pane opens for it when none shows it. */
  agent?: true
  at: number
}>

/** How long a request waits for its session's panes before it is dropped. */
export const DEV_OPEN_REQUEST_TTL_MS = 15_000

const [pending, setPending] = createSignal<DevOpenRequest>()

/** Asks the Dev view to show this session and focus its waiting pane, now or when it mounts. */
export function requestDevSessionOpen(
  request: Omit<DevOpenRequest, 'at'>,
  at: number = Date.now()
): void {
  setPending({ ...request, at })
}

/** The request waiting to be shown, if any and not yet stale. */
export function pendingDevOpen(now: number = Date.now()): DevOpenRequest | undefined {
  const request = pending()
  return request && now - request.at <= DEV_OPEN_REQUEST_TTL_MS ? request : undefined
}

/** Drops the pending request once it is shown (or `request` was replaced meanwhile). */
export function settleDevOpen(request?: DevOpenRequest): void {
  if (request === undefined || pending() === request) setPending(undefined)
}
