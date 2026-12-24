import { beforeEach, describe, expect, test } from 'bun:test'
import type { RuntimeEvent } from '@adea-ai/types/dev-runtime'
import {
  createFirstReplyRecorder,
  summarizeFirstReply,
  type FirstReplyDimensions,
  type FirstReplyTrace,
} from '@adea-ai/types/first-reply-latency'
import {
  beginInitialReply,
  bindInitialReply,
  createRendererFirstReply,
  FIRST_REPLY_RENDERER_MARK,
  initialReplyAccepted,
  refuseInitialReply,
  type ReplyPaintTarget,
} from '../src/chat/model/renderer-first-reply'

const dimensions: FirstReplyDimensions = {
  start: 'warm',
  checkout: 'existing',
  host: 'unknown',
  route: 'unknown',
  harness: 'unknown',
}

function event(
  seq: number,
  kind: RuntimeEvent['kind'],
  payload: unknown = {},
  overrides: Partial<RuntimeEvent> = {}
): RuntimeEvent {
  return {
    schemaVersion: 1,
    runtimeSessionId: 'session',
    generation: 1,
    harnessRunId: 'run',
    eventId: `event-${seq}`,
    seq: String(seq),
    occurredAt: '2026-01-01T00:00:00Z',
    receivedAt: '2026-01-01T00:00:00Z',
    sourceEventId: `source-${seq}`,
    source: 'acp',
    confidence: 'authoritative',
    classification: 'workspace_private',
    kind,
    payload,
    ...overrides,
  }
}

function fixture() {
  let now = 0
  const recorder = createFirstReplyRecorder({ now: () => now })
  const targets: (ReplyPaintTarget | undefined)[] = []
  const tracker = createRendererFirstReply((target) => targets.push(target), recorder)
  const key = tracker.begin({
    sessionId: 'session',
    generation: 1,
    afterSequence: '2',
    dimensions,
  })
  if (key === undefined) throw new Error('fixture did not start')
  return { tracker, recorder, targets, key, advance: (ms: number) => (now += ms) }
}

describe('renderer first reply', () => {
  test('counts a new real reply only after its matched text is painted', () => {
    const { tracker, recorder, targets, key, advance } = fixture()
    const old = event(2, 'turn.assistant_message', { text: 'history' })
    advance(10)
    tracker.acceptingPaint(key)
    advance(10)
    const user = event(3, 'turn.user_input', { text: 'prompt' })
    expect(tracker.observe([old, user])).toBe(false)
    expect(tracker.observe([user, event(4, 'turn.result', { summary: 'status only' })])).toBe(false)
    expect(
      tracker.observe([
        event(5, 'turn.assistant_delta', { text: 'unrelated' }, { harnessRunId: 'other' }),
      ])
    ).toBe(false)
    expect(tracker.observe([event(6, 'turn.assistant_delta', { text: ' ' })])).toBe(false)
    advance(80)
    expect(tracker.observe([event(7, 'turn.assistant_delta', { text: 'hi' })])).toBe(true)
    expect(recorder.traces()).toEqual([])
    expect(targets.at(-1)).toEqual({ userEventId: 'event-3', textEventId: 'event-7' })
    tracker.painted({ userEventId: 'event-3', textEventId: 'event-6' })
    expect(recorder.traces()).toEqual([])
    advance(300)
    tracker.painted({ userEventId: 'event-3', textEventId: 'event-7' })
    expect(recorder.traces()[0]).toMatchObject({
      outcome: 'replied',
      marks: {
        submit: 0,
        local_accepted: 10,
        user_input_received: 20,
        first_received_text: 100,
        first_visible_text: 400,
      },
    })
    const [summary] = summarizeFirstReply(recorder.traces())
    expect(summary!.total).toEqual({ samples: 1, p50: 400, p95: 400 })
    expect(summary!.provider.samples).toBe(0)
    expect(summary!.phases).toContainEqual({
      phase: 'first_visible_text',
      from: 'first_received_text',
      samples: 1,
      p50: 300,
      p95: 300,
    })
  })

  test('closing a view records the pending sample without notifying its disposed target', () => {
    const { tracker, recorder, targets } = fixture()
    expect(
      tracker.observe([
        event(3, 'turn.user_input'),
        event(4, 'turn.assistant_delta', { text: 'reply' }),
      ])
    ).toBe(true)
    tracker.dispose(false)
    expect(targets).toEqual([{ userEventId: 'event-3', textEventId: 'event-4' }])
    expect(recorder.traces()[0]).toMatchObject({
      outcome: 'failed',
      failure: { code: 'view_closed' },
    })
    expect(tracker.tracking()).toBe(false)
  })

  test('a changed generation and a second prompt cannot satisfy the first submit', () => {
    const { tracker, recorder } = fixture()
    expect(tracker.observe([event(3, 'turn.user_input', {}, { generation: 2 })])).toBe(false)
    expect(tracker.observe([event(4, 'turn.user_input')])).toBe(false)
    expect(
      tracker.observe([
        event(5, 'turn.user_input'),
        event(6, 'turn.assistant_message', { text: 'reply' }),
      ])
    ).toBe(false)
    expect(recorder.traces()[0]).toMatchObject({
      outcome: 'failed',
      failure: { code: 'ambiguous_turn' },
    })
  })

  test('a refused send never turns a delayed historical message into a visible success', () => {
    const { tracker, recorder, key } = fixture()
    tracker.refused(key)
    expect(
      tracker.observe([
        event(3, 'turn.user_input'),
        event(4, 'turn.assistant_message', { text: 'reply' }),
      ])
    ).toBe(false)
    expect(recorder.traces()[0]).toMatchObject({
      outcome: 'failed',
      failure: { code: 'send_refused' },
    })
  })
})

const trace = (key: string) =>
  performance
    .getEntriesByName(FIRST_REPLY_RENDERER_MARK, 'mark')
    .map((entry) => (entry as PerformanceMark).detail as FirstReplyTrace)
    .find((entry) => entry.key === key)

describe('initial prompt renderer timing', () => {
  // Renderer keys restart per file, and --isolate=modules keeps the Performance timeline across
  // files, so an earlier file's trace can share this file's key. Start from an empty timeline.
  beforeEach(() => performance.clearMarks(FIRST_REPLY_RENDERER_MARK))
  const scope = { accountId: 'account', workspaceId: 'workspace', runtimeNodeId: 'node' }

  test('hands off a decision trace to only the new session and waits for its painted reply', () => {
    const key = beginInitialReply(scope, 'request')
    initialReplyAccepted(key)
    expect(beginInitialReply(scope, 'request')).toBe(key)
    bindInitialReply(scope, 'request', 'session', 1)
    const tracker = createRendererFirstReply(() => undefined)
    expect(tracker.adoptInitial({ ...scope, runtimeNodeId: 'other' }, 'session', 1)).toBe(false)
    expect(tracker.adoptInitial(scope, 'other-session', 1)).toBe(false)
    expect(tracker.adoptInitial(scope, 'session', 2)).toBe(false)
    expect(tracker.adoptInitial(scope, 'session', 1)).toBe(true)
    expect(createRendererFirstReply(() => undefined).adoptInitial(scope, 'session', 1)).toBe(false)
    expect(
      tracker.observe([
        event(1, 'turn.user_input'),
        event(2, 'turn.result', { summary: 'progress' }),
        event(3, 'turn.assistant_delta', { text: 'first reply' }),
      ])
    ).toBe(true)
    expect(trace(key)).toBeUndefined()
    tracker.painted({ userEventId: 'event-1', textEventId: 'event-3' })
    expect(trace(key)).toMatchObject({ dimensions: { start: 'cold' }, outcome: 'replied' })
    expect(trace(key)?.marks.local_accepted).toBeDefined()
    expect(trace(key)?.marks.first_visible_text).toBeDefined()
    expect(JSON.stringify(trace(key))).not.toContain('first reply')
  })

  test('a refused decision cannot be attached to a later session', () => {
    const key = beginInitialReply(scope, 'refused-request')
    refuseInitialReply(scope, 'refused-request')
    bindInitialReply(scope, 'refused-request', 'session', 1)
    expect(createRendererFirstReply(() => undefined).adoptInitial(scope, 'session', 1)).toBe(false)
    expect(trace(key)).toMatchObject({ outcome: 'failed', failure: { code: 'launch_refused' } })
  })
})
