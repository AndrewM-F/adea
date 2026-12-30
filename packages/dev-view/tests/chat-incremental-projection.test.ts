// The mounted transcript's incremental row projector must equal a fresh
// projection frame by frame while the bounded window appends, evicts, loses
// its leading assistant context, or switches history/projection shape.
import { describe, expect, test } from 'bun:test'
import type { RuntimeEvent } from '@adea-ai/types/dev-runtime'

import {
  createTranscriptRowProjection,
  projectTranscriptEvents,
  type ChatTranscriptItem,
} from '../src/chat/presentation'
import { acceptRuntimeEvent, createTranscriptAccumulator } from '../src/chat/model/transcript'
import { fixtureEvent, richEvents, hostileEvents } from '../src/chat/visual-fixture-data'
import { chatWorkload } from '../../../scripts/performance/chat-performance-budgets'

const createEvent = (seq: number, overrides: Partial<RuntimeEvent> = {}): RuntimeEvent =>
  ({
    schemaVersion: 1,
    eventId: `p-${seq}`,
    runtimeSessionId: 'session-p',
    harnessRunId: 'run-p',
    generation: 1,
    seq: String(seq),
    occurredAt: '2026-12-11T10:00:00.000Z',
    receivedAt: '2026-12-11T10:00:00.000Z',
    source: 'host',
    sourceEventId: `ps-${seq}`,
    confidence: 'authoritative',
    classification: 'workspace_metadata',
    kind: 'turn.assistant_delta',
    payload: { text: `part ${seq} ` },
    ...overrides,
  }) as RuntimeEvent

describe('incremental transcript row projection', () => {
  test('matches a fresh projection through appends and evictions, sharing retained rows', () => {
    const projector = createTranscriptRowProjection()
    const events = chatWorkload(120)
    let previous: readonly ChatTranscriptItem[] | undefined
    for (let end = 1; end <= events.length; end += 1) {
      const window = events.slice(Math.max(0, end - 40), end)
      const shown = projector.project(window, undefined, { assistantContextLost: false })
      const fresh = projectTranscriptEvents(window, undefined, { assistantContextLost: false })
      expect(shown).toEqual(fresh)
      if (previous !== undefined) {
        // Rows retained from the previous frame are the very same objects.
        const retained = window.filter((event) => previous!.some((row) => row.event === event))
        for (const event of retained) {
          const before = previous.find((row) => row.event === event)
          const after = shown.find((row) => row.event === event)
          expect(after).toBe(before!)
        }
      }
      previous = shown
    }
  }, 30_000)

  test('skips credential rows while still matching credential eviction and appends', () => {
    const projector = createTranscriptRowProjection()
    const events = [
      createEvent(1, { kind: 'turn.user_input', payload: { text: 'go' } }),
      createEvent(2, { classification: 'credential', payload: { text: 'secret raw' } }),
      createEvent(3, { payload: { text: 'visible ' } }),
      createEvent(4, { classification: 'credential', payload: { text: 'another' } }),
      createEvent(5, { payload: { text: 'answer' } }),
    ]
    let previous: readonly ChatTranscriptItem[] | undefined
    for (let end = 1; end <= events.length; end += 1) {
      const window = events.slice(Math.max(0, end - 3), end)
      const shown = projector.project(window)
      expect(shown).toEqual(projectTranscriptEvents(window))
      expect(shown.every((row) => row.id !== 'p-2' && row.id !== 'p-4')).toBe(true)
      // At end 4 the first credential evicted; the retained visible row is the same object.
      if (previous !== undefined && end === 4) expect(shown[0]).toBe(previous[1]!)
      previous = shown
    }
  })

  test('matches the full projection for fixtures, context loss and terminal fallback', () => {
    const projector = createTranscriptRowProjection()
    for (const events of [richEvents, hostileEvents]) {
      for (let end = 1; end <= Math.min(events.length, 60); end += 1) {
        const window = events.slice(Math.max(0, end - 25), end)
        const lost = window[0]?.kind === 'turn.assistant_delta'
        const shown = projector.project(window, undefined, { assistantContextLost: lost })
        expect(shown).toEqual(
          projectTranscriptEvents(window, undefined, { assistantContextLost: lost })
        )
      }
    }
    // A lost prefix then a recovered prefix, and the terminal fallback row.
    let state = createTranscriptAccumulator({ runtimeSessionId: 'session-p', generation: 1 })
    for (let seq = 1; seq <= 26; seq += 1) state = acceptRuntimeEvent(state, createEvent(seq))
    const lost = projector.project(state.events.slice(-10), undefined, {
      assistantContextLost: true,
    })
    expect(lost).toEqual(
      projectTranscriptEvents(state.events.slice(-10), undefined, { assistantContextLost: true })
    )
    expect(projector.project(state.events, undefined, { assistantContextLost: false })).toEqual(
      projectTranscriptEvents(state.events, undefined, { assistantContextLost: false })
    )
    const fallbackSession = { projection: 'terminal_fallback' } as const
    expect(projector.project(state.events, fallbackSession)).toEqual(
      projectTranscriptEvents(state.events, fallbackSession)
    )
    expect(projector.project(state.events, undefined)).toEqual(
      projectTranscriptEvents(state.events, undefined)
    )
  })

  test('matches history resets and prepends through the full path', () => {
    const projector = createTranscriptRowProjection()
    const older = Array.from({ length: 5 }, (_, index) =>
      createEvent(index + 1, { kind: 'turn.user_input', payload: { text: `old ${index}` } })
    )
    const newer = Array.from({ length: 5 }, (_, index) =>
      createEvent(index + 6, { payload: { text: `new ${index} ` } })
    )
    expect(projector.project(newer)).toEqual(projectTranscriptEvents(newer))
    expect(projector.project([...older, ...newer])).toEqual(
      projectTranscriptEvents([...older, ...newer])
    )
    expect(projector.project(older)).toEqual(projectTranscriptEvents(older))
    // A single-event replacement also stays exact.
    const replacement = [createEvent(99, { kind: 'turn.user_input', payload: { text: 'other' } })]
    expect(projector.project(replacement)).toEqual(projectTranscriptEvents(replacement))
  })

  test('the fixture workload streaming frame stays equal to fresh projection', () => {
    const projector = createTranscriptRowProjection()
    let state = createTranscriptAccumulator({ runtimeSessionId: 'session-x', generation: 1 })
    for (const event of chatWorkload(200)) state = acceptRuntimeEvent(state, event)
    let next = 201
    for (let frame = 0; frame < 60; frame += 1) {
      state = acceptRuntimeEvent(
        state,
        fixtureEvent(String(next), 'turn.assistant_delta', { text: `token ${frame} ` })
      )
      next += 1
      const window = state.events.slice(-100)
      const context = { assistantContextLost: state.assistantContextLost }
      expect(projector.project(window, undefined, context)).toEqual(
        projectTranscriptEvents(window, undefined, context)
      )
    }
  })
})
