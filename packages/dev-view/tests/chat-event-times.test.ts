import { expect, test } from 'bun:test'
import type { RuntimeEvent } from '@adea-ai/types/dev-runtime'

import { createEventTimeIndex } from '../src/chat/model/event-times'

const event = (seq: number, occurredAt = '2026-12-11T10:00:00.000Z'): RuntimeEvent =>
  ({
    schemaVersion: 1,
    eventId: `t-${seq}`,
    runtimeSessionId: 'session-t',
    generation: 1,
    seq: String(seq),
    occurredAt,
    receivedAt: occurredAt,
    source: 'host',
    sourceEventId: `ts-${seq}`,
    confidence: 'authoritative',
    classification: 'workspace_metadata',
    kind: 'turn.assistant_delta',
    payload: { text: `t${seq}` },
  }) as RuntimeEvent

const expected = (events: readonly RuntimeEvent[]) =>
  new Map(events.map((item) => [item.eventId, item.occurredAt] as const))

test('the event time index updates in place for appends and evictions', () => {
  const index = createEventTimeIndex()
  const first = [event(1), event(2)]
  index.update(first)
  index.get('t-1')
  expect(new Map(first.map((item) => [item.eventId, index.get(item.eventId)]))).toEqual(
    expected(first)
  )
  // Appending a new event updates the lookup without replacing the index.
  const appended = [...first, event(3, '2026-12-11T10:00:03.000Z')]
  expect(index.update(appended)).toBe(false)
  expect(appended.map((item) => index.get(item.eventId))).toEqual(
    appended.map((item) => item.occurredAt)
  )
  // Sliding drops the evicted id and adds the new one.
  const slid = [
    event(2),
    event(3, '2026-12-11T10:00:03.000Z'),
    event(4, '2026-12-11T10:00:04.000Z'),
  ]
  index.update(slid)
  expect(index.get('t-1')).toBeUndefined()
  expect(slid.map((item) => index.get(item.eventId))).toEqual(slid.map((item) => item.occurredAt))
  // An unchanged event object stays the same, and a changed time for the same id is overwritten.
  index.update(slid)
  const retimed = [slid[0]!, slid[1]!, event(4, '2026-12-11T11:00:00.000Z')]
  expect(index.update(retimed)).toBe(true)
  expect(index.get('t-4')).toBe('2026-12-11T11:00:00.000Z')
})

test('prepends and full resets rebuild exactly', () => {
  const index = createEventTimeIndex()
  const later = [event(4), event(5)]
  index.update(later)
  const withOlder = [event(2), event(3), ...later]
  index.update(withOlder)
  expect(withOlder.map((item) => index.get(item.eventId))).toEqual(
    withOlder.map((item) => item.occurredAt)
  )
  index.update([])
  expect(index.get('t-4')).toBeUndefined()
  const restarted = [event(9, '2026-12-12T00:00:00.000Z')]
  index.update(restarted)
  expect(index.get('t-9')).toBe('2026-12-12T00:00:00.000Z')
  expect(index.get('t-2')).toBeUndefined()
})
