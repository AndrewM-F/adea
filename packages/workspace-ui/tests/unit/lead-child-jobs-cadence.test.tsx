// Re-run of row 2 of the 2026-11-27 Mac cert (main 1f2256cc9): the control plane had the child
// running at 21:50:48.42, the first turns.children read showed it dispatched, the next read came
// 14 s later and reads ran every ~30 s after that. The lead's view updates every few seconds while
// it runs (its status and progress are re-read), and each update restarted the 5 s child poll
// before it fired. A live lead's child jobs are read every 5 s on the clock, in a hidden window
// too, and the reads stop once the lead and every child have ended.
import { afterAll, afterEach, expect, jest, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { createSignal } = await import('solid-js')
const { LeadChildJobs } = await import('../../src/lead-child-jobs')
const { useLeadChildren } = await import('../../src/lead-children')
const { ViewActiveProvider } = await import('../../src/view-active')
type LeadChildJobsPort = import('../../src/lead-child-jobs-state').LeadChildJobsPort

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.innerHTML = ''
  jest.useRealTimers()
  delete (document as { visibilityState?: unknown }).visibilityState
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const child = (state: string, revision: number) => ({
  delegationId: 'dlg_cadence',
  childExecutionId: 'exe_cadence',
  runtimeSessionId: 'ses_cadence',
  role: 'researcher',
  state,
  awaitingInput: false,
  stopRequested: false,
  acceptedAt: '2026-11-27T21:50:48.000Z',
  updatedAt: '2026-11-27T21:50:48.420Z',
  revision,
})

/** The control plane, on the fake clock: each read is recorded at the time it was asked. */
function controlPlane(children: () => unknown[]) {
  const start = Date.now()
  const reads: number[] = []
  const client = {
    cancelLeadTurnChild: async () => ({}),
    getLeadTurnChildren: async () => {
      reads.push(Date.now() - start)
      const list = children()
      return {
        leadTurn: { state: 'running' },
        childObservations: {
          availability: 'available',
          children: list,
          totalChildren: list.length,
          complete: true,
        },
      }
    },
  } as unknown as LeadChildJobsPort
  return { client, reads, at: () => Date.now() - start }
}

/**
 * The lead turn as its controls hold it. Its status is re-read every couple of seconds while it
 * runs, each read a new object in the same state, as the turn controls' own refresh does.
 */
function leadView() {
  const [view, setView] = createSignal({ state: 'running' })
  return {
    live: () => ['starting', 'running', 'awaiting_input', 'cancelling'].includes(view().state),
    reread: () => setView({ state: view().state }),
    end: () => setView({ state: 'cancelled' }),
  }
}

/** Moves the fake clock a second at a time, re-reading the lead every 2 s, and lets reads land. */
async function advance(ms: number, lead: ReturnType<typeof leadView>) {
  for (let elapsed = 0; elapsed < ms; elapsed += 1_000) {
    jest.advanceTimersByTime(1_000)
    if ((Date.now() / 1_000) % 2 === 0) lead.reread()
    for (let turn = 0; turn < 5; turn += 1) await Promise.resolve()
  }
}

const badge = () =>
  document.querySelector('[aria-label="Child jobs of this lead turn"] li')?.textContent ?? ''

const hideWindow = () =>
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' })

for (const hidden of [false, true])
  test(`the inline block reads every 5 s while the lead runs (${hidden ? 'hidden' : 'shown'} window)`, async () => {
    jest.useFakeTimers()
    jest.setSystemTime(0)
    if (hidden) hideWindow()
    let state = 'dispatched'
    const cp = controlPlane(() => [child(state, state === 'dispatched' ? 2 : 3)])
    const lead = leadView()
    dispose = render(
      () => (
        <ViewActiveProvider value={() => true}>
          <LeadChildJobs
            client={cp.client}
            workspaceId="w"
            intentId={`i-cadence-inline-${hidden}`}
            live={lead.live()}
            observed="running:4:1"
          />
        </ViewActiveProvider>
      ),
      document.body
    )
    await advance(1_000, lead)
    expect(badge()).toContain('dispatched')
    // The control plane marks the child running just after the first read answered.
    state = 'running'
    const running = cp.at()
    await advance(5_000, lead)
    expect(badge()).toContain('running')
    expect(cp.reads.find((at) => at >= running)! - running).toBeLessThanOrEqual(5_000)
    await advance(24_000, lead)
    expect(cp.reads).toEqual([0, 5_000, 10_000, 15_000, 20_000, 25_000, 30_000])
  })

test('the Threads panel reads every 5 s while the lead runs, and stops once all have ended', async () => {
  jest.useFakeTimers()
  jest.setSystemTime(0)
  let state = 'running'
  const cp = controlPlane(() => [child(state, state === 'running' ? 3 : 4)])
  const lead = leadView()
  let hook: ReturnType<typeof useLeadChildren> | undefined
  dispose = render(() => {
    hook = useLeadChildren({
      client: cp.client,
      workspaceId: () => 'w',
      intentId: () => 'i-cadence-threads',
      live: lead.live,
    })
    return null
  }, document.body)
  await advance(20_000, lead)
  expect(cp.reads).toEqual([0, 5_000, 10_000, 15_000, 20_000])
  // The lead is stopped; its child keeps running, and its jobs are still read every 5 s.
  lead.end()
  await advance(10_000, lead)
  expect(cp.reads.filter((at) => at > 20_000).length).toBeGreaterThanOrEqual(2)
  state = 'completed'
  await advance(5_000, lead)
  expect(hook!.read()).toMatchObject({ children: [{ state: 'completed' }] })
  const settled = cp.reads.length
  await advance(60_000, lead)
  expect(cp.reads.length - settled).toBeLessThanOrEqual(1)
})
