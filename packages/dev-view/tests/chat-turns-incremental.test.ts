// The incremental Dev chat fold (#367): `createChatTurnFold().build` reuses the turns of the last
// pass and must give exactly what `buildChatTurns` gives over the same rows, frame after frame,
// while a bounded window slides. Recorded fixture conversations and seeded generated sequences are
// replayed one event per frame; the generator mixes the identities that join turns (an approval
// answered turns later, a call, a command or a summary that a later turn extends, a run end and
// the session end that tells it) with streamed replies, hidden lifecycle kinds and eviction.
import { describe, expect, test } from 'bun:test'
import type { RuntimeEvent } from '@adea-ai/types/dev-runtime'

import { projectTranscriptEvents, type ChatTranscriptItem } from '../src/chat/presentation'
import {
  buildChatTurns,
  createChatTurnFold,
  type ChatTurnFold,
  type ChatTurnProjection,
} from '../src/chat/model/turns'
import { createChatPresentationIdentity } from '../src/chat/model/identity'
import {
  callEvents,
  cancelledEvents,
  failedEvents,
  hostileEvents,
  largeEvents,
  longApprovalEvents,
  resultEdgeEvents,
  resultEvents,
  richEvents,
} from '../src/chat/visual-fixture-data'
import { chatWorkload } from '../../../scripts/performance/chat-performance-budgets'

/** A small deterministic generator (mulberry32), so a failing seed can be replayed. */
function random(seed: number) {
  let state = seed >>> 0
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0
    let value = state
    value = Math.imul(value ^ (value >>> 15), value | 1)
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61)
    return ((value ^ (value >>> 14)) >>> 0) / 4_294_967_296
  }
  return {
    next,
    int: (below: number) => Math.floor(next() * below),
    pick: <T>(values: readonly T[]): T => values[Math.floor(next() * values.length)]!,
    chance: (probability: number) => next() < probability,
  }
}

/** A conversation of `length` events whose identities are shared across turns on purpose. */
function generated(seed: number, length: number): RuntimeEvent[] {
  const rng = random(seed)
  const events: RuntimeEvent[] = []
  const runs = ['run-1', 'run-2']
  const requests: { id: string; requestId: string; family: 'approval' | 'question' }[] = []
  const deltaIndex = new Map<string, number>()
  const terminalSequence = new Map<string, number>()
  const revision = new Map<string, number>()
  let message = 0
  const push = (kind: string, payload: unknown, over: Partial<RuntimeEvent> = {}): RuntimeEvent => {
    const seq = events.length + 1
    const event = {
      schemaVersion: 1,
      eventId: `e${seed}-${seq}`,
      runtimeSessionId: 'session-1',
      harnessRunId: rng.chance(0.85) ? runs[0]! : runs[1]!,
      generation: 1,
      seq: String(seq),
      occurredAt: '2026-12-11T10:00:00.000Z',
      receivedAt: '2026-12-11T10:00:00.000Z',
      source: 'native',
      sourceEventId: `s${seed}-${seq}`,
      confidence: 'authoritative',
      classification: 'workspace_private',
      kind: kind as RuntimeEvent['kind'],
      payload,
      ...over,
    } as RuntimeEvent
    events.push(event)
    return event
  }
  const phases = ['requested', 'started', 'progress', 'completed', 'failed', 'cancelled'] as const
  const calls = ['c0', 'c1', 'c2', 'c3', 'c4', 'c5']
  while (events.length < length) {
    const roll = rng.next()
    if (roll < 0.08) {
      push('turn.user_input', { text: `Prompt ${events.length}` }, { source: 'host' })
    } else if (roll < 0.36) {
      // A streamed reply: identified fragments, legacy ones, a secret split across two.
      if (rng.chance(0.15)) message += 1
      const messageId = `m${message}`
      const index = deltaIndex.get(messageId) ?? 0
      const identified = rng.chance(0.7)
      if (identified) deltaIndex.set(messageId, index + 1)
      const text = rng.pick(['Hello ', 'world. ', '\r', '\n', '', 'sk-abcd', 'efghijkl ', '  '])
      push('turn.assistant_delta', identified ? { messageId, deltaIndex: index, text } : { text }, {
        harnessRunId: 'run-1',
      })
    } else if (roll < 0.42) {
      const messageId = `m${rng.int(message + 1)}`
      if (rng.chance(0.6)) {
        push(
          'turn.assistant_message',
          { messageId, text: `Final ${messageId}.`, supersedes: 'deltas' },
          { harnessRunId: 'run-1' }
        )
        message += 1
      } else
        push(
          'turn.result',
          rng.chance(0.5) ? { messageId, summary: 'Summary.', isError: rng.chance(0.3) } : {},
          { harnessRunId: 'run-1' }
        )
    } else if (roll < 0.54) {
      const phase = rng.pick(phases)
      const callId = rng.pick(calls)
      const parent = rng.chance(0.5) ? { parentCallId: rng.pick(calls) } : {}
      const extra = {
        ...parent,
        ...(rng.chance(0.5) ? { name: rng.pick(['bash', 'read', 'edit']) } : {}),
        ...(rng.chance(0.3) ? { durationMs: rng.int(5_000) } : {}),
      }
      push(
        rng.chance(0.8) ? `tool.${phase}` : 'subagent.observed',
        { schemaVersion: 1, callId, phase, permissionEligibility: 'unknown', ...extra },
        { harnessRunId: 'run-1' }
      )
    } else if (roll < 0.62) {
      const terminalId = rng.pick(['t1', 't2'])
      const sequence = (terminalSequence.get(terminalId) ?? 0) + (rng.chance(0.2) ? 0 : 1)
      terminalSequence.set(terminalId, sequence)
      const finished = rng.chance(0.15)
      push(
        'terminal.output',
        finished
          ? {
              schemaVersion: 1,
              terminalId,
              commandId: 'c',
              sequence: String(sequence),
              phase: 'finished',
              status: 'succeeded',
              stream: 'combined',
              exitCode: 0,
              durationMs: 10,
            }
          : {
              schemaVersion: 1,
              terminalId,
              commandId: 'c',
              sequence: String(sequence),
              phase: 'output',
              status: 'running',
              stream: rng.pick(['stdout', 'stderr', 'combined']),
              text: rng.pick(['ok\n', '\u001b[31mred\u001b[0m\n', 'token sk-0123456789\n']),
            },
        { harnessRunId: 'run-1' }
      )
    } else if (roll < 0.66) {
      push(
        'test_run.observed',
        {
          schemaVersion: 1,
          testRunId: rng.pick(['r1', 'r2']),
          status: rng.pick(['running', 'passed', 'failed']),
          summary: { passed: rng.int(9), failed: rng.int(3) },
        },
        { harnessRunId: 'run-1' }
      )
    } else if (roll < 0.7) {
      push(
        'failure.observed',
        { schemaVersion: 1, failureId: `f${rng.int(3)}`, message: 'boom' },
        { harnessRunId: 'run-1' }
      )
    } else if (roll < 0.75) {
      const summaryId = rng.pick(['think-1', 'think-2'])
      const next = (revision.get(summaryId) ?? 0) + rng.int(3) - 1
      revision.set(summaryId, next)
      push(
        'turn.reasoning_summary',
        {
          schemaVersion: 1,
          provenance: 'source_reported',
          visibility: 'user_visible',
          format: 'snapshot',
          revision: Math.max(0, next),
          summaryId,
          text: `Thinking ${next}`,
          status: rng.pick(['streaming', 'streaming', 'completed']),
        },
        { harnessRunId: 'run-1' }
      )
    } else if (roll < 0.79) {
      const stepId = rng.pick(['s1', 's2', 's3'])
      const key = `method:${stepId}`
      const next = (revision.get(key) ?? 0) + 1
      revision.set(key, next)
      push(
        'turn.method_step_summary',
        {
          schemaVersion: 1,
          provenance: 'source_reported',
          visibility: 'user_visible',
          format: 'snapshot',
          revision: next,
          methodId: rng.pick(['method-1', 'method-2']),
          stepId,
          position: rng.int(3),
          title: `Step ${stepId}`,
          text: '',
          status: rng.pick(['running', 'completed']),
        },
        { harnessRunId: 'run-1' }
      )
    } else if (roll < 0.84) {
      const family = rng.chance(0.6) ? 'approval' : 'question'
      const requestId = `req-${rng.int(4)}`
      const event = push(
        `${family}.requested`,
        family === 'approval'
          ? {
              schemaVersion: 1,
              requestId,
              eligibility: { eligible: false, reason: 'response_unavailable' },
              prompt: 'Run the tests?',
            }
          : {
              schemaVersion: 1,
              requestId,
              eligibility: { eligible: false, reason: 'response_unavailable' },
              questions: [{ id: 'target', prompt: 'Which target?', required: true, kind: 'text' }],
            },
        { harnessRunId: 'run-1' }
      )
      requests.push({ id: event.eventId, requestId, family })
    } else if (roll < 0.9 && requests.length > 0) {
      // An outcome, often for a request several turns back; sometimes one that conflicts.
      const request = rng.pick(requests)
      const family = rng.chance(0.9)
        ? request.family
        : request.family === 'approval'
          ? 'question'
          : 'approval'
      const expired = rng.chance(0.2)
      const decision = expired
        ? 'expired'
        : family === 'approval'
          ? rng.pick(['approved', 'denied'])
          : 'answered'
      push(
        `${family}.${expired ? 'expired' : 'resolved'}`,
        {
          schemaVersion: 1,
          requestId: rng.chance(0.9) ? request.requestId : 'req-other',
          requestEventId: request.id,
          decision,
          ...(decision === 'answered'
            ? { answers: [{ questionId: 'target', kind: 'text', text: 'prod' }] }
            : {}),
        },
        { harnessRunId: 'run-1' }
      )
    } else if (roll < 0.95) {
      // A run's end, and sometimes the session end that tells it, possibly turns apart.
      const outcome = rng.pick(['failed', 'cancelled', 'disconnected'])
      const run = rng.pick(runs)
      push(`run.${outcome}`, { harnessRunId: run }, { source: 'host' })
      if (rng.chance(0.5)) push(`session.${outcome}`, { harnessRunId: run }, { source: 'host' })
    } else {
      push(rng.pick(['run.ready', 'usage.observed', 'queue.updated', 'tool.progress']), {
        name: 'bash',
      })
    }
  }
  return events
}

const sortedLinks = (projection: ChatTurnProjection) =>
  [...projection.entryByEventId].toSorted(([left], [right]) => (left < right ? -1 : 1))

/** The rows a bounded window shows, as the accumulator and the projection hand them over. */
function rows(window: readonly RuntimeEvent[], evicted: boolean): readonly ChatTranscriptItem[] {
  return projectTranscriptEvents(window, undefined, {
    assistantContextLost: evicted && window[0]?.kind === 'turn.assistant_delta',
  })
}

/** Replay `events` one per frame into a window of `limit`, checking every frame. */
function replay(
  events: readonly RuntimeEvent[],
  limit: number,
  fold: ChatTurnFold = createChatTurnFold()
) {
  let frames = 0
  for (let end = 1; end <= events.length; end += 1) {
    const start = Math.max(0, end - limit)
    const items = rows(events.slice(start, end), start > 0)
    const incremental = fold.build(items)
    const whole = buildChatTurns(items)
    expect(incremental.turns).toEqual(whole.turns)
    expect(sortedLinks(incremental)).toEqual(sortedLinks(whole))
    frames += 1
  }
  return frames
}

describe('incremental chat fold', () => {
  test('recorded fixture conversations fold the same, frame by frame', () => {
    for (const events of [
      richEvents,
      callEvents,
      resultEvents,
      resultEdgeEvents,
      longApprovalEvents,
      hostileEvents,
      failedEvents,
      cancelledEvents,
      largeEvents,
    ]) {
      replay(events, 1_000)
      replay(events, 7)
    }
    // The performance lane's workload, through a window that slides.
    expect(replay(chatWorkload(240), 120)).toBe(240)
  }, 60_000)

  test('generated sequences with cross-turn identities fold the same while the window slides', () => {
    let frames = 0
    let expected = 0
    for (let seed = 1; seed <= 24; seed += 1) {
      const events = generated(seed, 260)
      expected += events.length
      frames += replay(events, seed % 3 === 0 ? 1_000 : 40 + seed * 3)
    }
    expect(frames).toBe(expected)
  }, 60_000)

  test('a prompt put on the command line and its echo are one turn, frame by frame', () => {
    const base = generated(7, 1)[0]!
    const at = (
      seq: number,
      kind: RuntimeEvent['kind'],
      payload: unknown,
      source: RuntimeEvent['source'] = 'native'
    ) =>
      ({
        ...base,
        eventId: `l${seq}`,
        sourceEventId: `l${seq}`,
        seq: String(seq),
        harnessRunId: 'run-1',
        kind,
        payload,
        source,
      }) as RuntimeEvent
    const events = [
      at(1, 'turn.user_input', { text: 'Fix it', transport: 'launch_argv' }, 'host'),
      // OpenCode's session is found in between.
      at(2, 'terminal.transcript_reference', { format: 'opencode-server' }, 'host'),
      at(3, 'turn.user_input', { text: 'Fix it', transport: 'native_log' }),
      at(4, 'turn.assistant_message', { text: 'Done.' }),
      at(5, 'turn.user_input', { text: 'Fix it', transport: 'native_log' }),
    ]
    for (const limit of [2, 3, 5]) replay(events, limit)
    const { turns } = createChatTurnFold().build(rows(events, false))
    expect(turns.map((turn) => turn.id)).toEqual(['l1', 'l5'])
    expect(turns[0]?.entries.map((entry) => entry.id)).toEqual(['l4'])
  })

  test('the generated sequences exercise the cross-turn joins the fold must keep', () => {
    // Without these the equivalence above would prove little: an outcome settling a request
    // from an earlier turn, a call extended from a later turn, and a run end told by a session
    // end in another turn all occur.
    let settledAcross = 0
    let callAcross = 0
    let toldAcross = 0
    for (let seed = 1; seed <= 24; seed += 1) {
      const items = rows(generated(seed, 260), false)
      const turnOf = new Map<string, number>()
      let turn = 0
      for (const item of items) {
        if (item.kind === 'turn.user_input') turn += 1
        turnOf.set(item.id, turn)
      }
      const built = buildChatTurns(items)
      for (const drawn of built.turns)
        for (const entry of drawn.entries) {
          if ((entry.type === 'approval' || entry.type === 'question') && entry.outcome)
            if (turnOf.get(entry.outcome.eventId) !== turnOf.get(entry.id)) settledAcross += 1
          if (
            entry.type === 'call' &&
            entry.eventIds.some((id) => turnOf.get(id) !== turnOf.get(entry.id))
          )
            callAcross += 1
        }
      const shown = new Set(built.entryByEventId.keys())
      for (const item of items)
        if (item.kind.startsWith('run.') && !shown.has(item.id) && item.kind !== 'run.ready') {
          const session = items.find(
            (other) =>
              other.kind === item.kind.replace('run.', 'session.') &&
              (other.event?.payload as { harnessRunId?: string } | undefined)?.harnessRunId ===
                (item.event?.payload as { harnessRunId?: string } | undefined)?.harnessRunId &&
              turnOf.get(other.id) !== turnOf.get(item.id)
          )
          if (session) toldAcross += 1
        }
    }
    expect(settledAcross).toBeGreaterThan(0)
    expect(callAcross).toBeGreaterThan(0)
    expect(toldAcross).toBeGreaterThan(0)
  }, 30_000)

  test('a streamed delta keeps every other turn object, and a full window refolds only its ends', () => {
    // Events 95 to 294, then 96 to 295: a delta arrives in the newest turn and the lead turn
    // loses its oldest event.
    const events = chatWorkload(300)
    const fold = createChatTurnFold()
    const limit = 200
    const first = fold.build(rows(events.slice(0, 295).slice(-limit), true))
    const next = fold.build(rows(events.slice(0, 296).slice(-limit), true))
    expect(next).toEqual(buildChatTurns(rows(events.slice(0, 296).slice(-limit), true)))
    // The oldest turn lost an event and the newest gained one; the ones between are the same objects.
    const kept = next.turns.filter((turn) => first.turns.includes(turn))
    expect(kept.length).toBe(next.turns.length - 2)
    expect(next.turns.at(-1)).not.toBe(first.turns.at(-1))
  })

  test('a turn is kept only when every row is the same row, not only its first and its length', () => {
    const events = generated(3, 40)
    const prompt = events.find((event) => event.kind === 'turn.user_input')!
    const reply = (text: string, id: string): RuntimeEvent => ({
      ...prompt,
      eventId: id,
      sourceEventId: id,
      seq: '1000',
      kind: 'turn.assistant_message',
      payload: { text },
    })
    const fold = createChatTurnFold()
    const before = rows([prompt, reply('first', 'r1')], false)
    const after = rows([prompt, reply('second', 'r2')], false)
    fold.build(before)
    expect(fold.build(after)).toEqual(buildChatTurns(after))
  })

  test('presented turns, keys and kept objects are the same as presenting the whole fold', () => {
    for (const seed of [2, 5, 11]) {
      const events = generated(seed, 200)
      const fold = createChatTurnFold()
      const incremental = createChatPresentationIdentity()
      const whole = createChatPresentationIdentity()
      let previousShown: ReturnType<typeof incremental.present> | undefined
      let previousExpected: ReturnType<typeof whole.present> | undefined
      for (let end = 1; end <= events.length; end += 1) {
        const start = Math.max(0, end - 60)
        const items = rows(events.slice(start, end), start > 0)
        const shown = incremental.present(fold.build(items))
        const expected = whole.present(buildChatTurns(items))
        expect(shown.turns).toEqual(expected.turns)
        // A turn the whole presentation keeps is kept here too, and no other: views see the same changes.
        if (previousShown && previousExpected)
          expect(shown.turns.map((turn) => previousShown!.turns.includes(turn))).toEqual(
            expected.turns.map((turn) => previousExpected!.turns.includes(turn))
          )
        previousShown = shown
        previousExpected = expected
      }
    }
  }, 60_000)
})
