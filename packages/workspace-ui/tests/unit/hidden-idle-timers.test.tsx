// The runtime-node enrollment read and observation clock, and the Synced surface's stale clock, use
// shared timer helpers: hidden pages stop clocks and polls; visible idle pages stop polls only,
// and display clocks continue aging observations. Unmounting clears timers and listeners.
import { afterAll, afterEach, expect, jest, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { flush } = await import('solid-js')
const { AgentHqQueryProvider } = await import('@adea-ai/data/provider')
const { default: RuntimeNodesPane } = await import('../../src/runtime-nodes-pane')
const { SyncedSurface } = await import('../../src/synced-surface')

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

async function advance(ms: number) {
  for (let elapsed = 0; elapsed < ms; elapsed += 1_000) {
    jest.advanceTimersByTime(1_000)
    await settle()
  }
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

function trackVisibilityListeners() {
  const active = new Set<unknown>()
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
  restoreListeners = () => {
    document.addEventListener = realAdd
    document.removeEventListener = realRemove
  }
  return { active: () => active.size }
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
    resetWakes: () => wakes.clear(),
  }
}

function snapshot() {
  return {
    items: [],
    waitingForKey: false,
    rejected: 0,
    lastWrite: {},
    authors: {},
    selfKeyId: 'k-me',
    usage: { usedBytes: 0, quotaBytes: 10 },
  }
}

function mountRuntime(expiresAt?: string) {
  let reads = 0
  const host = document.createElement('div')
  document.body.append(host)
  dispose = render(
    () => (
      <AgentHqQueryProvider>
        <RuntimeNodesPane
          client={
            {
              listRuntimeNodes: async () => ({ nodes: [], nextCursor: null }),
            } as never
          }
          workspaceId="w-hidden-timers"
          pendingEnrollment={async () => {
            reads += 1
            return expiresAt ? { code: 'AAAA-BBBB', expiresAt } : null
          }}
        />
      </AgentHqQueryProvider>
    ),
    host
  )
  return { reads: () => reads }
}

function mountSynced(staleAfterMs?: number) {
  let refreshes = 0
  const host = document.createElement('div')
  document.body.append(host)
  dispose = render(
    () => (
      <SyncedSurface
        library={
          {
            async refresh() {
              refreshes += 1
              return snapshot()
            },
            async open() {
              return { kind: 'text', text: '', truncated: false }
            },
            async download() {
              return new Uint8Array()
            },
          } as never
        }
        machines={[]}
        refreshMs={3_600_000}
        staleAfterMs={staleAfterMs}
      />
    ),
    host
  )
  return { refreshes: () => refreshes }
}

test('hidden runtime nodes create no poll or clock timer, and showing reads once and resumes', async () => {
  jest.useFakeTimers()
  jest.setSystemTime(0)
  const visibility = setVisibility('hidden')
  const intervals = countIntervals()
  const runtime = mountRuntime()
  await settle()
  expect(runtime.reads()).toBe(0)
  expect(intervals.createdFor(5_000)).toBe(0)
  expect(intervals.createdFor(1_000)).toBe(0)
  expect(intervals.liveFor(5_000)).toBe(0)
  expect(intervals.liveFor(1_000)).toBe(0)
  await advance(60_000)
  expect(intervals.wakesFor(5_000)).toBe(0)
  expect(intervals.wakesFor(1_000)).toBe(0)
  expect(runtime.reads()).toBe(0)

  visibility.set('visible')
  await settle()
  expect(runtime.reads()).toBe(1)
  expect(intervals.liveFor(1_000)).toBe(1)
  // The enrollment poll and the relay approval poll in the same pane both run while attended.
  expect(intervals.liveFor(5_000)).toBe(2)
  await advance(15_000)
  expect(runtime.reads()).toBe(4)
  expect(intervals.wakesFor(1_000)).toBe(15)
  expect(intervals.wakesFor(5_000)).toBe(6)
})

test('an idle runtime nodes pane keeps its display clock, reads nothing more, and catches up', async () => {
  jest.useFakeTimers()
  // Past the shared idle threshold (ten minutes without input), while visible.
  jest.setSystemTime(Date.UTC(9999, 0, 1))
  setVisibility('visible')
  const intervals = countIntervals()
  const runtime = mountRuntime()
  await settle()
  expect(runtime.reads()).toBe(1)
  expect(intervals.createdFor(1_000)).toBe(1)
  expect(intervals.createdFor(5_000)).toBe(0)
  expect(intervals.liveFor(1_000)).toBe(1)
  expect(intervals.liveFor(5_000)).toBe(0)
  const readsAtIdle = runtime.reads()
  await advance(60_000)
  expect(intervals.wakesFor(1_000)).toBe(60)
  expect(intervals.wakesFor(5_000)).toBe(0)
  expect(runtime.reads()).toBe(readsAtIdle)

  // Attended again: the clock and poll catch up once, then keep their cadence.
  jest.setSystemTime(0)
  document.dispatchEvent(new Event('visibilitychange'))
  await settle()
  expect(runtime.reads()).toBe(readsAtIdle + 1)
  expect(intervals.liveFor(1_000)).toBe(1)
  expect(intervals.liveFor(5_000)).toBe(2)
  await advance(15_000)
  expect(runtime.reads()).toBe(readsAtIdle + 4)
})

test('unmounting runtime nodes clears its timers and visibility listeners', async () => {
  jest.useFakeTimers()
  jest.setSystemTime(0)
  const visibility = setVisibility('visible')
  const intervals = countIntervals()
  const listeners = trackVisibilityListeners()
  const runtime = mountRuntime()
  await settle()
  expect(intervals.liveFor(1_000)).toBe(1)
  expect(intervals.liveFor(5_000)).toBe(2)
  expect(listeners.active()).toBeGreaterThan(0)

  dispose?.()
  dispose = undefined
  expect(intervals.liveFor(1_000)).toBe(0)
  expect(intervals.liveFor(5_000)).toBe(0)
  expect(listeners.active()).toBe(0)
  const readsAtUnmount = runtime.reads()
  intervals.resetWakes()
  await advance(60_000)
  visibility.set('hidden')
  visibility.set('visible')
  await settle()
  expect(intervals.wakesFor(1_000)).toBe(0)
  expect(intervals.wakesFor(5_000)).toBe(0)
  expect(runtime.reads()).toBe(readsAtUnmount)
})

test('hidden Synced surface keeps its stale clock stopped, and showing catches up once', async () => {
  jest.useFakeTimers()
  jest.setSystemTime(0)
  const visibility = setVisibility('hidden')
  const intervals = countIntervals()
  const synced = mountSynced()
  await settle()
  expect(synced.refreshes()).toBe(1)
  expect(intervals.createdFor(15_000)).toBe(0)
  expect(intervals.liveFor(15_000)).toBe(0)
  await advance(60_000)
  expect(intervals.wakesFor(15_000)).toBe(0)
  expect(synced.refreshes()).toBe(1)

  visibility.set('visible')
  await settle()
  expect(synced.refreshes()).toBe(2)
  expect(intervals.liveFor(15_000)).toBe(1)
  await advance(60_000)
  expect(intervals.wakesFor(15_000)).toBe(4)
  expect(synced.refreshes()).toBe(2)
})

test('an idle Synced surface ages status, reads nothing more, and catches up', async () => {
  jest.useFakeTimers()
  jest.setSystemTime(Date.UTC(9999, 0, 1))
  setVisibility('visible')
  const intervals = countIntervals()
  const synced = mountSynced()
  await settle()
  expect(synced.refreshes()).toBe(1)
  expect(intervals.createdFor(15_000)).toBe(1)
  expect(intervals.liveFor(15_000)).toBe(1)
  const refreshesAtIdle = synced.refreshes()
  await advance(60_000)
  expect(intervals.wakesFor(15_000)).toBe(4)
  expect(synced.refreshes()).toBe(refreshesAtIdle)

  jest.setSystemTime(0)
  document.dispatchEvent(new Event('visibilitychange'))
  await settle()
  expect(synced.refreshes()).toBe(refreshesAtIdle + 1)
  expect(intervals.liveFor(15_000)).toBe(1)
  await advance(60_000)
  expect(intervals.wakesFor(15_000)).toBe(8)
})

test('unmounting the Synced surface clears its timers and visibility listeners', async () => {
  jest.useFakeTimers()
  jest.setSystemTime(0)
  const visibility = setVisibility('visible')
  const intervals = countIntervals()
  const listeners = trackVisibilityListeners()
  const synced = mountSynced()
  await settle()
  expect(intervals.liveFor(15_000)).toBe(1)
  expect(intervals.liveFor(3_600_000)).toBe(1)
  expect(listeners.active()).toBeGreaterThan(0)

  dispose?.()
  dispose = undefined
  expect(intervals.liveFor(15_000)).toBe(0)
  expect(intervals.liveFor(3_600_000)).toBe(0)
  expect(listeners.active()).toBe(0)
  const refreshesAtUnmount = synced.refreshes()
  intervals.resetWakes()
  await advance(60_000)
  visibility.set('hidden')
  visibility.set('visible')
  await settle()
  expect(intervals.wakesFor(15_000)).toBe(0)
  expect(synced.refreshes()).toBe(refreshesAtUnmount)
})

test('passively visible Synced surface stops polling but truthfully ages its status', async () => {
  const later = Date.now() + 11 * 60_000
  jest.useFakeTimers()
  jest.setSystemTime(later)
  setVisibility('visible')
  const synced = mountSynced(20_000)
  await settle()
  expect(document.body.textContent).toContain('Up to date')
  await advance(60_000)
  expect(synced.refreshes()).toBe(1)
  expect(document.body.textContent).toContain('Out of date')
})

test('passively visible runtime enrollment truthfully expires without a poll', async () => {
  const later = Date.now() + 11 * 60_000
  jest.useFakeTimers()
  jest.setSystemTime(later)
  setVisibility('visible')
  const runtime = mountRuntime(new Date(later + 20_000).toISOString())
  await settle()
  expect(document.body.textContent).toContain('Waiting for approval')
  await advance(60_000)
  expect(runtime.reads()).toBe(1)
  expect(document.body.textContent).toContain('Code expired, asking again')
})
