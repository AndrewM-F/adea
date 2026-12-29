import { afterEach, expect, test } from 'bun:test'

import { onAttentionChange, pageIdle, visibleInterval } from '../src/visible-interval'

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

afterEach(() => {
  ;(globalThis as { document?: unknown }).document = original
  listeners.clear()
  visibility = 'visible'
})

test('a server, which has no page, never listens for input', () => {
  // As a Cloudflare Worker answers a capturing listener.
  const scope = globalThis as { addEventListener?: unknown }
  const own = Object.getOwnPropertyDescriptor(scope, 'addEventListener')
  scope.addEventListener = () => {
    throw new TypeError('addEventListener(): options.capture must be false.')
  }
  try {
    expect(pageIdle()).toBe(false)
    onAttentionChange(() => undefined)()
  } finally {
    if (own) Object.defineProperty(scope, 'addEventListener', own)
    else delete scope.addEventListener
  }
})

test('ticks while visible, skips while hidden, and catches up once when shown again', async () => {
  installDocument()
  let ticks = 0
  const stop = visibleInterval(() => ticks++, 10)
  await wait(35)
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

test('keeps no interval timer while hidden, idle or stopped', () => {
  installDocument()
  const realSetInterval = globalThis.setInterval
  const realClearInterval = globalThis.clearInterval
  const live = new Set<unknown>()
  globalThis.setInterval = ((run: () => void, ms?: number) => {
    const timer = realSetInterval(run, ms)
    live.add(timer)
    return timer
  }) as unknown as typeof setInterval
  globalThis.clearInterval = ((timer: unknown) => {
    live.delete(timer)
    realClearInterval(timer as ReturnType<typeof setInterval>)
  }) as unknown as typeof clearInterval
  try {
    const stop = visibleInterval(() => undefined, 1_000)
    expect(live.size).toBe(1)
    setVisibility('hidden')
    expect(live.size).toBe(0)
    setVisibility('visible')
    expect(live.size).toBe(1)
    stop()
    expect(live.size).toBe(0)
  } finally {
    globalThis.setInterval = realSetInterval
    globalThis.clearInterval = realClearInterval
  }
})

test('a slow read holds the next ticks instead of stacking a second one under it', async () => {
  let started = 0
  const pending: Array<() => void> = []
  const stop = visibleInterval(() => {
    started++
    return new Promise<void>((resolve) => pending.push(resolve))
  }, 5)
  await wait(40)
  expect(started).toBe(1)
  pending[0]!()
  await wait(20)
  expect(started).toBeGreaterThanOrEqual(2)
  stop()
})

test('a failing tick keeps the cadence', async () => {
  let calls = 0
  const fifthTick = Promise.withResolvers<void>()
  const stop = visibleInterval(() => {
    calls++
    if (calls === 5) fifthTick.resolve()
    if (calls % 2) throw new Error('read failed')
    return Promise.reject(new Error('read failed'))
  }, 5)
  const timeout = setTimeout(() => {
    fifthTick.reject(new Error(`Expected 5 ticks after alternating failures; saw ${calls}`))
  }, 2_000)
  try {
    // Observe continued polling after two synchronous throws and two asynchronous rejections.
    await fifthTick.promise
    expect(calls).toBe(5)
  } finally {
    clearTimeout(timeout)
    stop()
  }
})

test('works without a document (server render, Bun tests)', async () => {
  let ticks = 0
  const stop = visibleInterval(() => ticks++, 5)
  await wait(25)
  expect(ticks).toBeGreaterThanOrEqual(2)
  stop()
})

test('an open page nobody has used for ten minutes stops polling until input returns', async () => {
  const { IDLE_AFTER_MS, pageAttended } = await import('../src/visible-interval')
  installDocument()
  const realNow = Date.now
  let now = realNow()
  Date.now = () => now
  try {
    // Input marks the page used now.
    globalThis.dispatchEvent(new Event('keydown'))
    let ticks = 0
    const stop = visibleInterval(() => ticks++, 5)
    await wait(30)
    expect(pageAttended()).toBe(true)
    const attended = ticks
    expect(attended).toBeGreaterThanOrEqual(1)

    now += IDLE_AFTER_MS
    expect(pageAttended()).toBe(false)
    await wait(30)
    expect(ticks).toBe(attended)

    // The first input after the idle spell reads at once, and the cadence resumes.
    globalThis.dispatchEvent(new Event('pointerdown'))
    expect(pageAttended()).toBe(true)
    expect(ticks).toBe(attended + 1)
    await wait(30)
    expect(ticks).toBeGreaterThan(attended + 1)
    stop()
  } finally {
    Date.now = realNow
  }
})

test('a poll that must go on while nobody is there slows down once the page is idle', async () => {
  const { IDLE_AFTER_MS, slowerWhenIdle } = await import('../src/visible-interval')
  installDocument()
  const realNow = Date.now
  // Later than any instant the tests above gave the page's input.
  let now = realNow() + 24 * 60 * 60_000
  Date.now = () => now
  try {
    globalThis.dispatchEvent(new Event('keydown'))
    let reads = 0
    const tick = slowerWhenIdle(() => reads++, 30_000)
    const poll = (times: number) => {
      const before = reads
      for (let index = 0; index < times; index += 1) {
        now += 5_000
        tick()
      }
      return reads - before
    }
    expect(poll(12)).toBe(12)
    // Covered by another window it keeps its pace; only a long spell without input slows it.
    setVisibility('hidden')
    expect(poll(12)).toBe(12)
    now += IDLE_AFTER_MS
    expect(poll(12)).toBeLessThanOrEqual(3)
    globalThis.dispatchEvent(new Event('keydown'))
    expect(poll(12)).toBe(12)
  } finally {
    Date.now = realNow
  }
})
