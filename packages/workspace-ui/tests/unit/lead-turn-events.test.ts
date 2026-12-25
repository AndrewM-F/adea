import { expect, jest, spyOn, test } from 'bun:test'
import type { RuntimeEvent } from '@adea-ai/types/dev-runtime-wire'
// `applyWrites` is Solid's flush: a changed dispatch reaches the reader on the next flush.
import { createRoot, createSignal, flush as applyWrites } from 'solid-js'

import {
  eventsBesideApprovals,
  LEAD_TURN_EVENTS_EMPTY_INTERVAL_MS,
  LEAD_TURN_EVENTS_HIDDEN_INTERVAL_MS,
  LEAD_TURN_EVENTS_MIN_INTERVAL_MS,
  LEAD_TURN_EVENTS_WAIT_MS,
  useLeadTurnEvents,
  type LeadTurnEventsPageLike,
  type LeadTurnEventsSource,
} from '../../src/lead-turn-events'

const event = (seq: number, dispatchId = 'dsp_1') =>
  ({
    schemaVersion: 1,
    eventId: `${dispatchId}-${seq}`,
    runtimeSessionId: `pi-lead:${dispatchId}`,
    generation: 1,
    seq: String(seq),
    occurredAt: '2026-10-31T10:00:00.000Z',
    receivedAt: '2026-10-31T10:00:00.000Z',
    source: 'native',
    sourceEventId: `s${seq}`,
    confidence: 'authoritative',
    classification: 'workspace_private',
    kind: 'turn.assistant_delta',
    payload: { messageId: 'm1', deltaIndex: seq - 1, text: `${seq}` },
  }) satisfies RuntimeEvent

type Reply = LeadTurnEventsPageLike | Error

/** A source that answers each read with the next scripted reply, then waits forever. */
function scripted(replies: Reply[]) {
  const reads: number[][] = []
  const source: LeadTurnEventsSource = {
    events: (afterSeq, waitMs) => {
      reads.push([afterSeq, waitMs])
      const reply = replies.shift()
      if (!reply) return new Promise(() => {})
      return reply instanceof Error ? Promise.reject(reply) : Promise.resolve(reply)
    },
  }
  return { source, reads }
}

/** Timers run on the next microtask; their delays are recorded. */
function timers() {
  const delays: number[] = []
  let cancelled = 0
  const schedule = (run: () => void, ms: number) => {
    delays.push(ms)
    let live = true
    queueMicrotask(() => live && run())
    return () => {
      live = false
      cancelled += 1
    }
  }
  return { delays, schedule, cancelled: () => cancelled }
}

const flush = async () => {
  for (let index = 0; index < 20; index += 1) await Promise.resolve()
}

const seqs = (events: readonly RuntimeEvent[]) => events.map((item) => Number(item.seq))
const page = (events: RuntimeEvent[], nextSeq: number, complete = false) => ({
  events,
  nextSeq,
  complete,
})

test('events arrive ordered and de-duplicated by seq, and reading stops on complete', async () => {
  const { source, reads } = scripted([
    page([event(2), event(1)], 2),
    page([event(2), event(3)], 3),
    page([event(4)], 4, true),
    page([event(5)], 5),
  ])
  const clock = timers()
  const hook = createRoot((dispose) => ({
    dispose,
    ...useLeadTurnEvents({ source, dispatchId: 'dsp_1', schedule: clock.schedule }),
  }))
  expect(hook.state()).toBe('loading')
  await flush()
  expect(seqs(hook.events())).toEqual([1, 2, 3, 4])
  expect(hook.state()).toBe('complete')
  // Each read long-polls from the last seq received; nothing is read after complete.
  expect(reads).toEqual([
    [0, LEAD_TURN_EVENTS_WAIT_MS],
    [2, LEAD_TURN_EVENTS_WAIT_MS],
    [3, LEAD_TURN_EVENTS_WAIT_MS],
  ])
  hook.dispose()
})

test('a failed read backs off, keeps the events already received, and resumes from the last seq', async () => {
  const { source, reads } = scripted([
    page([event(1)], 1),
    new Error('relay down'),
    new Error('relay down'),
    page([event(2)], 2),
  ])
  const clock = timers()
  const hook = createRoot((dispose) => ({
    dispose,
    ...useLeadTurnEvents({
      source,
      dispatchId: () => 'dsp_1',
      schedule: clock.schedule,
      now: () => 0,
    }),
  }))
  await flush()
  expect(seqs(hook.events())).toEqual([1, 2])
  expect(hook.state()).toBe('live')
  expect(reads.map(([afterSeq]) => afterSeq)).toEqual([0, 1, 1, 1, 2])
  // A page answered at once re-polls after the minimum interval, a failure after a growing delay.
  expect(clock.delays).toEqual([
    LEAD_TURN_EVENTS_MIN_INTERVAL_MS,
    1000,
    2000,
    LEAD_TURN_EVENTS_MIN_INTERVAL_MS,
  ])
  hook.dispose()
})

test('the state is unavailable while a read fails, with the events kept', async () => {
  const { source } = scripted([page([event(1)], 1), new Error('relay down')])
  const delays: number[] = []
  const hook = createRoot((dispose) => ({
    dispose,
    ...useLeadTurnEvents({
      source,
      dispatchId: 'dsp_1',
      now: () => 0,
      // The backoff timer never fires here.
      schedule: (run, ms) => {
        delays.push(ms)
        if (ms === LEAD_TURN_EVENTS_MIN_INTERVAL_MS) queueMicrotask(run)
        return () => {}
      },
    }),
  }))
  await flush()
  expect(hook.state()).toBe('unavailable')
  expect(seqs(hook.events())).toEqual([1])
  expect(delays).toEqual([LEAD_TURN_EVENTS_MIN_INTERVAL_MS, 1000])
  hook.dispose()
})

test('a dispatch change resets the events, and dispose stops reading', async () => {
  const first = scripted([page([event(1)], 1), page([event(2)], 2)])
  const second = scripted([page([event(1, 'dsp_2')], 1)])
  const clock = timers()
  const hook = createRoot((dispose) => {
    const [dispatchId, setDispatchId] = createSignal<string | undefined>('dsp_1')
    const source = () => (dispatchId() === 'dsp_2' ? second.source : first.source)
    return {
      dispose,
      setDispatchId,
      ...useLeadTurnEvents({ source, dispatchId, schedule: clock.schedule }),
    }
  })
  await flush()
  expect(hook.events().map((item) => item.eventId)).toEqual(['dsp_1-1', 'dsp_1-2'])
  hook.setDispatchId('dsp_2')
  applyWrites()
  expect(hook.events()).toEqual([])
  expect(hook.state()).toBe('loading')
  await flush()
  expect(hook.events().map((item) => item.eventId)).toEqual(['dsp_2-1'])
  expect(second.reads.map(([afterSeq]) => afterSeq)).toEqual([0, 1])
  // The first dispatch's pending read was left; nothing more was read from it.
  expect(first.reads.map(([afterSeq]) => afterSeq)).toEqual([0, 1, 2])

  hook.setDispatchId(undefined)

  applyWrites()
  expect(hook.state()).toBe('unavailable')
  expect(hook.events()).toEqual([])

  // A late answer after dispose changes nothing.
  let answer!: (value: LeadTurnEventsPageLike) => void
  const late = createRoot((dispose) => ({
    dispose,
    ...useLeadTurnEvents({
      source: { events: () => new Promise((resolve) => (answer = resolve)) },
      dispatchId: 'dsp_3',
      schedule: clock.schedule,
    }),
  }))
  // The read starts on the flush; it is in flight when the hook is disposed.
  applyWrites()
  late.dispose()
  answer(page([event(1, 'dsp_3')], 1, true))
  await flush()
  expect(late.events()).toEqual([])
  expect(late.state()).toBe('loading')
  hook.dispose()
})

test('an empty page answered at once waits out the interval; a held one reads again at once; a page answered at once waits the minimum interval', async () => {
  let clockMs = 0
  const answeredAfter = [0, 300, LEAD_TURN_EVENTS_WAIT_MS, 0]
  const replies: LeadTurnEventsPageLike[] = [
    page([], 0),
    page([], 0),
    page([], 0),
    page([event(1)], 1),
  ]
  const source: LeadTurnEventsSource = {
    events: () => {
      const reply = replies.shift()
      if (!reply) return new Promise(() => {})
      clockMs += answeredAfter.shift() ?? 0
      return Promise.resolve(reply)
    },
  }
  const clock = timers()
  const hook = createRoot((dispose) => ({
    dispose,
    ...useLeadTurnEvents({
      source,
      dispatchId: 'dsp_1',
      schedule: clock.schedule,
      now: () => clockMs,
    }),
  }))
  await flush()
  expect(seqs(hook.events())).toEqual([1])
  expect(clock.delays).toEqual([
    LEAD_TURN_EVENTS_EMPTY_INTERVAL_MS,
    LEAD_TURN_EVENTS_EMPTY_INTERVAL_MS - 300,
    0,
    LEAD_TURN_EVENTS_MIN_INTERVAL_MS,
  ])
  hook.dispose()
})

test('pages that land before, between and over the events held merge in order, each seq once', async () => {
  const late = { ...event(6), eventId: 'dsp_1-6-again' }
  const { source } = scripted([
    page([event(5), event(6)], 6),
    // Lands entirely before the events held.
    page([event(3), event(1)], 6),
    // Overlaps what is held, interleaves with it, repeats a seq within the page, and runs past it.
    page([late, event(2), event(4), event(7), event(3), event(2)], 7),
    page([event(8)], 8, true),
  ])
  const clock = timers()
  const hook = createRoot((dispose) => ({
    dispose,
    ...useLeadTurnEvents({ source, dispatchId: 'dsp_1', schedule: clock.schedule }),
  }))
  await flush()
  expect(seqs(hook.events())).toEqual([1, 2, 3, 4, 5, 6, 7, 8])
  // The first event received for a seq is the one kept.
  expect(hook.events()[5]!.eventId).toBe('dsp_1-6')
  expect(hook.state()).toBe('complete')
  hook.dispose()
})

test('a long turn read in order is appended page by page, never sorted again as a whole', async () => {
  const pages = 400
  const perPage = 5
  const replies = Array.from({ length: pages }, (_page, index) =>
    page(
      Array.from({ length: perPage }, (_event, offset) => event(index * perPage + offset + 1)),
      (index + 1) * perPage,
      index === pages - 1
    )
  )
  const { source } = scripted(replies)
  const clock = timers()
  const sorted: number[] = []
  const originalToSorted = Array.prototype.toSorted
  const toSorted = spyOn(Array.prototype, 'toSorted').mockImplementation(function (
    this: unknown[],
    compare?: (a: unknown, b: unknown) => number
  ) {
    sorted.push(this.length)
    return originalToSorted.call(this, compare)
  })
  const sort = spyOn(Array.prototype, 'sort')
  try {
    const hook = createRoot((dispose) => ({
      dispose,
      ...useLeadTurnEvents({ source, dispatchId: 'dsp_1', schedule: clock.schedule }),
    }))
    for (let index = 0; index < pages * 20; index += 1) await Promise.resolve()
    expect(hook.state()).toBe('complete')
    expect(hook.events()).toHaveLength(pages * perPage)
    expect(seqs(hook.events())).toEqual(
      Array.from({ length: pages * perPage }, (_, index) => index + 1)
    )
    hook.dispose()
    sorted.push(...sort.mock.contexts.map((context) => (context as unknown[]).length))
  } finally {
    toSorted.mockRestore()
    sort.mockRestore()
  }
  // Before, every page sorted every event held: 2,000 by the last page.
  expect(Math.max(0, ...sorted)).toBeLessThanOrEqual(perPage)
})

test('only an approval a turn still waits on, and no card asks, stays in its transcript', () => {
  const approval = (seq: number, requestId: string, kind: string) =>
    ({ ...event(seq), kind, payload: { requestId } }) as unknown as RuntimeEvent
  const text = event(1)
  const events = [
    text,
    approval(2, 'answered', 'approval.requested'),
    approval(3, 'answered', 'approval.resolved'),
    approval(4, 'late', 'approval.requested'),
    approval(5, 'late', 'approval.expired'),
    approval(6, 'asked', 'approval.requested'),
    approval(7, 'elsewhere', 'approval.requested'),
  ]
  const cards = [{ approvalId: 'asked' }]
  expect(eventsBesideApprovals(events, cards, true)).toEqual([text, events[6]!])
  expect(eventsBesideApprovals(events, cards, false)).toEqual([text])
  // Nothing to leave out keeps the list itself, so the transcript is not redrawn.
  const plain = [text]
  expect(eventsBesideApprovals(plain, [], false)).toBe(plain)
})

test('a question nobody answered leaves with its turn, and a settled one stays', () => {
  const question = (seq: number, requestId: string, kind: string) =>
    ({ ...event(seq), kind, payload: { requestId } }) as unknown as RuntimeEvent
  const settled = [
    event(1),
    question(2, 'answered', 'question.requested'),
    question(3, 'answered', 'question.resolved'),
    question(4, 'late', 'question.requested'),
    question(5, 'late', 'question.expired'),
  ]
  const events = [...settled, question(6, 'open', 'question.requested')]
  expect(eventsBesideApprovals(events, [], true)).toBe(events)
  expect(eventsBesideApprovals(events, [], false, true)).toEqual(settled)
  expect(eventsBesideApprovals(settled, [], false, true)).toBe(settled)
})

// 2026-11-27 Mac cert (main 37338731b): one running lead turn made 961 leadTurnEvents reads in
// ~75 s. The machine answers a held read as soon as one event exists, so a turn streaming a delta
// every few tens of ms was read again for every event. On the real clock, the reads stay bounded by
// the minimum interval, and every event still arrives once, in seq order.
test('a streaming turn is read at most once per minimum interval, without losing events', async () => {
  jest.useFakeTimers()
  jest.setSystemTime(0)
  try {
    const DELTA_MS = 20
    const TURN_MS = 75_000
    let produced = 0
    const reads: number[] = []
    // The machine: a delta every 20 ms; a read is answered with every event after `afterSeq` as
    // soon as one exists (held up to `waitMs`), as the relay's held read does.
    const source: LeadTurnEventsSource = {
      events: (afterSeq) => {
        reads.push(afterSeq)
        return new Promise((resolve) => {
          const answer = () => {
            const available = Math.min(Math.floor(Date.now() / DELTA_MS), TURN_MS / DELTA_MS)
            if (available <= afterSeq && Date.now() < TURN_MS) {
              setTimeout(answer, DELTA_MS)
              return
            }
            produced = Math.max(produced, available)
            const list = Array.from({ length: available - afterSeq }, (_, index) =>
              event(afterSeq + index + 1)
            )
            resolve(page(list, available, Date.now() >= TURN_MS && available === produced))
          }
          answer()
        })
      },
    }
    const hook = createRoot((dispose) => ({
      dispose,
      ...useLeadTurnEvents({ source, dispatchId: 'dsp_stream' }),
    }))
    for (let elapsed = 0; elapsed <= TURN_MS + 2_000; elapsed += DELTA_MS) {
      jest.advanceTimersByTime(DELTA_MS)
      for (let turn = 0; turn < 5; turn += 1) await Promise.resolve()
    }
    expect(hook.state()).toBe('complete')
    // Before the fix: one read per delta, ~3,750 here. Now at most one per 500 ms (2 a second),
    // plus the last.
    expect(reads.length).toBeLessThanOrEqual(152)
    expect(reads.length).toBeGreaterThanOrEqual(100)
    // Each read starts from the last seq received; every event arrived once, in order.
    expect(reads).toEqual(reads.toSorted((a, b) => a - b))
    expect(seqs(hook.events())).toEqual(
      Array.from({ length: TURN_MS / DELTA_MS }, (_, index) => index + 1)
    )
    hook.dispose()
  } finally {
    jest.useRealTimers()
  }
})

test('a hidden window reads a streaming turn every 5 s, and at once when it is shown', async () => {
  let visibility = 'hidden'
  // Its own document: another file in the same run may have installed one.
  const installed = Object.getOwnPropertyDescriptor(globalThis, 'document')
  const shownPage = new EventTarget()
  Object.defineProperty(shownPage, 'visibilityState', { get: () => visibility })
  Object.defineProperty(globalThis, 'document', { configurable: true, value: shownPage })
  try {
    const { source, reads } = scripted([
      page([event(1)], 1),
      page([event(2)], 2),
      page([event(3)], 3),
    ])
    const delays: number[] = []
    const pending: (() => void)[] = []
    let clock = 0
    const hook = createRoot((dispose) => ({
      dispose,
      ...useLeadTurnEvents({
        source,
        dispatchId: 'dsp_1',
        now: () => clock,
        schedule: (run, ms) => {
          delays.push(ms)
          pending.push(run)
          return () => pending.splice(pending.indexOf(run), 1)
        },
      }),
    }))
    await flush()
    expect(delays).toEqual([LEAD_TURN_EVENTS_HIDDEN_INTERVAL_MS])
    // Still hidden: nothing is read early.
    document.dispatchEvent(new Event('visibilitychange'))
    expect(reads).toHaveLength(1)
    visibility = 'visible'
    clock += 100
    document.dispatchEvent(new Event('visibilitychange'))
    await flush()
    // Read at once, once, and at the shown pace from there.
    expect(reads.map(([afterSeq]) => afterSeq)).toEqual([0, 1])
    expect(pending).toHaveLength(1)
    expect(delays.at(-1)).toBe(LEAD_TURN_EVENTS_MIN_INTERVAL_MS)
    document.dispatchEvent(new Event('visibilitychange'))
    expect(reads).toHaveLength(2)
    hook.dispose()
  } finally {
    if (installed) Object.defineProperty(globalThis, 'document', installed)
    else Reflect.deleteProperty(globalThis, 'document')
  }
})
