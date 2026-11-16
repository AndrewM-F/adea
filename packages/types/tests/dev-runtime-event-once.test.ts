import { expect, mock, test } from 'bun:test'
import * as activity from '../src/dev-runtime-activity'
import * as followUps from '../src/dev-runtime-follow-up-event'

// Count each contract check while keeping the real decoders, so the counts show how often one
// event is checked and nothing else changes.
const counts = { activity: 0, queue: 0 }
const { decodeRuntimeActivityPayload } = activity
const { decodeFollowUpQueueEventPayload } = followUps
await mock.module('../src/dev-runtime-activity', () => ({
  ...activity,
  decodeRuntimeActivityPayload: (...input: Parameters<typeof decodeRuntimeActivityPayload>) => {
    counts.activity += 1
    return decodeRuntimeActivityPayload(...input)
  },
}))
await mock.module('../src/dev-runtime-follow-up-event', () => ({
  ...followUps,
  decodeFollowUpQueueEventPayload: (value: unknown) => {
    counts.queue += 1
    return decodeFollowUpQueueEventPayload(value)
  },
}))
const { decodeRuntimeActivityEvent, decodeRuntimeEvent } = await import('../src/dev-runtime-event')

const envelope = (kind: string, payload: unknown, extra: Record<string, unknown> = {}) => ({
  schemaVersion: 1,
  eventId: 'event-1',
  runtimeSessionId: 'session-1',
  harnessRunId: 'run-1',
  generation: 1,
  seq: '1',
  occurredAt: '2026-10-15T05:00:00.000Z',
  receivedAt: '2026-10-15T05:00:01.000Z',
  source: 'acp',
  sourceEventId: 'source-1',
  confidence: 'authoritative',
  classification: 'workspace_private',
  kind,
  payload,
  ...extra,
})

test('a structured activity event is checked against its contract once', () => {
  const event = envelope('test_run.observed', {
    schemaVersion: 1,
    testRunId: 'run',
    status: 'passed',
    tests: [{ testId: 't1', name: 'adds', status: 'passed' }],
  })
  const provenance = { source: 'acp' as const, ownedActivityKinds: ['test_run.observed' as const] }
  counts.activity = 0
  decodeRuntimeEvent(event, provenance)
  expect(counts.activity).toBe(1)
  counts.activity = 0
  decodeRuntimeActivityEvent(event, provenance)
  expect(counts.activity).toBe(1)
  // An unversioned claim is still refused by the typed decoder.
  const { schemaVersion: _, ...unversioned } = event.payload as Record<string, unknown>
  expect(() => decodeRuntimeActivityEvent({ ...event, payload: unversioned }, provenance)).toThrow(
    'schemaVersion'
  )
})

test('a queue event decodes its payload once', () => {
  const event = envelope(
    'queue.updated',
    {
      schemaVersion: 1,
      runtimeSessionId: 'session-1',
      generation: 1,
      version: 3,
      change: 'enqueue',
      items: [{ id: 'm1', bytes: 10, state: 'queued' }],
    },
    { source: 'host', classification: 'workspace_metadata' }
  )
  counts.queue = 0
  const decoded = decodeRuntimeEvent(event, { source: 'host' })
  expect(counts.queue).toBe(1)
  expect(Object.isFrozen(decoded.payload)).toBe(true)
  expect(decoded.payload).toEqual(event.payload)
})
