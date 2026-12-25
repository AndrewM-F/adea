// A lane driver for Claude Code, which has no ACP server of its own but speaks a structured
// stream over stdio: `claude -p --input-format stream-json --output-format stream-json`. One
// process serves the whole session; each prompt is one user message in, and the turn ends with
// the harness's own `result` message.
//
// Its messages are handed on as the ACP-shaped updates the event producer already reads, so the
// transcript, tool and result events come out the same as for any other harness:
// - streamed text deltas become `agent_message_chunk`, under the message id Claude gave them;
// - a tool use, its input and its result become `tool_call` and `tool_call_update`;
// - the `result` message becomes `prompt_response` with Claude's stop reason; a failed one also
//   carries Claude's own words and the failure's class (#420): its HTTP status, the usage window a
//   `rate_limit_event` rejected and when it resets, or a sign-in Claude reported as failed;
// - the `slash_commands` its `init` message lists become `available_commands_update`, names only,
//   since Claude reports no description or input hint for them;
// - a message Claude marks with `parent_tool_use_id` came from the subagent that tool use started:
//   its tool calls carry that id as their parent, so they are drawn inside it, and its streamed
//   text is not the reply to the person, so it is not mapped (the subagent's answer arrives as the
//   parent tool's result).
// Claude runs in its default permission mode, unless the person turned permission prompts off
// (Settings › Harnesses › Skip permission prompts): then `bypassPermissions`. In the default mode
// Claude asks this driver before a tool that needs approval (`--permission-prompt-tool stdio`: a
// `can_use_tool` control request); with prompts off only what needs the person still comes this way.
// While the host observes the connection the request is held and
// handed on as a `permission_request` update, as the ACP driver does, and the host's answer
// (`answerPermission`) allows or denies that one use, unless Claude takes the request back first
// (`control_cancel_request`, handed on as `permission_withdrawn`); unobserved, it is denied at once,
// so a tool never runs because nobody was asked (adea#402: a Compare candidate's Write was declined with no
// approval shown). Only what Claude itself reported is mapped.
//
// A question Claude asks the person comes the same way, as its `AskUserQuestion` tool. It is held and
// handed on as a `question_request` update, and the person's answers go back as that tool's input
// (adea#504); unobserved or unreadable, it is refused, so Claude never reads an answer nobody gave.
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
import { stopHarnessProcess } from './process-tree'
import { claudeWorkspaceTrusted } from './claude-workspace-trust'
import { harnessConversationArgs, harnessLaunchArgs } from './launch-options'
import { claudeMcpConfig, type HarnessMcpServer } from './mcp-servers'
import {
  claudeResultFailure,
  claudeResultText,
  newClaudeLimitState,
  observeClaudeMessage,
  processEndedFailure,
  type ClaudeLimitState,
} from './provider-failure'
import type {
  RuntimeQuestion,
  RuntimeQuestionAnswer,
} from '../../../../../../packages/types/src/dev-runtime-interactions'
import { isRecord } from '../../is-record'

type Json = Record<string, unknown>

type Connection = {
  process: ReturnType<typeof Bun.spawn>
  subscribers: Set<(update: unknown) => void>
  /** Prompts sent whose `result` has not arrived. */
  turnsOpen: number
  closed: boolean
  /** The host asked for this close: the end is not reported as unexpected. */
  closing: boolean
  /** `can_use_tool` requests held for the person, by the id the host knows them by. */
  permissions: Map<string, HeldToolUse>
  /** `AskUserQuestion` requests held for the person's answers, by the same ids. */
  questions: Map<string, HeldToolUse>
  /** What the open turn has said about its usage windows and sign-in, for its result (#420). */
  limits: ClaudeLimitState
}

/** A held `can_use_tool` control request: Claude's request id and the input it would run with. */
type HeldToolUse = Readonly<{ requestId: string; input: Json }>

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
    // Claude asks this driver before a tool that needs approval, instead of refusing it unasked. Also
    // with prompts skipped: tools then run unasked, but without it Claude drops `AskUserQuestion`.
    '--permission-prompt-tool',
    'stdio',
    ...claudeSettingsArgs(launch),
    ...claudeMcpArgs(launch),
    ...harnessLaunchArgs('claude-code', launch),
    ...(launch.conversation ? harnessConversationArgs('claude-code', launch.conversation) : []),
  ]
}

/** Claude's argv for the app log: every flag as given, the inline `--mcp-config` JSON replaced. */
function claudeLoggedArgs(args: readonly string[]): string {
  return args
    .map((arg, index) =>
      args[index - 1] === '--mcp-config' ? '(inline config)' : arg === '' ? "''" : arg
    )
    .join(' ')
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
  if (type === 'result') {
    const failed = message['is_error'] === true
    const said = failed ? claudeResultText(message) : undefined
    return [
      {
        sessionUpdate: 'prompt_response',
        stopReason: failed
          ? 'error'
          : typeof message['stop_reason'] === 'string'
            ? message['stop_reason']
            : 'end_turn',
        // Claude's own words for the failure (#255); the producer redacts and bounds them.
        ...(said !== undefined ? { errorMessage: said } : {}),
      },
    ]
  }
  return []
}

/** The ACP tool kind of a Claude tool, for the approval's plain words (`Edit src/app.ts`). */
const TOOL_KINDS: Readonly<Record<string, string>> = {
  Bash: 'execute',
  Write: 'edit',
  Edit: 'edit',
  MultiEdit: 'edit',
  NotebookEdit: 'edit',
  Read: 'read',
  WebFetch: 'fetch',
}

/** The id a held request is known by on the host. Undefined for an id too long or odd to carry. */
function claudePermissionRequestId(requestId: unknown): string | undefined {
  if (typeof requestId !== 'string') return undefined
  const text = `claude:${requestId}`
  return text.length <= 200 && /^[\x21-\x7e]+$/.test(text) ? text : undefined
}

/** A `can_use_tool` request as the `toolCall` of a `permission_request` update. */
function claudeToolCall(request: Json): Json {
  const name = typeof request['tool_name'] === 'string' ? request['tool_name'] : undefined
  const input = isRecord(request['input']) ? request['input'] : {}
  const kind = name ? TOOL_KINDS[name] : undefined
  const path = input['file_path'] ?? input['notebook_path']
  return {
    ...(typeof request['tool_use_id'] === 'string' ? { toolCallId: request['tool_use_id'] } : {}),
    ...(name ? { title: name } : {}),
    ...(kind ? { kind } : {}),
    rawInput: input,
    ...(typeof path === 'string' ? { locations: [{ path }] } : {}),
  }
}

const ASK_TOOL = 'AskUserQuestion'
/** What Claude's tool allows is less; these are the event contract's own bounds. */
const MAX_QUESTIONS = 32
const MAX_OPTIONS = 32

const bounded = (value: unknown, max: number): value is string =>
  typeof value === 'string' && value.trim().length > 0 && value.length <= max

/**
 * The questions of an `AskUserQuestion` input, or undefined when they cannot be shown whole or an
 * answer could not be told apart: Claude reads answers by the question's own text and the option's
 * own label, so both must be unique. The ids are the positions, never Claude's words.
 */
export function claudeQuestions(input: Json): readonly RuntimeQuestion[] | undefined {
  const asked = input['questions']
  if (!Array.isArray(asked) || asked.length < 1 || asked.length > MAX_QUESTIONS) return undefined
  const texts = new Set<string>()
  const questions: RuntimeQuestion[] = []
  for (const [index, entry] of asked.entries()) {
    if (!isRecord(entry) || !bounded(entry['question'], 4096)) return undefined
    const { question: prompt, options } = entry as { question: string; options?: unknown }
    if (texts.has(prompt)) return undefined
    texts.add(prompt)
    const base = { id: `q${index}`, prompt, required: true }
    if (options === undefined || (Array.isArray(options) && options.length === 0)) {
      questions.push({ ...base, kind: 'text' })
      continue
    }
    if (!Array.isArray(options) || options.length > MAX_OPTIONS) return undefined
    const labels = new Set<string>()
    const choices: { id: string; label: string; description?: string }[] = []
    for (const [position, option] of options.entries()) {
      if (!isRecord(option) || !bounded(option['label'], 512)) return undefined
      const { label, description } = option as { label: string; description?: unknown }
      if (labels.has(label)) return undefined
      labels.add(label)
      const described = typeof description === 'string' && description.trim() !== ''
      if (described && description.length > 2048) return undefined
      choices.push({ id: `o${position}`, label, ...(described ? { description } : {}) })
    }
    questions.push({
      ...base,
      kind: 'choice',
      multiple: entry['multiSelect'] === true,
      options: choices,
      // Claude's own picker always offers "Other", with the person's own words as the answer.
      allowText: true,
    })
  }
  return questions
}

/**
 * The input `AskUserQuestion` runs with once answered: Claude's own questions, and each answer
 * under its question's text, as the label chosen (several joined with `, `) or the person's words.
 */
function answeredInput(input: Json, answers: readonly RuntimeQuestionAnswer[]): Json | undefined {
  const asked = input['questions'] as readonly Json[]
  const given: [string, string][] = []
  for (const answer of answers) {
    if ('skipped' in answer) continue
    const question = asked[Number(answer.questionId.slice(1))]
    if (!question) return undefined
    if ('text' in answer) {
      given.push([question['question'] as string, answer.text])
      continue
    }
    const options = question['options'] as readonly Json[]
    const labels = answer.optionIds.map((id) => options[Number(id.slice(1))]?.['label'])
    if (labels.some((label) => typeof label !== 'string')) return undefined
    given.push([question['question'] as string, labels.join(', ')])
  }
  // Built from entries: a question's text is Claude's, and could be `__proto__`.
  return given.length > 0
    ? { ...input, questions: asked, answers: Object.fromEntries(given) }
    : undefined
}

export function createClaudeStreamDriver(
  options: Readonly<{
    /** The argv for one spawn; the launch's model and level become Claude's own flags. */
    argvFor?: (executable: string, launch: ClaudeLaunch) => string[]
    environment?: () => Record<string, string | undefined>
    /** Whether Claude trusts a folder; read from Claude's own config unless given (tests). */
    workspaceTrusted?: (cwd: string, env: Record<string, string | undefined>) => boolean
    /** The app log: the flags each Claude process starts with (never a prompt or a secret). */
    log?: (line: string) => void
  }> = {}
): AcpLaneDriver {
  const argvFor = options.argvFor ?? claudeStreamArgv
  const environment = options.environment ?? (() => process.env)
  const workspaceTrusted = options.workspaceTrusted ?? claudeWorkspaceTrusted
  const connections = new Map<string, Connection>()

  const emit = (connection: Connection, update: unknown): void => {
    for (const subscriber of connection.subscribers) subscriber(update)
  }

  const writeLine = (connection: Connection, message: Json): void => {
    if (connection.closed) return
    const stdin = connection.process.stdin as { write(data: string): unknown; flush?(): void }
    try {
      stdin.write(`${JSON.stringify(message)}\n`)
      stdin.flush?.()
    } catch {
      // The process is ending; its end is reported by the pump.
    }
  }

  /** Tells Claude what to do with one tool use it asked about. */
  const answerToolUse = (
    connection: Connection,
    requestId: string,
    answer: Readonly<{ allow: true; input: Json }> | Readonly<{ allow: false; message: string }>
  ): void =>
    writeLine(connection, {
      type: 'control_response',
      response: {
        subtype: 'success',
        request_id: requestId,
        response: answer.allow
          ? { behavior: 'allow', updatedInput: answer.input }
          : { behavior: 'deny', message: answer.message },
      },
    })

  /** A control request Claude sends this client: a tool use to approve, or one it does not serve. */
  function controlRequest(connection: Connection, message: Json): void {
    const requestId = message['request_id']
    if (typeof requestId !== 'string') return
    const request = isRecord(message['request']) ? message['request'] : {}
    if (request['subtype'] !== 'can_use_tool') {
      writeLine(connection, {
        type: 'control_response',
        response: {
          subtype: 'error',
          request_id: requestId,
          error: 'not supported by this client',
        },
      })
      return
    }
    const input = isRecord(request['input']) ? request['input'] : {}
    const held = claudePermissionRequestId(requestId)
    if (request['tool_name'] === ASK_TOOL) {
      const questions = claudeQuestions(input)
      if (held !== undefined && questions && connection.subscribers.size > 0) {
        if (connection.questions.has(held)) return
        connection.questions.set(held, { requestId, input })
        emit(connection, { sessionUpdate: 'question_request', requestId: held, questions })
        return
      }
      answerToolUse(connection, requestId, {
        allow: false,
        message: 'The person could not be shown this question. Ask it in your reply instead.',
      })
      return
    }
    // Held for the person only while the host observes this connection.
    if (held !== undefined && connection.subscribers.size > 0) {
      // A repeated request while one is held is the same request; it is not asked twice.
      if (connection.permissions.has(held)) return
      connection.permissions.set(held, { requestId, input })
      emit(connection, {
        sessionUpdate: 'permission_request',
        requestId: held,
        toolCall: claudeToolCall(request),
      })
      return
    }
    answerToolUse(connection, requestId, {
      allow: false,
      message: 'Nobody could be asked to approve this, so it was not run.',
    })
  }

  function ended(connection: Connection): void {
    if (connection.closed) return
    connection.closed = true
    connection.permissions.clear()
    connection.questions.clear()
    // A turn still open when the process ends is closed as failed, so the run never hangs. Nobody
    // knows whether Claude ran its prompt, so it is never resent as if it had not (#420).
    for (; connection.turnsOpen > 0; connection.turnsOpen -= 1)
      emit(connection, {
        sessionUpdate: 'prompt_response',
        stopReason: 'error',
        failure: processEndedFailure(),
      })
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
          if (isRecord(message) && message['type'] === 'control_request') {
            controlRequest(connection, message)
            continue
          }
          if (isRecord(message) && message['type'] === 'control_cancel_request') {
            const held = claudePermissionRequestId(message['request_id'])
            if (
              held !== undefined &&
              (connection.permissions.delete(held) || connection.questions.delete(held))
            )
              emit(connection, { sessionUpdate: 'permission_withdrawn', requestId: held })
            continue
          }
          observeClaudeMessage(connection.limits, message)
          // Every result settles the turn's limits; only a failed one carries a class.
          const failure =
            isRecord(message) && message['type'] === 'result'
              ? claudeResultFailure(connection.limits, message, Date.now())
              : undefined
          for (const update of claudeUpdates(message)) {
            if (isRecord(update) && update['sessionUpdate'] === 'prompt_response') {
              connection.turnsOpen = Math.max(0, connection.turnsOpen - 1)
              if (failure && update['stopReason'] === 'error') update['failure'] = failure
            }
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
      const launch: ClaudeLaunch = {
        conversation,
        ...(input.modelId !== undefined ? { modelId: input.modelId } : {}),
        ...(input.effort !== undefined ? { effort: input.effort } : {}),
        ...(input.nativeSettings === true
          ? { nativeSettings: true, workspaceTrusted: workspaceTrusted(input.cwd, env) }
          : {}),
        ...(input.mcpServers?.length ? { mcpServers: input.mcpServers } : {}),
        ...(input.skipPermissions === true ? { skipPermissions: true } : {}),
      }
      // The flags as Claude gets them, with the inline MCP config counted rather than copied.
      try {
        options.log?.(
          `dev harness: claude stream-json start session=${input.runtimeSessionId.slice(0, 8)} args=${claudeLoggedArgs(claudeStreamArgv('claude', launch).slice(1))}`
        )
      } catch {
        // Logging never stops a start.
      }
      try {
        child = Bun.spawn(argvFor(input.installation.executableIdentity, launch), {
          cwd: input.cwd,
          env: env as Record<string, string>,
          stdin: 'pipe',
          stdout: 'pipe',
          stderr: 'ignore',
        })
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
        permissions: new Map(),
        questions: new Map(),
        limits: newClaudeLimitState(),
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
      ended(connection)
      // The stop is confirmed only once the process, and every command it still ran, has exited.
      await stopHarnessProcess(connection.process, awaitHarnessExit)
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
    answerPermission(input) {
      const connection = connections.get(input.connectionId)
      const held = connection?.permissions.get(input.requestId)
      if (!connection || !held) return { ok: false }
      connection.permissions.delete(input.requestId)
      answerToolUse(
        connection,
        held.requestId,
        input.decision === 'allow'
          ? { allow: true, input: held.input }
          : { allow: false, message: 'The person declined this.' }
      )
      return { ok: true, outcome: input.decision === 'allow' ? 'allow_once' : 'reject_once' }
    },
    answerQuestion(input) {
      const connection = connections.get(input.connectionId)
      const held = connection?.questions.get(input.requestId)
      if (!connection || !held) return { ok: false }
      connection.questions.delete(input.requestId)
      const answered = input.answers && answeredInput(held.input, input.answers)
      answerToolUse(
        connection,
        held.requestId,
        answered
          ? { allow: true, input: answered }
          : { allow: false, message: 'The person did not answer this question.' }
      )
      return { ok: true }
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
    // Without this the host could not answer any harness's held permission request.
    answerPermission(input) {
      const driver = forConnection(input.connectionId)
      return driver.answerPermission ? driver.answerPermission(input) : { ok: false }
    },
    answerQuestion(input) {
      const driver = forConnection(input.connectionId)
      return driver.answerQuestion ? driver.answerQuestion(input) : { ok: false }
    },
  }
}
