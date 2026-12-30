import { createSignal, onSettled, type Accessor } from 'solid-js'

import { visibleInterval } from './visible-interval'

/** The time now in milliseconds, moved every 15 seconds while attended and caught up on return. */
export function createTickingClock(): Accessor<number> {
  const [now, setNow] = createSignal(Date.now())
  onSettled(() => visibleInterval(() => setNow(Date.now()), 15_000))
  return now
}
