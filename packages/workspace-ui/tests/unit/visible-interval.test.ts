import { afterEach, expect, test } from 'bun:test'

import { visibleInterval } from '../../src/visible-interval'

type Listener = () => void
const listeners = new Set<Listener>()
let visibility: 'visible' | 'hidden' = 'visible'
const original = (globalThis as { document?: unknown }).document

function installDocument() {
  ;(globalThis as { document?: unknown }).document = {
    get visibilityState() {
      return visibility
    },
    addEventListener: (_: string, listener: Listener) => listeners.add(listener),
    removeEventListener: (_: string, listener: Listener) => listeners.delete(listener),
  }
}
const setVisibility = (next: 'visible' | 'hidden') => {
  visibility = next
  for (const listener of listeners) listener()
}
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
async function until(done: () => boolean, ms = 5_000) {
  const deadline = Date.now() + ms
  while (!done() && Date.now() < deadline) await wait(10)
}

afterEach(() => {
  ;(globalThis as { document?: unknown }).document = original
  listeners.clear()
  visibility = 'visible'
})

test('ticks while visible, skips while hidden, and catches up once when shown again', async () => {
  installDocument()
  let ticks = 0
  const stop = visibleInterval(() => ticks++, 10)
  // Polls for the ticks instead of a fixed 35 ms: a saturated CI runner fires 10 ms timers
  // late (a train car saw fewer than two ticks in 35 ms on Nov 13).
  await until(() => ticks >= 2)
  const visibleTicks = ticks
  expect(visibleTicks).toBeGreaterThanOrEqual(2)

  setVisibility('hidden')
  await wait(40)
  expect(ticks).toBe(visibleTicks)

  setVisibility('visible')
  expect(ticks).toBe(visibleTicks + 1)

  stop()
  const stopped = ticks
  await wait(30)
  setVisibility('hidden')
  setVisibility('visible')
  expect(ticks).toBe(stopped)
  expect(listeners.size).toBe(0)
})
