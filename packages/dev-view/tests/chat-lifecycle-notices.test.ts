// Mac check of !885: Dev chat drew the wire name "run.disconnected" above "Session disconnected".
// A run's end that its session end already says is left out, and no status line ever shows a raw
// event kind: only the sentence.
import { expect, test } from 'bun:test'

import { lifecycleKindWords, runEndsToldBySession } from '../src/chat/model/lifecycle'

const item = (id: string, kind: string, harnessRunId?: string) => ({
  id,
  kind,
  event: harnessRunId ? { payload: { harnessRunId } } : {},
})

test("a run's end beside its session's end of the same outcome is left out", () => {
  const hidden = runEndsToldBySession([
    item('1', 'run.disconnected', 'run-a'),
    item('2', 'session.disconnected', 'run-a'),
    // Another run's end, and an end with no session end beside it, stay.
    item('3', 'run.disconnected', 'run-b'),
    item('4', 'run.failed', 'run-a'),
    item('5', 'session.cancelled', 'run-c'),
    item('6', 'run.failed', 'run-c'),
  ])
  expect([...hidden]).toEqual(['1'])
  // The run is read from the event too, when the payload does not name it.
  const fromEvent = runEndsToldBySession([
    { id: 'a', kind: 'run.cancelled', event: { harnessRunId: 'r' } },
    { id: 'b', kind: 'session.cancelled', event: { harnessRunId: 'r' } },
  ])
  expect([...fromEvent]).toEqual(['a'])
})

test('a kind with no title reads as words, never as its wire name', () => {
  expect(lifecycleKindWords('run.disconnected')).toBe('Run disconnected')
  expect(lifecycleKindWords('capability.limit_reached')).toBe('Capability limit reached')
  expect(lifecycleKindWords('')).toBe('Update')
})
