// A lane driver for Claude Code, which has no ACP server of its own but speaks a structured
// stream over stdio: `claude -p --input-format stream-json --output-format stream-json`. One
// process serves the whole session; each prompt is one user message in, and the turn ends with
// the harness's own `result` message.
//
// Its messages are handed on as the ACP-shaped updates the event producer already reads, so the
// transcript, tool and result events come out the same as for any other harness:
// - streamed text deltas become `agent_message_chunk`, under the message id Claude gave them;
// - a tool use, its input and its result become `tool_call` and `tool_call_update`;
// - the `result` message becomes `prompt_response` with Claude's stop reason;
// - the `slash_commands` its `init` message lists become `available_commands_update`, names only,
//   since Claude reports no description or input hint for them;
// - a message Claude marks with `parent_tool_use_id` came from the subagent that tool use started:
//   its tool calls carry that id as their parent, so they are drawn inside it, and its streamed
//   text is not the reply to the person, so it is not mapped (the subagent's answer arrives as the
//   parent tool's result).
// Claude runs in its default permission mode, which in this non-interactive mode refuses a tool
// that would need approval, so no tool runs unasked, unless the person turned permission prompts
// off (Settings › Harnesses › Skip permission prompts): then `bypassPermissions`. Only what Claude itself reported is mapped.
//
// Claude's own settings are isolated (adea-ai/adea#262): `--setting-sources` is pinned to none of
// the user, project or local settings files and `--strict-mcp-config` drops every MCP server Adea
// did not pass, so a hook, MCP server or allow rule in the person's Claude settings has no effect.
// A workspace opted in to its native settings drops both flags where Claude itself trusts the
// folder. Elsewhere it loads only the person's user settings (`--setting-sources user`): print mode
// skips Claude's workspace trust dialog, so the project's `.mcp.json` servers and settings hooks
// would otherwise start in a folder nobody trusted (adea-ai/adea#293).
import { randomUUID } from 'node:crypto'

import { ACP_PROMPT_IMAGE, awaitHarnessExit, watchHarnessEnd, type AcpLaneDriver } from './acp-lane'
import { claudeWorkspaceTrusted } from './claude-workspace-trust'
import { harnessConversationArgs, harnessLaunchArgs } from './launch-options'
import { claudeMcpConfig, type HarnessMcpServer } from './mcp-servers'

type Json = Record<string, unknown>

type Connection = {
  process: ReturnType<typeof Bun.spawn>
  subscribers: Set<(update: unknown) => void>
  /** Prompts sent whose `result` has not arrived. */
  turnsOpen: number
  closed: boolean
  /** The host asked for this close: the end is not reported as unexpected. */
  closing: boolean
}

const ARGV = [
  '-p',
  '--input-format',
  'stream-json',
  '--output-format',
  'stream-json',
  '--verbose',
  '--include-partial-messages',
]

type ClaudeLaunch = Readonly<{
  modelId?: string
  effort?: string
  nativeSettings?: boolean
  /** Settings › Harnesses › Skip permission prompts: `bypassPermissions` instead of `default`. */
  skipPermissions?: boolean
  /** Claude has a trust record for the session's folder. Read only when native settings are on. */
  workspaceTrusted?: boolean
  /** The Design app's MCP servers (Streamable HTTP or stdio), passed with `--mcp-config`. */
  mcpServers?: readonly HarnessMcpServer[]
  /** The conversation: a new one under this id (`--session-id`), or an earlier one (`--resume`). */
  conversation?: Readonly<{ kind: 'assign' | 'resume'; id: string }>
}>

/**
 * The isolation flags for one spawn. Off by default: no settings file is read (`--setting-sources`
 * with an empty list) and only MCP servers from `--mcp-config` are used, and Adea passes none.
 * With native settings: everything in a folder Claude trusts, the user's own settings elsewhere.
 */
function claudeSettingsArgs(launch: ClaudeLaunch): string[] {
  if (launch.nativeSettings !== true) return ['--setting-sources', '', '--strict-mcp-config']
  return launch.workspaceTrusted === true ? [] : ['--setting-sources', 'user']
}

/**
 * The Design app's MCP servers as one inline `--mcp-config`. With `--strict-mcp-config` these are
 * the only servers the run gets; Claude Code connects to and signs in to each one itself.
 */
function claudeMcpArgs(launch: ClaudeLaunch): string[] {
  if (!launch.mcpServers?.length) return []
  return ['--mcp-config', claudeMcpConfig(launch.mcpServers)]
}

/** The argv for one Claude spawn: the stream flags, the settings isolation, then the launch's own. */
export function claudeStreamArgv(executable: string, launch: ClaudeLaunch): string[] {
  return [
    executable,
    ...ARGV,
    '--permission-mode',
    launch.skipPermissions === true ? 'bypassPermissions' : 'default',
    ...claudeSettingsArgs(launch),
    ...claudeMcpArgs(launch),
    ...harnessLaunchArgs('claude-code', launch),
    ...(launch.conversation ? harnessConversationArgs('claude-code', launch.conversation) : []),
  ]
}

function isRecord(value: unknown): value is Json {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** Maps one Claude stream message to the updates it stands for. Anything else maps to none. */
export function claudeUpdates(message: unknown): unknown[] {
  if (!isRecord(message)) return []
  const type = message['type']
  const parent =
    typeof message['parent_tool_use_id'] === 'string' && message['parent_tool_use_id'].length > 0
      ? { parentToolCallId: message['parent_tool_use_id'] }
      : undefined
  if (type === 'stream_event' && isRecord(message['event'])) {
    const event = message['event']
    const messageId =
      typeof message['api_message_id'] === 'string' ? message['api_message_id'] : undefined
    if (event['type'] === 'content_block_delta' && isRecord(event['delta'])) {
      const delta = event['delta']
      if (delta['type'] === 'text_delta' && typeof delta['text'] === 'string' && !parent)
        return [
          {
            sessionUpdate: 'agent_message_chunk',
            ...(messageId ? { messageId } : {}),
            content: { type: 'text', text: delta['text'] },
          },
        ]
      return []
    }
    if (event['type'] === 'content_block_start' && isRecord(event['content_block'])) {
      const block = event['content_block']
      if (block['type'] === 'tool_use' && typeof block['id'] === 'string')
        return [
          {
            sessionUpdate: 'tool_call',
            toolCallId: block['id'],
            title: typeof block['name'] === 'string' ? block['name'] : undefined,
            status: 'pending',
            ...parent,
          },
        ]
    }
    return []
  }
  if (type === 'assistant' && isRecord(message['message'])) {
    const content = message['message']['content']
    if (!Array.isArray(content)) return []
    // The full tool input arrives with the finished assistant message.
    return content
      .filter((block) => isRecord(block) && block['type'] === 'tool_use')
      .map((block) => ({
        sessionUpdate: 'tool_call_update',
        toolCallId: (block as Json)['id'],
        status: 'in_progress',
        rawInput: (block as Json)['input'],
        ...parent,
      }))
  }
  if (type === 'user' && isRecord(message['message'])) {
    const content = message['message']['content']
    if (!Array.isArray(content)) return []
    return content
      .filter((block) => isRecord(block) && block['type'] === 'tool_result')
      .map((block) => ({
        sessionUpdate: 'tool_call_update',
        toolCallId: (block as Json)['tool_use_id'],
        status: (block as Json)['is_error'] === true ? 'failed' : 'completed',
        rawOutput: (block as Json)['content'],
        ...parent,
      }))
  }
  if (
    type === 'system' &&
    message['subtype'] === 'init' &&
    Array.isArray(message['slash_commands'])
  )
    return [
      {
        sessionUpdate: 'available_commands_update',
        availableCommands: message['slash_commands']
          .filter((name): name is string => typeof name === 'string')
          .map((name) => ({ name })),
      },
    ]
  if (type === 'result')
    return [
      {
        sessionUpdate: 'prompt_response',
        stopReason:
          message['is_error'] === true
            ? 'error'
            : typeof message['stop_reason'] === 'string'
              ? message['stop_reason']
              : 'end_turn',
      },
    ]
  return []
}

export function createClaudeStreamDriver(
  options: Readonly<{
    /** The argv for one spawn; the launch's model and level become Claude's own flags. */
    argvFor?: (executable: string, launch: ClaudeLaunch) => string[]
    environment?: () => Record<string, string | undefined>
    /** Whether Claude trusts a folder; read from Claude's own config unless given (tests). */
    workspaceTrusted?: (cwd: string, env: Record<string, string | undefined>) => boolean
  }> = {}
): AcpLaneDriver {
  const argvFor = options.argvFor ?? claudeStreamArgv
  const environment = options.environment ?? (() => process.env)
  const workspaceTrusted = options.workspaceTrusted ?? claudeWorkspaceTrusted
  const connections = new Map<string, Connection>()

  const emit = (connection: Connection, update: unknown): void => {
    for (const subscriber of connection.subscribers) subscriber(update)
  }

  function ended(connection: Connection): void {
    if (connection.closed) return
    connection.closed = true
    // A turn still open when the process ends is closed as failed, so the run never hangs.
    for (; connection.turnsOpen > 0; connection.turnsOpen -= 1)
      emit(connection, { sessionUpdate: 'prompt_response', stopReason: 'error' })
  }

  async function pump(connection: Connection): Promise<void> {
    const decoder = new TextDecoder()
    let buffer = ''
    try {
      for await (const chunk of connection.process.stdout as ReadableStream<Uint8Array>) {
        buffer += decoder.decode(chunk, { stream: true })
        let newline: number
        while ((newline = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, newline).trim()
          buffer = buffer.slice(newline + 1)
          if (!line) continue
          let message: unknown
          try {
            message = JSON.parse(line)
          } catch {
            continue
          }
          for (const update of claudeUpdates(message)) {
            if (isRecord(update) && update['sessionUpdate'] === 'prompt_response')
              connection.turnsOpen = Math.max(0, connection.turnsOpen - 1)
            emit(connection, update)
          }
        }
      }
    } catch {
      // A closed pipe ends the pump.
    }
  }

  return {
    driverId: 'claude-stream-json',
    driverVersion: '1',
    async spawn(input) {
      if (input.installation.family !== 'claude-code')
        return {
          ok: false,
          code: 'capability_unavailable',
          message: 'this driver serves Claude Code only',
        }
      if (!input.cwd)
        return {
          ok: false,
          code: 'invalid_state',
          message: 'the session has no worktree to run in',
        }
      const env = environment()
      // Claude takes the id of a new conversation, so the host knows it from the start; a resumed
      // one keeps its id.
      const conversation =
        input.resumeConversationId !== undefined
          ? { kind: 'resume' as const, id: input.resumeConversationId }
          : { kind: 'assign' as const, id: randomUUID() }
      let child: ReturnType<typeof Bun.spawn>
      try {
        child = Bun.spawn(
          argvFor(input.installation.executableIdentity, {
            conversation,
            ...(input.modelId !== undefined ? { modelId: input.modelId } : {}),
            ...(input.effort !== undefined ? { effort: input.effort } : {}),
            ...(input.nativeSettings === true
              ? { nativeSettings: true, workspaceTrusted: workspaceTrusted(input.cwd, env) }
              : {}),
            ...(input.mcpServers?.length ? { mcpServers: input.mcpServers } : {}),
            ...(input.skipPermissions === true ? { skipPermissions: true } : {}),
          }),
          {
            cwd: input.cwd,
            env: env as Record<string, string>,
            stdin: 'pipe',
            stdout: 'pipe',
            stderr: 'ignore',
          }
        )
      } catch (error) {
        return {
          ok: false,
          code: 'spawn_failed',
          message: error instanceof Error ? error.message : 'Claude Code could not start',
        }
      }
      const connection: Connection = {
        process: child,
        subscribers: new Set(),
        turnsOpen: 0,
        closed: false,
        closing: false,
      }
      watchHarnessEnd({
        child,
        outputClosed: pump(connection),
        closing: () => connection.closing,
        onEnded: () => ended(connection),
        report: (detail) => {
          connections.delete(input.connectionId)
          input.onExit?.(detail)
        },
      })
      connections.set(input.connectionId, connection)
      return {
        ok: true,
        handshake: {
          protocolVersion: '1',
          // Claude Code's stream-json input takes base64 image blocks in a user message.
          capabilities: ['session', ACP_PROMPT_IMAGE],
          sessionOperations: ['session.new', 'session.prompt'],
          history: 'unavailable',
          processIdentity: `pid:${child.pid}`,
          conversationId: conversation.id,
        },
      }
    },
    async close(input) {
      const connection = connections.get(input.connectionId)
      connections.delete(input.connectionId)
      if (!connection) return
      connection.closing = true
      connection.subscribers.clear()
      try {
        connection.process.kill()
      } catch {
        // Already gone.
      }
      ended(connection)
      // The stop is confirmed only once the process has exited.
      await awaitHarnessExit(connection.process.exited)
    },
    async deliverPrompt(input) {
      const connection = connections.get(input.connectionId)
      if (!connection || connection.closed)
        return { ok: false, code: 'invalid_state', message: 'the harness connection is not live' }
      const stdin = connection.process.stdin as { write(data: string): unknown; flush?(): void }
      connection.turnsOpen += 1
      stdin.write(
        `${JSON.stringify({
          type: 'user',
          message: {
            role: 'user',
            content: [
              { type: 'text', text: input.prompt },
              ...(input.images ?? []).map((image) => ({
                type: 'image',
                source: { type: 'base64', media_type: image.mediaType, data: image.contentBase64 },
              })),
            ],
          },
        })}\n`
      )
      stdin.flush?.()
      return {
        ok: true,
        bytes: new TextEncoder().encode(input.prompt).byteLength,
        processIdentity: `pid:${connection.process.pid}`,
      }
    },
    subscribeUpdates(input) {
      const connection = connections.get(input.connectionId)
      if (!connection) return { close() {} }
      connection.subscribers.add(input.onUpdate)
      return { close: () => void connection.subscribers.delete(input.onUpdate) }
    },
  }
}

/** Routes each connection to the driver that serves its harness family. */
export function createFamilyDriver(
  drivers: Readonly<Record<string, AcpLaneDriver>>,
  fallback: AcpLaneDriver
): AcpLaneDriver {
  const owner = new Map<string, AcpLaneDriver>()
  const forConnection = (connectionId: string) => owner.get(connectionId) ?? fallback
  return {
    driverId: 'family-router',
    driverVersion: '1',
    async spawn(input) {
      const driver = drivers[input.installation.family ?? ''] ?? fallback
      const spawned = await driver.spawn(input)
      if (spawned.ok) owner.set(input.connectionId, driver)
      return spawned
    },
    async close(input) {
      const driver = forConnection(input.connectionId)
      owner.delete(input.connectionId)
      await driver.close(input)
    },
    async deliverPrompt(input) {
      const driver = forConnection(input.connectionId)
      return driver.deliverPrompt
        ? driver.deliverPrompt(input)
        : { ok: false, code: 'capability_unavailable', message: 'no prompt delivery' }
    },
    subscribeUpdates(input) {
      const driver = forConnection(input.connectionId)
      return driver.subscribeUpdates ? driver.subscribeUpdates(input) : { close() {} }
    },
  }
}
