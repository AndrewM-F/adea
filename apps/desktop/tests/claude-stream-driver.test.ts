import { describe, expect, test } from 'bun:test'

import {
  claudeUpdates,
  createClaudeStreamDriver,
  createFamilyDriver,
} from '../shell/src/dev-runtime/harness/claude-stream-driver'
import type { AcpLaneDriver } from '../shell/src/dev-runtime/harness/acp-lane'

const installation = {
  id: 'inst',
  executableIdentity: 'claude',
  executableLabel: 'claude',
  acpAvailability: 'available' as const,
  family: 'claude-code',
  auth: 'ready' as const,
  health: 'healthy' as const,
  capabilities: [],
}

describe('Claude stream mapping', () => {
  test("the init message's slash commands become an available-commands update, names only", () => {
    expect(
      claudeUpdates({
        type: 'system',
        subtype: 'init',
        session_id: 's',
        slash_commands: ['compact', 'review', 42],
      })
    ).toEqual([
      {
        sessionUpdate: 'available_commands_update',
        availableCommands: [{ name: 'compact' }, { name: 'review' }],
      },
    ])
    expect(claudeUpdates({ type: 'system', subtype: 'init' })).toEqual([])
  })

  test("a subagent's tool calls name the tool use that started it, and its text is not the reply", () => {
    const parent_tool_use_id = 'toolu_task'
    expect(
      claudeUpdates({
        type: 'stream_event',
        parent_tool_use_id,
        event: {
          type: 'content_block_start',
          content_block: { type: 'tool_use', id: 'toolu_inner', name: 'Grep' },
        },
      })
    ).toEqual([
      {
        sessionUpdate: 'tool_call',
        toolCallId: 'toolu_inner',
        title: 'Grep',
        status: 'pending',
        parentToolCallId: 'toolu_task',
      },
    ])
    expect(
      claudeUpdates({
        type: 'assistant',
        parent_tool_use_id,
        message: { content: [{ type: 'tool_use', id: 'toolu_inner', input: { q: 'x' } }] },
      })
    ).toEqual([
      {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'toolu_inner',
        status: 'in_progress',
        rawInput: { q: 'x' },
        parentToolCallId: 'toolu_task',
      },
    ])
    expect(
      claudeUpdates({
        type: 'user',
        parent_tool_use_id,
        message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_inner', content: 'ok' }] },
      })
    ).toEqual([
      {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'toolu_inner',
        status: 'completed',
        rawOutput: 'ok',
        parentToolCallId: 'toolu_task',
      },
    ])
    // The subagent's own streamed words are not the assistant's reply to the person.
    expect(
      claudeUpdates({
        type: 'stream_event',
        parent_tool_use_id,
        event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'inner' } },
      })
    ).toEqual([])
    // A top-level message (null parent) names no parent.
    expect(
      claudeUpdates({
        type: 'stream_event',
        parent_tool_use_id: null,
        event: {
          type: 'content_block_start',
          content_block: { type: 'tool_use', id: 't0', name: 'Task' },
        },
      })[0]
    ).not.toHaveProperty('parentToolCallId')
  })

  test('text deltas, tool calls and the result become the updates the producer reads', () => {
    expect(
      claudeUpdates({
        type: 'stream_event',
        api_message_id: 'msg_1',
        event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'pong' } },
      })
    ).toEqual([
      {
        sessionUpdate: 'agent_message_chunk',
        messageId: 'msg_1',
        content: { type: 'text', text: 'pong' },
      },
    ])
    expect(
      claudeUpdates({
        type: 'stream_event',
        event: {
          type: 'content_block_start',
          content_block: { type: 'tool_use', id: 't1', name: 'Read' },
        },
      })
    ).toEqual([{ sessionUpdate: 'tool_call', toolCallId: 't1', title: 'Read', status: 'pending' }])
    expect(
      claudeUpdates({
        type: 'assistant',
        message: {
          content: [
            { type: 'text', text: 'x' },
            { type: 'tool_use', id: 't1', input: { a: 1 } },
          ],
        },
      })
    ).toEqual([
      {
        sessionUpdate: 'tool_call_update',
        toolCallId: 't1',
        status: 'in_progress',
        rawInput: { a: 1 },
      },
    ])
    expect(
      claudeUpdates({
        type: 'user',
        message: {
          content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok', is_error: true }],
        },
      })
    ).toEqual([
      { sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'failed', rawOutput: 'ok' },
    ])
    expect(claudeUpdates({ type: 'result', stop_reason: 'end_turn' })).toEqual([
      { sessionUpdate: 'prompt_response', stopReason: 'end_turn' },
    ])
    expect(claudeUpdates({ type: 'result', is_error: true })).toEqual([
      { sessionUpdate: 'prompt_response', stopReason: 'error' },
    ])
    expect(claudeUpdates({ type: 'system', subtype: 'init' })).toEqual([])
    expect(claudeUpdates('not a message')).toEqual([])
  })
})

describe('Claude stream driver', () => {
  // A stand-in `claude`: answers each user message line with one streamed reply and a result.
  const script = `while IFS= read -r line; do
    printf '%s\\n' '{"type":"stream_event","api_message_id":"msg_1","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"pong"}}}'
    printf '%s\\n' '{"type":"result","stop_reason":"end_turn"}'
  done`
  const driver = createClaudeStreamDriver({ argvFor: () => ['bash', '-c', script] })

  test('runs one process, delivers each prompt as a user message and ends each turn on the result', async () => {
    const spawned = await driver.spawn({
      connectionId: 'c1',
      runtimeSessionId: 's1',
      installation,
      cwd: process.cwd(),
    })
    expect(spawned.ok).toBe(true)
    const updates: unknown[] = []
    driver.subscribeUpdates!({
      connectionId: 'c1',
      processIdentity: 'x',
      harnessRunId: 'r1',
      onUpdate: (update) => updates.push(update),
    })
    const delivered = await driver.deliverPrompt!({
      connectionId: 'c1',
      processIdentity: 'x',
      harnessRunId: 'r1',
      prompt: 'hello',
    })
    expect(delivered).toMatchObject({ ok: true, bytes: 5 })
    for (let waited = 0; updates.length < 2 && waited < 5000; waited += 20) await Bun.sleep(20)
    expect(updates).toEqual([
      {
        sessionUpdate: 'agent_message_chunk',
        messageId: 'msg_1',
        content: { type: 'text', text: 'pong' },
      },
      { sessionUpdate: 'prompt_response', stopReason: 'end_turn' },
    ])
    await driver.close({ connectionId: 'c1', processIdentity: 'x' })
    expect(
      await driver.deliverPrompt!({
        connectionId: 'c1',
        processIdentity: 'x',
        harnessRunId: 'r1',
        prompt: 'late',
      })
    ).toMatchObject({ ok: false })
  })

  test('refuses another family, a session with no worktree, and a turn cut off by the process ending', async () => {
    expect(
      await driver.spawn({
        connectionId: 'c2',
        runtimeSessionId: 's',
        installation: { ...installation, family: 'opencode' },
        cwd: process.cwd(),
      })
    ).toMatchObject({ ok: false, code: 'capability_unavailable' })
    expect(
      await driver.spawn({ connectionId: 'c3', runtimeSessionId: 's', installation })
    ).toMatchObject({ ok: false, code: 'invalid_state' })
    const dying = createClaudeStreamDriver({
      argvFor: () => ['bash', '-c', 'read -r line; exit 0'],
    })
    await dying.spawn({
      connectionId: 'c4',
      runtimeSessionId: 's',
      installation,
      cwd: process.cwd(),
    })
    const updates: unknown[] = []
    dying.subscribeUpdates!({
      connectionId: 'c4',
      processIdentity: 'x',
      harnessRunId: 'r',
      onUpdate: (update) => updates.push(update),
    })
    await dying.deliverPrompt!({
      connectionId: 'c4',
      processIdentity: 'x',
      harnessRunId: 'r',
      prompt: 'p',
    })
    for (let waited = 0; updates.length < 1 && waited < 5000; waited += 20) await Bun.sleep(20)
    expect(updates).toEqual([{ sessionUpdate: 'prompt_response', stopReason: 'error' }])
  })
})

describe('family router', () => {
  test('sends a connection to the driver for its family and everything after it too', async () => {
    const seen: string[] = []
    const named = (id: string): AcpLaneDriver => ({
      driverId: id,
      driverVersion: '1',
      async spawn() {
        seen.push(`${id}:spawn`)
        return {
          ok: true,
          handshake: {
            protocolVersion: '1',
            capabilities: ['session'],
            sessionOperations: [],
            history: 'unavailable',
            processIdentity: id,
          },
        }
      },
      async close() {
        seen.push(`${id}:close`)
      },
      async deliverPrompt() {
        seen.push(`${id}:prompt`)
        return { ok: true, bytes: 0, processIdentity: id }
      },
    })
    const router = createFamilyDriver({ 'claude-code': named('claude') }, named('acp'))
    await router.spawn({ connectionId: 'a', runtimeSessionId: 's', installation })
    await router.spawn({
      connectionId: 'b',
      runtimeSessionId: 's',
      installation: { ...installation, family: 'opencode' },
    })
    await router.deliverPrompt!({
      connectionId: 'a',
      processIdentity: '',
      harnessRunId: 'r',
      prompt: 'p',
    })
    await router.deliverPrompt!({
      connectionId: 'b',
      processIdentity: '',
      harnessRunId: 'r',
      prompt: 'p',
    })
    await router.close({ connectionId: 'a', processIdentity: '' })
    expect(seen).toEqual([
      'claude:spawn',
      'acp:spawn',
      'claude:prompt',
      'acp:prompt',
      'claude:close',
    ])
  })
})
