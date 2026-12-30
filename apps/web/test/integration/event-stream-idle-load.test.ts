// Query load and latency of an open workspace event stream, on a fake clock.
//
// The route handler is the production one, with the real request scope. Only the
// driver, the principal/authorization seam and the event-log reads are replaced by
// counters, and the stream constants are the real ones, so a simulated half hour
// counts the event-read and principal/authorization calls an idle subscriber makes.
// Those are call counts on mocks, not independently verified physical SQL or
// production telemetry. Hyperdrive is never involved.
//
// Properties:
//   - an idle stream's catch-up reads back off, and the 15-second heartbeat and the
//     30-second reauthorization keep their exact schedule while it does;
//   - an event appended during the backoff is delivered within the idle ceiling, and
//     the cadence returns to its base afterwards;
//   - a backlog larger than one page drains without waiting a poll interval per page;
//   - a revoked session or membership ends the stream at the reauthorization deadline,
//     before any event appended after it is delivered;
//   - a reconnect with the last cursor resumes exactly after it;
//   - a client that stops reading holds a bounded queue, not the whole log, and a client that
//     stays stalled is asked to reconnect from the last cursor it received.
//
// No database is needed. Lane: apps/web/test/integration (react-server condition):
//   bun test --conditions=react-server apps/web/test/integration/event-stream-idle-load.test.ts

import { withNativeAuthorityPorts } from '../helpers/native-authority-ports'
import { afterAll, afterEach, beforeEach, describe, expect, jest, mock, test } from 'bun:test'

mock.module('@tanstack/solid-router', () => ({
  createFileRoute: (path: string) => (options: unknown) => ({ path, options }),
}))

const USER = 'usr_idle_load'
const PAGE = 200

type Event = { workspaceSequence: number }
const ctl = {
  log: { poll: 0, list: 0, window: 0, principal: 0, authorize: 0, mark: 0, classified: 0 },
  // The durable log as the fakes see it: everything above `head` does not exist yet.
  head: 0,
  principalGone: false,
  membershipGone: false,
}

const eventsAfter = (after: number, limit: number): Event[] => {
  const page: Event[] = []
  for (let sequence = after + 1; sequence <= ctl.head && page.length < limit; sequence += 1) {
    page.push({ workspaceSequence: sequence })
  }
  return page
}

const realDb = await import('@adea-ai/db')
mock.module('@adea-ai/db', () => ({
  ...realDb,
  createDatabase: () => ({ db: {}, close: async () => undefined }),
  workspaceEventWindow: async () => {
    ctl.log.window += 1
    return { earliest: ctl.head > 0 ? 1 : null, latest: ctl.head }
  },
  listWorkspaceEventsAfter: async (_db: unknown, _workspaceId: string, after: number) => {
    ctl.log.list += 1
    return eventsAfter(after, PAGE)
  },
  prepareWorkspaceEventsAfter: () => async (after: number) => {
    ctl.log.poll += 1
    return eventsAfter(after, PAGE)
  },
  // The recheck's membership read also looks for news: it is a catch-up read too.
  findWorkspaceMembershipAndEvents: async (
    _db: unknown,
    _workspaceId: string,
    _principal: unknown,
    after: number
  ) => {
    ctl.log.poll += 1
    return { eventsWaiting: ctl.head > after, membership: { role: 'owner' } }
  },
  classifyWorkspaceEventsForUser: async (
    _db: unknown,
    _workspaceId: string,
    _userId: string,
    page: readonly Event[]
  ) => (
    (ctl.log.classified += page.length),
    page.map((event) => ({ kind: 'withheld', workspaceSequence: event.workspaceSequence }))
  ),
  markEventDispatchesNotified: async () => {
    ctl.log.mark += 1
  },
}))
mock.module(
  '../../src/server/workspace-principal',
  withNativeAuthorityPorts(() => ({
    resolveWorkspacePrincipal: async () => {
      ctl.log.principal += 1
      return ctl.principalGone ? null : { principal: { kind: 'user', userId: USER } }
    },
  }))
)
mock.module(
  '../../src/server/workspace-authorization',
  withNativeAuthorityPorts(() => ({
    authorizeWorkspace: async () => {
      ctl.log.authorize += 1
      return { allowed: !ctl.membershipGone }
    },
  }))
)

// The real codec signs with WebCrypto, which settles on a real macrotask and cannot be paced
// by a fake clock. Its own tests live in event-stream.test.ts; here a transparent codec keeps
// the cursor's meaning (a sequence in a workspace) while staying on the microtask queue.
mock.module('../../src/server/event-cursor', () => ({
  encodeWorkspaceEventCursor: async (cursor: { sequence: number; workspaceId: string }) =>
    `c.${cursor.workspaceId}.${cursor.sequence}`,
  encodeWorkspaceEventCursorPage: async (workspaceId: string, sequences: readonly number[]) =>
    sequences.map((sequence) => `c.${workspaceId}.${sequence}`),
  decodeWorkspaceEventCursor: async (token: string, workspaceId: string) => {
    const [, tokenWorkspace, sequence] = token.split('.')
    if (tokenWorkspace !== workspaceId) return { ok: false, reason: 'foreign-workspace' }
    return { ok: true, cursor: { sequence: Number(sequence), workspaceId } }
  },
}))

const { captureWaitUntil } = await import('../../src/server/background-task')
const { decodeWorkspaceEventCursor } = await import('../../src/server/event-cursor')
const { STREAM_IDLE_POLL_MAX_MS, STREAM_IDLE_POLLS_PER_STEP } =
  await import('../../src/server/workspace-event-stream')
const route =
  (await import('../../src/start/routes/api/v1/workspaces/$workspaceId/events')) as unknown as {
    Route: {
      options: {
        server: {
          handlers: {
            GET: (context: {
              request: Request
              params: Record<string, string>
            }) => Promise<Response>
          }
        }
      }
    }
  }

const STEP_MS = 250
let chunksReceived = 0
const flush = async () => {
  for (let turn = 0; turn < 60; turn += 1) await Promise.resolve()
}
/** Advance the fake clock in small steps, letting the stream's async work settle after each. */
async function advance(ms: number) {
  for (let elapsed = 0; elapsed < ms; elapsed += STEP_MS) {
    jest.advanceTimersByTime(Math.min(STEP_MS, ms - elapsed))
    await flush()
    // A timer the stream sets while it settles, such as the immediate re-read after a full page,
    // is already due, but the fake clock runs it only when it is advanced again. Keep settling
    // at this instant until the stream stops reading the log and the clients stop receiving.
    for (let before = -1; before !== ctl.log.poll + chunksReceived;) {
      before = ctl.log.poll + chunksReceived
      jest.advanceTimersByTime(0)
      await flush()
    }
  }
}

type Stream = {
  abort: AbortController
  chunks: string[]
  text: () => string
  ended: () => boolean
}
const open: Stream[] = []

async function connect(workspaceId: string, cursor?: string): Promise<Stream> {
  const abort = new AbortController()
  const url = `https://adea.test/api/v1/workspaces/${workspaceId}/events${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''}`
  const response = await route.Route.options.server.handlers.GET({
    request: new Request(url, { signal: abort.signal }),
    params: { workspaceId },
  })
  const reader = response.body!.getReader()
  const decoder = new TextDecoder()
  let received = ''
  const chunks: string[] = []
  let ended = false
  void (async () => {
    try {
      for (;;) {
        const chunk = await reader.read()
        if (chunk.done) break
        const text = decoder.decode(chunk.value)
        received += text
        chunks.push(text)
        chunksReceived += 1
      }
    } catch {
      // Cancelled by the test.
    }
    ended = true
  })()
  const stream = { abort, chunks, text: () => received, ended: () => ended }
  open.push(stream)
  await flush()
  return stream
}

/** Opens a stream whose client reads nothing until `resume` is called. */
async function connectStalled(workspaceId: string) {
  const abort = new AbortController()
  const response = await route.Route.options.server.handlers.GET({
    request: new Request(`https://adea.test/api/v1/workspaces/${workspaceId}/events`, {
      signal: abort.signal,
    }),
    params: { workspaceId },
  })
  const reader = response.body!.getReader()
  const decoder = new TextDecoder()
  let received = ''
  const chunks: string[] = []
  let ended = false
  const resume = () =>
    void (async () => {
      try {
        for (;;) {
          const chunk = await reader.read()
          if (chunk.done) break
          const text = decoder.decode(chunk.value)
          received += text
          chunks.push(text)
          chunksReceived += 1
        }
      } catch {
        // Cancelled by the test.
      }
      ended = true
    })()
  const stream = { abort, chunks, text: () => received, ended: () => ended }
  open.push(stream)
  await flush()
  return { ...stream, resume }
}

const count = (text: string, needle: string) => text.split(needle).length - 1
/** Sequences of delivered events; a fresh subscriber's position frame delivers none. */
const sequences = (text: string) =>
  text
    .split('\n\n')
    .filter((frame) => !frame.includes('event: workspace.position'))
    .flatMap((frame) => [...frame.matchAll(/"workspaceSequence":(\d+)/g)])
    .map((match) => Number(match[1]))

// The test runner may give one process several files, and the next one needs the real values.
const { DATABASE_URL, AUTH_SECRET } = process.env
afterAll(() => {
  for (const [name, value] of Object.entries({ DATABASE_URL, AUTH_SECRET }))
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
})

beforeEach(() => {
  process.env.DATABASE_URL = 'postgresql://app:secret@127.0.0.1:1/adea'
  process.env.AUTH_SECRET = 'x'.repeat(48)
  Object.assign(ctl.log, {
    poll: 0,
    list: 0,
    window: 0,
    principal: 0,
    authorize: 0,
    mark: 0,
    classified: 0,
  })
  ctl.head = 0
  ctl.principalGone = false
  ctl.membershipGone = false
  captureWaitUntil(() => undefined)
  jest.useFakeTimers()
})

afterEach(async () => {
  for (const stream of open.splice(0)) stream.abort.abort()
  await flush()
  jest.useRealTimers()
  captureWaitUntil(undefined)
})

const workspace = () => `ws_${crypto.randomUUID()}`

describe('idle stream query load', () => {
  test('an idle stream polls a fraction as often and keeps heartbeat and reauthorization exact', async () => {
    const stream = await connect(workspace())
    const idleMs = 29 * 60 * 1_000
    await advance(idleMs)

    // Before the backoff the catch-up read ran every second: 1,740 reads in 29 minutes. At the
    // idle ceiling it is one read per ceiling interval, plus the ramp up to it.
    const previous = idleMs / 1_000
    expect(ctl.log.poll).toBeGreaterThan(Math.floor(idleMs / STREAM_IDLE_POLL_MAX_MS))
    expect(ctl.log.poll).toBeLessThan(previous * 0.15)

    // One principal read and one authorization per 30 seconds, as before.
    expect(ctl.log.principal - 1).toBe(Math.floor(idleMs / 30_000))
    expect(ctl.log.authorize - 1).toBe(Math.floor(idleMs / 30_000))
    // One heartbeat per 15 seconds, as before.
    expect(count(stream.text(), ': heartbeat')).toBe(Math.floor(idleMs / 15_000))
    expect(stream.ended()).toBe(false)

    const total = ctl.log.poll + ctl.log.principal - 1 + ctl.log.authorize - 1
    console.log(
      `idle 29 min: ${ctl.log.poll} polls (was ${previous}), ${total} reads (was ${previous + 2 * Math.floor(idleMs / 30_000)})`
    )
  })

  test('an event appended while idle arrives within the idle ceiling, and the cadence returns to one second', async () => {
    const stream = await connect(workspace())
    await advance(10 * 60 * 1_000)
    const pollsBefore = ctl.log.poll

    ctl.head = 1
    const appendedAt = Date.now()
    let deliveredAt: number | undefined
    for (
      let waited = 0;
      waited < STREAM_IDLE_POLL_MAX_MS + 3_000 && deliveredAt === undefined;
      waited += STEP_MS
    ) {
      await advance(STEP_MS)
      if (sequences(stream.text()).includes(1)) deliveredAt = Date.now()
    }
    expect(deliveredAt).toBeDefined()
    expect(deliveredAt! - appendedAt).toBeLessThanOrEqual(STREAM_IDLE_POLL_MAX_MS + 2 * STEP_MS)
    expect(ctl.log.poll).toBeGreaterThan(pollsBefore)

    // Back at the base cadence: the next empty polls come a second apart again, where the
    // stream had backed off to the ceiling before the delivery.
    const afterDelivery = ctl.log.poll
    await advance(STREAM_IDLE_POLLS_PER_STEP * 1_000 + STEP_MS)
    expect(ctl.log.poll - afterDelivery).toBeGreaterThanOrEqual(STREAM_IDLE_POLLS_PER_STEP)
    expect(ctl.log.poll - afterDelivery).toBeLessThanOrEqual(STREAM_IDLE_POLLS_PER_STEP + 1)
  })

  test('a backlog of more than one page drains in one burst, not one page per poll interval', async () => {
    const stream = await connect(workspace())
    await advance(10 * 60 * 1_000)

    ctl.head = 450
    const appendedAt = Date.now()
    let firstAt: number | undefined
    let drainedAt: number | undefined
    for (
      let waited = 0;
      waited < STREAM_IDLE_POLL_MAX_MS + 7_000 && drainedAt === undefined;
      waited += STEP_MS
    ) {
      await advance(STEP_MS)
      const seen = sequences(stream.text())
      if (firstAt === undefined && seen.length > 0) firstAt = Date.now()
      if (seen.includes(450)) drainedAt = Date.now()
    }
    expect(drainedAt).toBeDefined()
    // Pages of 200, 200 and 50 come from consecutive reads at the same wake. Paced one page per
    // interval they would span two idle intervals; here they span at most one step.
    expect(drainedAt! - firstAt!).toBeLessThanOrEqual(STEP_MS)
    expect(drainedAt! - appendedAt).toBeLessThanOrEqual(STREAM_IDLE_POLL_MAX_MS + 2 * STEP_MS)
    expect(sequences(stream.text())).toEqual(Array.from({ length: 450 }, (_, index) => index + 1))
    expect(ctl.log.mark).toBe(3)
  })
})

describe('page transport batching', () => {
  test('a page is encoded and enqueued as one chunk with exact frames and cursors', async () => {
    const workspaceId = workspace()
    const stream = await connect(workspaceId)
    await advance(500)
    ctl.head = 3
    await advance(1_500)

    const expected = [1, 2, 3]
      .map(
        (sequence) =>
          `id: c.${workspaceId}.${sequence}\nevent: workspace.withheld\ndata: {"workspaceSequence":${sequence}}\n\n`
      )
      .join('')
    // One encoded page and one stream enqueue: all three frames share a single transport chunk.
    expect(stream.chunks.filter((chunk) => chunk.includes('event: workspace.withheld'))).toEqual([
      expected,
    ])
    expect(sequences(stream.text())).toEqual([1, 2, 3])
    expect(stream.text()).toContain(expected)
  })
})

describe('authorization deadlines under backoff', () => {
  test('when a revocation and a poll fall due together, the revocation wins and nothing later is delivered', async () => {
    const stream = await connect(workspace())
    const startedAt = Date.now()
    // The idle schedule polls at 27s and again at 30s, the reauthorization deadline. Revoke
    // and append between them: the 30-second wake finds both due and must stop first.
    await advance(28_000)
    ctl.membershipGone = true
    ctl.head = 1
    await advance(5_000)

    expect(stream.text()).toContain('"reason":"membership-revoked"')
    expect(stream.ended()).toBe(true)
    expect(Date.now() - startedAt).toBeLessThanOrEqual(33_000)
    expect(sequences(stream.text()).includes(1)).toBe(false)
  })

  test('a revoked session ends an idle, backed-off stream at the recheck', async () => {
    const stream = await connect(workspace())
    await advance(2 * 60 * 1_000)
    expect(stream.ended()).toBe(false)
    ctl.principalGone = true
    await advance(30_000)

    expect(stream.text()).toContain('"reason":"session-revoked"')
    expect(stream.ended()).toBe(true)
  })
})

describe('reconnect continuity', () => {
  test('a reconnect with the last cursor resumes after it, with no gap or repeat', async () => {
    const workspaceId = workspace()
    ctl.head = 3
    const first = await connect(workspaceId)
    await advance(2_000)
    // A fresh subscriber starts at the head: nothing replayed, only its position.
    expect(sequences(first.text())).toEqual([])
    expect(first.text()).toContain('event: workspace.position\ndata: {"workspaceSequence":3}')

    ctl.head = 7
    await advance(6_000)
    expect(sequences(first.text())).toEqual([4, 5, 6, 7])
    const lastCursor = [...first.text().matchAll(/^id: (.+)$/gm)].at(-1)![1]!
    first.abort.abort()
    await flush()

    // Events land while the client is away; it reconnects with the cursor it holds.
    ctl.head = 12
    const decoded = await decodeWorkspaceEventCursor(lastCursor, workspaceId)
    expect(decoded.ok && decoded.cursor.sequence).toBe(7)
    const second = await connect(workspaceId, lastCursor)
    await advance(2_000)
    expect(sequences(second.text())).toEqual([8, 9, 10, 11, 12])
  })
})

describe('backpressure', () => {
  const BACKLOG = 20_000

  test('a client that stops reading holds a bounded queue and is asked to reconnect', async () => {
    const stream = await connectStalled(workspace())
    ctl.head = BACKLOG
    await advance(30_000)
    // Without backpressure every page was read, classified and queued: all 20,000 events,
    // a few megabytes held for one tab that is not reading. Now reading stops at the bound.
    expect(ctl.log.classified).toBeLessThan(BACKLOG / 5)
    const heldAtBound = ctl.log.classified
    console.log(`stalled client: ${heldAtBound} of ${BACKLOG} events read and queued`)
    await advance(20_000)
    expect(ctl.log.classified).toBe(heldAtBound)

    // Still stalled at a minute: the stream ends and frees its slot and database client.
    await advance(15_000)
    stream.resume()
    for (let turn = 0; turn < 200 && !stream.ended(); turn += 1) await flush()
    expect(stream.ended()).toBe(true)
    // What was queued still arrives, in order and without a gap, then the draining frame, so
    // the client reconnects from the last cursor it received.
    const delivered = sequences(stream.text())
    expect(delivered).toEqual(Array.from({ length: delivered.length }, (_, index) => index + 1))
    expect(stream.text().trimEnd().endsWith('data: {"reason":"draining"}')).toBe(true)
    const lastCursor = [...stream.text().matchAll(/^id: (.+)$/gm)].at(-1)![1]!
    expect(lastCursor.endsWith(`.${delivered.at(-1)}`)).toBe(true)
  })

  test('a slow client that resumes reading receives the whole backlog on the same stream', async () => {
    const stream = await connectStalled(workspace())
    ctl.head = BACKLOG
    await advance(30_000)
    stream.resume()
    await advance(10_000)
    expect(sequences(stream.text())).toEqual(
      Array.from({ length: BACKLOG }, (_, index) => index + 1)
    )
    expect(stream.ended()).toBe(false)
    expect(ctl.log.classified).toBe(BACKLOG)
  })
})
