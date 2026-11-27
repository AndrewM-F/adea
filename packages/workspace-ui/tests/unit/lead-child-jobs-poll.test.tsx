import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { createSignal } = await import('solid-js')
const { LeadChildJobs, leadChildJobsObserved, LEAD_CHILD_JOBS_HIDDEN_TICKS } =
  await import('../../src/lead-child-jobs')
const { ViewActiveProvider } = await import('../../src/view-active')
type LeadChildJobsPort = import('../../src/lead-child-jobs-state').LeadChildJobsPort
type RuntimeEvent = import('@adea-ai/types/dev-runtime-wire').RuntimeEvent

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.innerHTML = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const settle = () => new Promise((resolve) => setTimeout(resolve, 10))

test('a live child job list re-reads only while its view is shown', async () => {
  let reads = 0
  const client = {
    cancelLeadTurnChild: async () => ({}),
    getLeadTurnChildren: async () => {
      reads += 1
      return { childObservations: { availability: 'unavailable', reasonCode: 'NOT_DISPATCHED' } }
    },
  } as unknown as LeadChildJobsPort
  const [active, setActive] = createSignal(false)
  const intervals: Array<() => void> = []
  const realSetInterval = globalThis.setInterval
  globalThis.setInterval = ((callback: () => void) => {
    intervals.push(callback)
    return 0
  }) as unknown as typeof setInterval
  try {
    dispose = render(
      () => (
        <ViewActiveProvider value={active}>
          <LeadChildJobs client={client} workspaceId="workspace-1" intentId="intent-1" live />
        </ViewActiveProvider>
      ),
      document.body
    )
  } finally {
    globalThis.setInterval = realSetInterval
  }
  await settle()
  expect(reads).toBe(1)
  // Another view is on screen: the poll skips its ticks.
  for (const poll of intervals) poll()
  await settle()
  expect(reads).toBe(1)
  // Shown again: one catch-up read, then the poll runs as before.
  setActive(true)
  await settle()
  expect(reads).toBe(2)
  for (const poll of intervals) poll()
  await settle()
  expect(reads).toBe(3)
})

test('a live child job list in a hidden window still re-reads, every third tick', async () => {
  // The 2026-11-27 Mac cert (#4, row 1d): with the window hidden or covered, the poll skipped every
  // tick, and the lead emits nothing while it waits on a child, so a child that ran for two minutes
  // was never listed as running.
  let reads = 0
  const client = {
    cancelLeadTurnChild: async () => ({}),
    getLeadTurnChildren: async () => {
      reads += 1
      return { childObservations: { availability: 'unavailable', reasonCode: 'NOT_DISPATCHED' } }
    },
  } as unknown as LeadChildJobsPort
  const visibility = Object.getOwnPropertyDescriptor(Document.prototype, 'visibilityState')
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' })
  const intervals: Array<() => void> = []
  const realSetInterval = globalThis.setInterval
  globalThis.setInterval = ((callback: () => void) => {
    intervals.push(callback)
    return 0
  }) as unknown as typeof setInterval
  try {
    dispose = render(
      () => (
        <ViewActiveProvider value={() => true}>
          <LeadChildJobs client={client} workspaceId="workspace-1" intentId="intent-1" live />
        </ViewActiveProvider>
      ),
      document.body
    )
    await settle()
    expect(reads).toBe(1)
    for (let tick = 1; tick < LEAD_CHILD_JOBS_HIDDEN_TICKS; tick += 1) {
      for (const poll of intervals) poll()
      await settle()
    }
    expect(reads).toBe(1)
    for (const poll of intervals) poll()
    await settle()
    expect(reads).toBe(2)
  } finally {
    globalThis.setInterval = realSetInterval
    delete (document as { visibilityState?: unknown }).visibilityState
    if (visibility) Object.defineProperty(Document.prototype, 'visibilityState', visibility)
  }
})

const event = (kind: string) => ({ kind, payload: {} }) as unknown as RuntimeEvent

test('the inline block reads again when the lead observes a child, though its progress stays put', async () => {
  const before = [event('tool.started')]
  const started = [...before, event('subagent.observed')]
  // The lead waits on its child: its state and progress cursor do not move.
  expect(leadChildJobsObserved('running', 4, started)).not.toBe(
    leadChildJobsObserved('running', 4, before)
  )
  expect(leadChildJobsObserved('running', 4, [...started, event('text.delta')])).toBe(
    leadChildJobsObserved('running', 4, started)
  )
  let reads = 0
  const client = {
    cancelLeadTurnChild: async () => ({}),
    getLeadTurnChildren: async () => {
      reads += 1
      return { childObservations: { availability: 'unavailable', reasonCode: 'NOT_DISPATCHED' } }
    },
  } as unknown as LeadChildJobsPort
  const [events, setEvents] = createSignal<readonly RuntimeEvent[]>(before)
  const realSetInterval = globalThis.setInterval
  // No poll tick ever runs here: only the observation can bring the child in.
  globalThis.setInterval = (() => 0) as unknown as typeof setInterval
  try {
    dispose = render(
      () => (
        <ViewActiveProvider value={() => true}>
          <LeadChildJobs
            client={client}
            workspaceId="workspace-1"
            intentId="intent-1"
            live
            observed={leadChildJobsObserved('running', 4, events())}
          />
        </ViewActiveProvider>
      ),
      document.body
    )
  } finally {
    globalThis.setInterval = realSetInterval
  }
  await settle()
  expect(reads).toBe(1)
  setEvents(started)
  await settle()
  expect(reads).toBe(2)
})
