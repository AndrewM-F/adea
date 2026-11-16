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

// A long session streams into a full retention window. Each frame used to be
// decoded twice and checked against every retained event (about 0.33 ms a
// frame, 1.3 s for these 4000); it is now about 0.04 ms.
test('a full transcript window takes a streamed frame without rescanning it', async () => {
  let observer!: { onFrame: (frame: DevStreamFrame) => void }
  let acks = 0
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
        return { open: true, send: () => (acks += 1), close: () => {} }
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
  const frames = Array.from(
    { length: 6_000 },
    (_, index) =>
      ({
        type: 'data',
        sequence: String(index + 1),
        bytes: encodeCbor(delta(index + 1)),
      }) as DevStreamFrame
  )
  observer.onFrame({ type: 'opened', generation: 1, nextSequence: '1' } as DevStreamFrame)
  for (const frame of frames.slice(0, 2_000)) observer.onFrame(frame)
  const stop = startCpuBound()
  for (const frame of frames.slice(2_000)) observer.onFrame(frame)
  const elapsed = stop()
  expect(acks).toBe(6_000)
  expect(stream.state().events.at(-1)?.seq).toBe('6000')
  expect(elapsed).toBeLessThan(700)
})
