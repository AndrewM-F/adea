import type { RoamConnection } from '@adea-ai/types/roam/core'
import type { RoamInboxOps } from '@adea-ai/types/roam/inbox'
import { createEffect, createSignal } from 'solid-js'

/**
 * How many requests wait for this person, kept current across their devices. Undefined until
 * known, and again when the source stops.
 */
export function createRoamWaiting(roam: () => RoamConnection<RoamInboxOps> | undefined) {
  const [waiting, setWaiting] = createSignal<number>()
  createEffect(roam, (connection) => {
    setWaiting(undefined)
    return connection?.watch(
      'inbox.watch',
      {},
      { onEvent: (event) => setWaiting(event.waiting), onEnd: () => setWaiting(undefined) }
    )
  })
  return waiting
}
