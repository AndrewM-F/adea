import { describe, expect, test } from 'bun:test'
import type { RuntimeEvent } from '@adea-ai/types/dev-runtime'

import { createChatViewFacts, createRunCreatedIndex } from '../src/chat/chat-view-facts'
import { latestCommandSuggestions } from '../src/chat/model/available-commands'
import { latestQueueVersion } from '../src/chat/model/follow-ups'
import {
  approvalStateFromEvents,
  deriveHandoffInputFromConversation,
  deriveDirectSessionHandoff,
} from '../src/chat/model/handoff'
import { runStateCursor } from '../src/chat/model/transcript'
import { latestUsageFigures, type ChatUsageModel } from '../src/chat/model/usage'
import { deriveHandoffActivity } from '../src/chat/model/handoff-observation'

const SESSION = 'session-facts'
const SCOPE = { accountId: 'a', workspaceId: 'w', runtimeNodeId: 'n' }

function event(
  seq: number,
  kind: RuntimeEvent['kind'],
  payload: unknown,
  over: Partial<RuntimeEvent> = {}
): RuntimeEvent {
  return {
    schemaVersion: 1,
    eventId: `facts-${seq}`,
    runtimeSessionId: SESSION,
    harnessRunId: 'run-facts',
    generation: 1,
    seq: String(seq),
    occurredAt: '2026-12-30T10:00:00.000Z',
    receivedAt: '2026-12-30T10:00:00.000Z',
    source: 'native',
    sourceEventId: `facts-source-${seq}`,
    confidence: 'authoritative',
    classification: 'workspace_metadata',
    kind,
    payload,
    ...over,
  } as RuntimeEvent
}

function conversationWith(events: readonly RuntimeEvent[]) {
  return {
    runtimeSessionId: SESSION,
    scope: SCOPE,
    projectId: 'project',
    repoId: 'repo',
    worktreeId: 'worktree',
    title: 'Facts',
    status: 'active',
    archived: false,
    projection: 'chat',
    generation: 1,
    version: 1,
    activeHarnessRunId: 'run-facts',
    draft: '',
    draftBlocks: [],
    events,
    retention: { maxEvents: 1_000, complete: true },
  } as never
}

function expectedHandoff(events: readonly RuntimeEvent[]) {
  const conversation = conversationWith(events)
  const input = deriveHandoffInputFromConversation({
    conversation,
    connected: true,
    generationCurrent: true,
    awaitingApproval: undefined,
    mode: 'attached',
  })
  return {
    input,
    view: deriveDirectSessionHandoff(input),
    activity: deriveHandoffActivity({
      events,
      projection: 'chat',
      windowComplete: true,
    }),
    approval: approvalStateFromEvents(events, true),
  }
}

function checkAll(
  facts: ReturnType<typeof createChatViewFacts>,
  events: readonly RuntimeEvent[],
  generation: number,
  model: ChatUsageModel | undefined
) {
  expect(facts.commandSuggestions(events, generation)).toEqual(
    latestCommandSuggestions(events, generation)
  )
  expect(facts.usage(events, generation, model)).toEqual(
    latestUsageFigures(events, generation, model)
  )
  expect(facts.queueVersion(events, SESSION, generation)).toBe(
    latestQueueVersion(events, { runtimeSessionId: SESSION, generation })
  )
  expect(facts.runStateCursor(events)).toBe(runStateCursor(events))
  const compressed = facts.handoffEvents(events)
  const actual = expectedHandoff(events)
  const compressedConversation = conversationWith(compressed)
  const compressedInput = deriveHandoffInputFromConversation({
    conversation: compressedConversation,
    connected: true,
    generationCurrent: true,
    awaitingApproval: undefined,
    mode: 'attached',
  })
  expect(compressedInput).toEqual(actual.input)
  expect(deriveDirectSessionHandoff(compressedInput)).toEqual(actual.view)
  expect(
    deriveHandoffActivity({
      events: compressed,
      projection: 'chat',
      windowComplete: true,
    })
  ).toEqual(actual.activity)
  expect(approvalStateFromEvents(compressed, true)).toBe(actual.approval)
}

function makeRandom(seed: number) {
  let state = seed >>> 0
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return state / 4_294_967_296
  }
}

function randomEvent(seq: number, random: () => number, generation = 1): RuntimeEvent {
  const pick = Math.floor(random() * 16)
  switch (pick) {
    case 0:
      return event(seq, 'turn.user_input', { text: `prompt ${seq}` }, { generation })
    case 1:
    case 2:
      return event(seq, 'turn.assistant_delta', { text: `delta ${seq} ` }, { generation })
    case 3:
      return event(seq, 'tool.progress', { text: `progress ${seq}` }, { generation })
    case 4:
      return event(
        seq,
        'commands.available',
        {
          schemaVersion: 1,
          commands: [
            { name: 'review', description: 'Review changes' },
            { name: 'input', takesInput: true },
            ...(random() < 0.2 ? [{ name: 'compact' }] : []),
          ],
        },
        { source: 'acp', generation }
      )
    case 5:
      return event(
        seq,
        'commands.available',
        {
          schemaVersion: 1,
          commands: [{ name: 'refused' }],
        },
        { source: random() < 0.5 ? 'host' : 'acp', confidence: 'derived', generation }
      )
    case 6:
    case 7:
      return event(
        seq,
        'usage.observed',
        {
          schemaVersion: 1,
          model: {
            providerId: random() < 0.3 ? 'openai' : 'anthropic',
            modelId: random() < 0.3 ? 'other-model' : 'model-1',
          },
          generation,
          context: { used: 100 + seq, total: 200_000 },
          ...(random() < 0.3 ? { breakdown: { input: seq, output: 1 } } : {}),
          ...(random() < 0.2 ? { cost: { amount: '0.0125', currency: 'USD' } } : {}),
        },
        { generation }
      )
    case 8:
      return event(
        seq,
        'usage.observed',
        {
          schemaVersion: 1,
          model: { providerId: 'anthropic', modelId: 'model-1' },
          generation,
          context: { used: 500, total: 100 },
        },
        { confidence: 'derived', generation }
      )
    case 9:
      return event(seq, 'queue.updated', { version: Math.floor(random() * 5) }, { generation })
    case 10:
      return event(seq, 'approval.requested', { name: 'ask' }, { generation })
    case 11:
      return event(
        seq,
        random() < 0.5 ? 'approval.resolved' : 'approval.expired',
        {},
        { generation }
      )
    case 12:
      return event(seq, 'file.observed', { path: `/repo/file-${seq}` }, { generation })
    case 13:
      return event(seq, 'subagent.observed', { name: 'reviewer' }, { generation })
    case 14:
      return event(seq, 'capability.degraded', {}, { generation })
    default:
      return event(
        seq,
        'run.created',
        { harnessRunId: `run-${seq % 3}`, installationId: 'inst' },
        {
          runtimeSessionId: random() < 0.5 ? SESSION : 'session-other',
          generation,
        }
      )
  }
}

describe('chat view incremental facts', () => {
  test('equal the direct model scans across appends, slides, prepends, resets and params', () => {
    const random = makeRandom(42)
    const facts = createChatViewFacts()
    const runIndex = createRunCreatedIndex()
    let seq = 0
    let events: RuntimeEvent[] = Array.from({ length: 40 }, () => randomEvent(++seq, random))
    const history = [...events]

    const check = (generation: number) => {
      for (const model of [
        undefined,
        { modelId: 'model-1' },
        { providerId: 'openai', modelId: 'other-model' },
        { modelId: 'never' },
      ] as (ChatUsageModel | undefined)[]) {
        checkAll(facts, events, generation, model)
      }
      expect(runIndex.hasRunCreated(events, SESSION)).toBe(
        events.some((item) => item.kind === 'run.created' && item.runtimeSessionId === SESSION)
      )
      expect(runIndex.hasRunCreated(events, 'session-other')).toBe(
        events.some(
          (item) => item.kind === 'run.created' && item.runtimeSessionId === 'session-other'
        )
      )
    }

    check(1)
    for (let step = 0; step < 400; step += 1) {
      const op = Math.floor(random() * 8)
      if (op === 0 || events.length === 0) {
        const added = Array.from({ length: 1 + Math.floor(random() * 3) }, () =>
          randomEvent(++seq, random, random() < 0.2 ? 2 : 1)
        )
        events = [...events, ...added]
        history.push(...added)
      } else if (op === 1) {
        const added = randomEvent(++seq, random, random() < 0.2 ? 2 : 1)
        events = [...events.slice(1), added]
        history.push(added)
      } else if (op === 2) {
        const older = Array.from({ length: 1 + Math.floor(random() * 2) }, () =>
          randomEvent(++seq, random)
        )
        events = [...older, ...events]
      } else if (op === 3) {
        events = []
      } else if (op === 4) {
        const start = Math.floor(random() * Math.max(1, history.length - 1))
        events = history.slice(start, start + 20)
      } else if (op === 5) {
        // Same length, different contents.
        events = Array.from({ length: events.length }, (_, index) =>
          index % 2 === 0 ? randomEvent(++seq, random) : events[index]!
        )
      } else if (op === 6) {
        events = [...events, randomEvent(++seq, random)]
      } else {
        events = [...events]
      }
      check(random() < 0.2 ? 2 : 1)
    }
  })

  test('reuses unchanged derived objects and never rescans on a streamed delta', () => {
    const events: RuntimeEvent[] = Array.from({ length: 2000 }, (_, index) => {
      const seq = index + 1
      if (index === 0)
        return event(seq, 'run.created', { harnessRunId: 'run-a', installationId: 'inst' })
      if (index === 1900)
        return event(
          seq,
          'commands.available',
          { schemaVersion: 1, commands: [{ name: 'review' }] },
          { source: 'acp' }
        )
      if (index === 1910)
        return event(seq, 'usage.observed', {
          schemaVersion: 1,
          model: { providerId: 'anthropic', modelId: 'model-1' },
          generation: 1,
          context: { used: 42, total: 100 },
        })
      if (index === 1920) return event(seq, 'queue.updated', { version: 7 })
      if (index % 10 === 3) return event(seq, 'turn.user_input', { text: `question ${seq}` })
      return event(seq, 'turn.assistant_delta', { text: `delta ${seq} ` })
    })
    const facts = createChatViewFacts()
    const firstUsage = facts.usage(events, 1)
    const firstSuggestions = facts.commandSuggestions(events, 1)
    const firstQueue = facts.queueVersion(events, SESSION, 1)
    const firstCursor = facts.runStateCursor(events)
    const firstHandoff = facts.handoffEvents(events)

    expect(facts.usage(events, 1)).toBe(firstUsage)
    expect(facts.commandSuggestions(events, 1)).toBe(firstSuggestions)
    expect(facts.queueVersion(events, SESSION, 1)).toBe(firstQueue)
    expect(facts.runStateCursor(events)).toBe(firstCursor)
    expect(facts.handoffEvents(events)).toBe(firstHandoff)

    let next = 2001
    const delta = event(next++, 'turn.assistant_delta', { text: 'token ' })
    const window = [...events.slice(1), delta]
    expect(facts.usage(window, 1)).toBe(firstUsage)
    expect(facts.commandSuggestions(window, 1)).toBe(firstSuggestions)
    expect(facts.queueVersion(window, SESSION, 1)).toBe(firstQueue)
    expect(facts.runStateCursor(window)).toBe(firstCursor)
    expect(facts.handoffEvents(window).at(-1)).toBe(delta)
  })

  test('counts event operands per frame on large streamed windows at O(1) field reads', () => {
    const counters = { fields: 0, indexes: 0, methods: 0, iterations: 0 }
    const wrapEvent = (raw: RuntimeEvent): RuntimeEvent =>
      new Proxy(raw, {
        get(target, prop, receiver) {
          if (typeof prop === 'string') counters.fields += 1
          return Reflect.get(target, prop, receiver)
        },
      })
    const wrapWindow = (events: readonly RuntimeEvent[]): readonly RuntimeEvent[] =>
      new Proxy(events as RuntimeEvent[], {
        get(target, prop, receiver) {
          if (prop === 'length') return Reflect.get(target, prop, receiver)
          if (prop === Symbol.iterator) {
            return function* () {
              counters.iterations += 1
              for (const item of target) yield item
            }
          }
          if (typeof prop === 'string' && /^\d+$/.test(prop)) counters.indexes += 1
          if (
            typeof prop === 'string' &&
            typeof Reflect.get(target, prop, receiver) === 'function'
          ) {
            const value = Reflect.get(target, prop, receiver)
            if (prop !== 'slice' && prop !== 'toSorted')
              return (...args: unknown[]) => {
                counters.methods += 1
                return value.apply(receiver, args)
              }
          }
          return Reflect.get(target, prop, receiver)
        },
      })

    let lastSeq = 0
    const make = (candidate = false): RuntimeEvent => {
      const seq = ++lastSeq
      return wrapEvent(
        candidate && seq % 100 === 0
          ? event(seq, 'usage.observed', {
              schemaVersion: 1,
              model: { providerId: 'anthropic', modelId: 'model-1' },
              generation: 1,
              context: { used: seq, total: 100_000 },
            })
          : seq === 1
            ? event(seq, 'run.created', { harnessRunId: 'run-a' })
            : event(seq, 'turn.assistant_delta', { text: 'delta ' })
      )
    }
    let plain: RuntimeEvent[] = Array.from({ length: 2000 }, () => make(true))
    let window = wrapWindow(plain)
    const facts = createChatViewFacts()
    const runIndex = createRunCreatedIndex()
    facts.commandSuggestions(window, 1)
    facts.usage(window, 1)
    facts.queueVersion(window, SESSION, 1)
    facts.runStateCursor(window)
    facts.handoffEvents(window)
    runIndex.hasRunCreated(window, SESSION)

    counters.fields = 0
    counters.indexes = 0
    counters.methods = 0
    counters.iterations = 0
    const updates = 200
    for (let index = 0; index < updates; index += 1) {
      const added = make()
      plain = [...plain.slice(1), added]
      window = wrapWindow(plain)
      facts.commandSuggestions(window, 1)
      facts.usage(window, 1)
      facts.queueVersion(window, SESSION, 1)
      facts.runStateCursor(window)
      facts.handoffEvents(window)
      runIndex.hasRunCreated(window, SESSION)
    }
    expect(counters.fields).toBeLessThanOrEqual(updates * 4 + 20)
    expect(counters.methods).toBe(0)

    // Unchanged frames perform no event or window reads at all.
    counters.fields = 0
    counters.indexes = 0
    counters.methods = 0
    counters.iterations = 0
    for (let index = 0; index < 100; index += 1) {
      facts.commandSuggestions(window, 1)
      facts.usage(window, 1)
      facts.queueVersion(window, SESSION, 1)
      facts.runStateCursor(window)
      facts.handoffEvents(window)
      runIndex.hasRunCreated(window, SESSION)
    }
    expect(counters).toEqual({ fields: 0, indexes: 0, methods: 0, iterations: 0 })
  })

  test('handoff evidence matches the real window for empty, partial and approval windows', () => {
    const cases: RuntimeEvent[][] = [
      [],
      [event(1, 'turn.user_input', { text: 'only' })],
      [
        event(1, 'approval.requested', { name: 'ask' }),
        event(2, 'file.observed', { path: '/a' }),
        event(3, 'subagent.observed', { name: 'r' }),
        event(4, 'capability.degraded', {}),
        event(5, 'approval.resolved', {}),
        event(6, 'capability.restored', {}),
      ],
      [
        event(1, 'file.observed', { path: '/a' }),
        event(2, 'file.observed', { path: '/b' }),
        event(3, 'approval.requested', { name: 'ask' }),
      ],
      [
        event(1, 'approval.requested', { name: 'ask' }),
        event(2, 'file.observed', { path: '/a' }),
        event(3, 'turn.assistant_delta', { text: 'tail' }),
      ],
    ]
    for (const events of cases) {
      const facts = createChatViewFacts()
      const compressed = facts.handoffEvents(events)
      expect(approvalStateFromEvents(compressed, true)).toBe(approvalStateFromEvents(events, true))
      expect(approvalStateFromEvents(compressed, false)).toBe(
        approvalStateFromEvents(events, false)
      )
      for (const projection of ['chat', 'terminal_fallback'] as const) {
        for (const complete of [true, false]) {
          expect(
            deriveHandoffActivity({ events: compressed, projection, windowComplete: complete })
          ).toEqual(deriveHandoffActivity({ events, projection, windowComplete: complete }))
        }
      }
      expect(compressed.length).toBeLessThanOrEqual(8)
    }
  })
})
