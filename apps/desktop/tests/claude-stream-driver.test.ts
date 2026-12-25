import { describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  claudeStreamArgv,
  claudeUpdates,
  createClaudeStreamDriver,
  createFamilyDriver,
} from '../shell/src/dev-runtime/harness/claude-stream-driver'
import { awaitHarnessExit, type AcpLaneDriver } from '../shell/src/dev-runtime/harness/acp-lane'
import {
  declaredCapabilities,
  harnessFamilySpec,
} from '../shell/src/dev-runtime/discovery/families'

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
    expect(claudeUpdates({ type: 'result', is_error: true, result: 'API Error: 500' })).toEqual([
      { sessionUpdate: 'prompt_response', stopReason: 'error', errorMessage: 'API Error: 500' },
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
    // Nobody knows whether Claude ran the prompt, so it is never resent as if it had not (#420).
    expect(updates).toEqual([
      {
        sessionUpdate: 'prompt_response',
        stopReason: 'error',
        failure: {
          class: 'outcome_unknown',
          code: 'delivery_ambiguous',
          providerCode: 'process_ended',
          retryable: false,
        },
      },
    ])
  })

  test("a failed turn carries Claude's words and its usage window's class (#420)", async () => {
    const resetsAt = Math.floor(Date.now() / 1_000) + 3_600
    const lines = [
      {
        type: 'rate_limit_event',
        rate_limit_info: { status: 'rejected', rateLimitType: 'five_hour', resetsAt },
      },
      {
        type: 'result',
        subtype: 'success',
        is_error: true,
        api_error_status: 429,
        result: 'Claude AI usage limit reached',
      },
    ]
    const limitScript = lines.map((line) => `printf '%s\\n' '${JSON.stringify(line)}'`).join('; ')
    const limitDriver = createClaudeStreamDriver({
      argvFor: () => ['bash', '-c', `read -r line; ${limitScript}; read -r line`],
    })
    await limitDriver.spawn({
      connectionId: 'c5',
      runtimeSessionId: 's',
      installation,
      cwd: process.cwd(),
    })
    const updates: unknown[] = []
    limitDriver.subscribeUpdates!({
      connectionId: 'c5',
      processIdentity: 'x',
      harnessRunId: 'r',
      onUpdate: (update) => updates.push(update),
    })
    await limitDriver.deliverPrompt!({
      connectionId: 'c5',
      processIdentity: 'x',
      harnessRunId: 'r',
      prompt: 'p',
    })
    for (let waited = 0; updates.length < 1 && waited < 5000; waited += 20) await Bun.sleep(20)
    expect(updates[0]).toEqual({
      sessionUpdate: 'prompt_response',
      stopReason: 'error',
      errorMessage: 'Claude AI usage limit reached',
      failure: {
        class: 'usage_limit',
        code: 'limit_exceeded',
        providerCode: 'api_error_429',
        retryable: true,
        resetAt: new Date(resetsAt * 1_000).toISOString(),
        scope: 'account',
      },
    })
    await limitDriver.close({ connectionId: 'c5', processIdentity: 'x' })
  })
})

describe('Claude tool approvals (adea#402)', () => {
  // A stand-in `claude` that asks before writing a file, then reports what it was told as the
  // turn's stop reason, so the test reads the answer Claude got.
  const asking = `read -r line
    printf '%s\\n' '{"type":"control_request","request_id":"req-1","request":{"subtype":"can_use_tool","tool_name":"Write","input":{"file_path":"/w/answer.txt","content":"42"},"tool_use_id":"tu1"}}'
    read -r answer
    case "$answer" in
      *'"behavior":"allow"'*'"file_path":"/w/answer.txt"'*) told=allowed ;;
      *'"behavior":"deny"'*) told=denied ;;
      *) told=unknown ;;
    esac
    case "$answer" in *'"request_id":"req-1"'*) ;; *) told=unmatched ;; esac
    printf '{"type":"result","stop_reason":"%s"}\\n' "$told"
    read -r rest`

  const start = async (connectionId: string, observe: boolean) => {
    const driver = createClaudeStreamDriver({ argvFor: () => ['bash', '-c', asking] })
    await driver.spawn({ connectionId, runtimeSessionId: 's', installation, cwd: process.cwd() })
    const updates: unknown[] = []
    if (observe)
      driver.subscribeUpdates!({
        connectionId,
        processIdentity: 'x',
        harnessRunId: 'r',
        onUpdate: (update) => updates.push(update),
      })
    await driver.deliverPrompt!({
      connectionId,
      processIdentity: 'x',
      harnessRunId: 'r',
      prompt: 'write the answer',
    })
    return { driver, updates }
  }
  const settle = async (updates: unknown[], count: number) => {
    for (let waited = 0; updates.length < count && waited < 5000; waited += 20) await Bun.sleep(20)
  }

  test('a tool use Claude stops asking about is let go, and the host is told', async () => {
    const driver = createClaudeStreamDriver({
      argvFor: () => [
        'bash',
        '-c',
        `read -r line
        printf '%s\\n' '{"type":"control_request","request_id":"req-1","request":{"subtype":"can_use_tool","tool_name":"Bash","input":{"command":"ls"}}}'
        printf '%s\\n' '{"type":"control_cancel_request","request_id":"req-1"}'
        read -r rest`,
      ],
    })
    await driver.spawn({
      connectionId: 'ask-cancel',
      runtimeSessionId: 's',
      installation,
      cwd: process.cwd(),
    })
    const updates: unknown[] = []
    driver.subscribeUpdates!({
      connectionId: 'ask-cancel',
      processIdentity: 'x',
      harnessRunId: 'r',
      onUpdate: (update) => updates.push(update),
    })
    await driver.deliverPrompt!({
      connectionId: 'ask-cancel',
      processIdentity: 'x',
      harnessRunId: 'r',
      prompt: 'list',
    })
    for (let waited = 0; updates.length < 2 && waited < 2000; waited += 20) await Bun.sleep(20)
    expect(updates[1]).toEqual({
      sessionUpdate: 'permission_withdrawn',
      requestId: 'claude:req-1',
    })
    expect(
      driver.answerPermission!({
        connectionId: 'ask-cancel',
        requestId: 'claude:req-1',
        decision: 'allow',
      })
    ).toEqual({ ok: false })
    await driver.close({ connectionId: 'ask-cancel', processIdentity: 'x' })
  })

  test('a tool use Claude asks about is held for the person and runs once they allow it', async () => {
    const { driver, updates } = await start('ask-allow', true)
    await settle(updates, 1)
    expect(updates[0]).toEqual({
      sessionUpdate: 'permission_request',
      requestId: 'claude:req-1',
      toolCall: {
        toolCallId: 'tu1',
        title: 'Write',
        kind: 'edit',
        rawInput: { file_path: '/w/answer.txt', content: '42' },
        locations: [{ path: '/w/answer.txt' }],
      },
    })
    expect(
      driver.answerPermission!({
        connectionId: 'ask-allow',
        requestId: 'claude:req-1',
        decision: 'allow',
      })
    ).toEqual({ ok: true, outcome: 'allow_once' })
    await settle(updates, 2)
    expect(updates[1]).toEqual({ sessionUpdate: 'prompt_response', stopReason: 'allowed' })
    // Answered once: a second answer finds nothing held.
    expect(
      driver.answerPermission!({
        connectionId: 'ask-allow',
        requestId: 'claude:req-1',
        decision: 'reject',
      })
    ).toEqual({ ok: false })
    await driver.close({ connectionId: 'ask-allow', processIdentity: 'x' })
  })

  test('a denial tells Claude no; with nobody observing, Claude is told no at once', async () => {
    const denied = await start('ask-deny', true)
    await settle(denied.updates, 1)
    expect(
      denied.driver.answerPermission!({
        connectionId: 'ask-deny',
        requestId: 'claude:req-1',
        decision: 'reject',
      })
    ).toEqual({ ok: true, outcome: 'reject_once' })
    await settle(denied.updates, 2)
    expect(denied.updates[1]).toEqual({ sessionUpdate: 'prompt_response', stopReason: 'denied' })
    await denied.driver.close({ connectionId: 'ask-deny', processIdentity: 'x' })

    // Nobody subscribed: the stand-in writes what it was told to a file instead.
    const dir = mkdtempSync(join(tmpdir(), 'adea-claude-ask-'))
    try {
      const told = join(dir, 'told')
      const unobserved = createClaudeStreamDriver({
        argvFor: () => [
          'bash',
          '-c',
          asking.replace(
            'printf \'{"type":"result"',
            `printf '%s' "$told" > '${told}'; printf '{"type":"result"`
          ),
        ],
      })
      await unobserved.spawn({
        connectionId: 'ask-unobserved',
        runtimeSessionId: 's',
        installation,
        cwd: process.cwd(),
      })
      await unobserved.deliverPrompt!({
        connectionId: 'ask-unobserved',
        processIdentity: 'x',
        harnessRunId: 'r',
        prompt: 'write the answer',
      })
      for (let waited = 0; !existsSync(told) && waited < 5000; waited += 20) await Bun.sleep(20)
      await Bun.sleep(50)
      expect(readFileSync(told, 'utf8')).toBe('denied')
      await unobserved.close({ connectionId: 'ask-unobserved', processIdentity: 'x' })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('Claude is told to ask, unless permission prompts are off', () => {
    const asks = claudeStreamArgv('claude', {})
    expect(asks[asks.indexOf('--permission-prompt-tool') + 1]).toBe('stdio')
    expect(claudeStreamArgv('claude', { skipPermissions: true })).not.toContain(
      '--permission-prompt-tool'
    )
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
      answerPermission() {
        seen.push(`${id}:permission`)
        return { ok: true, outcome: 'allow_once' }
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
    // A held permission request is answered by the driver holding it.
    expect(
      router.answerPermission!({ connectionId: 'b', requestId: 'q', decision: 'allow' })
    ).toEqual({ ok: true, outcome: 'allow_once' })
    await router.close({ connectionId: 'a', processIdentity: '' })
    expect(seen).toEqual([
      'claude:spawn',
      'acp:spawn',
      'claude:prompt',
      'acp:prompt',
      'acp:permission',
      'claude:close',
    ])
  })
})

describe('harness adapter capabilities (adea-ai/adea#261)', () => {
  test('closing confirms the stop only once the harness process has exited', async () => {
    const driver = createClaudeStreamDriver({
      // Ignores the first stop signal briefly, as a harness finishing its turn would.
      argvFor: () => [
        'bash',
        '-c',
        "trap 'sleep 0.2; exit 0' TERM; while true; do sleep 0.05; done",
      ],
    })
    const spawned = await driver.spawn({
      connectionId: 'stop',
      runtimeSessionId: 's',
      installation,
      cwd: process.cwd(),
    })
    expect(spawned.ok).toBe(true)
    const pid = Number(
      (spawned as { handshake: { processIdentity: string } }).handshake.processIdentity.slice(4)
    )
    await driver.close({ connectionId: 'stop', processIdentity: 'x' })
    // The process is gone by the time close resolves.
    expect(() => process.kill(pid, 0)).toThrow()
    // A harness that never exits is not confirmed stopped.
    await expect(awaitHarnessExit(new Promise(() => {}), 20)).rejects.toThrow(
      'the harness did not stop'
    )
  })

  test('each family declares only what its lane really provides', () => {
    const declared = (family: string, lane: 'available' | 'adapter_required' | 'unavailable') =>
      declaredCapabilities(harnessFamilySpec(family)!, lane)
    // Claude's stream driver confirms a stop; it maps no usage figures.
    expect(declared('claude-code', 'available')).toContain('cancel_confirmed')
    expect(declared('claude-code', 'available')).not.toContain('usage')
    // Codex runs in a terminal only: neither.
    expect(declared('codex', 'unavailable')).not.toContain('usage')
    expect(declared('codex', 'unavailable')).not.toContain('cancel_confirmed')
    // OpenCode's ACP usage is unverified, so it claims none.
    expect(declared('opencode', 'available')).not.toContain('usage')
    // Pi has both only through pi-acp; in a terminal it has neither.
    expect(declared('pi', 'available')).toEqual(
      expect.arrayContaining(['usage', 'cancel_confirmed'])
    )
    expect(declared('pi', 'adapter_required')).not.toContain('usage')
    expect(declared('pi', 'adapter_required')).not.toContain('cancel_confirmed')
  })
})

describe("Claude's own settings (adea-ai/adea#262)", () => {
  test('a spawn loads no settings file and no MCP server of the person unless the workspace opted in', () => {
    const isolated = claudeStreamArgv('claude', { modelId: 'opus' })
    // `--setting-sources` with an empty list: no user, project or local settings file, so their
    // hooks and permission allow rules do not apply; `--strict-mcp-config` with no `--mcp-config`:
    // no MCP server at all.
    const sources = isolated.indexOf('--setting-sources')
    expect(sources).toBeGreaterThan(0)
    expect(isolated[sources + 1]).toBe('')
    expect(isolated).toContain('--strict-mcp-config')
    expect(isolated).not.toContain('--mcp-config')
    expect(isolated).not.toContain('--settings')
    // The launch's own flags still follow.
    expect(isolated.slice(-2)).toEqual(['--model', 'opus'])
    // Opted in, in a folder Claude trusts: Claude loads its settings and MCP servers as usual.
    const trusted = claudeStreamArgv('claude', {
      modelId: 'opus',
      nativeSettings: true,
      workspaceTrusted: true,
    })
    expect(trusted).not.toContain('--setting-sources')
    expect(trusted).not.toContain('--strict-mcp-config')
    // Opted in, in a folder Claude has no trust record for: print mode would skip Claude's trust
    // dialog, so only the person's user settings load, not the project's `.mcp.json` or hooks
    // (adea-ai/adea#293).
    for (const workspaceTrusted of [false, undefined]) {
      const untrusted = claudeStreamArgv('claude', {
        modelId: 'opus',
        nativeSettings: true,
        ...(workspaceTrusted === undefined ? {} : { workspaceTrusted }),
      })
      const at = untrusted.indexOf('--setting-sources')
      expect(untrusted[at + 1]).toBe('user')
      expect(untrusted).not.toContain('--strict-mcp-config')
    }
  })

  test('the spawned process gets the isolation flags; an opted-in workspace gets the project sources only where Claude trusts it', async () => {
    const cases = [
      { nativeSettings: undefined, trusted: false, sources: '' },
      { nativeSettings: true, trusted: false, sources: 'user' },
      { nativeSettings: true, trusted: true, sources: undefined },
    ] as const
    for (const { nativeSettings, trusted, sources } of cases) {
      const seen: string[][] = []
      const asked: string[] = []
      const driver = createClaudeStreamDriver({
        argvFor: (executable, launch) => {
          const argv = claudeStreamArgv(executable, launch)
          seen.push(argv)
          return ['bash', '-c', 'read -r line']
        },
        workspaceTrusted: (cwd) => {
          asked.push(cwd)
          return trusted
        },
      })
      const connectionId = `settings-${nativeSettings}-${trusted}`
      const spawned = await driver.spawn({
        connectionId,
        runtimeSessionId: 's',
        installation,
        cwd: process.cwd(),
        ...(nativeSettings ? { nativeSettings } : {}),
      })
      expect(spawned.ok).toBe(true)
      expect(seen[0]!.includes('--strict-mcp-config')).toBe(nativeSettings !== true)
      const at = seen[0]!.indexOf('--setting-sources')
      expect(at < 0 ? undefined : seen[0]![at + 1]).toBe(sources)
      // The trust record is read only for an opted-in workspace, for the session's own folder.
      expect(asked).toEqual(nativeSettings ? [process.cwd()] : [])
      await driver.close({ connectionId, processIdentity: 'x' })
    }
  })
})
