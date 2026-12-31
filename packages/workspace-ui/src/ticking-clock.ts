import { createSignal, onSettled, type Accessor } from 'solid-js'

import { visibleClock } from './visible-interval'

/** The time now in milliseconds, moved every 15 seconds while shown and caught up on return. */
export function createTickingClock(): Accessor<number> {
  const [now, setNow] = createSignal(Date.now())
  onSettled(() => visibleClock(() => setNow(Date.now()), 15_000))
  return now
}
