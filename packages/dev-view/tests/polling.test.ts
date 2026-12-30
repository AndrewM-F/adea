import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, jest, test } from 'bun:test'
import { createRoot, createSignal, flush } from 'solid-js'

import { createDebouncedRefresh, createLatest, createPoll, visibleTimer } from '../src/polling'
import { pause } from './until'

// Timers run on a fake clock that `pause` moves, so nothing here waits in real time.
beforeEach(() => {
  jest.useFakeTimers()
})
afterEach(() => {
  jest.useRealTimers()
})

type FakeDocument = EventTarget & { hidden: boolean }
const previousDocument = (globalThis as { document?: unknown }).document
let fakeDocument: FakeDocument

beforeAll(() => {
  fakeDocument = Object.assign(new EventTarget(), { hidden: false })
  ;(globalThis as { document?: unknown }).document = fakeDocument
})

afterAll(() => {
  ;(globalThis as { document?: unknown }).document = previousDocument
})

// Solid 2 applies the visibility write, and the effects it wakes, on the next flush.
function setHidden(hidden: boolean): void {
  fakeDocument.hidden = hidden
  fakeDocument.dispatchEvent(new Event('visibilitychange'))
  flush()
}

const sleep = (ms: number) => pause(ms)

/** Waits for a timer-driven condition without betting on a fixed delay (a loaded runner is slow). */
async function waitFor(condition: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('condition not met in time')
    await sleep(2)
  }
}

describe('createPoll', () => {
  test('runs at once, then on the interval, and stops with its owner', async () => {
    let runs = 0
    const dispose = createRoot((stop) => {
      createPoll(() => {
        runs += 1
      }, 10)
      return stop
    })
    // The poll starts from an effect, which first runs when the owner's work flushes.
    flush()
    expect(runs).toBe(1)
    await waitFor(() => runs >= 3)
    dispose()
    const after = runs
    await sleep(30)
    expect(runs).toBe(after)
  })

  test('pauses while hidden and catches up with one run on return', async () => {
    let runs = 0
    const dispose = createRoot((stop) => {
      createPoll(
        () => {
          runs += 1
        },
        10,
        { immediate: false }
      )
      return stop
    })
    setHidden(true)
    await sleep(40)
    expect(runs).toBe(0)
    setHidden(false)
    expect(runs).toBe(1)
    dispose()
  })

  test('a return to visible without a missed interval does not run', async () => {
    let runs = 0
    const dispose = createRoot((stop) => {
      createPoll(
        () => {
          runs += 1
        },
        1_000,
        { immediate: false }
      )
      return stop
    })
    setHidden(true)
    setHidden(false)
    expect(runs).toBe(0)
    dispose()
  })

  test('never overlaps a slow run; refresh joins the run in flight', async () => {
    let started = 0
    let release!: () => void
    const { dispose, poll } = createRoot((stop) => ({
      dispose: stop,
      poll: createPoll(() => {
        started += 1
        return new Promise<void>((resolve) => {
          release = resolve
        })
      }, 5),
    }))
    // A refresh comes from a handler, outside the owner that made the poll.
    void poll.refresh()
    await sleep(25)
    expect(started).toBe(1)
    release()
    await waitFor(() => started === 2)
    expect(started).toBe(2)
    dispose()
    release()
  })

  test('a false interval stops the loop and a number restarts it', async () => {
    let runs = 0
    const [interval, setInterval] = createSignal<number | false>(false)
    const dispose = createRoot((stop) => {
      createPoll(() => {
        runs += 1
      }, interval)
      return stop
    })
    await sleep(20)
    expect(runs).toBe(0)
    setInterval(5)
    flush()
    expect(runs).toBe(1)
    await waitFor(() => runs > 1)
    setInterval(false)
    flush()
    const stopped = runs
    await sleep(20)
    expect(runs).toBe(stopped)
    dispose()
  })

  test('a throwing or rejecting task keeps the loop alive', async () => {
    let runs = 0
    const dispose = createRoot((stop) => {
      createPoll(() => {
        runs += 1
        if (runs % 2) throw new Error('sync failure')
        return Promise.reject(new Error('async failure'))
      }, 5)
      return stop
    })
    await waitFor(() => runs >= 3)
    dispose()
  })
})

describe('createLatest', () => {
  test('only the newest request stays current', () => {
    const latest = createLatest()
    const first = latest.begin()
    expect(first()).toBe(true)
    const second = latest.begin()
    expect(first()).toBe(false)
    expect(second()).toBe(true)
    latest.invalidate()
    expect(second()).toBe(false)
  })

  test('join follows the request in progress without starting one', () => {
    const latest = createLatest()
    const request = latest.begin()
    const step = latest.join()
    expect(request()).toBe(true)
    expect(step()).toBe(true)
    latest.begin()
    expect(step()).toBe(false)
  })

  test('a reply that lands after its owner is disposed is stale', async () => {
    let current!: () => boolean
    let latest!: ReturnType<typeof createLatest>
    const dispose = createRoot((stop) => {
      latest = createLatest()
      current = latest.begin()
      return stop
    })
    expect(current()).toBe(true)
    dispose()
    expect(current()).toBe(false)
  })

  test('out-of-order replies: the oldest one to resolve last does not win', async () => {
    const latest = createLatest()
    let shown = ''
    const read = async (value: string, delay: number) => {
      const current = latest.begin()
      await new Promise((resolve) => setTimeout(resolve, delay))
      if (current()) shown = value
    }
    const reads = Promise.all([read('old', 20), read('new', 1)])
    await sleep(20)
    await reads
    expect(shown).toBe('new')
  })
})

describe('visibleTimer', () => {
  test('runs while visible, keeps no timer hidden, and catches up once on return', async () => {
    let ticks = 0
    let stop!: () => void
    const dispose = createRoot((halt) => {
      stop = visibleTimer(() => {
        ticks += 1
      }, 10)
      return halt
    })
    expect(ticks).toBe(0)
    await sleep(25)
    expect(ticks).toBe(2)

    setHidden(true)
    const hiddenAt = ticks
    await sleep(60)
    expect(ticks).toBe(hiddenAt)

    setHidden(false)
    expect(ticks).toBe(hiddenAt + 1)
    await sleep(20)
    expect(ticks - hiddenAt).toBe(3)

    stop()
    const stoppedAt = ticks
    await sleep(30)
    setHidden(true)
    setHidden(false)
    expect(ticks).toBe(stoppedAt)
    dispose()
  })

  test('keeps its cadence on a visible page with no input', async () => {
    let ticks = 0
    const dispose = createRoot((halt) => {
      visibleTimer(() => {
        ticks += 1
      }, 10)
      return halt
    })
    // Far past the shared idle threshold, still visible and untouched.
    jest.setSystemTime(Date.UTC(9999, 0, 1))
    await sleep(30)
    expect(ticks).toBe(3)
    dispose()
  })
})

describe('createDebouncedRefresh', () => {
  test('a burst runs once after the debounce', async () => {
    let runs = 0
    const dispose = createRoot((stop) => {
      const schedule = createDebouncedRefresh(() => {
        runs += 1
      }, 10)
      for (let push = 0; push < 20; push += 1) schedule()
      return stop
    })
    await waitFor(() => runs === 1)
    await sleep(20)
    expect(runs).toBe(1)
    dispose()
  })

  test('a slow run is never joined by another, and what it missed is one more run', async () => {
    let schedule!: () => void
    let runs = 0
    let out = 0
    let mostOut = 0
    const dispose = createRoot((stop) => {
      schedule = createDebouncedRefresh(async () => {
        runs += 1
        out += 1
        mostOut = Math.max(mostOut, out)
        await new Promise((resolve) => setTimeout(resolve, 100))
        out -= 1
      }, 5)
      return stop
    })
    // Pushes for as long as five runs take, far closer together than one run is long.
    for (let push = 0; push < 25; push += 1) {
      schedule()
      await sleep(20)
    }
    expect(mostOut).toBe(1)
    expect(runs).toBeGreaterThanOrEqual(4)
    expect(runs).toBeLessThanOrEqual(6)
    await waitFor(() => out === 0)
    const settled = runs
    await sleep(300)
    expect(runs).toBeLessThanOrEqual(settled + 1)
    expect(out).toBe(0)
    dispose()
  })

  test('while hidden, any number of pushes owe one run on return', async () => {
    let runs = 0
    let schedule!: () => void
    const dispose = createRoot((stop) => {
      schedule = createDebouncedRefresh(() => {
        runs += 1
      }, 5)
      return stop
    })
    setHidden(true)
    for (let burst = 0; burst < 5; burst += 1) {
      schedule()
      await sleep(10)
    }
    expect(runs).toBe(0)
    setHidden(false)
    await waitFor(() => runs === 1)
    dispose()
  })

  test('a pending run is dropped with its owner', async () => {
    let runs = 0
    const dispose = createRoot((stop) => {
      createDebouncedRefresh(() => {
        runs += 1
      }, 5)()
      return stop
    })
    dispose()
    await sleep(15)
    expect(runs).toBe(0)
  })
})
