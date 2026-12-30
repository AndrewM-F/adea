// The ChatView run state projection must equal the individual full-window scans
// on every frame, while token-only deltas reuse the scan results instead of
// walking the retained window again.
import { describe, expect, test } from 'bun:test'
import type { RuntimeEvent } from '@adea-ai/types/dev-runtime'

import {
  createChatRunStateCache,
  sessionEndedRun,
  sessionRunAwaitingFirstMessage,
  sessionRunEnded,
  sessionRunEvents,
  sessionTerminalRun,
  type SessionRunIdentity,
  type SessionRunRecord,
} from '../src/chat/model/terminal-run'
import { acceptRuntimeEvent, createTranscriptAccumulator } from '../src/chat/model/transcript'
import { fixtureEvent } from '../src/chat/visual-fixture-data'
import { chatWorkload } from '../../../scripts/performance/chat-performance-budgets'

const event = (
  seq: number,
  kind: RuntimeEvent['kind'],
  payload: Record<string, unknown> = {},
  overrides: Partial<RuntimeEvent> = {}
): RuntimeEvent =>
  ({
    schemaVersion: 1,
    eventId: `r-${seq}`,
    runtimeSessionId: 'session-r',
    generation: 1,
    seq: String(seq),
    occurredAt: '2026-12-11T10:00:00.000Z',
    receivedAt: '2026-12-11T10:00:00.000Z',
    source: 'host',
    sourceEventId: `rs-${seq}`,
    confidence: 'authoritative',
    classification: 'workspace_metadata',
    kind,
    payload,
    ...overrides,
  }) as RuntimeEvent

const identity = (terminalId?: string): SessionRunIdentity => ({
  runtimeSessionId: 'session-r',
  generation: 1,
  ...(terminalId !== undefined ? { terminalId } : {}),
})

const expected = (
  events: readonly RuntimeEvent[],
  id: SessionRunIdentity,
  records: readonly SessionRunRecord[]
) => {
  const filtered = sessionRunEvents(events, id, records)
  return {
    events: filtered,
    terminalRun: sessionTerminalRun(filtered, id, records),
    runEnded: sessionRunEnded(filtered, id),
    awaitingFirstMessage: sessionRunAwaitingFirstMessage(filtered, id),
    endedRun: sessionEndedRun(filtered, id),
  }
}

describe('chat run state projection cache', () => {
  test('token-only deltas reuse the scan results and still update the filtered window', () => {
    const workload = chatWorkload(120)
    const id = {
      runtimeSessionId: workload[0]!.runtimeSessionId,
      generation: workload[0]!.generation,
    }
    let state = createTranscriptAccumulator({
      runtimeSessionId: id.runtimeSessionId,
      generation: id.generation,
    })
    for (const item of workload) state = acceptRuntimeEvent(state, item)
    const cache = createChatRunStateCache()
    const first = cache.derive(state.events, id, [])
    expect(first).toEqual(expected(state.events, id, []))
    let next = 121
    let previous = first
    for (let delta = 0; delta < 50; delta += 1) {
      state = acceptRuntimeEvent(
        state,
        fixtureEvent(String(next), 'turn.assistant_delta', { text: `token ${delta} ` })
      )
      next += 1
      const current = cache.derive(state.events, id, [])
      expect(current).toEqual(expected(state.events, id, []))
      expect(current.events).toBe(state.events)
      // Nothing about the run moved, so the scan outputs are the cached objects.
      expect(current.terminalRun).toBe(previous.terminalRun)
      expect(current.endedRun).toBe(previous.endedRun)
      expect(current.runEnded).toBe(previous.runEnded)
      expect(current.awaitingFirstMessage).toBe(previous.awaitingFirstMessage)
      previous = current
    }
  })

  test('matches the individual scans across run events, sources, records and evictions', () => {
    const types: RuntimeEvent['kind'][] = [
      'turn.user_input',
      'turn.assistant_delta',
      'tool.progress',
      'tool.started',
      'tool.completed',
      'run.ready',
      'run.created',
      'run.starting',
      'terminal.transcript_reference',
      'run.settings_observed',
      'run.completed',
      'run.failed',
      'run.cancelled',
      'run.disconnected',
      'session.completed',
      'session.disconnected',
      'turn.result',
      'session.ready',
    ]
    let seed = 7
    const random = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0
      return seed / 4_294_967_296
    }
    for (let runCase = 0; runCase < 8; runCase += 1) {
      const events: RuntimeEvent[] = []
      for (let index = 0; index < 90; index += 1) {
        const kind = types[Math.floor(random() * types.length)]!
        const run = random() < 0.85 ? (random() < 0.5 ? 'run-a' : 'run-b') : undefined
        const source = random() < 0.3 ? 'native' : random() < 0.5 ? 'acp' : 'host'
        const payload: Record<string, unknown> = { text: `e${index}` }
        if (run && random() < 0.8) payload['harnessRunId'] = run
        if (kind === 'run.created') {
          payload['terminalId'] = random() < 0.5 ? 'term-a' : undefined
          payload['alongside'] = random() < 0.3
          payload['installationId'] = 'inst'
        }
        if (kind === 'run.starting') {
          payload['terminalId'] = random() < 0.5 ? 'term-a' : undefined
          payload['transport'] = random() < 0.5 ? 'pty_process' : 'structured'
        }
        if (kind === 'terminal.transcript_reference') payload['format'] = 'native'
        if (kind === 'run.settings_observed') {
          payload['modelId'] = 'm'
          payload['effort'] = 'e'
        }
        events.push(
          event(index + 1, kind, payload, {
            source,
            ...(run !== undefined ? { harnessRunId: run } : {}),
          })
        )
      }
      const id = identity(runCase % 2 === 0 ? 'term-a' : undefined)
      const records: readonly SessionRunRecord[] =
        runCase % 3 === 0
          ? [
              {
                id: 'run-a',
                runtimeSessionId: 'session-r',
                state: 'working',
                installationId: 'inst',
                terminalId: 'term-a',
                alongside: false,
                startedAt: '2026-12-11T10:00:00.000Z',
              },
            ]
          : []
      let state = createTranscriptAccumulator({
        runtimeSessionId: 'session-r',
        generation: 1,
      })
      const cache = createChatRunStateCache()
      const limit = runCase % 2 === 0 ? 30 : 1_000
      for (const item of events) {
        state = acceptRuntimeEvent(state, item)
        const window = limit === 1_000 ? state.events : state.events.slice(-limit)
        expect(cache.derive(window, id, records)).toEqual(expected(window, id, records))
      }
    }
  }, 30_000)

  test('a run-moving event updates the result, and a changed record list recomputes', () => {
    const cache = createChatRunStateCache()
    const id = identity()
    const launch = [
      event(1, 'run.created', { harnessRunId: 'run-a', installationId: 'inst' }),
      event(2, 'turn.user_input', { harnessRunId: 'run-a', text: 'go' }),
      event(
        3,
        'turn.assistant_delta',
        { harnessRunId: 'run-a', text: 'working' },
        { source: 'native' }
      ),
    ]
    let state = launch.reduce(
      acceptRuntimeEvent,
      createTranscriptAccumulator({
        runtimeSessionId: 'session-r',
        generation: 1,
      })
    )
    const first = cache.derive(state.events, id, [])
    expect(first.awaitingFirstMessage).toBe(false)
    expect(first.runEnded).toBe(false)
    state = acceptRuntimeEvent(state, event(4, 'run.completed', { harnessRunId: 'run-a' }))
    const ended = cache.derive(state.events, id, [])
    expect(ended).toEqual(expected(state.events, id, []))
    expect(ended.runEnded).toBe(true)
    expect(ended.endedRun?.harnessRunId).toBe('run-a')
    expect(ended).not.toBe(first)
    const records: SessionRunRecord[] = [
      { id: 'run-a', runtimeSessionId: 'session-r', state: 'working', installationId: 'inst' },
    ]
    expect(cache.derive(state.events, id, records)).toEqual(expected(state.events, id, records))
  })
})
