import { afterEach, describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { decodeRuntimeAssistantPayload } from '@adea-ai/types/dev-runtime'

import {
  createAcpEventProducer,
  providerQualifiedModel,
} from '../shell/src/dev-runtime/harness/acp-event-producer'
import { createSessionEventLog } from '../shell/src/dev-runtime/harness/events'

const directories: string[] = []
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})
const scope = { accountId: 'a', workspaceId: 'w', runtimeNodeId: 'n' }
const lineDigest = (line: string) =>
  createHash('sha256').update(line, 'utf8').digest('hex').slice(0, 16)

function setup(model?: { providerId: string; modelId: string }, worktreeRoot?: string) {
  const dataDir = mkdtempSync(join(tmpdir(), 'adea-acp-producer-'))
  directories.push(dataDir)
  const log = createSessionEventLog({ dataDir, scope })
  const producer = createAcpEventProducer({
    events: log,
    session: { id: 'session-1', generation: 1 },
    harnessRunId: 'run-1',
    ...(model ? { model } : {}),
    ...(worktreeRoot ? { worktreeRoot } : {}),
  })
  return { log, producer }
}

describe('ACP structured-update producer', () => {
  test('records a call from request to completion as the harness reported it', () => {
    const { log, producer } = setup()
    expect(
      producer.observe({ sessionUpdate: 'tool_call', toolCallId: 'call-1', title: 'read' })
    ).toMatchObject({ outcome: 'appended' })
    producer.observe({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'call-1',
      status: 'in_progress',
    })
    producer.observe({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'call-1',
      status: 'completed',
      rawOutput: { bytes: 12 },
      durationMs: 40,
    })
    const events = log.events()
    expect(events.map((event) => event.kind)).toEqual([
      'tool.requested',
      'tool.progress',
      'tool.completed',
    ])
    expect(events[2]!.payload).toMatchObject({
      callId: 'call-1',
      phase: 'completed',
      permissionEligibility: 'unknown',
      output: { type: 'inline', value: { bytes: 12 } },
      durationMs: 40,
    })
    expect(events.every((event) => event.source === 'acp')).toBe(true)
    expect(events.every((event) => event.classification === 'restricted_local')).toBe(true)
    // Nothing was inferred: no parent and no duration where the harness gave none.
    expect(events[0]!.payload).not.toHaveProperty('parentCallId')
    expect(events[0]!.payload).not.toHaveProperty('durationMs')
  })

  test('streams the harness reply as deltas, then settles it with the message and a result', () => {
    const { log, producer } = setup()
    const chunk = (text: string, messageId = 'msg_1') => ({
      sessionUpdate: 'agent_message_chunk',
      messageId,
      content: { type: 'text', text },
    })
    expect(producer.observe(chunk('po'))).toMatchObject({ outcome: 'appended' })
    producer.observe(chunk('ng'))
    producer.observe({
      sessionUpdate: 'agent_thought_chunk',
      content: { type: 'text', text: 'hm' },
    })
    expect(producer.observe({ sessionUpdate: 'agent_message_chunk' })).toMatchObject({
      outcome: 'ignored',
    })
    producer.observe({ sessionUpdate: 'prompt_response', stopReason: 'end_turn' })
    const events = log.events()
    expect(events.map((event) => event.kind)).toEqual([
      'turn.assistant_delta',
      'turn.assistant_delta',
      'turn.assistant_message',
      'turn.result',
    ])
    expect(events[1]!.payload).toEqual({ messageId: 'msg_1', deltaIndex: 1, text: 'ng' })
    expect(events[2]!.payload).toEqual({ messageId: 'msg_1', text: 'pong', supersedes: 'deltas' })
    expect(events[3]!.payload).toEqual({ messageId: 'msg_1', summary: 'end_turn' })
    // A second turn is a new message with its own deltas.
    producer.observe(chunk('again', 'msg_2'))
    producer.observe({ sessionUpdate: 'prompt_response', stopReason: 'end_turn' })
    const next = log.events().slice(4)
    expect(next.map((event) => event.kind)).toEqual([
      'turn.assistant_delta',
      'turn.assistant_message',
      'turn.result',
    ])
    expect(next[0]!.payload).toMatchObject({ messageId: 'msg_2', deltaIndex: 0 })
    // A turn that produced no reply writes nothing.
    expect(
      producer.observe({ sessionUpdate: 'prompt_response', stopReason: 'cancelled' })
    ).toMatchObject({
      outcome: 'ignored',
    })
  })

  test('a turn the harness ended with an error is a failed result with its own reason (#255)', () => {
    const { log, producer } = setup()
    // No reply at all: the failure is still recorded, so the turn does not read as finished.
    expect(
      producer.observe({
        sessionUpdate: 'prompt_response',
        stopReason: 'error',
        errorMessage: 'Insufficient\n balance',
      })
    ).toMatchObject({ outcome: 'appended' })
    const [first] = log.events()
    expect(first!.kind).toBe('turn.result')
    expect(first!.payload).toMatchObject({ summary: 'Insufficient balance', isError: true })
    // A reply followed by an error marks that reply's result failed; no reason gets a fallback.
    producer.observe({
      sessionUpdate: 'agent_message_chunk',
      messageId: 'msg_9',
      content: { type: 'text', text: 'partial' },
    })
    producer.observe({ sessionUpdate: 'prompt_response', stopReason: 'error' })
    const result = log.events().at(-1)!
    expect(result.kind).toBe('turn.result')
    expect(result.payload).toEqual({
      messageId: 'msg_9',
      summary: 'The harness ended this turn with an error.',
      isError: true,
    })
    // Two failed turns without replies get distinct identities.
    producer.observe({ sessionUpdate: 'prompt_response', stopReason: 'error' })
    const ids = log
      .events()
      .filter((event) => event.kind === 'turn.result')
      .map((event) => (event.payload as { messageId: string }).messageId)
    expect(new Set(ids).size).toBe(3)
  })

  test("a failed result carries the driver's failure class, and the harness's words are redacted (#420)", () => {
    const { log, producer } = setup()
    const failure = {
      class: 'usage_limit',
      code: 'limit_exceeded',
      providerCode: 'api_error_429',
      retryable: true,
      resetAt: '2026-12-18T15:00:00.000Z',
      scope: 'account',
    }
    producer.observe({
      sessionUpdate: 'prompt_response',
      stopReason: 'error',
      errorMessage: 'limit hit, see https://user:pass@example.test/usage?access_token=abc',
      failure,
    })
    const payload = decodeRuntimeAssistantPayload('turn.result', log.events().at(-1)!.payload)
    expect(payload).toMatchObject({
      summary: 'limit hit, see https://example.test/usage',
      isError: true,
      failure,
    })
    // A failure that is not one the drivers build, or on a turn that did not fail, is dropped.
    producer.observe({
      sessionUpdate: 'prompt_response',
      stopReason: 'error',
      failure: { class: 'usage_limit', code: 'unavailable', retryable: true },
    })
    expect(log.events().at(-1)!.payload).not.toHaveProperty('failure')
    producer.observe({
      sessionUpdate: 'agent_message_chunk',
      messageId: 'msg_ok',
      content: { type: 'text', text: 'done' },
    })
    producer.observe({ sessionUpdate: 'prompt_response', stopReason: 'end_turn', failure })
    expect(log.events().at(-1)!.payload).toEqual({ messageId: 'msg_ok', summary: 'end_turn' })
  })

  test('a long harness error is cut on a code-point boundary, never inside a surrogate pair', () => {
    const { log, producer } = setup()
    // The pair straddles the 1023-unit cut, and a lone surrogate from the harness is replaced.
    const errorMessage = `${'a'.repeat(1022)}\u{1F600}${'b'.repeat(64)}\uD800`
    expect(
      producer.observe({ sessionUpdate: 'prompt_response', stopReason: 'error', errorMessage })
    ).toMatchObject({ outcome: 'appended' })
    const result = log.events().at(-1)!
    expect(result.kind).toBe('turn.result')
    const payload = decodeRuntimeAssistantPayload('turn.result', result.payload)
    const summary = payload.summary!
    expect(summary.isWellFormed()).toBe(true)
    expect(summary).toBe(`${'a'.repeat(1022)}…`)
    // One unit later the whole pair fits before the cut.
    producer.observe({
      sessionUpdate: 'prompt_response',
      stopReason: 'error',
      errorMessage: `${'a'.repeat(1021)}\u{1F600}${'b'.repeat(64)}`,
    })
    const next = decodeRuntimeAssistantPayload('turn.result', log.events().at(-1)!.payload)
    expect(next.summary).toBe(`${'a'.repeat(1021)}\u{1F600}…`)
  })

  test('an update never claims a start the harness did not announce', () => {
    const { log, producer } = setup()
    producer.observe({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'call-2',
      status: 'in_progress',
    })
    expect(log.events().map((event) => event.kind)).toEqual(['tool.progress'])
    expect(
      producer.observe({
        sessionUpdate: 'tool_call_update',
        toolCallId: 'call-2',
        status: 'pending',
      })
    ).toMatchObject({ outcome: 'ignored' })
    producer.observe({ sessionUpdate: 'tool_call', toolCallId: 'call-3', status: 'in_progress' })
    expect(log.events().at(-1)!.kind).toBe('tool.started')
  })

  test('an identical retry is a duplicate and a different report is a new fact', () => {
    const { log, producer } = setup()
    const update = { sessionUpdate: 'tool_call', toolCallId: 'call-1', rawInput: { b: 1, a: 2 } }
    expect(producer.observe(update).outcome).toBe('appended')
    expect(
      producer.observe({
        sessionUpdate: 'tool_call',
        toolCallId: 'call-1',
        rawInput: { a: 2, b: 1 },
      }).outcome
    ).toBe('duplicate')
    expect(producer.observe({ ...update, rawInput: { a: 3, b: 1 } }).outcome).toBe('appended')
    expect(log.events()).toHaveLength(2)
  })

  test('records a named parent, an explicit root, and only those', () => {
    const { log, producer } = setup()
    producer.observe({ sessionUpdate: 'tool_call', toolCallId: 'parent', parentToolCallId: null })
    producer.observe({
      sessionUpdate: 'tool_call',
      toolCallId: 'child',
      parentToolCallId: 'parent',
    })
    const [root, child] = log.events()
    expect(root!.payload).toMatchObject({ parentCallId: null })
    expect(child!.payload).toMatchObject({ parentCallId: 'parent' })
  })

  test('leaves out input or output that does not fit instead of truncating it', () => {
    const { log, producer } = setup()
    producer.observe({
      sessionUpdate: 'tool_call',
      toolCallId: 'big',
      rawInput: 'x'.repeat(40 * 1024),
      rawOutput: { ok: true },
    })
    const payload = log.events()[0]!.payload as Record<string, unknown>
    expect(payload).not.toHaveProperty('input')
    expect(payload['output']).toEqual({ type: 'inline', value: { ok: true } })
  })

  test('refuses malformed updates and reports a conflicting parent instead of fixing it', () => {
    const { log, producer } = setup()
    expect(producer.observe('nope')).toMatchObject({ outcome: 'refused' })
    expect(producer.observe({ sessionUpdate: 'tool_call', toolCallId: '../x' })).toMatchObject({
      outcome: 'refused',
    })
    expect(
      producer.observe({ sessionUpdate: 'tool_call', toolCallId: 'a', parentToolCallId: 7 })
    ).toMatchObject({ outcome: 'refused' })
    producer.observe({ sessionUpdate: 'tool_call', toolCallId: 'a', parentToolCallId: 'p' })
    expect(
      producer.observe({
        sessionUpdate: 'tool_call_update',
        toolCallId: 'a',
        status: 'completed',
        parentToolCallId: 'other',
      })
    ).toMatchObject({ outcome: 'refused' })
    expect(log.events()).toHaveLength(1)
  })

  test('unknown ACP updates are ignored, not mapped to something else', () => {
    const { log, producer } = setup()
    expect(producer.observe({ sessionUpdate: 'agent_message_chunk' })).toMatchObject({
      outcome: 'ignored',
    })
    expect(producer.observe({ sessionUpdate: 'agent_thought_chunk' })).toMatchObject({
      outcome: 'ignored',
    })
    expect(log.events()).toHaveLength(0)
  })

  test('advertised commands become one commands.available fact per change, bounded and never truncated', () => {
    const { log, producer } = setup()
    const update = (availableCommands: unknown) => ({
      sessionUpdate: 'available_commands_update',
      availableCommands,
    })
    expect(
      producer.observe(
        update([
          { name: '/review', description: '  Review the current changes  ' },
          { name: 'compact' },
          { name: 'web', description: 'Search the web', input: { hint: 'query' } },
          { name: 'has space' },
          { name: 'compact' },
          { name: 'long', description: 'x'.repeat(300) },
          { description: 'no name' },
          'not a record',
        ])
      )
    ).toMatchObject({ outcome: 'appended' })
    expect(producer.observe(update([{ name: 'review' }]))).toMatchObject({ outcome: 'appended' })
    // The same set again is not a new fact.
    expect(producer.observe(update([{ name: 'review' }]))).toMatchObject({ outcome: 'duplicate' })
    expect(producer.observe(update('nope'))).toMatchObject({ outcome: 'refused' })
    const events = log.events()
    expect(events.map((event) => event.kind)).toEqual(['commands.available', 'commands.available'])
    expect(events[0]!.payload).toEqual({
      schemaVersion: 1,
      commands: [
        { name: 'review', description: 'Review the current changes' },
        { name: 'compact' },
        { name: 'web', description: 'Search the web', takesInput: true },
        { name: 'long' },
      ],
    })
    expect(events[0]).toMatchObject({
      source: 'acp',
      confidence: 'authoritative',
      classification: 'workspace_metadata',
    })
  })

  test('a plan update is the whole plan as the harness sent it, recorded once per change', () => {
    const { log, producer } = setup()
    const plan = (entries: unknown[]) => ({ sessionUpdate: 'plan', entries })
    expect(
      producer.observe(
        plan([
          { content: 'Read the failing test', priority: 'high', status: 'completed' },
          { content: 'Fix the parser', priority: 'medium', status: 'in_progress' },
          { content: 'Run the suite', priority: 'low', status: 'pending' },
        ])
      )
    ).toMatchObject({ outcome: 'appended' })
    // The same plan again is no new fact; a changed plan is.
    expect(
      producer.observe(
        plan([
          { content: 'Read the failing test', priority: 'high', status: 'completed' },
          { content: 'Fix the parser', priority: 'medium', status: 'in_progress' },
          { content: 'Run the suite', priority: 'low', status: 'pending' },
        ])
      )
    ).toEqual({ outcome: 'duplicate' })
    producer.observe(plan([{ content: 'Read the failing test', status: 'completed' }]))
    const events = log.events()
    expect(events.map((event) => event.kind)).toEqual(['plan.observed', 'plan.observed'])
    expect(events[0]!.payload).toEqual({
      schemaVersion: 1,
      planId: 'acp-plan-run-1',
      // ACP reports no status for the plan as a whole, and nothing is counted.
      status: 'unknown',
      items: [
        { id: 'entry-1', title: 'Read the failing test', status: 'completed' },
        { id: 'entry-2', title: 'Fix the parser', status: 'in_progress' },
        { id: 'entry-3', title: 'Run the suite', status: 'pending' },
      ],
      complete: true,
    })
    expect(events[1]!.payload).toMatchObject({ planId: 'acp-plan-run-1', complete: true })
    expect(events.every((event) => event.source === 'acp')).toBe(true)
    expect(events.every((event) => event.classification === 'workspace_private')).toBe(true)
    // An empty plan is a report that there is no plan left.
    expect(producer.observe(plan([]))).toMatchObject({ outcome: 'appended' })
  })

  test('a plan entry that does not fit or has no ACP status refuses the update, never part of it', () => {
    const { log, producer } = setup()
    for (const entries of [
      [{ content: 'x'.repeat(513), status: 'pending' }],
      [{ content: '', status: 'pending' }],
      [{ content: 'ok', status: 'done' }],
      [{ content: 'ok' }],
      ['not an entry'],
    ])
      expect(producer.observe({ sessionUpdate: 'plan', entries })).toMatchObject({
        outcome: 'refused',
      })
    expect(producer.observe({ sessionUpdate: 'plan' })).toMatchObject({ outcome: 'refused' })
    expect(log.events()).toHaveLength(0)
  })

  test("a tool call's diffs become one changed-file set, relative to the worktree, with no counts", () => {
    const { log, producer } = setup(undefined, '/work/tree')
    producer.observe({
      sessionUpdate: 'tool_call',
      toolCallId: 'edit-1',
      status: 'completed',
      content: [
        { type: 'diff', path: '/work/tree/src/a.ts', oldText: 'a', newText: 'b' },
        { type: 'diff', path: '/work/tree/docs/new.md', newText: 'hello' },
        { type: 'content', content: { type: 'text', text: 'done' } },
      ],
    })
    const files = log.events().filter((event) => event.kind === 'files.changed')
    expect(files).toHaveLength(1)
    expect(files[0]!.payload).toEqual({
      schemaVersion: 1,
      changeSetId: 'acp-diff-edit-1',
      files: [
        { path: 'src/a.ts', change: 'modified' },
        // 'hello' is a line the call introduced, so it is attribution evidence (#405).
        { path: 'docs/new.md', change: 'added', addedLineDigests: lineDigest('hello') },
      ],
    })
    expect(files[0]!.classification).toBe('workspace_private')
    // The same diffs again on a later update record nothing new.
    producer.observe({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'edit-1',
      status: 'completed',
      content: [
        { type: 'diff', path: '/work/tree/src/a.ts', oldText: 'a', newText: 'b' },
        { type: 'diff', path: '/work/tree/docs/new.md', newText: 'hello' },
      ],
    })
    expect(log.events().filter((event) => event.kind === 'files.changed')).toHaveLength(1)
  })

  test('a diff records digests of only the attributable lines it introduced (#405)', () => {
    const { log, producer } = setup(undefined, '/work/tree')
    producer.observe({
      sessionUpdate: 'tool_call',
      toolCallId: 'edit-lines',
      status: 'completed',
      content: [
        {
          type: 'diff',
          path: '/work/tree/src/a.ts',
          oldText: 'function main() {\n  run(1)\n}\n',
          newText: 'function main() {\n  run(2)   \n  log("done")\n}\n',
        },
        // A second edit of the same file in the same call adds its own lines once.
        {
          type: 'diff',
          path: '/work/tree/src/a.ts',
          oldText: '  run(2)',
          newText: '  run(2)\n  log("done")\n  exit(0)',
        },
      ],
    })
    const [files] = log.events().filter((event) => event.kind === 'files.changed')
    expect(files!.payload).toEqual({
      schemaVersion: 1,
      changeSetId: 'acp-diff-edit-lines',
      files: [
        {
          path: 'src/a.ts',
          change: 'modified',
          // Unchanged lines and the lone brace are not evidence; trailing spaces are not part
          // of a line's text.
          addedLineDigests: [
            lineDigest('  run(2)'),
            lineDigest('  log("done")'),
            lineDigest('  exit(0)'),
          ].join(''),
        },
      ],
    })
  })

  test('a diff outside the worktree is left out and the set says it is incomplete', () => {
    const { log, producer } = setup(undefined, '/work/tree')
    producer.observe({
      sessionUpdate: 'tool_call',
      toolCallId: 'edit-2',
      content: [
        { type: 'diff', path: '/etc/hosts', oldText: 'a', newText: 'b' },
        { type: 'diff', path: 'relative/path.ts', newText: 'x' },
        { type: 'diff', path: '/work/tree/.git/config', oldText: 'a', newText: 'b' },
        { type: 'diff', path: '/work/tree/ok.ts', oldText: 'a', newText: 'b' },
      ],
    })
    const [files] = log.events().filter((event) => event.kind === 'files.changed')
    expect(files!.payload).toEqual({
      schemaVersion: 1,
      changeSetId: 'acp-diff-edit-2',
      files: [{ path: 'ok.ts', change: 'modified' }],
      complete: false,
    })
  })

  test('without a worktree root from the host, diffs record nothing', () => {
    const { log, producer } = setup()
    producer.observe({
      sessionUpdate: 'tool_call',
      toolCallId: 'edit-3',
      content: [{ type: 'diff', path: '/work/tree/a.ts', oldText: 'a', newText: 'b' }],
    })
    expect(log.events().map((event) => event.kind)).toEqual(['tool.requested'])
  })

  test("a Claude subagent's calls are recorded inside the call that started it", () => {
    const { log, producer } = setup()
    producer.observe({ sessionUpdate: 'tool_call', toolCallId: 'toolu_task', title: 'Task' })
    producer.observe({
      sessionUpdate: 'tool_call',
      toolCallId: 'toolu_inner',
      title: 'Grep',
      status: 'pending',
      parentToolCallId: 'toolu_task',
    })
    producer.observe({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'toolu_inner',
      status: 'completed',
      parentToolCallId: 'toolu_task',
    })
    const inner = log
      .events()
      .filter((event) => (event.payload as { callId?: string }).callId === 'toolu_inner')
    expect(inner).toHaveLength(2)
    expect(
      inner.every(
        (event) => (event.payload as { parentCallId?: string }).parentCallId === 'toolu_task'
      )
    ).toBe(true)
  })

  test('at most 64 advertised commands are kept', () => {
    const { log, producer } = setup()
    producer.observe({
      sessionUpdate: 'available_commands_update',
      availableCommands: Array.from({ length: 70 }, (_, index) => ({ name: `c${index}` })),
    })
    const payload = log.events()[0]!.payload as { commands: unknown[] }
    expect(payload.commands).toHaveLength(64)
  })

  test("the launch's provider-qualified model names usage's provider; a bare name names none", () => {
    expect(providerQualifiedModel('opencode-go/mimo-v2.6-flash')).toEqual({
      providerId: 'opencode-go',
      modelId: 'mimo-v2.6-flash',
    })
    expect(providerQualifiedModel('openrouter/anthropic/claude')).toEqual({
      providerId: 'openrouter',
      modelId: 'anthropic/claude',
    })
    for (const bare of [undefined, 'claude-sonnet', '/model', 'provider/', 'a b/model'])
      expect(providerQualifiedModel(bare)).toBeUndefined()
  })

  test('usage is recorded only with a host-supplied model', () => {
    const without = setup()
    expect(
      without.producer.observe({ sessionUpdate: 'usage_update', used: 10, size: 100 })
    ).toMatchObject({ outcome: 'ignored' })
    expect(without.log.events()).toHaveLength(0)

    const { log, producer } = setup({ providerId: 'openai', modelId: 'gpt' })
    expect(producer.observe({ sessionUpdate: 'usage_update', used: 10, size: 100 })).toMatchObject({
      outcome: 'appended',
    })
    expect(log.events()[0]).toMatchObject({
      kind: 'usage.observed',
      payload: {
        context: { used: 10, total: 100 },
        model: { providerId: 'openai', modelId: 'gpt' },
      },
    })
    expect(producer.observe({ sessionUpdate: 'usage_update', used: 200, size: 100 })).toMatchObject(
      { outcome: 'refused' }
    )
  })
})
