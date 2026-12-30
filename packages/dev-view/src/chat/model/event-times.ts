import type { RuntimeEvent } from '@adea-ai/types/dev-runtime'

import { windowChange } from './window-transition'

/**
 * Event id → occurredAt for one retained window. The map keeps its object identity
 * and updates in place for an append or an eviction, so views whose turn object did
 * not change are not invalidated by a streamed token.
 */
export type EventTimeIndex = Readonly<{
  get: (eventId: string) => string | undefined
  update: (events: readonly RuntimeEvent[]) => void
}>

export function createEventTimeIndex(): EventTimeIndex {
  const times = new Map<string, string>()
  let previous: readonly RuntimeEvent[] | undefined
  const rebuild = (events: readonly RuntimeEvent[]) => {
    times.clear()
    for (const event of events) times.set(event.eventId, event.occurredAt)
  }
  return {
    get: (eventId) => times.get(eventId),
    update(events) {
      const change = windowChange(previous, events)
      previous = events
      if (change.kind === 'none') return
      if (change.kind === 'append' || change.kind === 'slide') {
        if (change.kind === 'slide') for (const event of change.evicted) times.delete(event.eventId)
        for (const event of change.added) times.set(event.eventId, event.occurredAt)
        return
      }
      rebuild(events)
    },
  }
}
