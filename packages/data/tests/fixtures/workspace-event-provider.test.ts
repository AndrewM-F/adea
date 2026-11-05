// Run in a separate process so these hook seams cannot replace other unit tests' modules.
import { beforeEach, expect, mock, test } from 'bun:test'
import { createRoot, createSignal } from 'solid-js'
import { isServer } from 'solid-js/web'

type Subscription = { workspaceId: string; stops: number }
const subscriptions: Subscription[] = []
mock.module('@adea-ai/state', () => ({ workspaceStore: {} }))
mock.module('@tanstack/solid-query', () => ({
  QueryClient: () => ({}),
  QueryClientProvider: () => undefined,
  useQueryClient: () => ({}),
}))
mock.module('../../src/events', () => ({
  createWorkspaceEventSubscription: (options: { workspaceId: string }) => {
    const subscription = { workspaceId: options.workspaceId, stops: 0 }
    subscriptions.push(subscription)
    return { stop: () => subscription.stops++ }
  },
}))

const { useWorkspaceEventStream } = await import('../../src/provider')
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
  try {
    expect(subscriptions).toEqual([])
  } finally {
    cleanup()
  }
})

test('browser and hosted callers remain enabled by default and clean up once', () => {
  const cleanup = createRoot((dispose) => {
    useWorkspaceEventStream({ workspaceId: 'hosted', url: '/events' })
    return dispose
  })
  try {
    expect(subscriptions).toEqual([{ workspaceId: 'hosted', stops: 0 }])
  } finally {
    cleanup()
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
  try {
    expect(subscriptions).toEqual([])
    mounted.setWorkspaceId('hosted-one')
    mounted.setEnabled(true)
    mounted.setEnabled(true)
    expect(subscriptions).toEqual([{ workspaceId: 'hosted-one', stops: 0 }])
    mounted.setEnabled(false)
    expect(subscriptions[0]!.stops).toBe(1)
    mounted.setWorkspaceId('local-two')
    expect(subscriptions).toHaveLength(1)
    mounted.setWorkspaceId('hosted-two')
    mounted.setEnabled(true)
    expect(subscriptions).toEqual([
      { workspaceId: 'hosted-one', stops: 1 },
      { workspaceId: 'hosted-two', stops: 0 },
    ])
  } finally {
    mounted.dispose()
  }
  expect(subscriptions[1]!.stops).toBe(1)
})

test('enabling an unchanged workspace starts a stream and disabling it stops the subscription', () => {
  const mounted = createRoot((dispose) => {
    const [enabled, setEnabled] = createSignal(false)
    useWorkspaceEventStream({ enabled, workspaceId: 'same-workspace', url: '/events' })
    return { dispose, setEnabled }
  })
  try {
    mounted.setEnabled(true)
    expect(subscriptions).toEqual([{ workspaceId: 'same-workspace', stops: 0 }])
    mounted.setEnabled(false)
    expect(subscriptions[0]!.stops).toBe(1)
  } finally {
    mounted.dispose()
  }
  expect(subscriptions[0]!.stops).toBe(1)
})

test('missing targets do not subscribe even when enabled', () => {
  const cleanup = createRoot((dispose) => {
    useWorkspaceEventStream({ enabled: true, workspaceId: undefined, url: '/events' })
    useWorkspaceEventStream({ enabled: true, workspaceId: 'hosted', url: undefined })
    return dispose
  })
  try {
    expect(subscriptions).toEqual([])
  } finally {
    cleanup()
  }
})
