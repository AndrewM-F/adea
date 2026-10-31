import { expect, test } from 'bun:test'
import { decodeRuntimeEvent, type RuntimeEvent } from '@adea-ai/types/dev-runtime-wire'

import { buildChatTurns, type ChatTurnCall } from '../src/chat/model/turns'
import { latestUsageFigures } from '../src/chat/model/usage'
import { projectTranscriptEvents } from '../src/chat/presentation'

// A Pi lead turn as the machine's events page delivers it (lead-turn events contract v1): one
// runtime session per dispatch, generation 1, gap-free seqs, every event through the wire gate.
const dispatchId = 'dsp_1'
let seq = 0
function event(kind: RuntimeEvent['kind'], payload: unknown): RuntimeEvent {
  seq += 1
  return decodeRuntimeEvent(
    {
      schemaVersion: 1,
      eventId: `evt-${seq}`,
      runtimeSessionId: `pi-lead:${dispatchId}`,
      harnessRunId: dispatchId,
      generation: 1,
      seq: String(seq),
      occurredAt: '2026-10-31T10:00:00.000Z',
      receivedAt: '2026-10-31T10:00:00.000Z',
      source: 'native',
      sourceEventId: `pi-${seq}`,
      confidence: 'authoritative',
      classification: 'workspace_private',
      kind,
      payload,
    },
    { source: 'native' }
  )
}
const call = (
  kind: RuntimeEvent['kind'],
  callId: string,
  phase: string,
  extra: Record<string, unknown> = {}
) => event(kind, { schemaVersion: 1, callId, phase, permissionEligibility: 'unknown', ...extra })

const turn = [
  event('turn.assistant_delta', { messageId: 'm1', deltaIndex: 0, text: 'Let me ' }),
  event('turn.assistant_delta', { messageId: 'm1', deltaIndex: 1, text: 'check.' }),
  call('tool.requested', 'toolu_delegate', 'requested', { name: 'delegate', parentCallId: null }),
  call('tool.started', 'toolu_delegate', 'started'),
  // A child conversation's tool names the delegate call as its parent.
  call('tool.requested', 'toolu_child', 'requested', {
    name: 'read',
    parentCallId: 'toolu_delegate',
  }),
  call('tool.started', 'toolu_child', 'started', { parentCallId: 'toolu_delegate' }),
  call('tool.completed', 'toolu_child', 'completed', {
    parentCallId: 'toolu_delegate',
    durationMs: 40,
  }),
  call('subagent.observed', 'dlg_child', 'completed', {
    name: 'reviewer',
    parentCallId: 'toolu_delegate',
  }),
  call('tool.completed', 'toolu_delegate', 'completed', { durationMs: 900 }),
  // Pi reported no output count and no context: those stay missing, never 0.
  event('usage.observed', {
    schemaVersion: 1,
    model: { providerId: 'anthropic', modelId: 'claude-opus' },
    generation: 1,
    context: { used: null, total: null },
    breakdown: { input: 1200 },
    cost: { amount: '0.0042', currency: 'USD' },
  }),
  event('turn.result', { messageId: 'm1', summary: 'Checked.' }),
]

const shape = (entry: ChatTurnCall): string =>
  entry.children.length === 0
    ? `${entry.call.family}:${entry.call.callId}:${entry.call.phase}`
    : `${entry.call.family}:${entry.call.callId}:${entry.call.phase}(${entry.children.map(shape).join(',')})`

test("a lead turn's events render through Dev's chat model", () => {
  const { turns, entryByEventId } = buildChatTurns(projectTranscriptEvents(turn))
  // No prompt event precedes a lead turn's own events, so they are the lead turn.
  expect(turns.map((item) => item.id)).toEqual(['lead'])
  const entries = turns[0]!.entries
  expect(entries.map((entry) => entry.type)).toEqual(['text', 'call', 'activity'])

  // The deltas are one message, ended by the result's summary.
  expect(entries[0]).toMatchObject({
    type: 'text',
    text: 'Let me check.',
    source: 'delta',
    failed: false,
    summary: 'Checked.',
    eventIds: ['evt-1', 'evt-2', 'evt-11'],
  })

  // The delegate call nests the child's tool and the subagent under it, each merged by callId.
  const delegate = entries[1] as ChatTurnCall
  expect(shape(delegate)).toBe(
    'tool:toolu_delegate:completed(tool:toolu_child:completed,subagent:dlg_child:completed)'
  )
  expect(delegate.call).toMatchObject({ name: 'delegate', durationMs: 900 })
  expect(delegate.children[0]!.call).toMatchObject({ name: 'read', durationMs: 40 })
  expect(delegate.children[1]!.call).toMatchObject({ name: 'reviewer' })
  for (const id of ['evt-3', 'evt-4', 'evt-5', 'evt-6', 'evt-7', 'evt-8', 'evt-9'])
    expect(entryByEventId.get(id)).toBe('evt-3')

  // The usage observation is a line of its own, and its missing figures stay missing.
  expect(entries[2]).toMatchObject({ type: 'activity', id: 'evt-10' })
  expect(latestUsageFigures(turn, 1)).toEqual({
    model: { providerId: 'anthropic', modelId: 'claude-opus' },
    breakdown: { input: 1200 },
    cost: { amount: '0.0042', currency: 'USD' },
  })
})
