// Lead turn controls poll every 5 s while visible and attended. The poll is the shared
// `visibleInterval`: it stops while the window is hidden or the page is idle, catches up once when
// attention returns, and removes its timer and listener on unmount or when polling stops.
import { afterAll, afterEach, expect, jest, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { flush } = await import('solid-js')
const { LeadTurnControls } = await import('../../src/lead-turn-controls')
const { ViewActiveProvider } = await import('../../src/view-active')

let dispose: (() => void) | undefined
let restoreVisibility: (() => void) | undefined
let restoreTimers: (() => void) | undefined
afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.innerHTML = ''
  restoreVisibility?.()
  restoreVisibility = undefined
  restoreTimers?.()
  restoreTimers = undefined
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

function createTurnClient() {
  let reads = 0
  const turn = {
    schemaVersion: 'adea-lead-turn/v1',
    intentId: 'intent-poll',
    messageId: 'message-poll',
    state: 'unknown',
    availability: 'available',
    executionId: `exe_${'0'.repeat(26)}`,
    attemptId: `att_${'0'.repeat(26)}`,
    selectionRef: `msel_${'a'.repeat(32)}`,
    selectionRevision: 1,
  }
  const funding = {
    schemaVersion: 'model-funding-display/v1',
    workspaceId: 'w-poll',
    executionId: turn.executionId,
    attemptId: turn.attemptId,
    selectionRef: turn.selectionRef,
    selectionRevision: 1,
    state: 'ready',
    provider: 'provider',
    providerModel: 'model-one',
    accountRef: 'account',
    authKind: 'api_key',
    fundingSource: 'byo_api',
    fundingOwner: {
      ownerRef: 'payer',
      kind: 'provider_account',
      displayName: 'Payer',
      revision: 1,
    },
    authorityRevision: 1,
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  }
  const client = {
    getChannelLeadTurn: async () => ({ leadTurn: turn }),
    getLeadTurnStatus: async () => {
      reads += 1
      return { leadTurn: turn }
    },
    getLeadTurnProgress: async () => ({ leadTurn: turn, events: [], nextSequence: 0 }),
    getModelSelectionFunding: async () => ({ funding }),
    getLeadTurnChildren: async () => ({ leadTurn: turn, childObservations: null }),
    leadTurnEvents: () => undefined,
    localAgentPort: () => undefined,
    hasLocalAgent: () => false,
  }
  return { client: client as never, reads: () => reads }
}

function mountTurn(turn: ReturnType<typeof createTurnClient>) {
  dispose = render(
    () => (
      <ViewActiveProvider value={() => true}>
        <LeadTurnControls
          client={turn.client}
          workspaceId="w-poll"
          channelId="c-poll"
          audienceEpoch={0}
          onTimelineChange={() => undefined}
        />
      </ViewActiveProvider>
    ),
    document.body
  )
}

test('hidden lead turn controls create no poll timer or refresh, and resume when shown', async () => {
  jest.useFakeTimers()
  // Earlier than any real input timestamp, so the page is attended whenever it is visible.
  jest.setSystemTime(0)
  const visibility = setVisibility('hidden')
  const turn = createTurnClient()
  const intervals = countIntervals()
  mountTurn(turn)
  await settle()
  const turnReads = turn.reads()
  expect(turnReads).toBe(1)
  expect(intervals.createdFor(5_000)).toBe(0)
  expect(intervals.liveFor(5_000)).toBe(0)

  await advance(60_000)
  expect(intervals.wakesFor(5_000)).toBe(0)
  expect(intervals.createdFor(5_000)).toBe(0)
  expect(turn.reads()).toBe(turnReads)

  visibility.set('visible')
  await settle()
  expect(turn.reads()).toBe(turnReads + 1)
  expect(intervals.liveFor(5_000)).toBe(1)
  expect(intervals.createdFor(5_000)).toBe(1)

  await advance(15_000)
  expect(turn.reads()).toBe(turnReads + 4)
  expect(intervals.wakesFor(5_000)).toBe(3)
})

test('unmounting lead turn controls clears the poll timer and visibility listener', async () => {
  jest.useFakeTimers()
  jest.setSystemTime(0)
  const visibility = setVisibility('visible')
  const turn = createTurnClient()
  const intervals = countIntervals()
  mountTurn(turn)
  await settle()
  await advance(5_000)
  expect(intervals.liveFor(5_000)).toBe(1)
  expect(intervals.wakesFor(5_000)).toBe(1)

  dispose?.()
  dispose = undefined
  expect(intervals.liveFor(5_000)).toBe(0)
  const turnReads = turn.reads()
  const wakes = intervals.wakesFor(5_000)
  await advance(20_000)
  visibility.set('hidden')
  visibility.set('visible')
  await settle()
  expect(intervals.liveFor(5_000)).toBe(0)
  expect(intervals.wakesFor(5_000)).toBe(wakes)
  expect(turn.reads()).toBe(turnReads)
})

test('idle lead turn controls clear their timer, keep quiet, and catch up when attended again', async () => {
  jest.useFakeTimers()
  // Earlier than any real input timestamp, so the page starts attended.
  jest.setSystemTime(0)
  setVisibility('visible')
  const turn = createTurnClient()
  const intervals = countIntervals()
  mountTurn(turn)
  await settle()
  expect(intervals.liveFor(5_000)).toBe(1)

  // Ten minutes without input has passed: notify attention as the idle timer does.
  jest.setSystemTime(Date.UTC(9999, 0, 1))
  document.dispatchEvent(new Event('visibilitychange'))
  await settle()
  expect(intervals.liveFor(5_000)).toBe(0)
  const turnReads = turn.reads()
  intervals.resetWakes()

  await advance(60_000)
  expect(intervals.wakesFor(5_000)).toBe(0)
  expect(turn.reads()).toBe(turnReads)

  // Attended again: the next attention notification reads once and reschedules the poll.
  jest.setSystemTime(0)
  document.dispatchEvent(new Event('visibilitychange'))
  await settle()
  expect(turn.reads()).toBe(turnReads + 1)
  expect(intervals.liveFor(5_000)).toBe(1)
  await advance(10_000)
  expect(turn.reads()).toBe(turnReads + 3)
  expect(intervals.wakesFor(5_000)).toBe(2)
})
