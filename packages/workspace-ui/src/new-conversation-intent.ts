import { createSignal } from 'solid-js'

/**
 * A New conversation asked for from a view that does not draw the chat (Virtual view's sidebar). The
 * Agent view shell takes it once when it is showing, so the request survives the switch between views
 * and a stale one never reopens the empty chat later.
 */
const [requests, setRequests] = createSignal(0)
let pending = false

export function requestNewConversation() {
  pending = true
  setRequests((count) => count + 1)
}

/** Tracks requests; reading it inside an effect re-runs the effect when a new one arrives. */
export const newConversationRequests = requests

/** Whether a request is waiting, clearing it so only one surface answers it. */
export function takeNewConversationRequest(): boolean {
  const waiting = pending
  pending = false
  return waiting
}
