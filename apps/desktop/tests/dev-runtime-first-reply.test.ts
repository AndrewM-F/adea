// Time to first visible reply (adea#449): the first reply text is published at once and the rest of
// a streamed reply is batched without losing, reordering or changing any of it.
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createFirstReplyRecorder } from '../../../packages/types/src/first-reply-latency'
import { createAcpEventProducer } from '../shell/src/dev-runtime/harness/acp-event-producer'
import { createDeltaCoalescer } from '../shell/src/dev-runtime/harness/delta-coalescer'
import { createSessionEventLog } from '../shell/src/dev-runtime/harness/events'
import {
  createHostFirstReplyRecorder,
  FIRST_REPLY_TRACE_FILE,
} from '../shell/src/dev-runtime/harness/first-reply'
import { runDeterministicTurn } from '../scripts/first-reply-bench'

const directories: string[] = []
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

const chunk = (text: string, messageId = 'm1') => ({
  sessionUpdate: 'agent_message_chunk',
  messageId,
  content: { type: 'text', text },
})

/** A coalescer on a hand-driven timer, recording what it hands on. */
function manual(options: { maxChars?: number } = {}) {
  const delivered: unknown[] = []
  let fire: (() => void) | undefined
  const coalescer = createDeltaCoalescer({
    deliver: (update) => delivered.push(update),
    setTimer: (run) => {
      fire = run
      return 1
    },
    clearTimer: () => {
      fire = undefined
    },
    ...options,
  })
  return {
    coalescer,
    delivered,
    tick: () => {
      const run = fire
      fire = undefined
      run?.()
    },
    armed: () => fire !== undefined,
  }
}

const texts = (updates: readonly unknown[]) =>
  updates.map((update) => {
    const { sessionUpdate, content } = update as {
      sessionUpdate: string
      content?: { text?: string }
    }
    return sessionUpdate === 'agent_message_chunk' ? content?.text : sessionUpdate
  })

describe('delta coalescer', () => {
  test('hands on the first text of a message at once and batches the rest', () => {
    const { coalescer, delivered, tick, armed } = manual()
    coalescer.push(chunk('Hel'))
    expect(texts(delivered)).toEqual(['Hel'])
    coalescer.push(chunk('lo'))
    coalescer.push(chunk(', '))
    coalescer.push(chunk('world'))
    expect(delivered).toHaveLength(1)
    expect(armed()).toBe(true)
    tick()
    expect(texts(delivered)).toEqual(['Hel', 'lo, world'])
    expect((delivered[1] as { messageId: string }).messageId).toBe('m1')
  })

  test('never lets another update overtake text sent before it', () => {
    const { coalescer, delivered } = manual()
    coalescer.push(chunk('a'))
    coalescer.push(chunk('b'))
    coalescer.push({ sessionUpdate: 'tool_call', toolCallId: 'c1' })
    coalescer.push(chunk('c'))
    coalescer.push({ sessionUpdate: 'permission_request', requestId: 'p1' })
    coalescer.push(chunk('d'))
    coalescer.push({ sessionUpdate: 'prompt_response', stopReason: 'end_turn' })
    expect(texts(delivered)).toEqual([
      'a',
      'b',
      'tool_call',
      'c',
      'permission_request',
      'd',
      'prompt_response',
    ])
  })

  test('the next turn and a new message show their first text at once', () => {
    const { coalescer, delivered } = manual()
    coalescer.push(chunk('one'))
    coalescer.push(chunk(' more'))
    coalescer.push(chunk('second message', 'm2'))
    expect(texts(delivered)).toEqual(['one', ' more', 'second message'])
    coalescer.push({ sessionUpdate: 'prompt_response', stopReason: 'end_turn' })
    coalescer.push(chunk('next turn'))
    expect(texts(delivered).at(-1)).toBe('next turn')
  })

  test('a large batch goes out without waiting for the window', () => {
    const { coalescer, delivered } = manual({ maxChars: 8 })
    coalescer.push(chunk('x'))
    coalescer.push(chunk('1234'))
    coalescer.push(chunk('5678'))
    expect(texts(delivered)).toEqual(['x', '12345678'])
  })

  test('close flushes, and failures and empty chunks pass straight through', () => {
    const { coalescer, delivered } = manual()
    coalescer.push(chunk('a'))
    coalescer.push(chunk('b'))
    coalescer.push({ sessionUpdate: 'agent_message_chunk', content: { type: 'image' } })
    coalescer.push(chunk('c'))
    coalescer.close()
    coalescer.push(chunk('d'))
    coalescer.push({ sessionUpdate: 'prompt_response', stopReason: 'error', errorMessage: 'no' })
    expect(texts(delivered)).toEqual(['a', 'b', undefined, 'c', 'd', 'prompt_response'])
  })
})

describe('first reply through the host path', () => {
  test('the first delta is published synchronously, before any batching window', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'adea-first-delta-'))
    directories.push(dataDir)
    const log = createSessionEventLog({
      dataDir,
      scope: { accountId: 'a', workspaceId: 'w', runtimeNodeId: 'n' },
    })
    const producer = createAcpEventProducer({
      events: log,
      session: { id: 's1', generation: 1 },
      harnessRunId: 'r1',
    })
    const published: string[] = []
    log.subscribe('s1', (event) => published.push(event.kind))
    const coalescer = createDeltaCoalescer({
      deliver: (update) => producer.observe(update),
      windowMs: 60_000,
    })
    coalescer.push(chunk('Hi'))
    // No await, no timer: the reader already has the first text.
    expect(published).toEqual(['turn.assistant_delta'])
    for (let index = 0; index < 300; index += 1) coalescer.push(chunk(` t${index}`))
    expect(published).toEqual(['turn.assistant_delta'])
    coalescer.push({ sessionUpdate: 'prompt_response', stopReason: 'end_turn' })
    expect(published).toEqual([
      'turn.assistant_delta',
      'turn.assistant_delta',
      'turn.assistant_message',
      'turn.result',
    ])
    const message = log.events().find((event) => event.kind === 'turn.assistant_message')
    const expected = ['Hi', ...Array.from({ length: 300 }, (_, index) => ` t${index}`)].join('')
    expect(message?.payload).toMatchObject({ text: expected })
  })

  test('deterministic fixture: first visible text follows provider text within one frame', async () => {
    const recorder = createFirstReplyRecorder()
    const sample = await runDeterministicTurn({
      recorder,
      key: 'regression',
      coalesce: true,
      history: 300,
      dimensions: {
        start: 'warm',
        checkout: 'existing',
        host: 'local',
        route: 'in_process',
        harness: 'fixture',
      },
    })
    expect(sample.trace.outcome).toBe('replied')
    const { first_provider_text: provider, first_visible_text: visible } = sample.trace.marks
    expect(provider).toBeDefined()
    expect(visible).toBeDefined()
    // A burst of 200 chunks in one read used to be appended one event each before the first
    // frame; now it is one batch. Generous bound so a loaded runner does not flake.
    expect(visible! - provider!).toBeLessThan(25)
    expect(sample.replyEvents).toBeLessThan(20)
    expect(Number.isFinite(sample.completeVisibleMs)).toBe(true)
  }, 30_000)
})

describe('host first-reply recorder', () => {
  test('keeps traces in memory and writes a local file only when asked to', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'adea-first-reply-trace-'))
    directories.push(dataDir)
    const dimensions = {
      start: 'cold',
      checkout: 'existing',
      host: 'local',
      route: 'local',
      harness: 'codex',
    } as const
    const quiet = createHostFirstReplyRecorder({ dataDir, env: {} })
    quiet.begin('s1', dimensions)
    quiet.mark('s1', 'first_provider_text')
    quiet.publish('s1')
    expect(quiet.traces()).toHaveLength(1)
    expect(() => readFileSync(join(dataDir, FIRST_REPLY_TRACE_FILE))).toThrow()

    const traced = createHostFirstReplyRecorder({ dataDir, env: { ADEA_FIRST_REPLY_TRACE: '1' } })
    traced.begin('s2', dimensions)
    traced.fail('s2', 'auth_required')
    const lines = readFileSync(join(dataDir, FIRST_REPLY_TRACE_FILE), 'utf8').trim().split('\n')
    expect(lines).toHaveLength(1)
    expect(JSON.parse(lines[0]!)).toMatchObject({
      key: 's2',
      outcome: 'failed',
      failure: { phase: 'accepted', code: 'auth_required' },
    })
  })
})
