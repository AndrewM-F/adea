import { describe, expect, test } from 'bun:test'
import type { RuntimeEvent, RuntimeEventHistoryPage } from '@adea-ai/types/dev-runtime'
import {
  createTranscriptAccumulator,
  acceptRuntimeEvent,
  acceptRuntimeStreamFrame,
  type TranscriptAccumulator,
} from '../src/chat/model/transcript'
import { createRuntimeHistoryLoader, prependRuntimeHistory } from '../src/chat/model/history'
import { openRuntimeEventStream } from '../src/chat/model/event-stream'
import { encodeCbor } from '@adea-ai/types/dev-runtime'
import type { DevRuntimeService } from '../src/platform'

const event = (seq: number): RuntimeEvent => ({
  schemaVersion: 1,
  eventId: `event-${seq}`,
  runtimeSessionId: 'session-a',
  generation: 1,
  seq: String(seq),
  occurredAt: '2026-10-15T00:00:00Z',
  receivedAt: '2026-10-15T00:00:00Z',
  source: 'host',
  sourceEventId: `source-${seq}`,
  confidence: 'authoritative',
  classification: 'workspace_private',
  kind: 'turn.user_input',
  payload: { text: `prompt ${seq}` },
})
const initial = () =>
  acceptRuntimeEvent(
    createTranscriptAccumulator({
      runtimeSessionId: 'session-a',
      generation: 1,
      fromSequence: '4',
    }),
    event(4)
  )
const page = (): RuntimeEventHistoryPage => ({
  runtimeSessionId: 'session-a',
  generation: 1,
  beforeSequence: '4',
  retainedFromSequence: '1',
  retainedThroughSequence: '4',
  historyStart: 'generation_start',
  items: [event(2), event(3)],
  nextCursor: 'opaque',
})
describe('older transcript loading', () => {
  test('stops paging at the authoritative history-page retention floor', async () => {
    let state = createTranscriptAccumulator({
      runtimeSessionId: 'session-a',
      generation: 1,
      fromSequence: '0',
    })
    state = acceptRuntimeStreamFrame(
      state,
      { type: 'resync', reason: 'checkpoint_required', checkpointSequence: '4' },
      'host'
    )
    state = acceptRuntimeEvent(state, event(4))
    let reads = 0
    const reader = createRuntimeHistoryLoader({
      state: () => state,
      commit: (next) => {
        state = next
      },
      read: async () => {
        reads++
        return {
          ...page(),
          retainedFromSequence: '4',
          historyStart: 'retention_boundary',
          items: [],
          nextCursor: undefined,
        }
      },
    })

    expect(reader.hasOlder()).toBe(true)
    await reader.loadOlder()
    expect(state.retainedFloorSequence).toBe('4')
    expect(reader.hasOlder()).toBe(false)
    await reader.loadOlder()
    expect(reads).toBe(1)
    reader.close()
  })

  test('resync replay advances over backfilled duplicates without duplicating rows or stalling live data', () => {
    const loaded = prependRuntimeHistory(initial(), page())
    expect(loaded.retainedFloorSequence).toBe('1')
    let replay = acceptRuntimeStreamFrame(
      loaded,
      { type: 'resync', reason: 'checkpoint_required', checkpointSequence: '3' },
      'host'
    )
    expect(replay.retainedFloorSequence).toBe('1')
    replay = acceptRuntimeEvent(replay, event(3))
    replay = acceptRuntimeEvent(replay, event(4))
    replay = acceptRuntimeEvent(replay, event(5))
    expect(replay.availability.status).not.toBe('resync_required')
    expect(replay.expectedSequence).toBe('6')
    expect(replay.events.map((e) => e.seq)).toEqual(['2', '3', '4', '5'])
  })
  test('the production stream handle loads through an authorized command and publishes before resolving', async () => {
    const calls: Array<{ operation: string; scope: unknown; body: unknown; resource?: unknown }> =
      []
    const scope = { accountId: 'account-a', workspaceId: 'workspace-a', runtimeNodeId: 'node-a' }
    const service = {
      execute: async (command: { operation: string; requestId: string }) => {
        calls.push(command as never)
        return {
          ok: true,
          operation: command.operation,
          requestId: command.requestId,
          value:
            command.operation === 'dev.session.events'
              ? { resource: { generation: 1 }, fromSequence: '4' }
              : page(),
        }
      },
      streams: () => ({
        connect: (_grant: unknown, observer: { onFrame: (frame: unknown) => void }) => {
          observer.onFrame({ type: 'data', sequence: '4', bytes: encodeCbor(event(4)) })
          observer.onFrame({
            type: 'heartbeat',
            observedAt: '2026-10-15T00:00:00Z',
            throughSequence: '4',
          })
          return { open: true, send: () => {}, close: () => {} }
        },
      }),
    } as unknown as DevRuntimeService
    const accepted: RuntimeEvent[] = []
    const handle = await openRuntimeEventStream({
      service,
      scope,
      runtimeSessionId: 'session-a',
      generation: 1,
      resource: { kind: 'runtime_session', id: 'session-a', generation: 1 },
      onHistoryAccepted: (events) => accepted.push(...events),
    })
    let published = false
    handle.subscribe((state) => {
      expect(accepted.map((entry) => entry.seq)).toEqual(['2', '3', '4'])
      expect(handle.state()).toBe(state)
      published = state.events[0]?.seq === '2'
    })
    await handle.loadOlder()
    expect(published).toBe(true)
    expect(accepted.map((e) => e.seq)).toEqual(['2', '3', '4'])
    expect(calls[1]).toMatchObject({
      operation: 'dev.session.history',
      scope,
      body: { runtimeSessionId: 'session-a', expectedGeneration: 1, beforeSequence: '4' },
      resource: { kind: 'runtime_session', id: 'session-a', generation: 1 },
    })
    expect(handle.state().expectedSequence).toBe('5')
    handle.close()
    expect(handle.hasOlder()).toBe(false)
  })
  test('prepends in order without changing live replay cursor, dedupes retry and preserves concurrent appends', () => {
    const live = acceptRuntimeEvent(initial(), event(5))
    const loaded = prependRuntimeHistory(live, page())
    expect(loaded.retainedFloorSequence).toBe('1')
    expect(loaded.events.map((e) => e.seq)).toEqual(['2', '3', '4', '5'])
    expect(loaded.expectedSequence).toBe('6')
    expect(prependRuntimeHistory(loaded, page())).toEqual(loaded)
    const completed = prependRuntimeHistory(loaded, {
      ...page(),
      beforeSequence: '2',
      items: [event(1)],
      nextCursor: undefined,
    })
    expect(completed.retention.complete).toBe(true)
  })
  test('backfilling a near-full transcript does not scan the live window for every event', async () => {
    let sequenceReads = 0
    const liveEvents = Array.from({ length: 999 }, (_, index) => {
      const value = event(index + 101)
      return {
        ...value,
        get seq() {
          sequenceReads++
          return value.seq
        },
      }
    })
    let state: TranscriptAccumulator = {
      ...initial(),
      events: liveEvents,
      expectedSequence: '1100',
    }
    const historyPage: RuntimeEventHistoryPage = {
      runtimeSessionId: 'session-a',
      generation: 1,
      beforeSequence: '101',
      retainedFromSequence: '1',
      retainedThroughSequence: '1099',
      historyStart: 'generation_start',
      items: Array.from({ length: 100 }, (_, index) => event(index + 1)),
    }
    const requests: Array<{ beforeSequence?: string; cursor?: string }> = []
    const reader = createRuntimeHistoryLoader({
      state: () => state,
      commit: (next) => {
        state = next
      },
      read: async (request) => {
        requests.push(request)
        return historyPage
      },
    })
    expect(reader.hasOlder()).toBe(true)
    await reader.loadOlder()
    expect(sequenceReads).toBeLessThan(15_000)
    expect(requests).toEqual([{ beforeSequence: '101' }])
    expect(state.events).toHaveLength(1_000)
    expect(state.events[0]?.seq).toBe('100')
    expect(state.events.at(-1)?.seq).toBe('1099')
    expect(state.expectedSequence).toBe('1100')
    expect(reader.hasOlder()).toBe(false)
    reader.close()
  })
  test('backfill merges sorted pages without sorting and bounds live sequence reads', () => {
    let seqReads = 0
    const liveEvents = Array.from({ length: 900 }, (_, index) => {
      const value = event(index + 101)
      return {
        ...value,
        get seq() {
          seqReads += 1
          return value.seq
        },
      }
    })
    const state: TranscriptAccumulator = {
      ...initial(),
      events: liveEvents,
      expectedSequence: '1001',
    }
    const loaded = prependRuntimeHistory(state, {
      runtimeSessionId: 'session-a',
      generation: 1,
      beforeSequence: '101',
      retainedFromSequence: '1',
      retainedThroughSequence: '1000',
      historyStart: 'generation_start',
      items: Array.from({ length: 100 }, (_, index) => event(index + 1)),
    })
    expect(seqReads).toBeLessThan(4500)
    expect(loaded.events).toHaveLength(1_000)
    expect(loaded.events[0]?.seq).toBe('1')
    expect(loaded.events.at(-1)?.seq).toBe('1000')
    expect(loaded.events.map((entry) => entry.seq)).toEqual(
      Array.from({ length: 1_000 }, (_, index) => String(index + 1))
    )
  })
  test('backfill gives the same window for sorted and shuffled live events', () => {
    const live = Array.from({ length: 100 }, (_, index) => event(index + 901))
    const historyPage: RuntimeEventHistoryPage = {
      runtimeSessionId: 'session-a',
      generation: 1,
      beforeSequence: '901',
      retainedFromSequence: '801',
      retainedThroughSequence: '1000',
      historyStart: 'retention_boundary',
      items: Array.from({ length: 100 }, (_, index) => event(index + 801)),
    }
    const fromSorted = prependRuntimeHistory(
      { ...initial(), events: live, expectedSequence: '1001' },
      historyPage
    )
    const fromShuffled = prependRuntimeHistory(
      { ...initial(), events: live.toReversed(), expectedSequence: '1001' },
      historyPage
    )
    expect(fromShuffled.events.map((entry) => entry.seq)).toEqual(
      fromSorted.events.map((entry) => entry.seq)
    )
    expect(fromSorted.events[0]?.seq).toBe('801')
    expect(fromSorted.events.at(-1)?.seq).toBe('1000')
  })
  test('backfill detects matching source event IDs only within the same source', () => {
    const state = initial()
    expect(() =>
      prependRuntimeHistory(state, {
        ...page(),
        items: [event(2), { ...event(3), sourceEventId: 'source-4' }],
      })
    ).toThrow('Transcript history conflicts with an accepted event.')
    const loaded = prependRuntimeHistory(state, {
      ...page(),
      items: [event(2), { ...event(3), source: 'native', sourceEventId: 'source-4' }],
    })
    expect(loaded.events.map((entry) => entry.seq)).toEqual(['2', '3', '4'])
    expect(() =>
      prependRuntimeHistory(state, {
        ...page(),
        items: [event(2), { ...event(3), sourceEventId: 'source-2' }],
      })
    ).toThrow('Transcript history conflicts with an accepted event.')
  })
  test('backfill uses the earliest matching event when the two identity keys disagree', () => {
    const exact = event(3)
    const other = { ...event(4), sourceEventId: exact.sourceEventId }
    const state = { ...initial(), events: [exact, other] }
    expect(prependRuntimeHistory(state, page()).events.map((entry) => entry.seq)).toEqual([
      '2',
      '3',
      '4',
    ])
    expect(() => prependRuntimeHistory({ ...state, events: [other, exact] }, page())).toThrow(
      'Transcript history conflicts with an accepted event.'
    )
  })
  test('rejects mixed identities, gaps, conflicts and invalid private payloads without changing the visible window', () => {
    const state = initial()
    for (const bad of [
      { ...page(), runtimeSessionId: 'other' },
      { ...page(), generation: 2 },
      { ...page(), items: [event(1)] },
      { ...page(), items: [{ ...event(3), runtimeSessionId: 'other' }] },
      { ...page(), items: [{ ...event(3), classification: 'credential' as const }] },
    ])
      expect(() => prependRuntimeHistory(state, bad)).toThrow()
    const loaded = prependRuntimeHistory(state, page())
    expect(() =>
      prependRuntimeHistory(loaded, {
        ...page(),
        items: [{ ...event(3), payload: { text: 'changed' } }],
      })
    ).toThrow()
    expect(state.events).toEqual([event(4)])
  })
  test('coalesces repeated loads and fences cancellation, disposal and late responses', async () => {
    let state = initial()
    let calls = 0
    let deliver!: (value: RuntimeEventHistoryPage) => void
    const reader = createRuntimeHistoryLoader({
      state: () => state,
      commit: (next) => {
        state = next
      },
      read: () => {
        calls++
        return new Promise((resolve) => {
          deliver = resolve
        })
      },
    })
    const a = reader.loadOlder()
    const b = reader.loadOlder()
    expect(calls).toBe(1)
    state = acceptRuntimeEvent(state, event(5))
    deliver(page())
    await Promise.all([a, b])
    expect(state.events.map((e) => e.seq)).toEqual(['2', '3', '4', '5'])
    const controller = new AbortController()
    const cancelled = reader.loadOlder({ signal: controller.signal })
    controller.abort()
    await expect(cancelled).rejects.toThrow()
    deliver({ ...page(), beforeSequence: '2', items: [event(1)], nextCursor: undefined })
    await Promise.resolve()
    expect(state.events[0]!.seq).toBe('2')
    const closed = reader.loadOlder()
    reader.close()
    await expect(closed).rejects.toThrow()
    deliver({ ...page(), beforeSequence: '2', items: [event(1)], nextCursor: undefined })
    await Promise.resolve()
    expect(state.events[0]!.seq).toBe('2')
    expect(reader.hasOlder()).toBe(false)
  })
  test('cancels a load without AbortSignal.any, as on the macOS 14 WebKit', async () => {
    const any = Object.getOwnPropertyDescriptor(AbortSignal, 'any')
    Reflect.deleteProperty(AbortSignal, 'any')
    try {
      let state = initial()
      let deliver!: (value: RuntimeEventHistoryPage) => void
      const reader = createRuntimeHistoryLoader({
        state: () => state,
        commit: (next) => {
          state = next
        },
        read: () =>
          new Promise((resolve) => {
            deliver = resolve
          }),
      })
      const controller = new AbortController()
      const cancelled = reader.loadOlder({ signal: controller.signal })
      controller.abort()
      await expect(cancelled).rejects.toThrow()
      deliver(page())
      await Promise.resolve()
      expect(state.events.map((e) => e.seq)).toEqual(initial().events.map((e) => e.seq))
    } finally {
      if (any) Object.defineProperty(AbortSignal, 'any', any)
    }
  })

  test('failed reads retry the same anchor and a stale generation cannot install its response', async () => {
    let state = initial()
    const requests: unknown[] = []
    let failure = true
    const reader = createRuntimeHistoryLoader({
      state: () => state,
      commit: (next) => {
        state = next
      },
      read: async (request) => {
        requests.push(request)
        if (failure) throw new Error('retryable transport failure')
        return page()
      },
    })
    await expect(reader.loadOlder()).rejects.toThrow()
    failure = false
    await reader.loadOlder()
    expect(requests).toEqual([{ beforeSequence: '4' }, { beforeSequence: '4' }])
    reader.close()
    let resolve!: (page: RuntimeEventHistoryPage) => void
    const stale = createRuntimeHistoryLoader({
      state: () => state,
      commit: (next) => {
        state = next
      },
      read: () =>
        new Promise((done) => {
          resolve = done
        }),
    })
    const pending = stale.loadOlder()
    state = { ...state, generation: 2, events: [] }
    resolve(page())
    await expect(pending).rejects.toThrow()
    expect(state.generation).toBe(2)
    expect(state.events).toEqual([])
    stale.close()
  })
})
