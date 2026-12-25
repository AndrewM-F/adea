import { expect, jest, test } from 'bun:test'
import type { QueryClient } from '@tanstack/solid-query'
import { createWorkspaceEventSubscription, STREAM_SILENCE_MS } from '../../src/events'

const settle = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve()
}
function visibility(initial = true) {
  let visible = initial
  const listeners = new Set<() => void>()
  return {
    isVisible: () => visible,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    set(value: boolean) {
      visible = value
      for (const listener of listeners) listener()
    },
    listeners,
  }
}
function fixture(initial = true) {
  const visible = visibility(initial)
  const requests: Array<{ url: string; signal: AbortSignal }> = []
  const retry = new Set<() => void>()
  const values = new Map<string, string>()
  let canceled = 0
  const subscription = createWorkspaceEventSubscription({
    workspaceId: 'workspace',
    url: '/events',
    visibility: visible,
    queryClient: {
      getQueryCache: () => ({ find: () => undefined, findAll: () => [] }),
      invalidateQueries: () => Promise.resolve(),
    } as unknown as QueryClient,
    storage: {
      getItem: (key) => values.get(key) ?? null,
      setItem: (key, value) => {
        values.set(key, value)
      },
      removeItem: (key) => {
        values.delete(key)
      },
    },
    schedule(run) {
      retry.add(run)
      return () => {
        retry.delete(run)
      }
    },
    fetchImpl: (async (url, options) => {
      requests.push({ url: String(url), signal: options!.signal as AbortSignal })
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              new TextEncoder().encode(
                'id: signed-cursor\nevent: workspace.withheld\ndata: {"workspaceSequence":7}\n\n'
              )
            )
          },
          cancel() {
            canceled++
          },
        })
      )
    }) as typeof fetch,
  })
  return { visible, requests, retry, subscription, canceled: () => canceled }
}

test('hidden windows open no stream; visibility resumes once and stop removes its listener', async () => {
  const f = fixture(false)
  await settle()
  expect(f.requests).toHaveLength(0)
  f.subscription.reconnect()
  expect(f.requests).toHaveLength(0)
  f.visible.set(true)
  f.visible.set(true)
  await settle()
  expect(f.requests).toHaveLength(1)
  expect(f.subscription.appliedSequence()).toBe(7)
  f.subscription.stop()
  await settle()
  expect(f.requests[0]!.signal.aborted).toBe(true)
  expect(f.canceled()).toBe(1)
  expect(f.visible.listeners.size).toBe(0)
  expect(f.retry.size).toBe(0)
  f.visible.set(false)
  f.visible.set(true)
  expect(f.requests).toHaveLength(1)
})

test('hiding aborts the stream, suppresses retries and resumes with the signed cursor', async () => {
  const f = fixture()
  await settle()
  f.visible.set(false)
  expect(f.requests[0]!.signal.aborted).toBe(true)
  // Resume before the aborted reader settles: queue exactly one replacement.
  f.visible.set(true)
  f.visible.set(true)
  await settle()
  expect(f.requests).toHaveLength(2)
  expect(f.requests[1]!.url).toBe('/events?cursor=signed-cursor')
  expect(f.canceled()).toBe(1)
  f.visible.set(false)
  await settle()
  expect(f.retry.size).toBe(0)
  f.subscription.stop()
})

test('manual reconnect replaces one live stream without waiting for backoff', async () => {
  const f = fixture()
  await settle()
  f.subscription.reconnect()
  f.subscription.reconnect()
  await settle()
  expect(f.requests).toHaveLength(2)
  expect(f.requests[1]!.signal.aborted).toBe(false)
  expect(f.retry.size).toBe(0)
  f.subscription.stop()
})

test('visibility preserves a pending server retry deadline across repeated hide/show', async () => {
  const visible = visibility()
  const retry = new Set<{ run: () => void; delayMs: number }>()
  let now = 100
  let requests = 0
  const subscription = createWorkspaceEventSubscription({
    workspaceId: 'workspace',
    url: '/events',
    visibility: visible,
    now: () => now,
    random: () => 0,
    queryClient: {
      getQueryCache: () => ({ find: () => undefined, findAll: () => [] }),
    } as unknown as QueryClient,
    fetchImpl: (async () => {
      requests++
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            if (requests === 1) {
              controller.enqueue(new TextEncoder().encode('retry: 5000\n\n'))
              controller.close()
            }
          },
        })
      )
    }) as typeof fetch,
    schedule(run, delayMs) {
      const pending = { run, delayMs }
      retry.add(pending)
      return () => {
        retry.delete(pending)
      }
    },
  })
  await settle()
  expect([...retry].map((item) => item.delayMs)).toEqual([5000])
  now = 1100
  visible.set(false)
  expect(retry.size).toBe(0)
  visible.set(true)
  await settle()
  expect(requests).toBe(1)
  expect([...retry].map((item) => item.delayMs)).toEqual([4000])
  now = 2100
  visible.set(false)
  visible.set(true)
  await settle()
  expect(requests).toBe(1)
  expect([...retry].map((item) => item.delayMs)).toEqual([3000])
  // A manual reconnect must not waive a pending server deadline either.
  subscription.reconnect()
  await settle()
  expect(requests).toBe(1)
  visible.set(false)
  now = 6100
  visible.set(true)
  await settle()
  expect(requests).toBe(2)
  expect(retry.size).toBe(0)
  subscription.stop()
})

test('a pause and a refusal say why the stream ended; a drop does not', async () => {
  const ends: Array<string | undefined> = []
  const visible = visibility()
  const answers = [200, 200, 401]
  let close: (() => void) | undefined
  const subscription = createWorkspaceEventSubscription({
    workspaceId: 'workspace',
    url: '/events',
    visibility: visible,
    onDiagnostic: ({ event, reason }) => {
      if (event === 'disconnected') ends.push(reason)
    },
    queryClient: {
      getQueryCache: () => ({ find: () => undefined, findAll: () => [] }),
    } as unknown as QueryClient,
    schedule(run) {
      run()
      return () => undefined
    },
    fetchImpl: (async () => {
      const status = answers.shift()!
      if (status !== 200) return new Response(null, { status })
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            close = () => controller.close()
          },
        })
      )
    }) as unknown as typeof fetch,
  })
  await settle()
  visible.set(false)
  await settle()
  expect(ends).toEqual(['paused'])
  visible.set(true)
  await settle()
  close!()
  await settle()
  expect(ends).toEqual(['paused', undefined, 'stopped'])
  subscription.stop()
})

/** A stream that opens and then goes silent, as after the network under it is gone. */
function silentStream() {
  const visible = visibility()
  const signals: AbortSignal[] = []
  const urls: string[] = []
  const controllers: ReadableStreamDefaultController<Uint8Array>[] = []
  const subscription = createWorkspaceEventSubscription({
    workspaceId: 'workspace',
    url: '/events',
    visibility: visible,
    random: () => 0,
    queryClient: {
      getQueryCache: () => ({ find: () => undefined, findAll: () => [] }),
      invalidateQueries: () => Promise.resolve(),
    } as unknown as QueryClient,
    fetchImpl: (async (url, options) => {
      urls.push(String(url))
      signals.push(options!.signal as AbortSignal)
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controllers.push(controller)
            controller.enqueue(
              new TextEncoder().encode(
                'id: c2lnbmVk.Y3Vyc29y\nevent: workspace.withheld\ndata: {"workspaceSequence":7}\n\n'
              )
            )
          },
        })
      )
    }) as typeof fetch,
  })
  return { controllers, signals, subscription, urls, visible }
}

test('a stream whose heartbeats stop is replaced from its cursor', async () => {
  jest.useFakeTimers()
  try {
    const { controllers, signals, subscription, urls } = silentStream()
    await settle()
    // Heartbeats keep a quiet stream open.
    for (let beat = 0; beat < 8; beat++) {
      jest.advanceTimersByTime(15_000)
      controllers[0]!.enqueue(new TextEncoder().encode(': heartbeat\n\n'))
      await settle()
    }
    expect(urls).toHaveLength(1)
    jest.advanceTimersByTime(STREAM_SILENCE_MS)
    await settle()
    expect(signals[0]!.aborted).toBe(true)
    jest.advanceTimersByTime(1_000)
    await settle()
    expect(urls).toEqual(['/events', '/events?cursor=c2lnbmVk.Y3Vyc29y'])
    subscription.stop()
    await settle()
    expect(jest.getTimerCount()).toBe(0)
  } finally {
    jest.useRealTimers()
  }
})

test('coming back after a sleep replaces the stream that went silent at once', async () => {
  jest.useFakeTimers()
  try {
    const { subscription, urls, visible } = silentStream()
    await settle()
    // The clock moved on while the computer slept; its timers did not run.
    jest.setSystemTime(Date.now() + 20 * 60_000)
    visible.set(true)
    await settle()
    expect(urls).toHaveLength(2)
    // The new stream is heard: nothing else restarts it.
    visible.set(true)
    await settle()
    expect(urls).toHaveLength(2)
    subscription.stop()
  } finally {
    jest.useRealTimers()
  }
})
