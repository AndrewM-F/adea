// The shared Home clock and the notifications/roam ticking clock are display clocks: hidden or idle
// pages keep no timer and show no ticks, attention catches up once and resumes the 15-second cadence,
// and unmounting clears both their interval and their attention listeners.
import { afterAll, afterEach, expect, jest, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { flush } = await import('solid-js')
const { useNow } = await import('../../src/home-widget-kit')
const { createTickingClock } = await import('../../src/ticking-clock')

let dispose: (() => void) | undefined
let restoreVisibility: (() => void) | undefined
let restoreTimers: (() => void) | undefined
let restoreListeners: (() => void) | undefined

afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.innerHTML = ''
  restoreListeners?.()
  restoreListeners = undefined
  restoreTimers?.()
  restoreTimers = undefined
  restoreVisibility?.()
  restoreVisibility = undefined
  jest.useRealTimers()
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const settle = async () => {
  for (let turn = 0; turn < 8; turn += 1) await Promise.resolve()
  flush()
}

function setVisibility(initial: 'visible' | 'hidden') {
  let visibility = initial
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visibility })
  restoreVisibility = () => {
    delete (document as { visibilityState?: unknown }).visibilityState
  }
  return {
    set(next: 'visible' | 'hidden') {
      visibility = next
      document.dispatchEvent(new Event('visibilitychange'))
    },
  }
}

/** Counts interval timers created, live and woken, by period. */
function countIntervals() {
  const realSetInterval = globalThis.setInterval
  const realClearInterval = globalThis.clearInterval
  const created = new Map<number, number>()
  const live = new Map<unknown, number>()
  const wakes = new Map<number, number>()
  globalThis.setInterval = ((callback: (...args: unknown[]) => unknown, ms?: number) => {
    const period = ms ?? 0
    created.set(period, (created.get(period) ?? 0) + 1)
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
  restoreTimers = () => {
    globalThis.setInterval = realSetInterval
    globalThis.clearInterval = realClearInterval
  }
  return {
    createdFor: (period: number) => created.get(period) ?? 0,
    liveFor: (period: number) => [...live.values()].filter((value) => value === period).length,
    wakesFor: (period: number) => wakes.get(period) ?? 0,
  }
}

/** Active attention listeners on document and focus listeners on window. */
function trackListeners() {
  const activeVisibility = new Set<unknown>()
  const activeFocus = new Set<unknown>()
  const realDocumentAdd = document.addEventListener
  const realDocumentRemove = document.removeEventListener
  const realWindowAdd = window.addEventListener
  const realWindowRemove = window.removeEventListener
  document.addEventListener = ((
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    options?: boolean | AddEventListenerOptions
  ) => {
    if (type === 'visibilitychange' && listener) activeVisibility.add(listener)
    realDocumentAdd.call(document, type, listener as EventListener, options)
  }) as typeof document.addEventListener
  document.removeEventListener = ((
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    options?: boolean | EventListenerOptions
  ) => {
    if (type === 'visibilitychange' && listener) activeVisibility.delete(listener)
    realDocumentRemove.call(document, type, listener as EventListener, options)
  }) as typeof document.removeEventListener
  window.addEventListener = ((
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    options?: boolean | AddEventListenerOptions
  ) => {
    if (type === 'focus' && listener) activeFocus.add(listener)
    realWindowAdd.call(window, type, listener as EventListener, options)
  }) as typeof window.addEventListener
  window.removeEventListener = ((
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    options?: boolean | EventListenerOptions
  ) => {
    if (type === 'focus' && listener) activeFocus.delete(listener)
    realWindowRemove.call(window, type, listener as EventListener, options)
  }) as typeof window.removeEventListener
  restoreListeners = () => {
    document.addEventListener = realDocumentAdd
    document.removeEventListener = realDocumentRemove
    window.addEventListener = realWindowAdd
    window.removeEventListener = realWindowRemove
  }
  return {
    visibility: () => activeVisibility.size,
    focus: () => activeFocus.size,
  }
}

function NowProbe() {
  const now = useNow()
  return <span data-clock>{now().getTime()}</span>
}
function TickProbe() {
  const now = createTickingClock()
  return <span data-clock>{now()}</span>
}

const clocks = [
  { name: 'useNow', mount: () => <NowProbe />, usesFocus: true },
  { name: 'createTickingClock', mount: () => <TickProbe />, usesFocus: false },
] as const

const readClock = () => document.querySelector('[data-clock]')?.textContent ?? ''

async function advance(ms: number, probe = true) {
  let changes = 0
  let last = probe ? readClock() : ''
  for (let elapsed = 0; elapsed < ms; elapsed += 1_000) {
    jest.advanceTimersByTime(1_000)
    await settle()
    if (!probe) continue
    const current = readClock()
    if (current !== last) {
      changes += 1
      last = current
    }
  }
  return changes
}

for (const clock of clocks) {
  test(`hidden ${clock.name} creates no timer or updates, and showing catches up once then resumes`, async () => {
    jest.useFakeTimers()
    jest.setSystemTime(0)
    const visibility = setVisibility('hidden')
    const intervals = countIntervals()
    dispose = render(clock.mount, document.body)
    await settle()
    expect(readClock()).toBe('0')
    expect(intervals.createdFor(15_000)).toBe(0)
    expect(intervals.liveFor(15_000)).toBe(0)

    expect(await advance(60_000)).toBe(0)
    expect(intervals.wakesFor(15_000)).toBe(0)
    expect(readClock()).toBe('0')

    visibility.set('visible')
    await settle()
    expect(readClock()).toBe(String(Date.now()))
    expect(intervals.createdFor(15_000)).toBe(1)
    expect(intervals.liveFor(15_000)).toBe(1)

    expect(await advance(60_000)).toBe(4)
    expect(intervals.wakesFor(15_000)).toBe(4)
  })

  test(`idle ${clock.name} keeps no timer or updates, and attention catches up once then resumes`, async () => {
    jest.useFakeTimers()
    // Past the shared ten-minute idle threshold while visible.
    jest.setSystemTime(Date.UTC(9999, 0, 1))
    setVisibility('visible')
    const intervals = countIntervals()
    dispose = render(clock.mount, document.body)
    await settle()
    const mountedAt = String(Date.now())
    expect(readClock()).toBe(mountedAt)
    expect(intervals.createdFor(15_000)).toBe(0)
    expect(intervals.liveFor(15_000)).toBe(0)

    expect(await advance(60_000)).toBe(0)
    expect(intervals.wakesFor(15_000)).toBe(0)
    expect(readClock()).toBe(mountedAt)

    jest.setSystemTime(0)
    document.dispatchEvent(new Event('visibilitychange'))
    await settle()
    expect(readClock()).toBe('0')
    expect(intervals.createdFor(15_000)).toBe(1)
    expect(intervals.liveFor(15_000)).toBe(1)

    expect(await advance(60_000)).toBe(4)
    expect(intervals.wakesFor(15_000)).toBe(4)
  })

  test(`unmounting ${clock.name} clears its timer and attention listeners`, async () => {
    jest.useFakeTimers()
    jest.setSystemTime(0)
    const visibility = setVisibility('visible')
    const intervals = countIntervals()
    const listeners = trackListeners()
    const focusBefore = listeners.focus()
    dispose = render(clock.mount, document.body)
    await settle()
    expect(intervals.liveFor(15_000)).toBe(1)
    expect(listeners.visibility()).toBeGreaterThan(0)
    if (clock.usesFocus) expect(listeners.focus()).toBe(focusBefore + 1)

    dispose()
    dispose = undefined
    expect(intervals.liveFor(15_000)).toBe(0)
    expect(listeners.visibility()).toBe(0)
    if (clock.usesFocus) expect(listeners.focus()).toBe(focusBefore)
    await advance(60_000, false)
    visibility.set('hidden')
    visibility.set('visible')
    await settle()
    expect(intervals.wakesFor(15_000)).toBe(0)
  })
}
