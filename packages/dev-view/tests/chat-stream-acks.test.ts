import { afterEach, beforeEach, describe, expect, jest, test } from 'bun:test'
import type { DevStreamFrame, RuntimeEvent } from '@adea-ai/types/dev-runtime'
import { encodeCbor } from '@adea-ai/types/dev-runtime'

import { openRuntimeEventStream } from '../src/chat/model/event-stream'
import type { DevRuntimeService } from '../src/platform'
import { pause } from './until'

// Timers run on a fake clock that `pause` moves, so nothing here waits in real time.
beforeEach(() => {
  jest.useFakeTimers()
})
afterEach(() => {
  jest.useRealTimers()
})

type DataFrame = Extract<DevStreamFrame, { type: 'data' }>
type AckFrame = Extract<DevStreamFrame, { type: 'ack' }>

const event = (seq: number): RuntimeEvent =>
  ({
    schemaVersion: 1,
    eventId: `event-${seq}`,
    runtimeSessionId: 'session-a',
    generation: 1,
    seq: String(seq),
    occurredAt: '2026-10-18T00:00:00Z',
    receivedAt: '2026-10-18T00:00:00Z',
    source: 'host',
    sourceEventId: `source-${seq}`,
    confidence: 'authoritative',
    classification: 'workspace_metadata',
    kind: 'turn.user_input',
    payload: { text: `prompt ${seq}` },
  }) as unknown as RuntimeEvent

const data = (seq: number): DataFrame => ({
  type: 'data',
  sequence: String(seq),
  bytes: encodeCbor(event(seq)),
})

/** The credit a data frame returns: its bytes, as the stream counts them. */
const creditOf = (frames: readonly DataFrame[]) =>
  frames.reduce((total, frame) => total + frame.bytes.byteLength, 0)

/** A stream whose socket records every frame it sends and every close, in order. */
async function openStream() {
  let observer!: {
    onFrame: (frame: DevStreamFrame) => void
    onClose: (code: number, reason: string) => void
  }
  const log: Array<DevStreamFrame | 'close'> = []
  const service = {
    execute: async (command: { operation: string; requestId: string }) => ({
      ok: true,
      operation: command.operation,
      requestId: command.requestId,
      value: { resource: { generation: 1 }, fromSequence: '0' },
    }),
    streams: () => ({
      connect: (_grant: unknown, next: typeof observer) => {
        observer = next
        return {
          open: true,
          send: (frame: DevStreamFrame) => log.push(frame),
          close: () => log.push('close'),
        }
      },
    }),
  } as unknown as DevRuntimeService
  const stream = await openRuntimeEventStream({
    service,
    scope: { accountId: 'account-a', workspaceId: 'workspace-a', runtimeNodeId: 'node-a' },
    runtimeSessionId: 'session-a',
    generation: 1,
    resource: { kind: 'runtime_session', id: 'session-a', generation: 1 },
  })
  observer.onFrame({
    type: 'opened',
    protocol: 'runtime-events-v1',
    generation: 1,
    nextSequence: '0',
  })
  return {
    stream,
    log,
    deliver: (frame: DevStreamFrame) => observer.onFrame(frame),
    dropSocket: () => observer.onClose(1006, 'abnormal'),
  }
}

const acksOf = (log: ReadonlyArray<DevStreamFrame | 'close'>): AckFrame[] =>
  log.filter((entry): entry is AckFrame => entry !== 'close' && entry.type === 'ack')

/** Credit goes out on the next animation frame (or a timer): wait for `count` acks, bounded. */
async function untilAcks(log: ReadonlyArray<DevStreamFrame | 'close'>, count: number) {
  const deadline = Date.now() + 1_000
  while (acksOf(log).length < count && Date.now() < deadline) await pause(1)
}

type AnimationFrames = {
  request: (run: () => void) => number
  cancel: (handle: number) => void
}

/** Swaps the page's animation frame functions for `frames` while `run` settles, then restores them. */
async function withAnimationFrames(frames: AnimationFrames, run: () => Promise<void>) {
  const globals = globalThis as unknown as Record<string, unknown>
  const previous = {
    request: globals.requestAnimationFrame,
    cancel: globals.cancelAnimationFrame,
  }
  globals.requestAnimationFrame = frames.request
  globals.cancelAnimationFrame = frames.cancel
  try {
    await run()
  } finally {
    globals.requestAnimationFrame = previous.request
    globals.cancelAnimationFrame = previous.cancel
  }
}

describe('chat stream credit is returned in cumulative acks', () => {
  test('a burst of accepted frames is acknowledged once, with the newest sequence and the summed credit', async () => {
    const { deliver, log } = await openStream()
    const frames = [0, 1, 2, 3, 4].map(data)
    for (const frame of frames) deliver(frame)
    expect(acksOf(log)).toEqual([])
    await untilAcks(log, 1)
    await pause(30)
    expect(acksOf(log)).toEqual([
      { type: 'ack', throughSequence: '4', availableCreditBytes: creditOf(frames) },
    ])
  })

  test('a frame the window refuses is never acknowledged, and the frames before it still are', async () => {
    const { deliver, log } = await openStream()
    const accepted = [data(0), data(1)]
    deliver(accepted[0]!)
    deliver(accepted[1]!)
    // Sequence 2 never arrived: 3 is a gap, so the window refuses it and owes it no credit.
    deliver(data(3))
    await untilAcks(log, 1)
    await pause(30)
    expect(acksOf(log)).toEqual([
      { type: 'ack', throughSequence: '1', availableCreditBytes: creditOf(accepted) },
    ])
  })

  test('credit owed when the stream is closed goes out before the socket closes', async () => {
    const { deliver, log, stream } = await openStream()
    const frames = [data(0), data(1)]
    for (const frame of frames) deliver(frame)
    expect(acksOf(log)).toEqual([])
    stream.close()
    expect(log).toEqual([
      { type: 'ack', throughSequence: '1', availableCreditBytes: creditOf(frames) },
      'close',
    ])
    // Nothing is owed after the close, so no timer adds a second ack.
    await pause(30)
    expect(log).toHaveLength(2)
  })

  test('a socket that drops with credit owed sends no ack on it', async () => {
    const { deliver, log, dropSocket } = await openStream()
    deliver(data(0))
    dropSocket()
    await pause(30)
    expect(acksOf(log)).toEqual([])
  })

  test('the owed ack waits for the animation frame that flushes it', async () => {
    const queued: Array<() => void> = []
    await withAnimationFrames(
      {
        request: (run) => queued.push(run),
        cancel: () => {},
      },
      async () => {
        const { deliver, log } = await openStream()
        deliver(data(0))
        deliver(data(1))
        await pause(30)
        // The fallback timer covers a page that gets no frames; this page has one queued.
        expect(acksOf(log)).toEqual([])
        expect(queued).toHaveLength(1)
        for (const run of queued.splice(0)) run()
        expect(acksOf(log)).toHaveLength(1)
        expect(acksOf(log)[0]).toMatchObject({ throughSequence: '1' })
      }
    )
  })

  test('a hidden page, which gets no animation frames, still returns its credit on the fallback timer', async () => {
    await withAnimationFrames(
      {
        request: () => 1,
        cancel: () => {},
      },
      async () => {
        const { deliver, log } = await openStream()
        deliver(data(0))
        await untilAcks(log, 1)
        expect(acksOf(log)).toHaveLength(1)
        expect(acksOf(log)[0]).toMatchObject({ throughSequence: '0' })
      }
    )
  })
})
