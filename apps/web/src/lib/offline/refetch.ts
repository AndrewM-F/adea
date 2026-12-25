import { createEffect, untrack } from 'solid-js'

import { reconnectCount } from './status'

/** Runs `refetch` each time the server comes back while its owner is on screen. */
export function onReconnect(refetch: () => void): void {
  let seen = untrack(reconnectCount)
  createEffect(reconnectCount, (count) => {
    if (count === seen) return
    seen = count
    refetch()
  })
}
