import { jest } from 'bun:test'

/** Counts interval timers created, live and woken, by period. */
export function countIntervals() {
  const realSetInterval = globalThis.setInterval
  const realClearInterval = globalThis.clearInterval
  const live = new Map<unknown, number>()
  const wakes = new Map<number, number>()
  globalThis.setInterval = ((callback: (...args: unknown[]) => unknown, ms?: number) => {
    const period = ms ?? 0
    const id = realSetInterval((...args: unknown[]) => {
      wakes.set(period, (wakes.get(period) ?? 0) + 1)
      return callback(...args)
    }, ms)
    live.set(id, period)
    return id
  }) as unknown as typeof setInterval
  globalThis.clearInterval = ((id: unknown) => {
    live.delete(id)
    realClearInterval(id as ReturnType<typeof clearInterval>)
  }) as unknown as typeof clearInterval
  return {
    liveFor: (period: number) => [...live.values()].filter((value) => value === period).length,
    wakesFor: (period: number) => wakes.get(period) ?? 0,
    resetWakes: () => wakes.clear(),
    restore: () => {
      globalThis.setInterval = realSetInterval
      globalThis.clearInterval = realClearInterval
    },
  }
}

/** Counts document visibilitychange listeners added and removed. */
export function trackVisibilityListeners() {
  const active = new Set<EventListenerOrEventListenerObject>()
  const realAdd = document.addEventListener
  const realRemove = document.removeEventListener
  document.addEventListener = ((
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    options?: boolean | AddEventListenerOptions
  ) => {
    if (type === 'visibilitychange' && listener) active.add(listener)
    realAdd.call(document, type, listener as EventListener, options)
  }) as typeof document.addEventListener
  document.removeEventListener = ((
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    options?: boolean | EventListenerOptions
  ) => {
    if (type === 'visibilitychange' && listener) active.delete(listener)
    realRemove.call(document, type, listener as EventListener, options)
  }) as typeof document.removeEventListener
  return {
    active: () => active.size,
    restore: () => {
      document.addEventListener = realAdd
      document.removeEventListener = realRemove
    },
  }
}

/** Advances fake timers in one-second steps, letting promises settle between them. */
export async function advanceInSteps(ms: number) {
  for (let elapsed = 0; elapsed < ms; elapsed += 1_000) {
    await jest.advanceTimersByTimeAsync(Math.min(1_000, ms - elapsed))
  }
}
