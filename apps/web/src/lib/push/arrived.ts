import { createEffect, createSignal, untrack } from 'solid-js'

/** Counts the notices that arrived while Octy was on screen, where no banner shows them. */
const [arrivals, setArrivals] = createSignal(0)

export const noteNoticeArrived = () => {
  setArrivals((count) => count + 1)
}

/** Runs `refetch` for each notice that arrives while its owner is on screen. */
export function onNoticeArrived(refetch: () => void): void {
  let seen = untrack(arrivals)
  createEffect(arrivals, (count) => {
    if (count === seen) return
    seen = count
    refetch()
  })
}
