import type { RuntimeEvent } from '@adea-ai/types/dev-runtime'

import { windowChange } from './window-transition'

/**
 * Event id → occurredAt for one retained window. The map keeps its object identity
 * and updates in place for an append or an eviction, so views whose turn object did
 * not change are not invalidated by a streamed token. `update` says when an event already
 * held got another time (a Roam answer takes its own once it is committed, under the same id
 * and text), which those views do have to read again.
 */
export type EventTimeIndex = Readonly<{
  get: (eventId: string) => string | undefined
  update: (events: readonly RuntimeEvent[]) => boolean
}>

export function createEventTimeIndex(): EventTimeIndex {
  const times = new Map<string, string>()
  let previous: readonly RuntimeEvent[] | undefined
  const rebuild = (events: readonly RuntimeEvent[]) => {
    const retimed = events.some((event) => {
      const held = times.get(event.eventId)
      return held !== undefined && held !== event.occurredAt
    })
    times.clear()
    for (const event of events) times.set(event.eventId, event.occurredAt)
    return retimed
  }
  return {
    get: (eventId) => times.get(eventId),
    update(events) {
      const change = windowChange(previous, events)
      previous = events
      if (change.kind === 'none') return false
      if (change.kind === 'append' || change.kind === 'slide') {
        if (change.kind === 'slide') for (const event of change.evicted) times.delete(event.eventId)
        let retimed = false
        for (const event of change.added) {
          const held = times.get(event.eventId)
          if (held !== undefined && held !== event.occurredAt) retimed = true
          times.set(event.eventId, event.occurredAt)
        }
        return retimed
      }
      return rebuild(events)
    },
  }
}
