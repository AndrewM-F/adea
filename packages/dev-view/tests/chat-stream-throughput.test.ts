import { expect, test } from 'bun:test'
import type { DevStreamFrame, RuntimeEvent } from '@adea-ai/types/dev-runtime'
import { encodeCbor } from '@adea-ai/types/dev-runtime'

import { openRuntimeEventStream } from '../src/chat/model/event-stream'
import type { DevRuntimeService } from '../src/platform'
import { startCpuBound } from '../../types/tests/support/cpu-time'

const delta = (seq: number) =>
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
    kind: 'turn.assistant_delta',
    payload: { text: 'streamed token text '.repeat(4) },
  }) as unknown as RuntimeEvent

const frames = Array.from(
  { length: 6_000 },
  (_, index) =>
    ({
      type: 'data',
      sequence: String(index + 1),
      bytes: encodeCbor(delta(index + 1)),
    }) as DevStreamFrame
)

async function openStream() {
  let observer!: { onFrame: (frame: DevStreamFrame) => void }
  const counted = { acks: [] as DevStreamFrame[] }
  const service = {
    execute: async (command: { operation: string; requestId: string }) => ({
      ok: true,
      operation: command.operation,
      requestId: command.requestId,
      value: { resource: { generation: 1 }, fromSequence: '1' },
    }),
    streams: () => ({
      connect: (_grant: unknown, next: typeof observer) => {
        observer = next
        return {
          open: true,
          send: (frame: DevStreamFrame) => counted.acks.push(frame),
          close: () => {},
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
  observer.onFrame({ type: 'opened', generation: 1, nextSequence: '1' } as DevStreamFrame)
  return { stream, counted, onFrame: (frame: DevStreamFrame) => observer.onFrame(frame) }
}

/** The work of taking `batch` into a stream; the batch's frames are fed in order. */
function work(onFrame: (frame: DevStreamFrame) => void, batch: readonly DevStreamFrame[]) {
  const stop = startCpuBound()
  for (const frame of batch) onFrame(frame)
  return stop()
}

const BATCH = 100
const ROUNDS = 40

// A long session streams into a full retention window (1,000 events). Each frame used to be decoded
// twice and checked against every retained event, so a frame into a full window cost about eight
// times one into a near-empty window (about 0.33 ms against 0.04 ms). The proof compares the two in
// the same run, so a loaded runner slows both sides alike: the same frames, taken into a full window
// and into windows of at most BATCH events, cost about the same. A rescan of the window makes the
// full side many times dearer whatever the machine's speed. Each side keeps its cheapest batch, the
// one least disturbed by the scheduler or a collection.
test('a full transcript window takes a streamed frame without rescanning it', async () => {
  // Warms the decode and accept paths so neither side pays for compilation.
  const warm = await openStream()
  for (const frame of frames.slice(0, 2_000)) warm.onFrame(frame)

  const full = await openStream()
  for (const frame of frames.slice(0, 2_000)) full.onFrame(frame)
  let fullCost = Infinity
  let smallCost = Infinity
  for (let round = 0; round < ROUNDS; round += 1) {
    const from = 2_000 + round * BATCH
    fullCost = Math.min(fullCost, work(full.onFrame, frames.slice(from, from + BATCH)))
    const small = await openStream()
    smallCost = Math.min(smallCost, work(small.onFrame, frames.slice(0, BATCH)))
  }

  expect(full.stream.state().events.at(-1)?.seq).toBe('6000')
  expect(full.stream.state().events).toHaveLength(1_000)
  expect(fullCost).toBeLessThan(smallCost * 3)
  // Every accepted frame's credit is returned, in cumulative acks rather than one per frame: the
  // frames above arrive within one turn of the event loop, so they are owed in a single ack.
  await Bun.sleep(30)
  const acks = full.counted.acks
  const credit = acks.reduce(
    (total, frame) => total + (frame as { availableCreditBytes: number }).availableCreditBytes,
    0
  )
  expect(acks.length).toBeLessThan(frames.length)
  expect(acks.at(-1)).toEqual({
    type: 'ack',
    throughSequence: '6000',
    availableCreditBytes: credit,
  })
  expect(credit).toBe(frames.reduce((total, frame) => total + frame.bytes.byteLength, 0))
})
