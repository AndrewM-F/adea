// Run in a separate process so these hook seams cannot replace other unit tests' modules.
// Solid 2 applies writes and runs effects on the next flush, so each step flushes first.
import { beforeEach, expect, mock, test } from 'bun:test'
import { createRoot, createSignal, flush } from 'solid-js'
import { isServer } from '@solidjs/web'

type Subscription = { workspaceId: string; stops: number }
const storages: unknown[] = []
const selves: Array<string | undefined> = []
type Diagnose = (diagnostic: { event: string }) => void
const diagnose = new Map<string, Diagnose>()
const subscriptions: Subscription[] = []
mock.module('@adea-ai/state', () => ({ workspaceStore: {} }))
mock.module('@tanstack/solid-query', () => ({
  QueryClient: () => ({}),
  QueryClientProvider: () => undefined,
  useQueryClient: () => ({}),
}))
mock.module('../../src/events', () => ({
  createWorkspaceEventSubscription: (options: {
    workspaceId: string
    onDiagnostic?: Diagnose
    selfUserId?: () => string | undefined
    storage?: unknown
  }) => {
    if (options.onDiagnostic) diagnose.set(options.workspaceId, options.onDiagnostic)
    storages.push(options.storage)
    selves.push(options.selfUserId?.())
    const subscription = { workspaceId: options.workspaceId, stops: 0 }
    subscriptions.push(subscription)
    return { stop: () => subscription.stops++ }
  },
}))

const { useWorkspaceEventStream, workspaceEventStreamStatus } = await import('../../src/provider')
beforeEach(() => {
  expect(isServer).toBe(false)
  subscriptions.length = 0
})

test('device-local startup reads no hosted target or headers and creates no subscription', () => {
  const cleanup = createRoot((dispose) => {
    useWorkspaceEventStream({
      enabled: false,
      workspaceId: () => {
        throw new Error('local workspace must not read the hosted target')
      },
      url: () => {
        throw new Error('local workspace must not build a hosted URL')
      },
      headers: () => {
        throw new Error('local workspace must not read cloud credentials')
      },
    })
    return dispose
  })
  flush()
  try {
    expect(subscriptions).toEqual([])
  } finally {
    cleanup()
    flush()
  }
})

test('browser and hosted callers remain enabled by default and clean up once', () => {
  const cleanup = createRoot((dispose) => {
    useWorkspaceEventStream({ workspaceId: 'hosted', url: '/events' })
    return dispose
  })
  flush()
  try {
    expect(subscriptions).toEqual([{ workspaceId: 'hosted', stops: 0 }])
  } finally {
    cleanup()
    flush()
  }
  expect(subscriptions[0]!.stops).toBe(1)
})

test('local and hosted transitions stop old streams and resume only the current workspace', () => {
  const mounted = createRoot((dispose) => {
    const [enabled, setEnabled] = createSignal(false)
    const [workspaceId, setWorkspaceId] = createSignal('local')
    useWorkspaceEventStream({ enabled, workspaceId, url: () => `/${workspaceId()}/events` })
    return { dispose, setEnabled, setWorkspaceId }
  })
  flush()
  try {
    expect(subscriptions).toEqual([])
    mounted.setWorkspaceId('hosted-one')
    flush()
    mounted.setEnabled(true)
    flush()
    mounted.setEnabled(true)
    flush()
    expect(subscriptions).toEqual([{ workspaceId: 'hosted-one', stops: 0 }])
    mounted.setEnabled(false)
    flush()
    expect(subscriptions[0]!.stops).toBe(1)
    mounted.setWorkspaceId('local-two')
    flush()
    expect(subscriptions).toHaveLength(1)
    mounted.setWorkspaceId('hosted-two')
    flush()
    mounted.setEnabled(true)
    flush()
    expect(subscriptions).toEqual([
      { workspaceId: 'hosted-one', stops: 1 },
      { workspaceId: 'hosted-two', stops: 0 },
    ])
  } finally {
    mounted.dispose()
    flush()
  }
  expect(subscriptions[1]!.stops).toBe(1)
})

test('enabling an unchanged workspace starts a stream and disabling it stops the subscription', () => {
  const mounted = createRoot((dispose) => {
    const [enabled, setEnabled] = createSignal(false)
    useWorkspaceEventStream({ enabled, workspaceId: 'same-workspace', url: '/events' })
    return { dispose, setEnabled }
  })
  flush()
  try {
    mounted.setEnabled(true)
    flush()
    expect(subscriptions).toEqual([{ workspaceId: 'same-workspace', stops: 0 }])
    mounted.setEnabled(false)
    flush()
    expect(subscriptions[0]!.stops).toBe(1)
  } finally {
    mounted.dispose()
    flush()
  }
  expect(subscriptions[0]!.stops).toBe(1)
})

test('a new object for the same workspace keeps the stream, and a restart keeps its cursor store', () => {
  storages.length = 0
  selves.length = 0
  const mounted = createRoot((dispose) => {
    const [active, setActive] = createSignal<{ id: string; name: string }>({ id: 'w1', name: 'A' })
    useWorkspaceEventStream({
      identity: () => 'user-1',
      url: () => `/${active().id}/events`,
      workspaceId: () => active().id,
    })
    return { dispose, setActive }
  })
  flush()
  try {
    // A rename refetch hands the shell a new object with the same id.
    mounted.setActive({ id: 'w1', name: 'B' })
    flush()
    expect(subscriptions).toEqual([{ workspaceId: 'w1', stops: 0 }])
    mounted.setActive({ id: 'w2', name: 'B' })
    flush()
    mounted.setActive({ id: 'w1', name: 'B' })
    flush()
    expect(subscriptions.map(({ workspaceId }) => workspaceId)).toEqual(['w1', 'w2', 'w1'])
    // One in-memory store per client and principal: the returning subscription
    // finds the cursor its predecessor left.
    expect(new Set(storages).size).toBe(1)
    expect(storages[0]).toBeDefined()
    expect(selves).toEqual(['user-1', 'user-1', 'user-1'])
  } finally {
    mounted.dispose()
    flush()
  }
})

test('missing targets do not subscribe even when enabled', () => {
  const cleanup = createRoot((dispose) => {
    useWorkspaceEventStream({ enabled: true, workspaceId: undefined, url: '/events' })
    useWorkspaceEventStream({ enabled: true, workspaceId: 'hosted', url: undefined })
    return dispose
  })
  flush()
  try {
    expect(subscriptions).toEqual([])
  } finally {
    cleanup()
    flush()
  }
})

test('the stream status follows connect and drop, and clears when the stream stops', () => {
  const cleanup = createRoot((dispose) => {
    useWorkspaceEventStream({ workspaceId: 'status', url: '/events' })
    return dispose
  })
  flush()
  const report = diagnose.get('status')!
  try {
    expect(workspaceEventStreamStatus('status')).toBe('connecting')
    // A stream that never connected has not dropped: no reconnecting notice for it.
    report({ event: 'disconnected' })
    flush()
    expect(workspaceEventStreamStatus('status')).toBe('connecting')
    report({ event: 'connected' })
    flush()
    expect(workspaceEventStreamStatus('status')).toBe('live')
    report({ event: 'applied' })
    flush()
    expect(workspaceEventStreamStatus('status')).toBe('live')
    report({ event: 'disconnected' })
    flush()
    expect(workspaceEventStreamStatus('status')).toBe('reconnecting')
    report({ event: 'connected' })
    flush()
    expect(workspaceEventStreamStatus('status')).toBe('live')
  } finally {
    cleanup()
    flush()
  }
  // A stopped stream has no status, and its abort's late "disconnected" does not revive one.
  expect(workspaceEventStreamStatus('status')).toBeUndefined()
  report({ event: 'disconnected' })
  flush()
  expect(workspaceEventStreamStatus('status')).toBeUndefined()
  expect(workspaceEventStreamStatus(undefined)).toBeUndefined()
})
