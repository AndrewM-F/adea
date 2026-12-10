// Row 2 of the 2026-11-27 Mac cert: the inline Child jobs block showed `researcher · dispatched`
// while the control plane listed the child running (revision 3), and kept `running` after the
// child completed, because the reads stopped once the lead itself ended or was stopped.
import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { LeadChildJobs } = await import('../../src/lead-child-jobs')
const { useLeadChildren } = await import('../../src/lead-children')
type LeadChildJobsPort = import('../../src/lead-child-jobs-state').LeadChildJobsPort

const realSetInterval = globalThis.setInterval
const realClearInterval = globalThis.clearInterval
let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.innerHTML = ''
  globalThis.setInterval = realSetInterval
  globalThis.clearInterval = realClearInterval
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const settle = () => new Promise((resolve) => setTimeout(resolve, 10))

const child = (state: string, revision: number) => ({
  delegationId: 'dlg_01J0B3D2760E41B08497EC91A2',
  childExecutionId: 'exe_01J0B3D2760E41B08497EC91A2',
  runtimeSessionId: 'ses_2Y8T',
  role: 'researcher',
  state,
  awaitingInput: false,
  stopRequested: false,
  acceptedAt: '2026-11-27T20:13:14.781Z',
  updatedAt: '2026-11-27T20:13:14.878Z',
  revision,
})
const page = (leadState: string, children: unknown[]) => ({
  leadTurn: { state: leadState },
  childObservations: {
    availability: 'available',
    children,
    totalChildren: children.length,
    complete: true,
  },
})

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

/** Captures the poll timers, so a test runs each tick by hand and sees which are still armed. */
function fakeIntervals() {
  const timers = new Map<number, () => void>()
  let next = 1
  globalThis.setInterval = ((callback: () => void) => {
    const id = next++
    timers.set(id, callback)
    return id
  }) as unknown as typeof setInterval
  globalThis.clearInterval = ((id: number) => {
    timers.delete(id)
  }) as unknown as typeof clearInterval
  return {
    armed: () => timers.size,
    tick: () => {
      // A tick can arm or clear a timer; only those armed before it run.
      const armed = Array.from(timers.values())
      for (const callback of armed) callback()
    },
  }
}

const badges = () =>
  [...document.querySelectorAll('[aria-label="Child jobs of this lead turn"] li')].map(
    (row) => row.textContent ?? ''
  )

test('a newer revision is kept though the read that carried it answered after an older one', async () => {
  // The read asked first answered last, with the child running (revision 3); the read asked after
  // it answered first, still listing it dispatched (revision 2). The block kept `dispatched`.
  const first = deferred<unknown>()
  const second = deferred<unknown>()
  let call = 0
  const client = {
    cancelLeadTurnChild: async () => ({}),
    getLeadTurnChildren: () => (call++ === 0 ? first.promise : second.promise),
  } as unknown as LeadChildJobsPort
  fakeIntervals()
  dispose = render(
    () => <LeadChildJobs client={client} workspaceId="w" intentId="i-revision" live />,
    document.body
  )
  // The mount's read is on its way; the refresh is a later ask, so it gets a read of its own.
  await settle()
  document.querySelector<HTMLButtonElement>('button[aria-label="Refresh jobs"]')!.click()
  second.resolve(page('running', [child('dispatched', 2)]))
  await settle()
  expect(badges()[0]).toContain('dispatched')
  first.resolve(page('running', [child('running', 3)]))
  await settle()
  expect(badges()[0]).toContain('running')
  expect(badges()[0]).not.toContain('dispatched')
})

test('a poll moves the row from dispatched to running', async () => {
  let current = child('dispatched', 2)
  const client = {
    cancelLeadTurnChild: async () => ({}),
    getLeadTurnChildren: async () => page('running', [current]),
  } as unknown as LeadChildJobsPort
  const timers = fakeIntervals()
  dispose = render(
    () => <LeadChildJobs client={client} workspaceId="w" intentId="i-poll" live />,
    document.body
  )
  await settle()
  expect(badges()[0]).toContain('dispatched')
  current = child('running', 3)
  timers.tick()
  await settle()
  expect(badges()[0]).toContain('running')
})

test('after the lead ends, the block reads until its running child has ended', async () => {
  // The lead was stopped (or completed) while its child kept running; the child completed later.
  let current = child('running', 3)
  let reads = 0
  const client = {
    cancelLeadTurnChild: async () => ({}),
    getLeadTurnChildren: async () => {
      reads += 1
      return page('cancelled', [current])
    },
  } as unknown as LeadChildJobsPort
  const timers = fakeIntervals()
  dispose = render(
    () => <LeadChildJobs client={client} workspaceId="w" intentId="i-ended" live={false} />,
    document.body
  )
  await settle()
  expect(badges()[0]).toContain('running')
  // The child has not ended: the jobs are still read though the lead has.
  expect(timers.armed()).toBe(1)
  timers.tick()
  await settle()
  expect(reads).toBe(2)
  current = child('completed', 4)
  timers.tick()
  await settle()
  expect(badges()[0]).toContain('completed')
  // Every child has ended: the reads stop.
  expect(timers.armed()).toBe(0)
})

test('the Threads panel reads the same way, and shows what the inline block read', async () => {
  let current = child('running', 3)
  let reads = 0
  const client = {
    cancelLeadTurnChild: async () => ({}),
    getLeadTurnChildren: async () => {
      reads += 1
      return page('cancelled', [current])
    },
  } as unknown as LeadChildJobsPort
  const timers = fakeIntervals()
  let hook: ReturnType<typeof useLeadChildren> | undefined
  dispose = render(
    () => (
      <>
        <LeadChildJobs client={client} workspaceId="w" intentId="i-threads" live={false} />
        {(() => {
          hook = useLeadChildren({
            client,
            workspaceId: () => 'w',
            intentId: () => 'i-threads',
            live: () => false,
          })
          return null
        })()}
      </>
    ),
    document.body
  )
  await settle()
  expect(hook!.read()).toMatchObject({ children: [{ state: 'running' }] })
  // Both follow the running child after the lead ended.
  expect(timers.armed()).toBe(2)
  current = child('completed', 4)
  timers.tick()
  await settle()
  expect(reads).toBeGreaterThanOrEqual(3)
  expect(hook!.read()).toMatchObject({ children: [{ state: 'completed' }] })
  expect(badges()[0]).toContain('completed')
  expect(timers.armed()).toBe(0)
})
