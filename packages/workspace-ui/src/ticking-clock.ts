import { createSignal, onSettled, type Accessor } from 'solid-js'

/** The time now in milliseconds, moved on every 15 seconds while its component is shown. */
export function createTickingClock(): Accessor<number> {
  const [now, setNow] = createSignal(Date.now())
  onSettled(() => {
    const timer = setInterval(() => setNow(Date.now()), 15_000)
    return () => clearInterval(timer)
  })
  return now
}
