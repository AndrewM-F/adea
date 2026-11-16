import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('solid-js/web')
const { createSignal } = await import('solid-js')
const { LeadChildJobs } = await import('../../src/lead-child-jobs')
const { ViewActiveProvider } = await import('../../src/view-active')
type LeadChildJobsPort = import('../../src/lead-child-jobs-state').LeadChildJobsPort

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
