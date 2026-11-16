import { expect, test } from 'bun:test'
import type { RuntimeEvent } from '@adea-ai/types/dev-runtime'
import { acceptRuntimeEvent, createTranscriptAccumulator } from '../src/chat/model/transcript'
import { buildChatTurns } from '../src/chat/model/turns'
import { assistantMessageKey, projectTranscriptEvents } from '../src/chat/presentation'

// Streaming re-projects the whole window for every delta. The per-fragment redaction and
// the assistant identity are cached by the retained runtime event, so these tests pin
// that a cached answer is never reused once a fragment's context has changed.

function delta(seq: number, text: string): RuntimeEvent {
  return {
    schemaVersion: 1,
    eventId: `stream-${seq}`,
    sourceEventId: `stream-${seq}`,
    runtimeSessionId: 'session-a',
    harnessRunId: 'run-a',
    generation: 1,
    seq: String(seq),
    occurredAt: '2026-11-10T00:00:00Z',
    receivedAt: '2026-11-10T00:00:00Z',
    source: 'host',
    confidence: 'authoritative',
    classification: 'workspace_metadata',
    kind: 'turn.assistant_delta',
    payload: { text, messageId: 'message-a', deltaIndex: seq - 1 },
  }
}

function render(events: readonly RuntimeEvent[]): string {
  let state = createTranscriptAccumulator({ runtimeSessionId: 'session-a', generation: 1 })
  for (const event of events) state = acceptRuntimeEvent(state, event)
  const turns = buildChatTurns(projectTranscriptEvents(state.events))
  return JSON.stringify(turns)
}

test('a secret completed by a later delta is redacted in the fragment rendered before it', () => {
  const first = delta(1, 'key sk-live')
  const second = delta(2, '_abcdefghijklmnop done')
  // Render the streak with the first fragment alone, so its answer is cached.
  render([first])
  const both = render([first, second])
  expect(both).not.toContain('abcdefghijklmnop')
  expect(both).not.toContain('sk-live')
  // The same events rendered fresh give the same answer as the cached path.
  const fresh = render([delta(1, 'key sk-live'), delta(2, '_abcdefghijklmnop done')])
  expect(both).toBe(fresh)
})

test('repeated projections of the same events give identical turns', () => {
  const events = Array.from({ length: 20 }, (_, index) => delta(index + 1, `part ${index} `))
  expect(render(events)).toBe(render(events))
  expect(render(events)).toBe(render(events.map((event) => ({ ...event }))))
})

test('the assistant key is shared by rows projected from one event and differs per message', () => {
  const event = delta(1, 'hello')
  const [a] = projectTranscriptEvents([event])
  // A copy of the event, as a re-read window delivers it: a row of its own.
  const [b] = projectTranscriptEvents([{ ...event }])
  expect(a).not.toBe(b)
  expect(assistantMessageKey(a!)).toBeDefined()
  expect(assistantMessageKey(a!)).toBe(assistantMessageKey(b!))
  const other = { ...delta(2, 'x'), payload: { text: 'x', messageId: 'message-b', deltaIndex: 0 } }
  const [c] = projectTranscriptEvents([other])
  expect(assistantMessageKey(c!)).not.toBe(assistantMessageKey(a!))
})
