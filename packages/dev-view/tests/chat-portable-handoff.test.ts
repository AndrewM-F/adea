// The provider-neutral handoff (adea#399): what a new agent is told about an earlier conversation.
// It keeps the person's distinctive constraint and exact new prompt, stays inside its budget and
// the host's 64 KiB prompt bound, never carries reasoning, tool output or a secret, and names
// everything it left out.
import { describe, expect, test } from 'bun:test'
import type { RuntimeEvent } from '@adea-ai/types/dev-runtime'

import {
  composePortableHandoff,
  handoffBudget,
  HANDOFF_DEFAULT_CHARS,
  HANDOFF_DEFAULT_REQUEST,
  HANDOFF_HOST_PROMPT_BYTES,
  HANDOFF_MAX_CHARS,
  HANDOFF_MIN_CHARS,
  type PortableHandoffInput,
} from '../src/chat/model/portable-handoff'
import type { ChatTurn, ChatTurnEntry } from '../src/chat/model/turns'
import { buildChatTurns } from '../src/chat/model/turns'
import { projectTranscriptEvents, type ChatTranscriptItem } from '../src/chat/presentation'

const user = (id: string, body: string) =>
  ({ id, role: 'user', kind: 'turn.user_input', label: 'You', body }) as ChatTranscriptItem
const text = (id: string, value: string): ChatTurnEntry => ({
  type: 'text',
  id,
  text: value,
  source: 'message',
  truncated: false,
  failed: false,
  eventIds: [id],
})
const reasoning = (id: string): ChatTurnEntry =>
  ({ type: 'reasoning', id, summary: {}, eventIds: [id] }) as unknown as ChatTurnEntry
const call = (id: string): ChatTurnEntry =>
  ({ type: 'call', id, call: {}, eventIds: [id], children: [] }) as unknown as ChatTurnEntry
const files = (id: string, paths: readonly string[]): ChatTurnEntry =>
  ({
    type: 'result',
    id,
    eventIds: [id],
    result: {
      type: 'files',
      changeSetId: id,
      files: paths.map((path) => ({ path, change: 'modified' })),
    },
  }) as ChatTurnEntry
const turn = (
  n: number,
  asked: string,
  answered: string,
  extra: ChatTurnEntry[] = []
): ChatTurn => ({
  id: `prompt-${n}`,
  user: user(`prompt-${n}`, asked),
  entries: [...extra, text(`answer-${n}`, answered)],
})

const CONSTRAINT = 'Never touch the billing module; keep the public API frozen (ZEBRA-42).'
const conversation: readonly ChatTurn[] = [
  turn(1, 'Refactor the session cache into its own module.', 'Started on the cache.', [
    reasoning('r1'),
    call('c1'),
  ]),
  turn(2, CONSTRAINT, 'Understood, billing untouched.', [call('c2')]),
  turn(3, 'Now add tests for eviction.', 'Added eviction tests.', [
    files('f3', ['src/cache.ts', 'tests/cache.test.ts']),
  ]),
  turn(4, 'Make eviction lazy instead.', 'Eviction is lazy now.', [reasoning('r4')]),
]

const base = (overrides: Partial<PortableHandoffInput> = {}): PortableHandoffInput => ({
  mode: 'switch',
  source: { harness: 'Claude Code', modelId: 'claude-sonnet', title: 'Cache work' },
  target: { harness: 'Codex', modelId: 'gpt-5-codex' },
  turns: conversation,
  newPrompt: 'Benchmark the lazy eviction against the old one.',
  historyComplete: true,
  ...overrides,
})

describe('composePortableHandoff', () => {
  test('carries the objective, a distinctive constraint, changed files and the exact new prompt', () => {
    const prompt = 'Benchmark it.\n  Keep   this   spacing exactly.'
    const handoff = composePortableHandoff(base({ newPrompt: prompt }))
    if (!handoff.ok) throw new Error(handoff.message)
    expect(handoff.prompt).toContain('Refactor the session cache into its own module.')
    expect(handoff.prompt).toContain(CONSTRAINT)
    expect(handoff.prompt).toContain('- src/cache.ts (modified)')
    expect(handoff.prompt).toContain('From: Claude Code · claude-sonnet')
    expect(handoff.prompt).toContain('To: Codex · gpt-5-codex')
    expect(handoff.prompt.endsWith(`## New request\n${prompt}`)).toBe(true)
    expect(handoff.request).toBe(prompt)
    expect(handoff.includedTurns).toBe(4)
  })

  test('never carries reasoning or tool output, and says so', () => {
    const handoff = composePortableHandoff(base())
    if (!handoff.ok) throw new Error(handoff.message)
    const kinds = handoff.omitted.map((entry) => [entry.kind, entry.count])
    expect(kinds).toContainEqual(['reasoning', 2])
    expect(kinds).toContainEqual(['tool_output', 2])
    expect(handoff.prompt).toContain('## Not included')
    expect(handoff.prompt).toContain('reasoning summaries (never handed off)')
  })

  test('redacts a secret canary that reached the transcript', () => {
    const canary = ['sk', 'liveCANARY1234567890abcdef'].join('-')
    const handoff = composePortableHandoff(
      base({ turns: [turn(1, `Use the key ${canary} for the test.`, 'Done.')] })
    )
    if (!handoff.ok) throw new Error(handoff.message)
    expect(handoff.prompt).not.toContain(canary)
    expect(handoff.prompt).toContain('[secret redacted]')
  })

  test('a fork carries only the turns up to the fork point', () => {
    const handoff = composePortableHandoff(base({ mode: 'fork', throughTurnId: 'prompt-2' }))
    if (!handoff.ok) throw new Error(handoff.message)
    expect(handoff.prompt).toContain(CONSTRAINT)
    expect(handoff.prompt).not.toContain('Make eviction lazy instead.')
    expect(handoff.prompt).toContain('Forked after turn 2 of 4.')
    expect(handoff.omitted).toContainEqual({
      kind: 'later_turns',
      count: 2,
      label: '2 turns after the fork point',
    })
  })

  test('refuses a fork turn that is not loaded', () => {
    const handoff = composePortableHandoff(base({ mode: 'fork', throughTurnId: 'prompt-99' }))
    expect(handoff).toMatchObject({ ok: false, reason: 'fork_turn_not_found' })
  })

  test('refuses an empty conversation', () => {
    expect(composePortableHandoff(base({ turns: [] }))).toMatchObject({
      ok: false,
      reason: 'nothing_to_hand_off',
    })
  })

  test('an empty new prompt asks for a status report, not for changes', () => {
    const handoff = composePortableHandoff(base({ newPrompt: '   ' }))
    if (!handoff.ok) throw new Error(handoff.message)
    expect(handoff.request).toBe(HANDOFF_DEFAULT_REQUEST)
  })

  test('a large conversation stays inside its budget, keeping the objective and newest turns', () => {
    const long = 'x'.repeat(5_000)
    const turns = Array.from({ length: 80 }, (_, index) =>
      turn(index + 1, index === 0 ? 'The original goal.' : `Step ${index + 1}: ${long}`, long)
    )
    const budget = 12_000
    const handoff = composePortableHandoff(
      base({ turns, budgetChars: budget, historyComplete: false })
    )
    if (!handoff.ok) throw new Error(handoff.message)
    const context = handoff.prompt.slice(0, handoff.prompt.indexOf('## New request'))
    expect(context.length).toBeLessThan(budget + 2_000)
    expect(handoff.prompt).toContain('The original goal.')
    expect(handoff.prompt).toContain('### Turn 80')
    expect(handoff.prompt).not.toContain('### Turn 10\n')
    const omitted = new Map(handoff.omitted.map((entry) => [entry.kind, entry.count]))
    expect(omitted.get('earlier_turns')).toBeGreaterThan(60)
    expect(omitted.has('unloaded_history')).toBe(true)
    expect(omitted.get('truncated_text')).toBeGreaterThan(0)
  })

  test('refuses a prompt that would pass the host bound', () => {
    const handoff = composePortableHandoff(
      base({ newPrompt: 'y'.repeat(HANDOFF_HOST_PROMPT_BYTES) })
    )
    expect(handoff).toMatchObject({ ok: false, reason: 'prompt_too_long' })
  })

  test('measures bytes, not characters', () => {
    const handoff = composePortableHandoff(base({ newPrompt: 'é'.repeat(10) }))
    if (!handoff.ok) throw new Error(handoff.message)
    expect(handoff.bytes).toBe(new TextEncoder().encode(handoff.prompt).byteLength)
  })

  test('composes from the chat projection of real runtime events', () => {
    let seq = 0
    const event = (kind: string, payload: unknown, id: string) =>
      ({
        schemaVersion: 1,
        eventId: id,
        runtimeSessionId: 'session-h',
        harnessRunId: 'run-h',
        generation: 1,
        seq: String(++seq),
        occurredAt: '2026-12-15T10:00:00Z',
        receivedAt: '2026-12-15T10:00:00Z',
        source: 'native',
        sourceEventId: `s${seq}`,
        confidence: 'authoritative',
        classification: 'restricted_local',
        kind,
        payload,
      }) as RuntimeEvent
    const events = [
      event('turn.user_input', { text: 'Port the parser.' }, 'p1'),
      event('turn.assistant_message', { text: 'Ported.' }, 'a1'),
      event('turn.user_input', { text: CONSTRAINT }, 'p2'),
      event('turn.assistant_message', { text: 'Noted.' }, 'a2'),
    ]
    const turns = buildChatTurns(projectTranscriptEvents(events)).turns
    const handoff = composePortableHandoff(base({ turns, mode: 'fork', throughTurnId: 'p2' }))
    if (!handoff.ok) throw new Error(handoff.message)
    expect(handoff.prompt).toContain('Port the parser.')
    expect(handoff.prompt).toContain(CONSTRAINT)
    expect(handoff.prompt).toContain('Assistant: Noted.')
  })

  test('carries the reply, never the stop reason a turn result sends with it', () => {
    // A real harness ends each reply with `turn.result { summary: 'end_turn' }`: the device run of
    // Dec 18 handed off "Assistant: end_turn" for every turn.
    let seq = 0
    const event = (kind: string, payload: unknown, id: string) =>
      ({
        schemaVersion: 1,
        eventId: id,
        runtimeSessionId: 'session-r',
        harnessRunId: 'run-r',
        generation: 1,
        seq: String(++seq),
        occurredAt: '2026-12-18T05:00:00Z',
        receivedAt: '2026-12-18T05:00:00Z',
        source: 'native',
        sourceEventId: `s${seq}`,
        confidence: 'authoritative',
        classification: 'restricted_local',
        kind,
        payload,
      }) as RuntimeEvent
    const events = [
      event('turn.user_input', { text: 'Port the parser.' }, 'p1'),
      event('turn.assistant_delta', { messageId: 'm1', deltaIndex: 0, text: 'Ported it.' }, 'd1'),
      event(
        'turn.assistant_message',
        { messageId: 'm1', supersedes: 'deltas', text: 'Ported it to the new module.' },
        'a1'
      ),
      event('turn.result', { messageId: 'm1', summary: 'end_turn' }, 'r1'),
      event('turn.user_input', { text: CONSTRAINT }, 'p2'),
      event('turn.assistant_message', { messageId: 'm2', text: 'Billing stays as it is.' }, 'a2'),
      event('turn.result', { messageId: 'm2', summary: 'end_turn' }, 'r2'),
    ]
    const turns = buildChatTurns(projectTranscriptEvents(events)).turns
    const handoff = composePortableHandoff(base({ turns }))
    if (!handoff.ok) throw new Error(handoff.message)
    expect(handoff.prompt).toContain('Assistant: Ported it to the new module.')
    expect(handoff.prompt).toContain('Assistant: Billing stays as it is.')
    expect(handoff.prompt).not.toContain('end_turn')
  })
})

describe('handoffBudget', () => {
  test('sizes against the target context, within bounds', () => {
    expect(handoffBudget()).toBe(HANDOFF_DEFAULT_CHARS)
    expect(handoffBudget(1_000)).toBe(HANDOFF_MIN_CHARS)
    expect(handoffBudget(10_000_000)).toBe(HANDOFF_MAX_CHARS)
    expect(handoffBudget(40_000)).toBe(24_000)
  })
})
